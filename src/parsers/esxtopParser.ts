import { Datum } from "plotly.js";
import { LoadProgressEvent } from "../services/loadProgress";
import { FileParser, ParsedMetricData } from "./types";
import { activePerfSessionId, perfCollector, recordPerfDuration } from "../perf/collector";
import type { WorkerPerfSample } from "../../perf/types";

export const esxtopParser: FileParser = {
  format: "esxtop",

  canParse(file) {
    return file.name.toLowerCase().endsWith(".csv");
  },

  async parse(file, onProgress): Promise<ParsedMetricData> {
    const sessionId = activePerfSessionId();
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

      worker.onmessage = (event) => {
        if (event.data.type === "progress") {
          onProgress?.(event.data.data as LoadProgressEvent);
          return;
        }

        if (event.data.type === "measure") {
          const sample = event.data.data as WorkerPerfSample;
          perfCollector.recordDuration({
            ...sample,
            sessionId,
            fileName: file.name,
            fileSizeBytes: file.size,
          });
          return;
        }

        if (event.data.type === "done") {
          const receiveStartedAtMs = Math.max(
            0,
            event.data.data.workerPostStartedAtEpochMs - performance.timeOrigin,
          );
          perfCollector.checkpoint({
            checkpoint: "worker.parseComplete",
            sessionId,
          });
          terminateWorker();
          resolve({
            fields: event.data.data.fields,
            fieldTree: event.data.data.fieldTree,
            rows: event.data.data.rows as Datum[][],
          });
          recordPerfDuration("main.receiveWorkerResult", receiveStartedAtMs, {
            sessionId,
            fileName: file.name,
            fileSizeBytes: file.size,
            rowCount: event.data.data.rows.length,
            fieldCount: event.data.data.fields.length,
          });
          perfCollector.checkpoint({
            checkpoint: "main.workerResultReceived",
            sessionId,
          });
          return;
        }

        if (event.data.type === "error") {
          terminateWorker();
          perfCollector.recordError(String(event.data.data));
          reject(new Error(event.data.data));
        }
      };

      worker.onerror = (event) => {
        terminateWorker();
        perfCollector.recordError(event.message || "Parser worker failed");
        reject(event instanceof ErrorEvent ? event.error : event);
      };

      worker.postMessage({ file });
    });
  },
};
