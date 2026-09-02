import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { METRIC_COLUMN_STORE_LAYOUT, METRIC_SCHEMA_LAYOUT } from "./workerProtocol";
import type { ParseWorkerCommand, ParseWorkerRequest, ParseWorkerResponse } from "./workerProtocol";

interface WorkerScopeMock {
  onmessage: ((event: MessageEvent<ParseWorkerCommand>) => void) | null;
  failDonePost: boolean;
  failErrorPost: boolean;
  readonly deliveredResponses: ParseWorkerResponse[];
  readonly postMessage: ReturnType<
    typeof vi.fn<(message: ParseWorkerResponse, options?: StructuredSerializeOptions) => void>
  >;
  readonly close: ReturnType<typeof vi.fn>;
}

const createWorkerScope = (): WorkerScopeMock => {
  const deliveredResponses: ParseWorkerResponse[] = [];
  const scope: WorkerScopeMock = {
    onmessage: null,
    failDonePost: false,
    failErrorPost: false,
    deliveredResponses,
    postMessage:
      vi.fn<(message: ParseWorkerResponse, options?: StructuredSerializeOptions) => void>(),
    close: vi.fn(),
  };
  scope.postMessage.mockImplementation((message, options) => {
    if (scope.failDonePost && message.type === "done") {
      throw new DOMException("Transfer failed", "DataCloneError");
    }
    if (scope.failErrorPost && message.type === "error") {
      throw new DOMException("Error response failed", "DataCloneError");
    }
    deliveredResponses.push(
      options === undefined ? structuredClone(message) : structuredClone(message, options),
    );
  });
  return scope;
};

const loadWorker = async (scope: WorkerScopeMock): Promise<void> => {
  vi.resetModules();
  vi.stubGlobal("self", scope);
  await import("./esxtopParser.worker");
};

const dispatchToWorker = (scope: WorkerScopeMock, command: ParseWorkerCommand): void => {
  const onmessage = scope.onmessage;
  if (onmessage === null) throw new Error("Worker message handler is unavailable");
  onmessage(new MessageEvent("message", { data: command }));
};

const waitForResponseAt = async <Type extends ParseWorkerResponse["type"]>(
  scope: WorkerScopeMock,
  type: Type,
  responseIndex: number,
): Promise<Extract<ParseWorkerResponse, { type: Type }>> => {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    const response = scope.deliveredResponses
      .filter(
        (message): message is Extract<ParseWorkerResponse, { type: Type }> => message.type === type,
      )
      .at(responseIndex);
    if (response) return response;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`Timed out waiting for Worker response: ${type}`);
};

const waitForResponse = async <Type extends ParseWorkerResponse["type"]>(
  scope: WorkerScopeMock,
  type: Type,
): Promise<Extract<ParseWorkerResponse, { type: Type }>> => waitForResponseAt(scope, type, 0);

