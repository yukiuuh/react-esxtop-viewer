import type {
  DatasetId,
  LoadSessionId,
  PerfCheckpointInput,
  PerfCollectorApi,
  PerfCollectorDiagnostics,
  PerfCollectorSnapshot,
  PerfDatasetCommitSample,
  PerfDurationSample,
  PerfHeapSample,
  PerfLongTaskSample,
  PerfLongTaskScope,
  PerfPhase,
  PerfScopeContext,
  PerfScopeName,
} from "../../perf/types";

type DurationDetails = Omit<
  PerfDurationSample,
  "durationMs" | "phase" | "sessionId" | "startedAtMs"
> & {
  readonly sessionId?: LoadSessionId;
};

const PAGE_SESSION_ID: LoadSessionId = "page";
const PERF_ENABLED = import.meta.env.VITE_ESXTOP_PERF === "1" || import.meta.env.MODE === "test";

interface PerfScopeInterval {
  readonly scope: PerfScopeName;
  readonly sessionId: LoadSessionId;
  readonly datasetId?: DatasetId;
  readonly startedAtMs: number;
  readonly endedAtMs?: number;
}

interface PendingSessionAbort {
  readonly requestedAtMs: number;
}

const datasetIdProperty = (datasetId: DatasetId | undefined): { readonly datasetId?: DatasetId } =>
  datasetId === undefined ? {} : { datasetId };

let activeSessionId: LoadSessionId = PAGE_SESSION_ID;
let durations: PerfDurationSample[] = [];
let heaps: PerfHeapSample[] = [];
let longTasks: PerfLongTaskSample[] = [];
let datasetCommits: PerfDatasetCommitSample[] = [];
let scopes = new Map<PerfScopeName, PerfScopeInterval>();
let completedScopeIntervals: PerfScopeInterval[] = [];
let longTaskWindowStartedAtMs = 0;
let activeWorkerCount = 0;
let maxActiveWorkerCount = 0;
const activeWorkerCountsBySession = new Map<LoadSessionId, number>();
const pendingSessionAborts = new Map<LoadSessionId, PendingSessionAbort>();
let chartListenerCount = 0;
let maxChartListenerCount = 0;
let chartInstanceCount = 0;
let maxChartInstanceCount = 0;
let datasetCount = 0;
let chartResizeCount = 0;
let splitPositionCommitCount = 0;
let transferBytes = 0;
let metricStoreEstimatedBytes = 0;
let errors: string[] = [];
let measurementOrdinal = 0;

const snapshotDiagnostics = (): PerfCollectorDiagnostics => ({
  activeWorkerCount,
  maxActiveWorkerCount,
  chartListenerCount,
  maxChartListenerCount,
  chartInstanceCount,
  maxChartInstanceCount,
  datasetCount,
  chartResizeCount,
  splitPositionCommitCount,
  transferBytes,
  metricStoreEstimatedBytes,
  errors: [...errors],
});

const reset = (sessionId: LoadSessionId): void => {
  activeSessionId = sessionId;
  durations = [];
  heaps = [];
  longTasks = [];
  datasetCommits = [];
  scopes = new Map();
  completedScopeIntervals = [];
  longTaskWindowStartedAtMs = performance.now();
  maxActiveWorkerCount = activeWorkerCount;
  maxChartListenerCount = chartListenerCount;
  maxChartInstanceCount = chartInstanceCount;
  chartResizeCount = 0;
  splitPositionCommitCount = 0;
  transferBytes = 0;
  metricStoreEstimatedBytes = 0;
  errors = [];
  measurementOrdinal = 0;
};

const beginScope = (context: PerfScopeContext): void => {
  const startedAtMs = performance.now();
  const current = scopes.get(context.scope);
  if (current) {
    completedScopeIntervals.push({ ...current, endedAtMs: startedAtMs });
  }
  scopes.set(context.scope, {
    ...context,
    sessionId: context.sessionId ?? activeSessionId,
    startedAtMs,
  });
};

const endScope = (scope: PerfScopeName, sessionId?: LoadSessionId): void => {
  const current = scopes.get(scope);
  if (!current || (sessionId !== undefined && current.sessionId !== sessionId)) return;
  completedScopeIntervals.push({ ...current, endedAtMs: performance.now() });
  scopes.delete(scope);
};

const recordDuration = (sample: PerfDurationSample): void => {
  durations.push(sample);
  measurementOrdinal += 1;
  const prefix = `esxtop:${sample.sessionId}:${sample.phase}:${measurementOrdinal}`;
  const startMark = `${prefix}:start`;
  const endMark = `${prefix}:end`;
  performance.mark(startMark, { startTime: sample.startedAtMs });
  performance.mark(endMark, { startTime: sample.startedAtMs + sample.durationMs });
  performance.measure(prefix, startMark, endMark);
  performance.clearMarks(startMark);
  performance.clearMarks(endMark);
  performance.clearMeasures(prefix);
};

