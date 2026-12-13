import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertMetricSummaryIntegrity,
  calculateObservedWorkerConcurrency,
  readPerfReport,
} from "./report";
import { DEFAULT_SCENARIO_RUN_COUNTS } from "./scenarios";
import referenceEnvironment from "./environment.json";
import referenceFixture from "../tests/fixtures/esxtop_sample.expected.json";
import {
  PERF_SCENARIO_IDS,
  TYPE_HOLE_RULES,
  type PerfEnvironment,
  type PerfMetricKey,
  type PerfRunReport,
  type PerfScenarioId,
  type TypeHoleAuditReport,
} from "./types";

export interface UpdateBaselineOptions {
  readonly currentPath: string;
  readonly baselinePath: string;
  readonly bootstrapInitial?: boolean;
}

const INITIAL_BASELINE_FILE_NAME = "initial.json";
const FORMAL_BASE_URL = "http://127.0.0.1:4173";
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;

export const FORMAL_REQUIRED_METRICS: Readonly<Record<PerfScenarioId, readonly PerfMetricKey[]>> = {
  R1: [
    "load.session.durationMs",
    "load.total.durationMs",
    "worker.readHeader.durationMs",
    "worker.buildTree.durationMs",
    "worker.parseRows.durationMs",
    "worker.prepareTransfer.durationMs",
    "main.receiveWorkerResult.durationMs",
    "main.commitDataset.durationMs",
    "main.columnConversion.durationMs",
    "heap.peak.bytes",
    "heap.mainThreadPeak.bytes",
    "heap.totalPeak.bytes",
    "longTask.durationMs",
    "longTask.count",
    "longTask.totalDurationMs",
    "worker.active.count",
    "worker.remaining.count",
    "worker.transfer.bytes",
    "worker.numericBuffer.bytes",
    "metricStore.estimated.bytes",
  ],
  R2: [
    "load.total.durationMs",
    "heap.peak.bytes",
    "heap.totalPeak.bytes",
    "worker.active.count",
    "worker.remaining.count",
  ],
  R3: [
    "chart.buildSeries.durationMs",
    "chart.afterPlot.durationMs",
    "chart.series.count",
    "chart.point.count",
    "chart.resize.count",
    "longTask.durationMs",
    "longTask.chart.durationMs",
    "longTask.chart.count",
    "longTask.chart.totalDurationMs",
  ],
  R4: [
    "chart.buildSeries.durationMs",
    "chart.afterPlot.durationMs",
    "chart.series.count",
    "chart.point.count",
    "longTask.chart.durationMs",
    "longTask.chart.count",
    "longTask.chart.totalDurationMs",
  ],
  R5: ["tree.filter.durationMs", "tree.flatten.durationMs", "tree.virtualList.durationMs"],
  R6: [
    "load.abort.durationMs",
    "load.staleCommit.count",
    "load.replacementOwnsFinal.count",
    "worker.active.count",
    "worker.remaining.count",
  ],
  R7: [
    "dataset.clear.durationMs",
    "heap.retained.bytes",
    "worker.remaining.count",
    "dataset.remaining.count",
    "chart.listener.remaining.count",
  ],
  R8: [
    "heap.cycle1Retained.bytes",
    "heap.cycle3Retained.bytes",
    "heap.retained.bytes",
    "worker.remaining.count",
    "dataset.remaining.count",
    "chart.listener.count",
    "chart.listener.remaining.count",
    "chart.instance.count",
  ],
  R9: [
    "chart.export.durationMs",
    "chart.export.total.durationMs",
    "heap.peak.bytes",
    "heap.totalPeak.bytes",
  ],
};

const FORMAL_ENVIRONMENT_FIELDS: readonly (keyof PerfEnvironment)[] = [
  "profile",
  "os",
  "cpu",
  "logicalCpuCount",
  "memoryBytes",
  "sharedMemoryBytes",
  "nodeVersion",
  "chromiumVersion",
  "headless",
  "launchArgs",
];

const requiresColumnStoreMetrics = (report: PerfRunReport): boolean =>
  report.configuration.budgetProfile === "column" ||
  report.configuration.budgetProfile === "tree" ||
  report.configuration.budgetProfile === "plotly" ||
  report.configuration.budgetProfile === "all";

const COLUMN_STORE_REQUIRED_METRICS: Readonly<
  Partial<Record<PerfScenarioId, readonly PerfMetricKey[]>>
> = {
  R1: ["worker.buildColumns.durationMs", "worker.buildTree.count"],
  R2: ["worker.buildTree.count", "worker.transfer.bytes", "worker.numericBuffer.bytes"],
  R3: ["chart.afterPlotShapeMismatch.count"],
  R4: ["chart.afterPlotShapeMismatch.count"],
};

const requiredMetricsForReport = (
  report: PerfRunReport,
  scenarioId: PerfScenarioId,
): readonly PerfMetricKey[] =>
  requiresColumnStoreMetrics(report)
    ? [
        ...FORMAL_REQUIRED_METRICS[scenarioId],
        ...(COLUMN_STORE_REQUIRED_METRICS[scenarioId] ?? []),
      ]
    : FORMAL_REQUIRED_METRICS[scenarioId];

