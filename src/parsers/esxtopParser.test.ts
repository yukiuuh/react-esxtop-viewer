import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { perfCollector } from "../perf/collector";
import { esxtopParser } from "./esxtopParser";
import type { ParseWorkerRequest, ParseWorkerResponse } from "./workerProtocol";

class ParserWorkerMock {
  static instances: ParserWorkerMock[] = [];
  static postMessageError: Error | undefined;

  onmessage: ((event: MessageEvent<object>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  request: ParseWorkerRequest | undefined;
  readonly terminate = vi.fn();

  constructor() {
    ParserWorkerMock.instances.push(this);
  }

  postMessage(request: ParseWorkerRequest): void {
    this.request = request;
    if (ParserWorkerMock.postMessageError) {
      throw ParserWorkerMock.postMessageError;
    }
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
          fields: ["time", "metric"],
          fieldTree: { id: "root", field_index: 0, children: [], path: "root" },
          rows: [["now", "1"]],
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

const startParse = (
  controller = new AbortController(),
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
    ParserWorkerMock.instances = [];
    ParserWorkerMock.postMessageError = undefined;
    vi.stubGlobal("Worker", ParserWorkerMock);
    perfCollector.reset("parser-worker-test");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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
    const workerStopped = vi.spyOn(perfCollector, "workerStopped");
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
    expect(workerStopped).toHaveBeenCalledTimes(1);
    expect(perfCollector.snapshot().diagnostics.activeWorkerCount).toBe(0);
  });

  test("rejects and releases the worker when posting the request throws", async () => {
    const workerStopped = vi.spyOn(perfCollector, "workerStopped");
    ParserWorkerMock.postMessageError = new Error("structured clone failed");

    const parsePromise = esxtopParser.parse(new File(["csv"], "sample.csv", { type: "text/csv" }), {
      sessionId: "parser-worker-test",
      signal: new AbortController().signal,
    });
    const worker = requireLatestWorker();

    await expect(parsePromise).rejects.toMatchObject({
      name: "ParseWorkerError",
      message: "structured clone failed",
      data: { code: "worker-failed", fileName: "sample.csv" },
    });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(workerStopped).toHaveBeenCalledTimes(1);
    expect(perfCollector.snapshot().diagnostics.activeWorkerCount).toBe(0);
  });

  test("aborts the active Worker, removes listeners, and settles only once", async () => {
    const controller = new AbortController();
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
    expect(perfCollector.snapshot().diagnostics.activeWorkerCount).toBe(0);
  });

  test("rejects a pre-aborted request without creating a Worker", async () => {
    const controller = new AbortController();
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
    expect(perfCollector.snapshot().diagnostics.activeWorkerCount).toBe(0);
  });

  test("resolves once and removes Worker and AbortSignal listeners", async () => {
    const controller = new AbortController();
    const removeAbortListener = vi.spyOn(controller.signal, "removeEventListener");
    const onProgress = vi.fn();
    const { parsePromise, request, worker } = startParse(controller, onProgress);

    worker.emitMessage(createResponse("progress", request));
    worker.emitMessage(createResponse("done", request));
    const result = await parsePromise;
    controller.abort();

    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(result.fields).toEqual(["time", "metric"]);
    expect(result.rows).toEqual([["now", "1"]]);
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(removeAbortListener).toHaveBeenCalledTimes(1);
    expect(worker.onmessage).toBeNull();
    expect(worker.onerror).toBeNull();
    expect(worker.onmessageerror).toBeNull();
    expect(perfCollector.snapshot().diagnostics.activeWorkerCount).toBe(0);
  });

  test.each(["progress", "measure", "done", "error"] as const)(
    "rejects a %s response with a mismatched request ID",
    async (responseType) => {
      const { parsePromise, request, worker } = startParse();

      worker.emitMessage({
        ...createResponse(responseType, request),
        requestId: "parse-other",
      });

      await expect(parsePromise).rejects.toMatchObject({
        name: "ParseWorkerError",
        message: "Parser worker returned a response for a different request",
        data: { code: "worker-failed", fileName: "sample.csv" },
      });
      expect(worker.terminate).toHaveBeenCalledTimes(1);
    },
  );

  test.each(["progress", "measure", "done", "error"] as const)(
    "rejects a %s response with a mismatched session ID",
    async (responseType) => {
      const { parsePromise, request, worker } = startParse();

      worker.emitMessage({
        ...createResponse(responseType, request),
        sessionId: "session-other",
      });

      await expect(parsePromise).rejects.toMatchObject({
        name: "ParseWorkerError",
        message: "Parser worker returned a response for a different request",
        data: { code: "worker-failed", fileName: "sample.csv" },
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
      data: { code: "worker-failed", fileName: "sample.csv" },
    });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });
});
