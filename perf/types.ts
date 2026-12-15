import type { CompressionMode } from "../src/parsers/compression";
import type { DatasetId } from "../src/models/dataset";
import type { LoadSessionId } from "../src/models/loadSession";
export type { DatasetId } from "../src/models/dataset";
export type { LoadSessionId } from "../src/models/loadSession";

export const PERF_REPORT_SCHEMA_VERSION = 2 as const;
export const PERF_COMPARISON_SCHEMA_VERSION = 1 as const;

export type PerfPhase =
  | "load.session"
  | "load.resolveParser"
  | "worker.readHeader"
  | "worker.buildTree"
  | "worker.parseRows"
  | "worker.buildColumns"
  | "worker.prepareSchemaTransfer"
  | "worker.prepareTransfer"
  | "main.receiveWorkerResult"
  | "main.columnConversion"
  | "main.commitDataset"
  | "tree.filter"
  | "tree.flatten"
  | "chart.buildSeries"
  | "chart.afterPlot"
  | "load.abort"
  | "dataset.clear";

export interface PerfDurationSample {
  readonly phase: PerfPhase;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly sessionId: LoadSessionId;
  readonly datasetId?: DatasetId;
  readonly fileName?: string;
  readonly fileSizeBytes?: number;
  readonly rowCount?: number;
  readonly fieldCount?: number;
  readonly seriesCount?: number;
  readonly pointCount?: number;
  readonly transferBytes?: number;
  readonly csv?: {
    readonly parser: "js" | "bytes" | "wasm";
    readonly parallelism?: number;
    readonly readMs?: number;
    readonly newlineMs?: number;
    readonly numericMs?: number;
    readonly inputMs: number;
    readonly inputBytes: number;
    readonly outputMs?: number;
    // Older comparison builds measured the transpose separately.
    readonly transposeMs?: number;
    readonly outputWriteBytes?: number;
    readonly columnIndexBytes?: number;
    readonly compression?: Exclude<CompressionMode, "auto">;
    readonly wasmBytes: number;
    readonly wasmPackedBlocks?: number;
    readonly scratchBytes: number;
  };
}

export interface WorkerPerfSample extends PerfDurationSample {
  readonly phase:
    | "worker.readHeader"
    | "worker.buildTree"
    | "worker.parseRows"
    | "worker.buildColumns"
    | "worker.prepareSchemaTransfer"
    | "worker.prepareTransfer";
}

export type PerfHeapCheckpoint =
  | "page.ready"
  | "file.beforeInput"
  | "worker.parseComplete"
  | "main.workerResultReceived"
  | "dataset.committed"
  | "chart.afterPlot"
  | "dataset.cleared"
  | "gc.complete";

export interface PerfHeapSample {
  readonly checkpoint: PerfHeapCheckpoint;
  readonly capturedAtMs: number;
  readonly usedJSHeapSize: number;
  readonly totalJSHeapSize: number;
  readonly jsHeapSizeLimit: number;
  readonly metricStoreEstimatedBytes: number;
  readonly transferBytes: number;
  readonly activeWorkerCount: number;
  readonly chartListenerCount: number;
  readonly sessionId?: LoadSessionId;
  readonly datasetId?: DatasetId;
}

export type PerfLongTaskScope = "load" | "chart" | "other";

export interface PerfLongTaskSample {
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly scope: PerfLongTaskScope;
  readonly sessionId: LoadSessionId;
  readonly datasetId?: DatasetId;
}

export interface PerfDatasetCommitSample {
  readonly sessionId: LoadSessionId;
  readonly fileNames: readonly string[];
  readonly committedAtMs: number;
  readonly isActiveSession: boolean;
}

export interface PerfCollectorSnapshot {
  readonly durations: readonly PerfDurationSample[];
  readonly heaps: readonly PerfHeapSample[];
  readonly longTasks: readonly PerfLongTaskSample[];
  readonly datasetCommits: readonly PerfDatasetCommitSample[];
  readonly diagnostics: PerfCollectorDiagnostics;
}

export type PerfScopeName = "load" | "chart";

export interface PerfScopeContext {
  readonly scope: PerfScopeName;
  readonly sessionId?: LoadSessionId;
  readonly datasetId?: DatasetId;
}

export interface PerfCheckpointInput {
  readonly checkpoint: PerfHeapCheckpoint;
  readonly sessionId?: LoadSessionId;
  readonly datasetId?: DatasetId;
  readonly transferBytes?: number;
  readonly metricStoreEstimatedBytes?: number;
}

export interface PerfCollectorDiagnostics {
  readonly activeWorkerCount: number;
  readonly maxActiveWorkerCount: number;
  readonly chartListenerCount: number;
  readonly maxChartListenerCount: number;
  readonly chartInstanceCount: number;
  readonly maxChartInstanceCount: number;
  readonly datasetCount: number;
  readonly chartResizeCount: number;
  readonly splitPositionCommitCount: number;
  readonly transferBytes: number;
  readonly metricStoreEstimatedBytes: number;
  readonly errors: readonly string[];
}

