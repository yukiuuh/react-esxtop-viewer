import { FileParser, ParsedMetricData } from "./types";
import { activePerfSessionId, perfCollector, recordPerfDuration } from "../perf/collector";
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

export const esxtopParser: FileParser = {
  format: "esxtop",

  canParse(file) {
    return file.name.toLowerCase().endsWith(".csv");
  },

  async parse(file, onProgress): Promise<ParsedMetricData> {
    const sessionId = activePerfSessionId();
    const requestId = nextParseRequestId();
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./esxtopParser.worker.ts", import.meta.url), {
        type: "module",
      });
      let workerIsActive = true;
      perfCollector.workerStarted(sessionId);

      const terminateWorker = () => {
        if (!workerIsActive) return;
        workerIsActive = false;
        worker.terminate();
        perfCollector.workerStopped(sessionId);
      };

      const rejectWithWorkerError = (error: WorkerErrorData): void => {
        terminateWorker();
        perfCollector.recordError(error.message);
        reject(new ParseWorkerError(error));
      };

      worker.onmessage = (event: MessageEvent<ParseWorkerResponse>): void => {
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
              terminateWorker();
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
              resolve({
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
