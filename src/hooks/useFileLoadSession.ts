import { Dispatch } from "react";
import { FileLoadMetric, logMemorySnapshotToConsole, logPerfSessionToConsole } from "../devPerf";
import { Dataset } from "../models/dataset";
import {
  activePerfSessionId,
  nextPerfSessionId,
  perfCollector,
  recordPerfDuration,
} from "../perf/collector";
import { formatLoadProgress } from "../services/loadProgress";
import { loadFiles } from "../services/fileLoadService";

type FileLoadAction =
  | { type: "set-loading-message"; loadingMessage: string }
  | { type: "start-loading" }
  | { type: "load-succeeded"; datasets: Dataset[] }
  | { type: "load-failed" }
  | { type: "clear-files" };

export const useFileLoadSession = (
  dispatch: Dispatch<FileLoadAction>,
  resetMetricViewPerf: () => void,
) => {
  return async (files: File[]) => {
    if (files.length === 0) {
      const clearStartedAtMs = performance.now();
      resetMetricViewPerf();
      dispatch({ type: "clear-files" });
      recordPerfDuration("dataset.clear", clearStartedAtMs, {
        sessionId: activePerfSessionId(),
      });
      perfCollector.setDatasetCount(0);
      perfCollector.checkpoint({
        checkpoint: "dataset.cleared",
        sessionId: activePerfSessionId(),
        metricStoreEstimatedBytes: 0,
        transferBytes: 0,
      });
      perfCollector.endScope("load", activePerfSessionId());
      perfCollector.endScope("chart");
      logMemorySnapshotToConsole("[dev-perf] after clear files");
      return;
    }

    const previousSessionId = activePerfSessionId();
    const sessionId = nextPerfSessionId();
    perfCollector.reset(sessionId);
    perfCollector.requestSessionAbort(previousSessionId);
    perfCollector.beginScope({ scope: "load", sessionId });
    perfCollector.checkpoint({ checkpoint: "file.beforeInput", sessionId });
    logMemorySnapshotToConsole("[dev-perf] before clearing current dataset");
    resetMetricViewPerf();
    dispatch({ type: "start-loading" });

    const sessionStart = performance.now();
    const startedAt = new Date().toISOString();

    try {
      const result = await loadFiles(files, {
        onProgress(event) {
          dispatch({
            type: "set-loading-message",
            loadingMessage: formatLoadProgress(event),
          });
        },
      });
      perfCollector.recordDatasetCommit({
        sessionId,
        fileNames: result.datasets.map((dataset) => dataset.fileName),
        committedAtMs: performance.now(),
        isActiveSession: activePerfSessionId() === sessionId,
      });
      dispatch({ type: "load-succeeded", datasets: result.datasets });
      perfCollector.setDatasetCount(result.datasets.length);
      perfCollector.checkpoint({
        checkpoint: "dataset.committed",
        sessionId,
        metricStoreEstimatedBytes: result.datasets.reduce(
          (total, dataset) => total + dataset.metricStore.estimatedBytes,
          0,
        ),
      });
      logPerfSessionToConsole({
        startedAt,
        totalDurationMs: performance.now() - sessionStart,
        files: result.metrics,
      });
      logMemorySnapshotToConsole("[dev-perf] after load");
    } catch (error) {
      console.error("File processing failed:", error);
      perfCollector.recordError(error instanceof Error ? error.message : "File processing failed");
      dispatch({ type: "load-failed" });
      const failedMetric = (error as Error & { __perfMetric?: FileLoadMetric }).__perfMetric;
      if (failedMetric) {
        logPerfSessionToConsole({
          startedAt,
          totalDurationMs: performance.now() - sessionStart,
          files: [failedMetric],
        });
      }
    } finally {
      recordPerfDuration("load.session", sessionStart, { sessionId });
      perfCollector.endScope("load", sessionId);
    }
  };
};
