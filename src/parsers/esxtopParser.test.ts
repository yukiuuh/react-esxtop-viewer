import type { PerfDurationSample } from "../../perf/types";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { perfCollector } from "../perf/collector";
import { esxtopParser } from "./esxtopParser";
import {
  METRIC_COLUMN_STORE_LAYOUT,
  METRIC_SCHEMA_LAYOUT,
  METRIC_SCHEMA_TRANSFER_LAYOUT,
  PACKED_COLUMN_STORE_LAYOUT,
  type ParsedMetricSchemaTransfer,
  type ParseWorkerCommand,
  type ParseWorkerRequest,
  type ParseWorkerResponse,
} from "./workerProtocol";

const HEADER_SHA256 = "a".repeat(64);

class ParserWorkerMock {
  static instances: ParserWorkerMock[] = [];
  static postMessageError: Error | undefined;

  onmessage: ((event: MessageEvent<object>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  request: ParseWorkerRequest | undefined;
  readonly postedMessages: ParseWorkerCommand[] = [];
  readonly terminate = vi.fn();

  constructor() {
    ParserWorkerMock.instances.push(this);
  }

  postMessage(message: ParseWorkerCommand): void {
    this.postedMessages.push(message);
    this.request = message;
    if (ParserWorkerMock.postMessageError) throw ParserWorkerMock.postMessageError;
  }

  emitMessage(data: object): void {
    this.onmessage?.(new MessageEvent("message", { data }));
  }
}

const requireLatestWorker = (): ParserWorkerMock => {
  const worker = ParserWorkerMock.instances.at(-1);
  if (!worker) throw new Error("Parser worker was not created");
  return worker;
};

const requireRequest = (worker: ParserWorkerMock): ParseWorkerRequest => {
  if (!worker.request) throw new Error("Parser request was not posted");
  return worker.request;
};

const createResponse = (
  type: ParseWorkerResponse["type"],
  request: ParseWorkerRequest,
): ParseWorkerResponse => {
  switch (type) {
    case "progress":
      return {
        type,
        requestId: request.requestId,
        sessionId: request.sessionId,
        event: {
          fileName: request.file.name,
          stage: "parse-data",
          message: `Parsing data from ${request.file.name}`,
          percent: 50,
        },
      };
    case "measure":
      return {
        type,
        requestId: request.requestId,
        sessionId: request.sessionId,
        sample: {
          phase: "worker.parseRows",
          startedAtMs: 0,
          durationMs: 1,
          sessionId: request.sessionId,
        },
      };
    case "done":
      return {
        type,
        requestId: request.requestId,
        sessionId: request.sessionId,
        result: {
          schema: {
            type: "full",
            layout: METRIC_SCHEMA_LAYOUT,
            headerSha256: HEADER_SHA256,
            fields: ["time", "metric"],
            fieldTree: { id: "root", field_index: 0, children: [], path: "root" },
          },
          store: {
            layout: METRIC_COLUMN_STORE_LAYOUT,
            rowCount: 1,
            columnCount: 2,
            timestamps: ["now"],
            numericBuffer: new Float64Array([1]).buffer,
          },
          transferredNumericBytes: Float64Array.BYTES_PER_ELEMENT,
          workerPostStartedAtEpochMs: performance.timeOrigin + performance.now(),
        },
      };
    case "error":
      return {
        type,
        requestId: request.requestId,
        sessionId: request.sessionId,
        error: {
          code: "read-failed",
          message: "stream closed",
          fileName: request.file.name,
        },
      };
  }
};

const requireDoneResponse = (
  request: ParseWorkerRequest,
): Extract<ParseWorkerResponse, { type: "done" }> => {
  const response = createResponse("done", request);
  if (response.type !== "done") throw new Error("Expected a done response");
  return response;
};

type FlatMetricSchema = Extract<ParsedMetricSchemaTransfer, { readonly type: "flat" }>;

const createFlatMetricSchema = (): FlatMetricSchema => {
  const strings = ["root", "Metric", "", "Timestamp"];
  return {
    type: "flat",
    layout: METRIC_SCHEMA_LAYOUT,
    transferLayout: METRIC_SCHEMA_TRANSFER_LAYOUT,
    headerSha256: HEADER_SHA256,
    fieldCount: 2,
    stringBytes: new TextEncoder().encode(JSON.stringify(strings)).buffer,
    fieldParts: new Uint32Array([2, 3, 2, 1]).buffer,
    nodeIdStringIndexes: new Uint32Array([0, 1]).buffer,
    nodeFieldIndexes: new Int32Array([-1, 1]).buffer,
    nodeParentIndexes: new Int32Array([-1, 0]).buffer,
  };
};

const emitSuccessfulResult = (
  worker: ParserWorkerMock,
  request: ParseWorkerRequest,
): Extract<ParseWorkerResponse, { type: "done" }> => {
  const response = requireDoneResponse(request);
  worker.emitMessage(response);
  return response;
};

let testControllers: AbortController[] = [];

const createTestController = (): AbortController => {
  const controller = new AbortController();
  testControllers.push(controller);
  return controller;
};

const startParse = (
  controller = createTestController(),
  onProgress?: (event: Extract<ParseWorkerResponse, { type: "progress" }>["event"]) => void,
) => {
  const parsePromise = esxtopParser.parse(new File(["csv"], "sample.csv", { type: "text/csv" }), {
    sessionId: "parser-worker-test",
    signal: controller.signal,
    ...(onProgress ? { onProgress } : {}),
  });
  const worker = requireLatestWorker();
  const request = requireRequest(worker);
  return { controller, parsePromise, request, worker };
};

describe("esxtopParser worker lifecycle", () => {
  beforeEach(() => {
    testControllers = [];
    ParserWorkerMock.instances = [];
    ParserWorkerMock.postMessageError = undefined;
    vi.stubGlobal("Worker", ParserWorkerMock);
    perfCollector.reset("parser-worker-test");
  });

  afterEach(() => {
    for (const controller of testControllers) controller.abort();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("limits idle time without imposing a total time limit on an active import", async () => {
    vi.useFakeTimers();
    try {
      const { parsePromise, request, worker } = startParse();
      vi.advanceTimersByTime(55_000);
      worker.emitMessage(createResponse("progress", request));
      vi.advanceTimersByTime(55_000);
      expect(worker.terminate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(5_000);
      await expect(parsePromise).rejects.toMatchObject({
        message: "CSV import stopped responding",
        data: { code: "timeout" },
      });
      expect(worker.terminate).toHaveBeenCalledTimes(1);
      expect(perfCollector.snapshot().diagnostics.activeWorkerCount).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("rejects and terminates exactly once for an unknown response variant", async () => {
    const workerStopped = vi.spyOn(perfCollector, "workerStopped");
    const { parsePromise, request, worker } = startParse();
    const invalidResponse = {
      type: "unexpected",
      requestId: request.requestId,
      sessionId: request.sessionId,
    };

    worker.emitMessage(invalidResponse);
    worker.emitMessage(invalidResponse);

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      data: { code: "worker-failed", fileName: "sample.csv" },
    });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(workerStopped).toHaveBeenCalledTimes(1);
    expect(perfCollector.snapshot().diagnostics.activeWorkerCount).toBe(0);
  });

  test("rejects and releases the worker for a malformed done response", async () => {
    const { parsePromise, request, worker } = startParse();
    worker.emitMessage({
      type: "done",
      requestId: request.requestId,
      sessionId: request.sessionId,
      result: {},
    });

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      message: "Parser worker returned a malformed result",
      data: { code: "worker-failed", fileName: "sample.csv" },
    });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  test("rejects and releases the worker for a malformed error response", async () => {
    const { parsePromise, request, worker } = startParse();
    worker.emitMessage({
      type: "error",
      requestId: request.requestId,
      sessionId: request.sessionId,
      error: null,
    });

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      message: "Parser worker returned a malformed error",
    });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  test("rejects and releases the worker when posting the request throws", async () => {
    ParserWorkerMock.postMessageError = new Error("structured clone failed");
    const parsePromise = esxtopParser.parse(new File(["csv"], "sample.csv", { type: "text/csv" }), {
      sessionId: "parser-worker-test",
      signal: createTestController().signal,
    });
    const worker = requireLatestWorker();

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      message: "structured clone failed",
    });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  test("aborts the active Worker, removes listeners, and settles only once", async () => {
    const controller = createTestController();
    const removeAbortListener = vi.spyOn(controller.signal, "removeEventListener");
    const workerStopped = vi.spyOn(perfCollector, "workerStopped");
    const recordError = vi.spyOn(perfCollector, "recordError");
    const { parsePromise, request, worker } = startParse(controller);

    controller.abort();
    controller.abort();
    worker.emitMessage(createResponse("done", request));

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      message: "Parsing aborted: sample.csv",
      data: { code: "aborted", fileName: "sample.csv" },
    });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(workerStopped).toHaveBeenCalledTimes(1);
    expect(recordError).not.toHaveBeenCalled();
    expect(removeAbortListener).toHaveBeenCalledTimes(1);
    expect(worker.onmessage).toBeNull();
    expect(worker.onerror).toBeNull();
    expect(worker.onmessageerror).toBeNull();
  });

  test("rejects a pre-aborted request without creating a Worker", async () => {
    const controller = createTestController();
    controller.abort();
    const parsePromise = esxtopParser.parse(new File(["csv"], "sample.csv", { type: "text/csv" }), {
      sessionId: "parser-worker-test",
      signal: controller.signal,
    });

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      data: { code: "aborted", fileName: "sample.csv" },
    });
    expect(ParserWorkerMock.instances).toHaveLength(0);
  });

  test("adopts a transferred column store without copying its data buffer", async () => {
    const controller = createTestController();
    const removeAbortListener = vi.spyOn(controller.signal, "removeEventListener");
    const onProgress = vi.fn();
    const { parsePromise, request, worker } = startParse(controller, onProgress);
    const done = requireDoneResponse(request);

    worker.emitMessage(createResponse("progress", request));
    worker.emitMessage(done);
    const result = await parsePromise;
    controller.abort();

    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(result.fields).toEqual(["time", "metric"]);
    expect(result.storage.type).toBe("column-store");
    if (result.storage.type !== "column-store") throw new Error("Expected column-store storage");
    expect(result.storage.metricStore).toMatchObject({
      rowCount: 1,
      numericColumnCount: 1,
      estimatedBytes: 14,
    });
    expect(result.storage.metricStore.getColumn(0)).toBe(done.result.store.timestamps);
    const numericColumn = result.storage.metricStore.getColumn(1);
    if (!(numericColumn instanceof Float64Array)) throw new Error("Expected a numeric column");
    expect(numericColumn.buffer).toBe(done.result.store.numericBuffer);
    expect(Array.from(numericColumn)).toEqual([1]);
    expect(result.storage.transferredNumericBytes).toBe(Float64Array.BYTES_PER_ELEMENT);
    expect(worker.postedMessages).toEqual([request]);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(removeAbortListener).toHaveBeenCalledTimes(2);
    expect(worker.onmessage).toBeNull();
    expect(worker.onerror).toBeNull();
    expect(worker.onmessageerror).toBeNull();
    expect(perfCollector.snapshot().diagnostics.transferBytes).toBe(Float64Array.BYTES_PER_ELEMENT);
  });

  test("decodes a flat schema transfer and preserves the tree shape", async () => {
    const { parsePromise, request, worker } = startParse();
    const done = requireDoneResponse(request);
    const flatSchema = createFlatMetricSchema();
    worker.emitMessage({
      ...done,
      result: { ...done.result, schema: flatSchema },
    });

    const result = await parsePromise;
    expect(result.fields).toEqual(["Timestamp", "Metric"]);
    expect(result.fieldTree).toEqual({
      id: "root",
      path: "",
      field_index: -1,
      children: [{ id: "Metric", path: "Metric", field_index: 1, children: [] }],
    });
  });

  test.each([
    ["transfer layout", { transferLayout: "unknown-layout" }, "malformed flat schema"],
    ["string table", { stringBytes: new Uint8Array([0]).buffer }, "malformed flat schema"],
    ["truncated name", { fieldParts: new ArrayBuffer(4) }, "malformed flat schema"],
    ["missing names", { fieldParts: new ArrayBuffer(0) }, "invalid field count"],
    [
      "invalid name",
      { fieldParts: new Uint32Array([2, 3, 2, 7]).buffer },
      "invalid field name index",
    ],
    ["field count", { fieldCount: 3 }, "invalid field count"],
    ["node lengths", { nodeIdStringIndexes: new Uint32Array([0]).buffer }, "malformed flat schema"],
    ["node id", { nodeIdStringIndexes: new Uint32Array([0, 7]).buffer }, "invalid node metadata"],
    ["root", { nodeIdStringIndexes: new Uint32Array([1, 0]).buffer }, "valid root"],
    [
      "parent index",
      { nodeParentIndexes: new Int32Array([-1, 2]).buffer },
      "invalid node metadata",
    ],
    ["field index", { nodeFieldIndexes: new Int32Array([-1, 2]).buffer }, "invalid node metadata"],
  ] as const)("rejects a flat schema with invalid %s", async (_label, schemaPatch, message) => {
    const { parsePromise, request, worker } = startParse();
    const done = requireDoneResponse(request);
    worker.emitMessage({
      ...done,
      result: {
        ...done.result,
        schema: { ...createFlatMetricSchema(), ...schemaPatch },
      },
    });

    await expect(parsePromise).rejects.toThrow(message);
  });

  test("reuses a validated schema only after offering its digest in the same session", async () => {
    const controller = createTestController();
    const first = startParse(controller);
    expect(first.request.knownSchemas).toEqual([]);
    const firstDone = emitSuccessfulResult(first.worker, first.request);
    const firstResult = await first.parsePromise;

    const second = startParse(controller);
    expect(second.request.knownSchemas).toEqual([
      {
        layout: METRIC_SCHEMA_LAYOUT,
        headerSha256: HEADER_SHA256,
        fieldCount: 2,
      },
    ]);
    const secondDone = requireDoneResponse(second.request);
    second.worker.emitMessage({
      ...secondDone,
      result: {
        ...secondDone.result,
        schema: {
          type: "reference",
          layout: METRIC_SCHEMA_LAYOUT,
          headerSha256: HEADER_SHA256,
          fieldCount: 2,
        },
      },
    });
    const secondResult = await second.parsePromise;

    expect(firstDone.result.schema.type).toBe("full");
    expect(secondResult.fields).toBe(firstResult.fields);
    expect(secondResult.fieldTree).toBe(firstResult.fieldTree);
    expect(secondResult.storage).not.toBe(firstResult.storage);
  });

  test("does not offer released or cross-session schemas to a Worker", async () => {
    const controller = createTestController();
    const first = startParse(controller);
    emitSuccessfulResult(first.worker, first.request);
    await first.parsePromise;

    await esxtopParser.releaseSession?.({
      sessionId: "parser-worker-test",
      signal: controller.signal,
    });
    const afterRelease = startParse(controller);
    expect(afterRelease.request.knownSchemas).toEqual([]);
    emitSuccessfulResult(afterRelease.worker, afterRelease.request);
    await afterRelease.parsePromise;

    const otherController = createTestController();
    const otherParsePromise = esxtopParser.parse(
      new File(["csv"], "other.csv", { type: "text/csv" }),
      {
        sessionId: "other-parser-session",
        signal: otherController.signal,
      },
    );
    const otherWorker = requireLatestWorker();
    const otherRequest = requireRequest(otherWorker);
    expect(otherRequest.knownSchemas).toEqual([]);
    emitSuccessfulResult(otherWorker, otherRequest);
    await otherParsePromise;
  });

  test("detaches a cached session before reusing its AbortSignal for another ID", async () => {
    const controller = createTestController();
    const removeAbortListener = vi.spyOn(controller.signal, "removeEventListener");
    const first = startParse(controller);
    emitSuccessfulResult(first.worker, first.request);
    await first.parsePromise;

    const secondParsePromise = esxtopParser.parse(
      new File(["csv"], "second-session.csv", { type: "text/csv" }),
      {
        sessionId: "second-parser-session",
        signal: controller.signal,
      },
    );
    const secondWorker = requireLatestWorker();
    const secondRequest = requireRequest(secondWorker);
    expect(secondRequest.knownSchemas).toEqual([]);
    expect(removeAbortListener).toHaveBeenCalledTimes(2);
    emitSuccessfulResult(secondWorker, secondRequest);
    await secondParsePromise;
  });

  test("drops all cached schemas when the owning signal is aborted", async () => {
    const controller = createTestController();
    const first = startParse(controller);
    emitSuccessfulResult(first.worker, first.request);
    await first.parsePromise;

    const active = startParse(controller);
    expect(active.request.knownSchemas).toHaveLength(1);
    controller.abort();
    await expect(active.parsePromise).rejects.toMatchObject({
      data: { code: "aborted", fileName: "sample.csv" },
    });

    const replacementController = createTestController();
    const replacement = startParse(replacementController);
    expect(replacement.request.knownSchemas).toEqual([]);
    emitSuccessfulResult(replacement.worker, replacement.request);
    await replacement.parsePromise;
  });

  test("rejects a schema reference that was not offered to that request", async () => {
    const { parsePromise, request, worker } = startParse();
    const done = requireDoneResponse(request);
    worker.emitMessage({
      ...done,
      result: {
        ...done.result,
        schema: {
          type: "reference",
          layout: METRIC_SCHEMA_LAYOUT,
          headerSha256: HEADER_SHA256,
          fieldCount: 2,
        },
      },
    });

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      message: "Parser worker returned an unavailable schema reference",
    });
  });

  test("rejects conflicting full schemas for the same header digest", async () => {
    const controller = createTestController();
    const first = startParse(controller);
    emitSuccessfulResult(first.worker, first.request);
    await first.parsePromise;

    const second = startParse(controller);
    const done = requireDoneResponse(second.request);
    second.worker.emitMessage({
      ...done,
      result: {
        ...done.result,
        schema: {
          type: "full",
          layout: METRIC_SCHEMA_LAYOUT,
          headerSha256: HEADER_SHA256,
          fields: ["time", "different"],
          fieldTree: { id: "different", field_index: 0, children: [], path: "different" },
        },
      },
    });

    await expect(second.parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      message: "Parser worker returned conflicting schemas for one header digest",
    });
  });