const recordHeap = (sample: PerfHeapSample): void => {
  heaps.push(sample);
};

const recordLongTask = (sample: PerfLongTaskSample): void => {
  longTasks.push(sample);
};

const recordDatasetCommit = (sample: PerfDatasetCommitSample): void => {
  datasetCommits.push({ ...sample, fileNames: [...sample.fileNames] });
};

const checkpoint = (input: PerfCheckpointInput): void => {
  if (input.transferBytes !== undefined) {
    transferBytes = input.transferBytes;
  }
  if (input.metricStoreEstimatedBytes !== undefined) {
    metricStoreEstimatedBytes = input.metricStoreEstimatedBytes;
  }

  const memory = performance.memory;
  recordHeap({
    checkpoint: input.checkpoint,
    capturedAtMs: performance.now(),
    usedJSHeapSize: memory?.usedJSHeapSize ?? 0,
    totalJSHeapSize: memory?.totalJSHeapSize ?? 0,
    jsHeapSizeLimit: memory?.jsHeapSizeLimit ?? 0,
    metricStoreEstimatedBytes,
    transferBytes,
    activeWorkerCount,
    chartListenerCount,
    sessionId: input.sessionId ?? activeSessionId,
    ...datasetIdProperty(input.datasetId),
  });
};

const setDatasetCount = (count: number): void => {
  datasetCount = Math.max(0, count);
};

const workerStarted = (sessionId: LoadSessionId): void => {
  activeWorkerCountsBySession.set(sessionId, (activeWorkerCountsBySession.get(sessionId) ?? 0) + 1);
  activeWorkerCount += 1;
  maxActiveWorkerCount = Math.max(maxActiveWorkerCount, activeWorkerCount);
};

const workerStopped = (sessionId: LoadSessionId): void => {
  const sessionWorkerCount = activeWorkerCountsBySession.get(sessionId) ?? 0;
  if (sessionWorkerCount === 0) return;

  const nextSessionWorkerCount = sessionWorkerCount - 1;
  if (nextSessionWorkerCount === 0) {
    activeWorkerCountsBySession.delete(sessionId);
  } else {
    activeWorkerCountsBySession.set(sessionId, nextSessionWorkerCount);
  }
  activeWorkerCount = Math.max(0, activeWorkerCount - 1);

  const pendingAbort = pendingSessionAborts.get(sessionId);
  if (nextSessionWorkerCount !== 0 || !pendingAbort) return;

  pendingSessionAborts.delete(sessionId);
  const stoppedAtMs = performance.now();
  recordDuration({
    phase: "load.abort",
    startedAtMs: pendingAbort.requestedAtMs,
    durationMs: stoppedAtMs - pendingAbort.requestedAtMs,
    sessionId,
  });
};

const requestSessionAbort = (sessionId: LoadSessionId): void => {
  if ((activeWorkerCountsBySession.get(sessionId) ?? 0) === 0) return;
  if (pendingSessionAborts.has(sessionId)) return;
  pendingSessionAborts.set(sessionId, { requestedAtMs: performance.now() });
};

const chartListenerAdded = (): void => {
  chartListenerCount += 1;
  maxChartListenerCount = Math.max(maxChartListenerCount, chartListenerCount);
};

const chartListenerRemoved = (): void => {
  chartListenerCount = Math.max(0, chartListenerCount - 1);
};

const chartInstanceMounted = (): void => {
  chartInstanceCount += 1;
  maxChartInstanceCount = Math.max(maxChartInstanceCount, chartInstanceCount);
};

const chartInstanceUnmounted = (): void => {
  chartInstanceCount = Math.max(0, chartInstanceCount - 1);
};

const chartResized = (): void => {
  chartResizeCount += 1;
};

const splitPositionCommitted = (): void => {
  splitPositionCommitCount += 1;
};

const recordError = (message: string): void => {
  errors.push(message);
};

const snapshot = (): PerfCollectorSnapshot => ({
  durations: durations.map((sample) => ({ ...sample })),
  heaps: heaps.map((sample) => ({ ...sample })),
  longTasks: longTasks.map((sample) => ({ ...sample })),
  datasetCommits: datasetCommits.map((sample) => ({
    ...sample,
    fileNames: [...sample.fileNames],
  })),
  diagnostics: snapshotDiagnostics(),
});

const enabledPerfCollector: PerfCollectorApi = {
  reset,
  beginScope,
  endScope,
  checkpoint,
  setDatasetCount,
  workerStarted,
  workerStopped,
  requestSessionAbort,
  chartListenerAdded,
  chartListenerRemoved,
  chartInstanceMounted,
  chartInstanceUnmounted,
  chartResized,
  splitPositionCommitted,
  recordError,
  recordDuration,
  recordHeap,
  recordLongTask,
  recordDatasetCommit,
  snapshot,
};