const environmentValue = (value: PerfEnvironment[keyof PerfEnvironment]): string =>
  JSON.stringify(value);

const assertFormalFixture = (report: PerfRunReport): void => {
  const expected = {
    sha256: referenceFixture.fixtureSha256,
    fileSizeBytes: referenceFixture.fileSizeBytes,
    rowCount: referenceFixture.rowCount,
    fieldCount: referenceFixture.fieldCount,
  };
  for (const field of ["sha256", "fileSizeBytes", "rowCount", "fieldCount"] as const) {
    if (report.fixture[field] !== expected[field]) {
      throw new Error(
        `Formal baseline fixture.${field} must match tests/fixtures/esxtop_sample.expected.json: expected ${expected[field]}, received ${report.fixture[field]}`,
      );
    }
  }
};

const assertFormalTypeHoleAudit = (audit: TypeHoleAuditReport | null): void => {
  if (audit === null) {
    throw new Error("Formal baseline requires a complete typeHoleAudit report");
  }
  if (audit.mode !== "audit" && audit.mode !== "enforce") {
    throw new Error("Formal baseline typeHoleAudit.mode must be audit or enforce");
  }
  if (!Number.isSafeInteger(audit.scannedFileCount) || audit.scannedFileCount < 1) {
    throw new Error("Formal baseline typeHoleAudit.scannedFileCount must be a positive integer");
  }
  if (!Number.isSafeInteger(audit.findingCount) || audit.findingCount < 0) {
    throw new Error("Formal baseline typeHoleAudit.findingCount must be a non-negative integer");
  }
  if (Number.isNaN(Date.parse(audit.generatedAt))) {
    throw new Error("Formal baseline typeHoleAudit.generatedAt must be a valid timestamp");
  }
  if (audit.findings.length !== audit.findingCount) {
    throw new Error(
      `Formal baseline typeHoleAudit.findings has ${audit.findings.length} entries; expected ${audit.findingCount}`,
    );
  }
  if (audit.counts.length !== TYPE_HOLE_RULES.length) {
    throw new Error(
      `Formal baseline typeHoleAudit.counts must contain exactly ${TYPE_HOLE_RULES.length} rules`,
    );
  }

  const counts = new Map(audit.counts.map(({ rule, count }) => [rule, count]));
  if (counts.size !== audit.counts.length) {
    throw new Error("Formal baseline typeHoleAudit.counts repeats a rule");
  }
  let totalCount = 0;
  for (const rule of TYPE_HOLE_RULES) {
    const count = counts.get(rule);
    if (count === undefined) {
      throw new Error(`Formal baseline typeHoleAudit.counts is missing ${rule}`);
    }
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Formal baseline typeHoleAudit count for ${rule} must be non-negative`);
    }
    const observed = audit.findings.filter((finding) => finding.rule === rule).length;
    if (count !== observed) {
      throw new Error(
        `Formal baseline typeHoleAudit count for ${rule} is ${count}; observed ${observed}`,
      );
    }
    totalCount += count;
  }
  if (totalCount !== audit.findingCount) {
    throw new Error(
      `Formal baseline typeHoleAudit counts total ${totalCount}; expected ${audit.findingCount}`,
    );
  }
};

const assertFormalEnvironment = (actual: PerfEnvironment): void => {
  const expected = referenceEnvironment satisfies PerfEnvironment;
  if (expected.profile !== "reference-chromium") {
    throw new Error(
      `Formal baseline updates are disabled because perf/environment.json uses profile ${expected.profile}`,
    );
  }
  for (const field of FORMAL_ENVIRONMENT_FIELDS) {
    const expectedValue = environmentValue(expected[field]);
    const actualValue = environmentValue(actual[field]);
    if (actualValue !== expectedValue) {
      throw new Error(
        `Formal baseline environment.${field} must match perf/environment.json: expected ${expectedValue}, received ${actualValue}`,
      );
    }
  }
};

export const assertFormalBaselineReport = (report: PerfRunReport): void => {
  const revision = report.commit.trim();
  if (revision.length === 0 || revision === "working-tree") {
    throw new Error("Formal baseline requires an explicit revision; working-tree is not allowed");
  }
  if (report.provenance.revisionSource !== "explicit") {
    throw new Error(
      `Formal baseline requires provenance.revisionSource=explicit; received ${report.provenance.revisionSource}`,
    );
  }
  if (report.provenance.baseURL !== FORMAL_BASE_URL) {
    throw new Error(
      `Formal baseline requires provenance.baseURL=${FORMAL_BASE_URL}; received ${report.provenance.baseURL}`,
    );
  }
  if (!UUID_PATTERN.test(report.provenance.buildId)) {
    throw new Error("Formal baseline requires a valid provenance.buildId UUID");
  }
  if (!SHA256_PATTERN.test(report.provenance.buildArtifactSha256)) {
    throw new Error("Formal baseline requires a valid provenance.buildArtifactSha256");
  }
  assertFormalFixture(report);
  assertFormalTypeHoleAudit(report.typeHoleAudit);
  if (report.configuration.warmupRuns !== 1) {
    throw new Error(
      `Formal baseline requires configuration.warmupRuns=1; received ${report.configuration.warmupRuns}`,
    );
  }
  assertFormalEnvironment(report.environment);
  if (report.scenarios.length !== PERF_SCENARIO_IDS.length) {
    throw new Error(
      `Formal baseline requires exactly ${PERF_SCENARIO_IDS.length} R1-R9 scenario reports; received ${report.scenarios.length}`,
    );
  }

  for (const scenarioId of PERF_SCENARIO_IDS) {
    const configuredRuns = report.configuration.scenarioRunCounts[scenarioId];
    const expectedRuns = DEFAULT_SCENARIO_RUN_COUNTS[scenarioId];
    if (configuredRuns !== expectedRuns) {
      throw new Error(
        `Formal baseline requires configuration.scenarioRunCounts.${scenarioId}=${expectedRuns}; received ${configuredRuns}`,
      );
    }

    const matchingScenarios = report.scenarios.filter((scenario) => scenario.id === scenarioId);
    if (matchingScenarios.length !== 1) {
      throw new Error(
        `Formal baseline requires exactly one ${scenarioId} scenario report; received ${matchingScenarios.length}`,
      );
    }
    const scenario = matchingScenarios[0];
    if (scenario === undefined) {
      throw new Error(`Formal baseline is missing scenario ${scenarioId}`);
    }
    if (scenario.warmupRuns !== 1) {
      throw new Error(
        `Formal baseline requires ${scenarioId}.warmupRuns=1; received ${scenario.warmupRuns}`,
      );
    }
    if (scenario.measuredRuns !== expectedRuns) {
      throw new Error(
        `Formal baseline requires ${scenarioId}.measuredRuns=${expectedRuns}; received ${scenario.measuredRuns}`,
      );
    }
    if (scenario.metrics.length === 0) {
      throw new Error(`Formal baseline scenario ${scenarioId} has no metrics`);
    }

    const metricKeys = new Set<string>();
    for (const metric of scenario.metrics) {
      if (metricKeys.has(metric.key)) {
        throw new Error(`Formal baseline scenario ${scenarioId} repeats metric ${metric.key}`);
      }
      metricKeys.add(metric.key);
      assertMetricSummaryIntegrity(scenarioId, scenario.measuredRuns, metric);
    }

    const missingMetrics = requiredMetricsForReport(report, scenarioId).filter(
      (key) => !metricKeys.has(key),
    );
    if (missingMetrics.length > 0) {
      throw new Error(
        `Formal baseline scenario ${scenarioId} is missing required metrics: ${missingMetrics.join(", ")}`,
      );
    }
  }

  const observedWorkerConcurrency = calculateObservedWorkerConcurrency(report.scenarios);
  if (!Number.isSafeInteger(observedWorkerConcurrency) || observedWorkerConcurrency < 0) {
    throw new Error(
      `Formal baseline observed invalid worker concurrency ${observedWorkerConcurrency}`,
    );
  }
  if (report.configuration.observedWorkerConcurrency !== observedWorkerConcurrency) {
    throw new Error(
      `Formal baseline configuration.observedWorkerConcurrency is ${report.configuration.observedWorkerConcurrency}; observed ${observedWorkerConcurrency}`,
    );
  }
};

export const updateBaseline = async ({
  currentPath,
  baselinePath,
  bootstrapInitial = false,
}: UpdateBaselineOptions): Promise<void> => {
  if (basename(baselinePath) === INITIAL_BASELINE_FILE_NAME && !bootstrapInitial) {
    throw new Error(`Refusing to update ${INITIAL_BASELINE_FILE_NAME} without --bootstrap-initial`);
  }

  const report = await readPerfReport(currentPath);
  assertFormalBaselineReport(report);
  const targetDirectory = dirname(baselinePath);
  const temporaryPath = `${baselinePath}.tmp-${process.pid}`;
  await mkdir(targetDirectory, { recursive: true });

  try {
    await writeFile(temporaryPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    await rename(temporaryPath, baselinePath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
};

const readArgument = (args: readonly string[], name: string): string | null => {
  const index = args.indexOf(name);
  return index >= 0 ? (args[index + 1] ?? null) : null;
};

export const parseUpdateBaselineCliOptions = (args: readonly string[]): UpdateBaselineOptions => ({
  currentPath: readArgument(args, "--current") ?? ".perf/after.json",
  baselinePath: readArgument(args, "--output") ?? "perf/baselines/previous.json",
  bootstrapInitial: args.includes("--bootstrap-initial"),
});

const runCli = async (): Promise<void> => {
  const options = parseUpdateBaselineCliOptions(process.argv.slice(2));
  await updateBaseline(options);
  console.log(`Updated ${options.baselinePath} from ${options.currentPath}`);
};

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : "Baseline update failed");
    process.exitCode = 1;
  });
}