  test("builds zero-copy views over one column-major slab without tying width to fields", async () => {
    const { parsePromise, request, worker } = startParse();
    const done = requireDoneResponse(request);
    const numericSlab = new Float64Array([1, 2, 10, 20, -0, Number.POSITIVE_INFINITY]);
    worker.emitMessage({
      ...done,
      result: {
        ...done.result,
        schema: { ...done.result.schema, fields: ["time", "metric"] },
        store: {
          layout: METRIC_COLUMN_STORE_LAYOUT,
          rowCount: 2,
          columnCount: 4,
          timestamps: ["t1", "t2"],
          numericBuffer: numericSlab.buffer,
        },
        transferredNumericBytes: numericSlab.byteLength,
      },
    });

    const result = await parsePromise;
    if (result.storage.type !== "column-store") throw new Error("Expected column-store storage");
    const { metricStore } = result.storage;
    const columns = Array.from({ length: metricStore.columnCount }, (_, columnIndex) =>
      metricStore.getColumn(columnIndex),
    );

    expect(result.fields).toHaveLength(2);
    expect(columns).toHaveLength(4);
    expect(columns[0]).toEqual(["t1", "t2"]);
    const firstNumericColumn = columns[1];
    const secondNumericColumn = columns[2];
    const thirdNumericColumn = columns[3];
    if (
      !(firstNumericColumn instanceof Float64Array) ||
      !(secondNumericColumn instanceof Float64Array) ||
      !(thirdNumericColumn instanceof Float64Array)
    ) {
      throw new Error("Expected numeric columns");
    }
    expect(Array.from(firstNumericColumn)).toEqual([1, 2]);
    expect(Array.from(secondNumericColumn)).toEqual([10, 20]);
    expect(Array.from(thirdNumericColumn)).toEqual([-0, Number.POSITIVE_INFINITY]);
    expect(firstNumericColumn.byteOffset).toBe(0);
    expect(secondNumericColumn.byteOffset).toBe(16);
    expect(thirdNumericColumn.byteOffset).toBe(32);
    expect(firstNumericColumn.buffer).toBe(numericSlab.buffer);
    expect(secondNumericColumn.buffer).toBe(numericSlab.buffer);
    expect(thirdNumericColumn.buffer).toBe(numericSlab.buffer);
    expect(result.storage.metricStore.estimatedBytes).toBe(56);
  });