const waitForClose = async (scope: WorkerScopeMock): Promise<void> => {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    if (scope.close.mock.calls.length > 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Timed out waiting for Worker close");
};

const createParseRequest = (): ParseWorkerRequest => ({
  type: "parse",
  requestId: "worker-test-request",
  sessionId: "worker-test-session",
  knownSchemas: [],
  file: new File(['"Timestamp","Metric"\n"now","1"\n"later","2"\n'], "sample.csv", {
    type: "text/csv",
  }),
});

const deliveredMeasures = (scope: WorkerScopeMock): WorkerPerfMeasureResponse[] =>
  scope.deliveredResponses.filter(
    (response): response is WorkerPerfMeasureResponse => response.type === "measure",
  );

type WorkerPerfMeasureResponse = Extract<ParseWorkerResponse, { type: "measure" }>;

describe("esxtop parser Worker column-store transfer", () => {
  let scope: WorkerScopeMock;

  beforeEach(async () => {
    scope = createWorkerScope();
    await loadWorker(scope);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test("transfers one standalone column-major buffer and detaches the sender", async () => {
    const request = createParseRequest();
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    expect(done).toMatchObject({
      requestId: request.requestId,
      sessionId: request.sessionId,
      result: {
        schema: {
          type: "full",
          layout: METRIC_SCHEMA_LAYOUT,
          fields: ["Timestamp", "Metric"],
        },
        store: {
          layout: METRIC_COLUMN_STORE_LAYOUT,
          rowCount: 2,
          columnCount: 2,
          timestamps: ["now", "later"],
        },
        transferredNumericBytes: 2 * Float64Array.BYTES_PER_ELEMENT,
      },
    });
    expect(Array.from(new Float64Array(done.result.store.numericBuffer))).toEqual([1, 2]);

    const doneCall = scope.postMessage.mock.calls.find(([message]) => message.type === "done");
    if (doneCall?.[0].type !== "done") throw new Error("Worker did not post a done response");
    expect(doneCall[1]?.transfer).toHaveLength(1);
    expect(doneCall[1]?.transfer?.[0]).toBe(doneCall[0].result.store.numericBuffer);
    expect(doneCall[0].result.store.numericBuffer.byteLength).toBe(0);
    expect(done.result.store.numericBuffer.byteLength).toBe(2 * Float64Array.BYTES_PER_ELEMENT);

    const measures = deliveredMeasures(scope);
    expect(measures.map(({ sample }) => sample.phase)).toEqual(
      expect.arrayContaining(["worker.parseRows", "worker.buildColumns", "worker.prepareTransfer"]),
    );
    expect(measures.find(({ sample }) => sample.phase === "worker.prepareTransfer")).toMatchObject({
      sample: {
        rowCount: 2,
        transferBytes: 2 * Float64Array.BYTES_PER_ELEMENT,
      },
    });
    expect(scope.close).toHaveBeenCalledTimes(1);
  });

  test("returns a schema reference without building a tree while parsing all numeric data", async () => {
    const invalidUtf8Header = new Uint8Array([
      255,
      44,
      34,
      77,
      101,
      116,
      114,
      105,
      99,
      34,
      13,
    ]);
    const request: ParseWorkerRequest = {
      ...createParseRequest(),
      knownSchemas: [
        {
          layout: METRIC_SCHEMA_LAYOUT,
          headerSha256: "99720b006b450c85b35c3be45f7bcc70f913affef0ffcefc2fdd8cf03a723625",
          fieldCount: 2,
        },
      ],
      file: new File(
        [invalidUtf8Header, new TextEncoder().encode('\n"now","11"\n"later","22"\n')],
        "raw-header.csv",
        { type: "text/csv" },
      ),
    };
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    expect(done.result.schema).toEqual({
      type: "reference",
      layout: METRIC_SCHEMA_LAYOUT,
      headerSha256: "99720b006b450c85b35c3be45f7bcc70f913affef0ffcefc2fdd8cf03a723625",
      fieldCount: 2,
    });
    expect(Object.keys(done.result.schema).sort()).toEqual([
      "fieldCount",
      "headerSha256",
      "layout",
      "type",
    ]);
    expect(done.result.store.timestamps).toEqual(["now", "later"]);
    expect(Array.from(new Float64Array(done.result.store.numericBuffer))).toEqual([11, 22]);

    const measures = deliveredMeasures(scope);
    expect(measures.some(({ sample }) => sample.phase === "worker.buildTree")).toBe(false);
    expect(measures.find(({ sample }) => sample.phase === "worker.readHeader")).toMatchObject({
      sample: { fieldCount: 2 },
    });
    expect(
      scope.deliveredResponses.some(
        (response) => response.type === "progress" && response.event.stage === "build-tree",
      ),
    ).toBe(false);
  });

  test("treats CR as part of the raw header digest and falls back to a full schema", async () => {
    const request: ParseWorkerRequest = {
      ...createParseRequest(),
      knownSchemas: [
        {
          layout: METRIC_SCHEMA_LAYOUT,
          headerSha256: "be33762d9d54b88ad47838ebc728be58a2f00bd31c16c1bd611cd41be896d64e",
          fieldCount: 2,
        },
      ],
      file: new File(['"Timestamp","Metric"\r\n"now","7"\r\n'], "crlf.csv", {
        type: "text/csv",
      }),
    };
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    expect(done.result.schema.type).toBe("full");
    if (done.result.schema.type !== "full") throw new Error("Expected a full Worker schema");
    expect(done.result.schema).toMatchObject({
      layout: METRIC_SCHEMA_LAYOUT,
      headerSha256: "91085c8ccbfe37d9c938622f7b0581f19370ea92f16faed0cdde3c892216b8a9",
      fields: ["Timestamp", "Metric"],
    });
    expect(deliveredMeasures(scope).some(({ sample }) => sample.phase === "worker.buildTree")).toBe(
      true,
    );
  });

  test("ignores a matching digest descriptor whose field count is invalid", async () => {
    const request: ParseWorkerRequest = {
      ...createParseRequest(),
      knownSchemas: [
        {
          layout: METRIC_SCHEMA_LAYOUT,
          headerSha256: "be33762d9d54b88ad47838ebc728be58a2f00bd31c16c1bd611cd41be896d64e",
          fieldCount: -1,
        },
      ],
    };
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    expect(done.result.schema.type).toBe("full");
    expect(deliveredMeasures(scope).some(({ sample }) => sample.phase === "worker.buildTree")).toBe(
      true,
    );
  });

  test("hashes a raw UTF-8 header correctly when a code point crosses stream chunks", async () => {
    const file = new File(['"Timéstamp","Metric"\r\n"now","3"\r\n'], "split-utf8.csv", {
      type: "text/csv",
    });
    const bytes = new Uint8Array(await file.arrayBuffer());
    const firstUtf8Byte = bytes.indexOf(195);
    if (firstUtf8Byte < 0) throw new Error("Expected a multi-byte UTF-8 header");
    vi.spyOn(file, "stream").mockImplementation(
      () =>
        new ReadableStream<Uint8Array<ArrayBuffer>>({
          start(controller) {
            controller.enqueue(bytes.slice(0, firstUtf8Byte + 1));
            controller.enqueue(bytes.slice(firstUtf8Byte + 1));
            controller.close();
          },
        }),
    );
    const request: ParseWorkerRequest = {
      ...createParseRequest(),
      knownSchemas: [
        {
          layout: METRIC_SCHEMA_LAYOUT,
          headerSha256: "ad3a2c1246ac538d671868273fa732f25597c9ee41b48ba58e15f99a059bc516",
          fieldCount: 2,
        },
      ],
      file,
    };
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    expect(done.result.schema).toEqual({
      type: "reference",
      layout: METRIC_SCHEMA_LAYOUT,
      headerSha256: "ad3a2c1246ac538d671868273fa732f25597c9ee41b48ba58e15f99a059bc516",
      fieldCount: 2,
    });
    expect(Array.from(new Float64Array(done.result.store.numericBuffer))).toEqual([3]);
  });

  test("normalizes numeric edge values without changing the timestamp", async () => {
    const request: ParseWorkerRequest = {
      ...createParseRequest(),
      file: new File(
        [
          '"Timestamp","NaN","Exponent","NegativeZero","Infinity","Invalid","Empty"\n',
          '"123","nAn","1e2","-0","Infinity","invalid",""\n',
        ],
        "numeric.csv",
        { type: "text/csv" },
      ),
    };
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    expect(done.result.store.timestamps).toEqual(["123"]);
    const values = new Float64Array(done.result.store.numericBuffer);
    expect(values[0]).toBeNaN();
    expect(values[1]).toBe(100);
    expect(Object.is(values[2], -0)).toBe(true);
    expect(values[3]).toBe(Number.POSITIVE_INFINITY);
    expect(values[4]).toBeNaN();
    expect(values[5]).toBeNaN();
  });

  test("keeps parseFloat semantics around the allocation-free fixed decimal path", async () => {
    const request: ParseWorkerRequest = {
      ...createParseRequest(),
      file: new File(
        [
          '"Timestamp","Integer","Plus","LeadingDot","TrailingDot","Negative","NegativeZero","Exponent","Infinity","Whitespace","Prefix","Long","Invalid","Empty"\n',
          '"now","12","+12.5",".5","5.","-0.25","-0.00","1e2","Infinity"," 7.5","12junk","1234567890123456","invalid",""\n',
        ],
        "numeric-fast-path.csv",
        { type: "text/csv" },
      ),
    };
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    const values = new Float64Array(done.result.store.numericBuffer);
    expect(Array.from(values)).toEqual([
      12,
      12.5,
      0.5,
      5,
      -0.25,
      -0,
      100,
      Number.POSITIVE_INFINITY,
      7.5,
      12,
      1234567890123456,
      Number.NaN,
      Number.NaN,
    ]);
    expect(Object.is(values[5], -0)).toBe(true);
  });

  test("preserves first-data-row width and emits ragged values in column-major order", async () => {
    const request: ParseWorkerRequest = {
      ...createParseRequest(),
      file: new File(
        ['"Timestamp","Declared"\n', '"t1","1","2"\n', '"t2","3"\n', '"t3","4","5","ignored"\n'],
        "ragged.csv",
        { type: "text/csv" },
      ),
    };
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    expect(done.result.schema.type).toBe("full");
    if (done.result.schema.type !== "full") throw new Error("Expected a full Worker schema");
    expect(done.result.schema.fields).toHaveLength(2);
    expect(done.result.store).toMatchObject({
      layout: METRIC_COLUMN_STORE_LAYOUT,
      rowCount: 3,
      columnCount: 3,
      timestamps: ["t1", "t2", "t3"],
    });
    expect(Array.from(new Float64Array(done.result.store.numericBuffer))).toEqual([
      1,
      3,
      4,
      2,
      Number.NaN,
      5,
    ]);
    expect(done.result.transferredNumericBytes).toBe(6 * Float64Array.BYTES_PER_ELEMENT);

    const progress = scope.deliveredResponses
      .filter((response) => response.type === "progress")
      .map((response) => response.event)
      .filter((event) => event.stage === "parse-data" && event.percent !== undefined)
      .map((event) => event.percent ?? 0);
    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(100);
    expect(
      progress.every((percent, index) => index === 0 || percent >= (progress[index - 1] ?? 0)),
    ).toBe(true);
  });

  test("flushes full and partial fixed-column scratch blocks without changing transpose order", async () => {
    const request: ParseWorkerRequest = {
      ...createParseRequest(),
      file: new File(
        [
          '"Timestamp","Declared"\n',
          '"t1","1","2","3"\n',
          '"t2","4","5","6"\n',
          '"t3","7","8","9"\n',
          '"t4","10","11","12"\n',
          '"t5","13","14","15"\n',
        ],
        "scratch-blocks.csv",
        { type: "text/csv" },
      ),
    };
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    expect(done.result.store).toMatchObject({
      layout: METRIC_COLUMN_STORE_LAYOUT,
      rowCount: 5,
      columnCount: 4,
      timestamps: ["t1", "t2", "t3", "t4", "t5"],
    });
    expect(Array.from(new Float64Array(done.result.store.numericBuffer))).toEqual([
      1, 4, 7, 10, 13, 2, 5, 8, 11, 14, 3, 6, 9, 12, 15,
    ]);
    expect(done.result.transferredNumericBytes).toBe(15 * Float64Array.BYTES_PER_ELEMENT);
    expect(scope.close).toHaveBeenCalledTimes(1);
  });

  test("returns the legacy zero-column store for a header-only file", async () => {
    const request: ParseWorkerRequest = {
      ...createParseRequest(),
      file: new File(['"Timestamp","Metric"\n'], "header-only.csv", { type: "text/csv" }),
    };
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    expect(done.result).toMatchObject({
      schema: {
        type: "full",
        layout: METRIC_SCHEMA_LAYOUT,
        fields: ["Timestamp", "Metric"],
      },
      store: {
        layout: METRIC_COLUMN_STORE_LAYOUT,
        rowCount: 0,
        columnCount: 0,
        timestamps: [],
      },
      transferredNumericBytes: 0,
    });
    expect(done.result.store.numericBuffer.byteLength).toBe(0);
    const doneCall = scope.postMessage.mock.calls.find(([message]) => message.type === "done");
    expect(doneCall?.[1]?.transfer).toHaveLength(0);
    expect(scope.close).toHaveBeenCalledTimes(1);
  });

  test("keeps timestamp-only rows without transferring a zero-byte buffer", async () => {
    const request: ParseWorkerRequest = {
      ...createParseRequest(),
      file: new File(['"Timestamp"\n"now"\n"later"\n'], "timestamps.csv", {
        type: "text/csv",
      }),
    };
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    expect(done.result).toMatchObject({
      schema: {
        type: "full",
        layout: METRIC_SCHEMA_LAYOUT,
        fields: ["Timestamp"],
      },
      store: {
        layout: METRIC_COLUMN_STORE_LAYOUT,
        rowCount: 2,
        columnCount: 1,
        timestamps: ["now", "later"],
      },
      transferredNumericBytes: 0,
    });
    expect(done.result.store.numericBuffer.byteLength).toBe(0);
    const doneCall = scope.postMessage.mock.calls.find(([message]) => message.type === "done");
    expect(doneCall?.[1]?.transfer).toHaveLength(0);
    expect(scope.close).toHaveBeenCalledTimes(1);
  });

  test("keeps a Unicode timestamp from a long fixed-column row", async () => {
    const timestamp = "2026-09-01T00:00:00.000Z 🚀";
    const request: ParseWorkerRequest = {
      ...createParseRequest(),
      file: new File(
        [`"Timestamp","Metric"\n"${timestamp}","`, "x".repeat(256 * 1024), '"\n'],
        "long-row.csv",
        { type: "text/csv" },
      ),
    };
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    expect(done.result.store).toMatchObject({
      rowCount: 1,
      columnCount: 2,
      timestamps: [timestamp],
    });
    expect(new Float64Array(done.result.store.numericBuffer)[0]).toBeNaN();
    expect(scope.close).toHaveBeenCalledTimes(1);
  });

  test("keeps ragged and numeric-edge output in column-major order", async () => {
    const file = new File(
      [
        '"Timestamp","Declared"\n',
        '"t1","nAn","1e2","-0","Infinity","invalid",""\n',
        '"t2","2"\n',
        '"t3","3","4","5","6","7","8","ignored"\n',
      ],
      "ragged-numeric.csv",
      { type: "text/csv" },
    );
    const streamSpy = vi.spyOn(file, "stream");
    dispatchToWorker(scope, { ...createParseRequest(), file });

    const done = await waitForResponse(scope, "done");
    expect(streamSpy).toHaveBeenCalledTimes(3);
    expect(done.result.schema.type).toBe("full");
    if (done.result.schema.type !== "full") throw new Error("Expected a full Worker schema");
    expect(done.result.schema.fields).toEqual(["Timestamp", "Declared"]);
    expect(done.result.store).toMatchObject({
      layout: METRIC_COLUMN_STORE_LAYOUT,
      rowCount: 3,
      columnCount: 7,
      timestamps: ["t1", "t2", "t3"],
    });
    expect(Array.from(new Float64Array(done.result.store.numericBuffer))).toEqual([
      Number.NaN,
      2,
      3,
      100,
      Number.NaN,
      4,
      -0,
      Number.NaN,
      5,
      Number.POSITIVE_INFINITY,
      Number.NaN,
      6,
      Number.NaN,
      Number.NaN,
      7,
      Number.NaN,
      Number.NaN,
      8,
    ]);
    expect(done.result.transferredNumericBytes).toBe(18 * Float64Array.BYTES_PER_ELEMENT);
    expect(scope.close).toHaveBeenCalledTimes(1);
  });

  test("keeps CRLF, empty, malformed, and ragged fixed-column cell semantics", async () => {
    const file = new File(
      [
        '"Timestamp","Declared"\r\n',
        '"t1","1","","3"\r\n',
        'abc,"2"\r\n',
        "\r\n",
        ',"4","5","6","ignored"\r\n',
        '"z",x7y,q,"9"\r\n',
      ],
      "fixed-cell-semantics.csv",
      { type: "text/csv" },
    );
    dispatchToWorker(scope, { ...createParseRequest(), file });

    const done = await waitForResponse(scope, "done");
    expect(done.result.schema.type).toBe("full");
    if (done.result.schema.type !== "full") throw new Error("Expected a full Worker schema");
    expect(done.result.schema.fields).toEqual(["Timestamp", "Declared"]);
    expect(done.result.store).toMatchObject({
      layout: METRIC_COLUMN_STORE_LAYOUT,
      rowCount: 5,
      columnCount: 4,
      timestamps: ["t1", "b", "", "", "z"],
    });
    expect(Array.from(new Float64Array(done.result.store.numericBuffer))).toEqual([
      1,
      2,
      Number.NaN,
      4,
      7,
      Number.NaN,
      Number.NaN,
      Number.NaN,
      5,
      Number.NaN,
      3,
      Number.NaN,
      Number.NaN,
      6,
      9,
    ]);
    expect(done.result.transferredNumericBytes).toBe(15 * Float64Array.BYTES_PER_ELEMENT);
    expect(scope.close).toHaveBeenCalledTimes(1);
  });

  test("accepts a long cell beyond the former 8 MiB UTF-16 row boundary", async () => {
    const longNumericCell = "1".repeat(4 * 1024 * 1024 + 1);
    const request: ParseWorkerRequest = {
      ...createParseRequest(),
      file: new File(
        ['"Timestamp","Metric"\n"now","', longNumericCell, '"\n'],
        "long-cell.csv",
        { type: "text/csv" },
      ),
    };
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    expect(done.result.store).toMatchObject({
      rowCount: 1,
      columnCount: 2,
      timestamps: ["now"],
    });
    expect(new Float64Array(done.result.store.numericBuffer)[0]).toBe(Number.POSITIVE_INFINITY);
    expect(scope.close).toHaveBeenCalledTimes(1);
  });

  test("accepts a row beyond the former 524,288-cell boundary", async () => {
    const numericCellCount = 524_288;
    const request: ParseWorkerRequest = {
      ...createParseRequest(),
      file: new File(
        [
          '"Timestamp"\n"now",',
          '"",'.repeat(numericCellCount - 1),
          '""\n',
        ],
        "many-cells.csv",
        { type: "text/csv" },
      ),
    };
    dispatchToWorker(scope, request);

    const done = await waitForResponse(scope, "done");
    expect(done.result.store).toMatchObject({
      rowCount: 1,
      columnCount: numericCellCount + 1,
      timestamps: ["now"],
    });
    const values = new Float64Array(done.result.store.numericBuffer);
    expect(values).toHaveLength(numericCellCount);
    expect(values[0]).toBeNaN();
    expect(values[values.length - 1]).toBeNaN();
    expect(scope.close).toHaveBeenCalledTimes(1);
  });

  test("posts one typed error and closes when the final transfer fails", async () => {
    scope.failDonePost = true;
    const request = createParseRequest();
    dispatchToWorker(scope, request);

    const error = await waitForResponse(scope, "error");
    expect(error).toMatchObject({
      requestId: request.requestId,
      sessionId: request.sessionId,
      error: {
        code: "worker-failed",
        message: "Transfer failed",
        fileName: "sample.csv",
      },
    });
    expect(scope.deliveredResponses.some((response) => response.type === "done")).toBe(false);
    expect(scope.close).toHaveBeenCalledTimes(1);
  });

  test("closes once when both the final transfer and terminal error post fail", async () => {
    scope.failDonePost = true;
    scope.failErrorPost = true;
    dispatchToWorker(scope, createParseRequest());

    await waitForClose(scope);
    expect(scope.deliveredResponses.some((response) => response.type === "done")).toBe(false);
    expect(scope.deliveredResponses.some((response) => response.type === "error")).toBe(false);
    expect(
      scope.postMessage.mock.calls.filter(([message]) => message.type === "done"),
    ).toHaveLength(1);
    expect(
      scope.postMessage.mock.calls.filter(([message]) => message.type === "error"),
    ).toHaveLength(1);
    expect(scope.close).toHaveBeenCalledTimes(1);
  });

  test("rejects an overlapping request without replacing the active parse", async () => {
    const firstRequest = createParseRequest();
    const secondRequest: ParseWorkerRequest = {
      ...createParseRequest(),
      requestId: "worker-test-request-2",
      file: new File(['"Timestamp"\n"second"\n'], "second.csv", { type: "text/csv" }),
    };

    dispatchToWorker(scope, firstRequest);
    dispatchToWorker(scope, secondRequest);

    const error = await waitForResponse(scope, "error");
    expect(error).toMatchObject({
      requestId: secondRequest.requestId,
      error: {
        code: "worker-failed",
        message: "Parser worker received an overlapping parse request",
        fileName: "second.csv",
      },
    });
    const done = await waitForResponse(scope, "done");
    expect(done.requestId).toBe(firstRequest.requestId);
    expect(scope.close).toHaveBeenCalledTimes(1);
  });
});