export interface PerfCollectorApi {
  reset(sessionId: LoadSessionId): void;
  beginScope(context: PerfScopeContext): void;
  endScope(scope: PerfScopeName, sessionId?: LoadSessionId): void;
  checkpoint(input: PerfCheckpointInput): void;
  setDatasetCount(count: number): void;
  workerStarted(sessionId: LoadSessionId): void;
  workerStopped(sessionId: LoadSessionId): void;
  requestSessionAbort(sessionId: LoadSessionId): void;
  chartListenerAdded(): void;
  chartListenerRemoved(): void;
  chartInstanceMounted(): void;
  chartInstanceUnmounted(): void;
  chartResized(): void;
  splitPositionCommitted(): void;
  recordError(message: string): void;
  recordDuration(sample: PerfDurationSample): void;
  recordHeap(sample: PerfHeapSample): void;
  recordLongTask(sample: PerfLongTaskSample): void;
  recordDatasetCommit(sample: PerfDatasetCommitSample): void;
  snapshot(): PerfCollectorSnapshot;
}

export const PERF_SCENARIO_IDS = ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8"] as const;
export type PerfScenarioId = (typeof PERF_SCENARIO_IDS)[number];

export type PerfMetricKey =
  | `${PerfPhase}.durationMs`
  | "worker.numeric.durationMs"
  | "load.total.durationMs"
  | "load.staleCommit.count"
  | "load.replacementOwnsFinal.count"
  | "heap.peak.bytes"
  | "heap.mainThreadPeak.bytes"
  | "heap.totalPeak.bytes"
  | "heap.retained.bytes"
  | "heap.cycle1Retained.bytes"
  | "heap.cycle3Retained.bytes"
  | "longTask.durationMs"
  | "longTask.count"
  | "longTask.totalDurationMs"
  | "longTask.load.durationMs"
  | "longTask.load.count"
  | "longTask.load.totalDurationMs"
  | "longTask.chart.durationMs"
  | "longTask.chart.count"
  | "longTask.chart.totalDurationMs"
  | "worker.active.count"
  | "worker.remaining.count"
  | "worker.buildTree.count"
  | "worker.transfer.bytes"
  | "worker.numericBuffer.bytes"
  | "metricStore.estimated.bytes"
  | "main.columnConversion.durationMs"
  | "dataset.remaining.count"
  | "chart.listener.count"
  | "chart.listener.remaining.count"
  | "chart.instance.count"
  | "chart.resize.count"
  | "split.positionCommit.count"
  | "chart.series.count"
  | "chart.point.count"
  | "chart.metricSwitch.durationMs"
  | "chart.afterPlotShapeMismatch.count"
  | "tree.virtualList.durationMs"
  | "bundle.size.bytes"
  | "build.durationMs";

export type PerfMetricUnit = "milliseconds" | "bytes" | "count";

export interface PerfStatistics {
  readonly count: number;
  readonly min: number;
  readonly median: number;
  readonly max: number;
  readonly mad: number;
  readonly p95: number;
}

export interface PerfMetricSummary {
  readonly key: PerfMetricKey;
  readonly unit: PerfMetricUnit;
  readonly samples: readonly number[];
  readonly statistics: PerfStatistics;
}

export interface PerfScenarioReport {
  readonly parser?: "js" | "wasm";
  readonly id: PerfScenarioId;
  readonly name: string;
  readonly warmupRuns: number;
  readonly measuredRuns: number;
  readonly metrics: readonly PerfMetricSummary[];
}

export interface PerfFixtureIdentity {
  readonly sha256: string;
  readonly fileSizeBytes: number;
  readonly rowCount: number;
  readonly fieldCount: number;
}

export interface PerfEnvironment {
  readonly profile: string;
  readonly os: string;
  readonly cpu: string;
  readonly logicalCpuCount: number;
  readonly memoryBytes: number;
  readonly sharedMemoryBytes: number;
  readonly nodeVersion: string;
  readonly chromiumVersion: string;
  readonly headless: boolean;
  readonly launchArgs: readonly string[];
}

export type PerfRevisionSource = "explicit" | "repository" | "unresolved";

export interface PerfRunProvenance {
  readonly baseURL: string;
  readonly buildId: string;
  readonly buildArtifactSha256: string;
  readonly revisionSource: PerfRevisionSource;
}

export type PerfBudgetProfile =
  | "standard"
  | "cancellation"
  | "queue"
  | "column"
  | "tree"
  | "plotly"
  | "all";

export type PerfScenarioRunCounts = {
  readonly [Scenario in PerfScenarioId]: number;
};

export interface PerfRunConfiguration {
  // Reports predating compact storage measured the dense fixture buffer.
  readonly columnStorage?: "packed-v1";
  readonly warmupRuns: number;
  readonly scenarioRunCounts: PerfScenarioRunCounts;
  readonly observedWorkerConcurrency: number;
  readonly budgetProfile: PerfBudgetProfile;
}

export type TypeHoleRule =
  | "any-keyword"
  | "unknown-keyword"
  | "as-any"
  | "as-unknown"
  | "double-assertion"
  | "bare-ambient-module"
  | "ts-ignore"
  | "ts-expect-error";