  test("resolves a header-only transfer as the existing zero-column shape", async () => {
    const { parsePromise, request, worker } = startParse();
    const done = requireDoneResponse(request);
    worker.emitMessage({
      ...done,
      result: {
        ...done.result,
        store: {
          layout: METRIC_COLUMN_STORE_LAYOUT,
          rowCount: 0,
          columnCount: 0,
          timestamps: [],
          numericBuffer: new ArrayBuffer(0),
        },
        transferredNumericBytes: 0,
      },
    });

    const result = await parsePromise;
    expect(result.storage).toMatchObject({
      type: "column-store",
      transferredNumericBytes: 0,
      metricStore: {
        rowCount: 0,
        columnCount: 0,
        numericColumnCount: 0,
        estimatedBytes: 0,
      },
    });
  });

  test("receives packed columns and counts the transferred index in the session total", async () => {
    const { parsePromise, request, worker } = startParse();
    const done = requireDoneResponse(request);
    const numericBuffer = new Float64Array([7, -0]).buffer;
    const columnSlots = new Uint32Array([0, 1, 0]).buffer;
    worker.emitMessage({
      ...done,
      result: {
        ...done.result,
        store: {
          layout: PACKED_COLUMN_STORE_LAYOUT,
          columnCount: 4,
          rowCount: 2,
          timestamps: ["a", "b"],
          numericBuffer,
          columnSlots,
        },
        transferredNumericBytes: 28,
      },
    });
    const { storage } = await parsePromise;
    if (storage.type !== "column-store") throw new Error("Expected column store");
    expect(storage.transferredNumericBytes).toBe(28);
    expect(perfCollector.snapshot().diagnostics.transferBytes).toBe(28);
    expect(storage.metricStore.getColumn(1)).toEqual(new Float64Array(2));
    const column = storage.metricStore.getColumn(2) as Float64Array;
    expect(column.buffer).toBe(numericBuffer);
    expect(Array.from(column)).toEqual([7, -0]);
  });