const disabledPerfCollector: PerfCollectorApi = {
  reset(sessionId) {
    activeSessionId = sessionId;
  },
  beginScope() {},
  endScope() {},
  checkpoint() {},
  setDatasetCount() {},
  workerStarted() {},
  workerStopped() {},
  requestSessionAbort() {},
  chartListenerAdded() {},
  chartListenerRemoved() {},
  chartInstanceMounted() {},
  chartInstanceUnmounted() {},
  chartResized() {},
  splitPositionCommitted() {},
  recordError() {},
  recordDuration() {},
  recordHeap() {},
  recordLongTask() {},
  recordDatasetCommit() {},
  snapshot() {
    return {
      durations: [],
      heaps: [],
      longTasks: [],
      datasetCommits: [],
      diagnostics: {
        activeWorkerCount: 0,
        maxActiveWorkerCount: 0,
        chartListenerCount: 0,
        maxChartListenerCount: 0,
        chartInstanceCount: 0,
        maxChartInstanceCount: 0,
        datasetCount: 0,
        chartResizeCount: 0,
        splitPositionCommitCount: 0,
        transferBytes: 0,
        metricStoreEstimatedBytes: 0,
        errors: [],
      },
    };
  },
};

export const perfCollector: PerfCollectorApi = PERF_ENABLED
  ? enabledPerfCollector
  : disabledPerfCollector;

export const recordPerfDuration = (
  phase: PerfPhase,
  startedAtMs: number,
  details: DurationDetails = {},
): void => {
  perfCollector.recordDuration({
    ...details,
    phase,
    startedAtMs,
    durationMs: performance.now() - startedAtMs,
    sessionId: details.sessionId ?? activeSessionId,
  });
};

export const activePerfSessionId = (): LoadSessionId => activeSessionId;

export const activePerfDatasetId = (): DatasetId | undefined =>
  scopes.get("chart")?.datasetId ?? scopes.get("load")?.datasetId;

const intervalOverlapDuration = (
  entryStartedAtMs: number,
  entryEndedAtMs: number,
  interval: PerfScopeInterval,
): number => {
  const intervalEndedAtMs = interval.endedAtMs ?? Number.POSITIVE_INFINITY;
  return Math.max(
    0,
    Math.min(entryEndedAtMs, intervalEndedAtMs) - Math.max(entryStartedAtMs, interval.startedAtMs),
  );
};

const longTaskContext = (
  startedAtMs: number,
  durationMs: number,
): {
  readonly scope: PerfLongTaskScope;
  readonly sessionId: LoadSessionId;
  readonly datasetId?: DatasetId;
} => {
  const endedAtMs = startedAtMs + durationMs;
  const intervals = [...completedScopeIntervals, ...scopes.values()]
    .map((interval) => ({
      interval,
      overlapDurationMs: intervalOverlapDuration(startedAtMs, endedAtMs, interval),
    }))
    .filter(({ overlapDurationMs }) => overlapDurationMs > 0)
    .sort((left, right) => {
      if (left.interval.scope !== right.interval.scope) {
        return left.interval.scope === "chart" ? -1 : 1;
      }
      if (left.overlapDurationMs !== right.overlapDurationMs) {
        return right.overlapDurationMs - left.overlapDurationMs;
      }
      return right.interval.startedAtMs - left.interval.startedAtMs;
    });
  const matched = intervals[0]?.interval;
  if (matched) {
    return {
      scope: matched.scope,
      sessionId: matched.sessionId,
      ...datasetIdProperty(matched.datasetId),
    };
  }

  return { scope: "other", sessionId: activeSessionId };
};

export const recordObservedLongTask = (startedAtMs: number, durationMs: number): void => {
  const endedAtMs = startedAtMs + durationMs;
  if (endedAtMs <= longTaskWindowStartedAtMs) return;

  const context = longTaskContext(startedAtMs, durationMs);
  perfCollector.recordLongTask({
    startedAtMs,
    durationMs,
    scope: context.scope,
    sessionId: context.sessionId,
    ...datasetIdProperty(context.datasetId),
  });
};

if (PERF_ENABLED && typeof PerformanceObserver !== "undefined") {
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        recordObservedLongTask(entry.startTime, entry.duration);
      }
    });
    observer.observe({ type: "longtask", buffered: true });
  } catch (error) {
    if (error instanceof Error) {
      perfCollector.recordError(`Long-task observer unavailable: ${error.message}`);
    }
  }
}

if (PERF_ENABLED && typeof window !== "undefined") {
  window.__ESXTOP_PERF__ = perfCollector;
  perfCollector.checkpoint({ checkpoint: "page.ready", sessionId: PAGE_SESSION_ID });
}
