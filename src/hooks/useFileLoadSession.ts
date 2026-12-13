import { Dispatch, useCallback, useEffect, useRef } from "react";
import type { AppAction } from "../appState";
import { logMemorySnapshotToConsole, logPerfSessionToConsole } from "../devPerf";
import { nextLoadSessionId } from "../models/loadSession";
import type { LoadSessionId } from "../models/loadSession";
import { activePerfSessionId, perfCollector, recordPerfDuration } from "../perf/collector";
import type { CsvImportOptions } from "../parsers/importOptions";
import { formatLoadProgress } from "../services/loadProgress";
import { FileLoadError, isFileLoadAbortError, loadFiles } from "../services/fileLoadService";

interface ActiveLoadSession {
  readonly id: LoadSessionId;
  readonly controller: AbortController;
}

const abortSession = (session: ActiveLoadSession): void => {
  perfCollector.requestSessionAbort(session.id);
  session.controller.abort();
};

export const useFileLoadSession = (
  dispatch: Dispatch<AppAction>,
  resetMetricViewPerf: () => void,
) => {
  const activeSessionRef = useRef<ActiveLoadSession | null>(null);

  useEffect(
    () => () => {
      const session = activeSessionRef.current;
      if (!session) return;

      activeSessionRef.current = null;
      abortSession(session);
      perfCollector.endScope("load", session.id);
    },
    [],
  );

  return useCallback(
    async (files: File[], settings: CsvImportOptions) => {
      if (files.length === 0) {
        const clearStartedAtMs = performance.now();
        const session = activeSessionRef.current;
        const sessionId = session?.id ?? activePerfSessionId();
        activeSessionRef.current = null;
        if (session) abortSession(session);
        resetMetricViewPerf();
        dispatch({ type: "clear-files" });
        recordPerfDuration("dataset.clear", clearStartedAtMs, { sessionId });
        perfCollector.setDatasetCount(0);
        perfCollector.checkpoint({
          checkpoint: "dataset.cleared",
          sessionId,
          metricStoreEstimatedBytes: 0,
          transferBytes: 0,
        });
        perfCollector.endScope("load", sessionId);
        perfCollector.endScope("chart");
        logMemorySnapshotToConsole("[dev-perf] after clear files");
        return;
      }

      const previousSession = activeSessionRef.current;
      const sessionId = nextLoadSessionId();
      const controller = new AbortController();
      perfCollector.reset(sessionId);
      activeSessionRef.current = { id: sessionId, controller };
      if (previousSession) abortSession(previousSession);
      perfCollector.beginScope({ scope: "load", sessionId });
      perfCollector.checkpoint({ checkpoint: "file.beforeInput", sessionId });
      logMemorySnapshotToConsole("[dev-perf] before clearing current dataset");
      resetMetricViewPerf();
      dispatch({ type: "start-loading", sessionId });

      const sessionStart = performance.now();
      const startedAt = new Date().toISOString();

      try {
        const result = await loadFiles(files, {
          ...settings,
          sessionId,
          signal: controller.signal,
          onProgress(event) {
            dispatch({
              type: "set-loading-message",
              sessionId,
              loadingMessage: formatLoadProgress(event),
            });
          },
        });
        const ownsSession = activeSessionRef.current?.id === sessionId;
        perfCollector.recordDatasetCommit({
          sessionId,
          fileNames: result.datasets.map((dataset) => dataset.source.fileName),
          committedAtMs: performance.now(),
          isActiveSession: ownsSession,
        });
        dispatch({ type: "load-succeeded", sessionId, datasets: result.datasets });
        if (!ownsSession) return;

        activeSessionRef.current = null;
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
        const loadError = error instanceof Error ? error : new Error("File processing failed");
        const ownedSession = activeSessionRef.current;
        if (ownedSession?.id !== sessionId) return;

        activeSessionRef.current = null;
        abortSession(ownedSession);
        // Superseded sessions returned above. Even a browser-initiated abort
        // of the current session must clear its loading state.
        dispatch({ type: "load-failed", sessionId });
        if (isFileLoadAbortError(loadError)) return;

        console.error("File processing failed:", loadError);
        perfCollector.recordError(loadError.message);
        if (loadError instanceof FileLoadError) {
          logPerfSessionToConsole({
            startedAt,
            totalDurationMs: performance.now() - sessionStart,
            files: [loadError.metric],
          });
        }
      } finally {
        recordPerfDuration("load.session", sessionStart, { sessionId });
        perfCollector.endScope("load", sessionId);
      }
    },
    [dispatch, resetMetricViewPerf],
  );
};