  test("accepts a timestamp-only transfer with an empty numeric buffer", async () => {
    const { parsePromise, request, worker } = startParse();
    const done = requireDoneResponse(request);
    worker.emitMessage({
      ...done,
      result: {
        ...done.result,
        schema: { ...done.result.schema, fields: ["time"] },
        store: {
          layout: METRIC_COLUMN_STORE_LAYOUT,
          rowCount: 2,
          columnCount: 1,
          timestamps: ["t1", "t2"],
          numericBuffer: new ArrayBuffer(0),
        },
        transferredNumericBytes: 0,
      },
    });

    const result = await parsePromise;
    expect(result.storage).toMatchObject({
      type: "column-store",
      metricStore: {
        rowCount: 2,
        columnCount: 1,
        numericColumnCount: 0,
        estimatedBytes: 8,
      },
    });
    if (result.storage.type !== "column-store") throw new Error("Expected column-store storage");
    expect(result.storage.metricStore.getColumn(0)).toEqual(["t1", "t2"]);
  });

  test.each([
    ["layout", { layout: "unknown-layout" }],
    ["row count", { rowCount: -1 }],
    ["column count", { columnCount: 0 }],
    ["timestamp count", { timestamps: [] }],
    ["numeric buffer type", { numericBuffer: new Uint8Array(8) }],
    ["numeric buffer length", { numericBuffer: new ArrayBuffer(16) }],
    ["missing packed index", { layout: PACKED_COLUMN_STORE_LAYOUT }],
    ["unexpected dense index", { columnSlots: new ArrayBuffer(0) }],
    ["uncounted index", { layout: PACKED_COLUMN_STORE_LAYOUT, columnSlots: new ArrayBuffer(4) }],
  ] as const)("rejects a done result with malformed store %s", async (_label, storePatch) => {
    const { parsePromise, request, worker } = startParse();
    const done = requireDoneResponse(request);
    worker.emitMessage({
      ...done,
      result: {
        ...done.result,
        store: { ...done.result.store, ...storePatch },
      },
    });

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      message: "Parser worker returned a malformed result",
    });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["transfer bytes", { transferredNumericBytes: 16 }],
    ["post timestamp", { workerPostStartedAtEpochMs: Number.NaN }],
  ] as const)("rejects a done result with malformed %s", async (_label, resultPatch) => {
    const { parsePromise, request, worker } = startParse();
    const done = requireDoneResponse(request);
    worker.emitMessage({ ...done, result: { ...done.result, ...resultPatch } });

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      message: "Parser worker returned a malformed result",
    });
  });

  test.each([
    [
      "full with reference fields",
      {
        type: "full",
        layout: METRIC_SCHEMA_LAYOUT,
        headerSha256: HEADER_SHA256,
        fields: ["time", "metric"],
        fieldTree: { id: "root", field_index: 0, children: [], path: "root" },
        fieldCount: 2,
      },
      "Parser worker returned a malformed schema",
    ],
    [
      "reference with full fields",
      {
        type: "reference",
        layout: METRIC_SCHEMA_LAYOUT,
        headerSha256: HEADER_SHA256,
        fieldCount: 2,
        fields: ["time", "metric"],
        fieldTree: { id: "root", field_index: 0, children: [], path: "root" },
      },
      "Parser worker returned a malformed schema reference",
    ],
  ] as const)("rejects a mixed schema variant: %s", async (_label, schema, expectedMessage) => {
    const { parsePromise, request, worker } = startParse();
    const done = requireDoneResponse(request);
    worker.emitMessage({ ...done, result: { ...done.result, schema } });

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      message: expectedMessage,
    });
  });

  test.each([
    ["layout", { layout: "unknown-schema-layout" }],
    ["digest", { headerSha256: "not-a-sha256" }],
    ["fields", { fields: ["time", 1] }],
  ] as const)("rejects a done result with malformed schema %s", async (_label, schemaPatch) => {
    const { parsePromise, request, worker } = startParse();
    const done = requireDoneResponse(request);
    worker.emitMessage({
      ...done,
      result: {
        ...done.result,
        schema: { ...done.result.schema, ...schemaPatch },
      },
    });

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      message: "Parser worker returned a malformed schema",
    });
  });

  test.each([
    ["an object without required properties", {}],
    ["an array", []],
    ["a non-string id", { id: 1, path: "root", field_index: 0, children: [] }],
    ["a non-string path", { id: "root", path: 1, field_index: 0, children: [] }],
    ["a non-integer field index", { id: "root", path: "root", field_index: 0.5, children: [] }],
    ["non-array children", { id: "root", path: "root", field_index: 0, children: {} }],
    ["a malformed child", { id: "root", path: "root", field_index: 0, children: [{}] }],
  ] as const)("rejects a done result whose field tree is %s", async (_label, fieldTree) => {
    const { parsePromise, request, worker } = startParse();
    const done = requireDoneResponse(request);
    worker.emitMessage({
      ...done,
      result: {
        ...done.result,
        schema: { ...done.result.schema, fieldTree },
      },
    });

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      message: "Parser worker returned a malformed schema",
      data: { code: "worker-failed", fileName: "sample.csv" },
    });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  test("accumulates transferred bytes across queued files in one session", async () => {
    const first = startParse();
    emitSuccessfulResult(first.worker, first.request);
    await first.parsePromise;

    const second = startParse();
    emitSuccessfulResult(second.worker, second.request);
    await second.parsePromise;

    expect(perfCollector.snapshot().diagnostics.transferBytes).toBe(
      2 * Float64Array.BYTES_PER_ELEMENT,
    );
  });

  test("forwards validated Worker measurements to the caller", async () => {
    const onMeasure = vi.fn<(sample: PerfDurationSample) => void>();
    const parsePromise = esxtopParser.parse(new File(["csv"], "sample.csv", { type: "text/csv" }), {
      sessionId: "parser-worker-test",
      signal: createTestController().signal,
      onMeasure,
    });
    const worker = requireLatestWorker();
    const request = requireRequest(worker);

    worker.emitMessage(createResponse("measure", request));
    emitSuccessfulResult(worker, request);
    await parsePromise;

    expect(onMeasure).toHaveBeenCalledWith({
      phase: "worker.parseRows",
      startedAtMs: 0,
      durationMs: 1,
      sessionId: "parser-worker-test",
      fileName: "sample.csv",
      fileSizeBytes: 3,
    });
  });

  test.each(["progress", "measure", "done", "error"] as const)(
    "rejects a %s response with a mismatched request ID",
    async (responseType) => {
      const { parsePromise, request, worker } = startParse();
      worker.emitMessage({ ...createResponse(responseType, request), requestId: "parse-other" });

      await expect(parsePromise).rejects.toMatchObject({
        name: "ParseWorkerError",
        message: "Parser worker returned a response for a different request",
      });
      expect(worker.terminate).toHaveBeenCalledTimes(1);
    },
  );

  test.each(["progress", "measure", "done", "error"] as const)(
    "rejects a %s response with a mismatched session ID",
    async (responseType) => {
      const { parsePromise, request, worker } = startParse();
      worker.emitMessage({ ...createResponse(responseType, request), sessionId: "session-other" });

      await expect(parsePromise).rejects.toMatchObject({
        name: "ParseWorkerError",
        message: "Parser worker returned a response for a different request",
      });
      expect(worker.terminate).toHaveBeenCalledTimes(1);
    },
  );

  test("rejects a measure whose embedded session ID does not match its envelope", async () => {
    const { parsePromise, request, worker } = startParse();
    const measure = createResponse("measure", request);
    if (measure.type !== "measure") throw new Error("Expected a measure response");
    worker.emitMessage({
      ...measure,
      sample: { ...measure.sample, sessionId: "session-other" },
    });

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      message: "Parser worker returned a measure for a different session",
    });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  test("rejects Worker runtime and message-clone errors", async () => {
    const first = startParse();
    first.worker.onerror?.({ message: "worker exploded" } as ErrorEvent);
    await expect(first.parsePromise).rejects.toMatchObject({ message: "worker exploded" });

    const second = startParse();
    second.worker.onmessageerror?.();
    await expect(second.parsePromise).rejects.toMatchObject({
      message: "Parser worker returned an unreadable response",
    });
  });
});
