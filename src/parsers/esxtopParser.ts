import { FileParser, ParsedMetricData } from "./types";
import { perfCollector, recordPerfDuration } from "../perf/collector";
import {
  assertNever,
  ParseWorkerError,
  type ParseRequestId,
  type ParseWorkerRequest,
  type ParseWorkerResponse,
  type WorkerErrorData,
} from "./workerProtocol";

let parseRequestOrdinal = 0;

const nextParseRequestId = (): ParseRequestId => {
  parseRequestOrdinal += 1;
  return `parse-${parseRequestOrdinal}`;
};

const abortedWorkerError = (fileName: string): WorkerErrorData => ({
  code: "aborted",
  message: `Parsing aborted: ${fileName}`,
  fileName,
});

export const esxtopParser: FileParser = {
  format: "esxtop",

  canParse(file) {
    return file.name.toLowerCase().endsWith(".csv");
  },

  async parse(file, options): Promise<ParsedMetricData> {
    const { onProgress, sessionId, signal } = options;
    if (signal.aborted) {
      throw new ParseWorkerError(abortedWorkerError(file.name));
    }

    const requestId = nextParseRequestId();
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./esxtopParser.worker.ts", import.meta.url), {
        type: "module",
      });
      let workerIsActive = true;
      let settled = false;
      perfCollector.workerStarted(sessionId);

      const terminateWorker = (): void => {
        if (!workerIsActive) return;
        workerIsActive = false;
        worker.terminate();
        perfCollector.workerStopped(sessionId);
      };

      const removeListeners = (): void => {
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        signal.removeEventListener("abort", handleAbort);
      };

      const rejectWithWorkerError = (error: WorkerErrorData): void => {
        if (settled) return;
        settled = true;
        removeListeners();
        terminateWorker();
        if (error.code !== "aborted") {
          perfCollector.recordError(error.message);
        }
        reject(new ParseWorkerError(error));
      };

      const resolveWithWorkerResult = (result: ParsedMetricData): void => {
        if (settled) return;
        settled = true;
        removeListeners();
        terminateWorker();
        resolve(result);
      };

      function handleAbort(): void {
        rejectWithWorkerError(abortedWorkerError(file.name));
      }

      worker.onmessage = (event: MessageEvent<ParseWorkerResponse>): void => {
        if (settled) return;
        try {
          const response = event.data;
          if (response.requestId !== requestId || response.sessionId !== sessionId) {
            rejectWithWorkerError({
              code: "worker-failed",
              message: "Parser worker returned a response for a different request",
              fileName: file.name,
            });
            return;
          }

          switch (response.type) {
            case "progress":
              onProgress?.(response.event);
              return;
            case "measure":
              if (response.sample.sessionId !== sessionId) {
                throw new Error("Parser worker returned a measure for a different session");
              }
              perfCollector.recordDuration({
                ...response.sample,
                sessionId,
                fileName: file.name,
                fileSizeBytes: file.size,
              });
              return;
            case "done": {
              const result = response.result;
              if (
                typeof result !== "object" ||
                result === null ||
                !Array.isArray(result.fields) ||
                !Array.isArray(result.rows) ||
                typeof result.fieldTree !== "object" ||
                result.fieldTree === null ||
                typeof result.workerPostStartedAtEpochMs !== "number"
              ) {
                throw new Error("Parser worker returned a malformed result");
              }
              const receiveStartedAtMs = Math.max(
                0,
                result.workerPostStartedAtEpochMs - performance.timeOrigin,
              );
              perfCollector.checkpoint({
                checkpoint: "worker.parseComplete",
                sessionId,
              });
              recordPerfDuration("main.receiveWorkerResult", receiveStartedAtMs, {
                sessionId,
                fileName: file.name,
                fileSizeBytes: file.size,
                rowCount: result.rows.length,
                fieldCount: result.fields.length,
              });
              perfCollector.checkpoint({
                checkpoint: "main.workerResultReceived",
                sessionId,
              });
              resolveWithWorkerResult({
                fields: result.fields,
                fieldTree: result.fieldTree,
                rows: result.rows,
              });
              return;
            }
            case "error":
              rejectWithWorkerError(response.error);
              return;
            default:
              assertNever(response);
          }
        } catch (error) {
          rejectWithWorkerError({
            code: "worker-failed",
            message:
              error instanceof Error ? error.message : "Parser worker returned an invalid response",
            fileName: file.name,
          });
        }
      };

      worker.onerror = (event: ErrorEvent): void => {
        rejectWithWorkerError({
          code: "worker-failed",
          message: event.message || "Parser worker failed",
          fileName: file.name,
        });
      };

      worker.onmessageerror = (): void => {
        rejectWithWorkerError({
          code: "worker-failed",
          message: "Parser worker returned an unreadable response",
          fileName: file.name,
        });
      };

      signal.addEventListener("abort", handleAbort, { once: true });
      if (signal.aborted) {
        handleAbort();
        return;
      }

      const request: ParseWorkerRequest = { type: "parse", requestId, sessionId, file };
      try {
        worker.postMessage(request);
      } catch (error) {
        rejectWithWorkerError({
          code: "worker-failed",
          message: error instanceof Error ? error.message : "Failed to start parser worker",
          fileName: file.name,
        });
      }
    });
  },
};