export const TYPE_HOLE_RULES: readonly TypeHoleRule[] = [
  "any-keyword",
  "unknown-keyword",
  "as-any",
  "as-unknown",
  "double-assertion",
  "bare-ambient-module",
  "ts-ignore",
  "ts-expect-error",
];

export interface TypeHoleFinding {
  readonly rule: TypeHoleRule;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly excerpt: string;
}

export interface TypeHoleRuleCount {
  readonly rule: TypeHoleRule;
  readonly count: number;
}

export interface TypeHoleAuditReport {
  readonly generatedAt: string;
  readonly mode: "audit" | "enforce";
  readonly scannedFileCount: number;
  readonly findingCount: number;
  readonly counts: readonly TypeHoleRuleCount[];
  readonly findings: readonly TypeHoleFinding[];
}

export interface PerfRunReport {
  readonly schemaVersion: typeof PERF_REPORT_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly commit: string;
  readonly fixture: PerfFixtureIdentity;
  readonly environment: PerfEnvironment;
  readonly provenance: PerfRunProvenance;
  readonly configuration: PerfRunConfiguration;
  readonly parserComparison?: {
    readonly defaultParser: "wasm" | "ts-only";
    readonly typescript: readonly PerfScenarioReport[];
  };
  readonly scenarios: readonly PerfScenarioReport[];
  readonly typeHoleAudit: TypeHoleAuditReport | null;
}

export type PerfStatisticKey = keyof PerfStatistics;

export interface PerfMetricReference {
  readonly report: "base" | "current";
  readonly scenario: PerfScenarioId;
  readonly metric: PerfMetricKey;
  readonly statistic: PerfStatisticKey;
}

interface PerfBudgetRuleBase {
  readonly id: string;
  readonly description: string;
}

export interface MaxRegressionBudgetRule extends PerfBudgetRuleBase {
  readonly kind: "max-regression-percent";
  readonly baseline: PerfMetricReference;
  readonly current: PerfMetricReference;
  readonly maxPercent: number;
}

export interface MinImprovementBudgetRule extends PerfBudgetRuleBase {
  readonly kind: "min-improvement-percent";
  readonly baseline: PerfMetricReference;
  readonly current: PerfMetricReference;
  readonly minPercent: number;
}

export interface MaxValueBudgetRule extends PerfBudgetRuleBase {
  readonly kind: "max-value";
  readonly actual: PerfMetricReference;
  readonly maxValue: number;
}

export interface ExactValueBudgetRule extends PerfBudgetRuleBase {
  readonly kind: "exact-value";
  readonly actual: PerfMetricReference;
  readonly expectedValue: number;
}

export interface MaxObservedWorkerConcurrencyBudgetRule extends PerfBudgetRuleBase {
  readonly kind: "max-observed-worker-concurrency";
  readonly maxValue: number;
}

export interface MaxPairedRelativeBudgetRule extends PerfBudgetRuleBase {
  readonly kind: "max-paired-relative-percent";
  readonly left: Omit<PerfMetricReference, "statistic">;
  readonly right: Omit<PerfMetricReference, "statistic">;
  readonly maxPercent: number;
}

export interface EqualSamplesBudgetRule extends PerfBudgetRuleBase {
  readonly kind: "equal-samples";
  readonly left: Omit<PerfMetricReference, "statistic">;
  readonly right: Omit<PerfMetricReference, "statistic">;
}

export type PerfBudgetRule =
  | MaxRegressionBudgetRule
  | MinImprovementBudgetRule
  | MaxValueBudgetRule
  | ExactValueBudgetRule
  | MaxObservedWorkerConcurrencyBudgetRule
  | MaxPairedRelativeBudgetRule
  | EqualSamplesBudgetRule;

export type PerfBudgetCheckStatus = "passed" | "failed" | "missing";

export interface PerfBudgetCheckResult {
  readonly ruleId: string;
  readonly description: string;
  readonly status: PerfBudgetCheckStatus;
  readonly baseValue: number | null;
  readonly currentValue: number | null;
  readonly limitValue: number | null;
  readonly message: string;
}

export type PerfCompatibilityField =
  | "schemaVersion"
  | "fixture.sha256"
  | "environment.profile"
  | "environment.os"
  | "environment.cpu"
  | "environment.logicalCpuCount"
  | "environment.memoryBytes"
  | "environment.sharedMemoryBytes"
  | "environment.nodeVersion"
  | "environment.chromiumVersion"
  | "environment.headless"
  | "environment.launchArgs"
  | "provenance.baseURL"
  | "configuration.warmupRuns"
  | "configuration.scenarioRunCounts";

export interface PerfCompatibilityIssue {
  readonly field: PerfCompatibilityField;
  readonly baseValue: string;
  readonly currentValue: string;
}

export interface PerfComparisonReport {
  readonly schemaVersion: typeof PERF_COMPARISON_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly profile: PerfBudgetProfile;
  readonly baseCommit: string;
  readonly currentCommit: string;
  readonly compatible: boolean;
  readonly passed: boolean;
  readonly compatibilityIssues: readonly PerfCompatibilityIssue[];
  readonly checks: readonly PerfBudgetCheckResult[];
}
