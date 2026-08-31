import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { perfCollector } from "../perf/collector";
import { esxtopParser } from "./esxtopParser";
import type { ParseWorkerRequest } from "./workerProtocol";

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

const startParse = () => {
  const parsePromise = esxtopParser.parse(new File(["csv"], "sample.csv", { type: "text/csv" }));
  const worker = requireLatestWorker();
  const request = requireRequest(worker);
  return { parsePromise, request, worker };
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

    const parsePromise = esxtopParser.parse(new File(["csv"], "sample.csv", { type: "text/csv" }));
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
});
