import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, extname } from "node:path";
import {
  PERF_REPORT_SCHEMA_VERSION,
  PERF_SCENARIO_IDS,
  TYPE_HOLE_RULES,
  PerfMetricKey,
  PerfMetricSummary,
  PerfRunReport,
  PerfScenarioId,
  PerfScenarioReport,
  PerfStatistics,
} from "./types";

type JsonPrimitive = boolean | number | string | null;
type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
type JsonObject = { readonly [key: string]: JsonValue };

const valueAt = (values: readonly number[], index: number): number => {
  const value = values[index];
  if (value === undefined) {
    throw new RangeError(`Missing sample at index ${index}`);
  }
  return value;
};

const medianOfSortedValues = (sortedValues: readonly number[]): number => {
  if (sortedValues.length === 0) {
    throw new RangeError("At least one performance sample is required");
  }

  const middle = Math.floor(sortedValues.length / 2);
  if (sortedValues.length % 2 === 1) {
    return valueAt(sortedValues, middle);
  }

  return (valueAt(sortedValues, middle - 1) + valueAt(sortedValues, middle)) / 2;
};

export const calculateStatistics = (samples: readonly number[]): PerfStatistics => {
  if (samples.length === 0) {
    throw new RangeError("At least one performance sample is required");
  }
  if (samples.some((sample) => !Number.isFinite(sample))) {
    throw new RangeError("Performance samples must contain only finite numbers");
  }

  const sorted = [...samples].sort((left, right) => left - right);
  const median = medianOfSortedValues(sorted);
  const absoluteDeviations = sorted
    .map((sample) => Math.abs(sample - median))
    .sort((left, right) => left - right);
  const percentile95Index = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);

  return {
    count: sorted.length,
    min: valueAt(sorted, 0),
    median,
    max: valueAt(sorted, sorted.length - 1),
    mad: medianOfSortedValues(absoluteDeviations),
    p95: valueAt(sorted, percentile95Index),
  };
};

export const metricUnitForKey = (key: PerfMetricKey): PerfMetricSummary["unit"] => {
  if (key.endsWith("durationMs") || key.endsWith("DurationMs")) return "milliseconds";
  if (key.endsWith(".bytes")) return "bytes";
  return "count";
};

export const createMetricSummary = (
  key: PerfMetricKey,
  unit: PerfMetricSummary["unit"],
  samples: readonly number[],
): PerfMetricSummary => ({
  key,
  unit,
  samples: [...samples],
  statistics: calculateStatistics(samples),
});

const STATISTIC_KEYS = ["count", "min", "median", "max", "mad", "p95"] as const;

export const assertMetricSummaryIntegrity = (
  scenarioId: PerfScenarioId,
  measuredRuns: number,
  metric: PerfMetricSummary,
): void => {
  const expectedUnit = metricUnitForKey(metric.key);
  if (metric.unit !== expectedUnit) {
    throw new Error(
      `Scenario ${scenarioId} metric ${metric.key} uses ${metric.unit}; expected ${expectedUnit}`,
    );
  }
  if (metric.samples.length !== measuredRuns) {
    throw new Error(
      `Scenario ${scenarioId} metric ${metric.key} has ${metric.samples.length} samples; expected ${measuredRuns}`,
    );
  }
  if (metric.statistics.count !== metric.samples.length) {
    throw new Error(
      `Scenario ${scenarioId} metric ${metric.key} statistics.count is ${metric.statistics.count}; expected ${metric.samples.length}`,
    );
  }

  const expectedStatistics = calculateStatistics(metric.samples);
  for (const key of STATISTIC_KEYS) {
    if (metric.statistics[key] !== expectedStatistics[key]) {
      throw new Error(
        `Scenario ${scenarioId} metric ${metric.key} statistics.${key} is ${metric.statistics[key]}; expected ${expectedStatistics[key]}`,
      );
    }
  }
};

export const calculateObservedWorkerConcurrency = (
  scenarios: readonly PerfScenarioReport[],
): number => {
  let observedMaximum = 0;
  for (const scenario of scenarios) {
    for (const metric of scenario.metrics) {
      if (metric.key !== "worker.active.count") continue;
      for (const sample of metric.samples) {
        observedMaximum = Math.max(observedMaximum, sample);
      }
    }
  }
  return observedMaximum;
};

export const findScenario = (
  report: PerfRunReport,
  scenarioId: PerfScenarioId,
): PerfScenarioReport | null =>
  report.scenarios.find((scenario) => scenario.id === scenarioId) ?? null;

export const findMetric = (
  report: PerfRunReport,
  scenarioId: PerfScenarioId,
  metricKey: PerfMetricKey,
): PerfMetricSummary | null =>
  findScenario(report, scenarioId)?.metrics.find((metric) => metric.key === metricKey) ?? null;

const formatNumber = (value: number): string => {
  if (Number.isInteger(value)) {
    return String(value);
  }
  return value.toFixed(2);
};

const escapeMarkdownCell = (value: string): string =>
  value.replace(/\|/gu, "\\|").replace(/\r/gu, " ").replace(/\n/gu, " ");

export const formatPerfReportMarkdown = (report: PerfRunReport): string => {
  const lines: string[] = [
    "# esxtop performance report",
    "",
    `- Generated: ${report.generatedAt}`,
    `- Commit: \`${escapeMarkdownCell(report.commit)}\``,
    `- Fixture SHA-256: \`${report.fixture.sha256}\``,
    `- Fixture: ${report.fixture.fileSizeBytes} bytes, ${report.fixture.rowCount} rows, ${report.fixture.fieldCount} fields`,
    `- Environment: ${escapeMarkdownCell(report.environment.os)} / ${escapeMarkdownCell(report.environment.cpu)}`,
    `- Resources: ${report.environment.logicalCpuCount} logical CPUs / ${report.environment.memoryBytes} memory bytes / ${report.environment.sharedMemoryBytes} shared-memory bytes`,
    `- Node.js: ${escapeMarkdownCell(report.environment.nodeVersion)}`,
    `- Chromium: ${escapeMarkdownCell(report.environment.chromiumVersion)}`,
    `- Served build SHA-256: \`${report.provenance.buildArtifactSha256}\``,
    `- Served URL: ${escapeMarkdownCell(report.provenance.baseURL)}`,
    `- Revision source: ${report.provenance.revisionSource}`,
    `- Observed maximum worker concurrency: ${report.configuration.observedWorkerConcurrency}`,
    `- Budget profile: ${report.configuration.budgetProfile}`,
    "",
    "Statistics use the nearest-rank p95 and the median absolute deviation (MAD).",
    "",
    "| Scenario | Metric | Unit | Samples | Min | Median | Max | MAD | P95 |",
    "|---|---|---|---:|---:|---:|---:|---:|---:|",
  ];

  for (const scenario of [...report.scenarios, ...(report.parserComparison?.typescript ?? [])]) {
    for (const metric of scenario.metrics) {
      const statistics = metric.statistics;
      lines.push(
        `| ${scenario.id} ${escapeMarkdownCell(scenario.name)} | ${metric.key} | ${metric.unit} | ${statistics.count} | ${formatNumber(statistics.min)} | ${formatNumber(statistics.median)} | ${formatNumber(statistics.max)} | ${formatNumber(statistics.mad)} | ${formatNumber(statistics.p95)} |`,
      );
    }
  }

  if (report.typeHoleAudit !== null) {
    lines.push(
      "",
      "## Type-hole audit",
      "",
      `Mode: ${report.typeHoleAudit.mode}; ${report.typeHoleAudit.findingCount} findings in ${report.typeHoleAudit.scannedFileCount} files.`,
    );
  }

  return `${lines.join("\n")}\n`;
};

const markdownPathFor = (jsonPath: string): string => {
  const extension = extname(jsonPath);
  return extension.length === 0 ? `${jsonPath}.md` : `${jsonPath.slice(0, -extension.length)}.md`;
};

export const writePerfReport = async (
  report: PerfRunReport,
  jsonPath: string,
  markdownPath: string = markdownPathFor(jsonPath),
): Promise<void> => {
  await Promise.all([
    mkdir(dirname(jsonPath), { recursive: true }),
    mkdir(dirname(markdownPath), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8"),
    writeFile(markdownPath, formatPerfReportMarkdown(report), "utf8"),
  ]);
};

const isJsonObject = (value: JsonValue): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isString = (value: JsonValue | undefined): value is string => typeof value === "string";
const isNumber = (value: JsonValue | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isBoolean = (value: JsonValue | undefined): value is boolean => typeof value === "boolean";

const isNumberArray = (value: JsonValue | undefined): value is readonly number[] =>
  Array.isArray(value) &&
  value.every((entry) => typeof entry === "number" && Number.isFinite(entry));

const isStringArray = (value: JsonValue | undefined): value is readonly string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

const isTypeHoleRule = (value: JsonValue | undefined): boolean =>
  isString(value) && TYPE_HOLE_RULES.some((rule) => rule === value);

const isTypeHoleRuleCount = (value: JsonValue): boolean =>
  isJsonObject(value) && isTypeHoleRule(value["rule"]) && isNumber(value["count"]);

const isTypeHoleFinding = (value: JsonValue): boolean =>
  isJsonObject(value) &&
  isTypeHoleRule(value["rule"]) &&
  isString(value["file"]) &&
  isNumber(value["line"]) &&
  isNumber(value["column"]) &&
  isString(value["excerpt"]);

const isTypeHoleAudit = (value: JsonValue | undefined): boolean =>
  value !== undefined &&
  isJsonObject(value) &&
  isString(value["generatedAt"]) &&
  (value["mode"] === "audit" || value["mode"] === "enforce") &&
  isNumber(value["scannedFileCount"]) &&
  isNumber(value["findingCount"]) &&
  Array.isArray(value["counts"]) &&
  value["counts"].every(isTypeHoleRuleCount) &&
  Array.isArray(value["findings"]) &&
  value["findings"].every(isTypeHoleFinding);

const isStatistics = (value: JsonValue | undefined): boolean => {
  if (value === undefined || !isJsonObject(value)) {
    return false;
  }
  return ["count", "min", "median", "max", "mad", "p95"].every((key) => isNumber(value[key]));
};

const isMetric = (value: JsonValue): boolean => {
  if (!isJsonObject(value)) {
    return false;
  }
  return (
    isString(value["key"]) &&
    (value["unit"] === "milliseconds" || value["unit"] === "bytes" || value["unit"] === "count") &&
    isNumberArray(value["samples"]) &&
    isStatistics(value["statistics"])
  );
};

const isScenarioId = (value: JsonValue | undefined): value is PerfScenarioId =>
  isString(value) && PERF_SCENARIO_IDS.some((scenarioId) => scenarioId === value);

const isScenario = (value: JsonValue): boolean => {
  if (!isJsonObject(value)) {
    return false;
  }
  return (
    isScenarioId(value["id"]) &&
    (value["parser"] === undefined || value["parser"] === "js" || value["parser"] === "wasm") &&
    isString(value["name"]) &&
    isNumber(value["warmupRuns"]) &&
    isNumber(value["measuredRuns"]) &&
    Array.isArray(value["metrics"]) &&
    value["metrics"].every(isMetric)
  );
};

const isFixture = (value: JsonValue | undefined): boolean => {
  if (value === undefined || !isJsonObject(value)) {
    return false;
  }
  return (
    isString(value["sha256"]) &&
    isNumber(value["fileSizeBytes"]) &&
    isNumber(value["rowCount"]) &&
    isNumber(value["fieldCount"])
  );
};

const isEnvironment = (value: JsonValue | undefined): boolean => {
  if (value === undefined || !isJsonObject(value)) {
    return false;
  }
  return (
    isString(value["profile"]) &&
    isString(value["os"]) &&
    isString(value["cpu"]) &&
    isNumber(value["logicalCpuCount"]) &&
    isNumber(value["memoryBytes"]) &&
    isNumber(value["sharedMemoryBytes"]) &&
    isString(value["nodeVersion"]) &&
    isString(value["chromiumVersion"]) &&
    isBoolean(value["headless"]) &&
    isStringArray(value["launchArgs"])
  );
};

const isProvenance = (value: JsonValue | undefined): boolean => {
  if (value === undefined || !isJsonObject(value)) {
    return false;
  }
  return (
    isString(value["baseURL"]) &&
    isString(value["buildId"]) &&
    isString(value["buildArtifactSha256"]) &&
    (value["revisionSource"] === "explicit" ||
      value["revisionSource"] === "repository" ||
      value["revisionSource"] === "unresolved")
  );
};

const isConfiguration = (value: JsonValue | undefined): boolean => {
  if (value === undefined || !isJsonObject(value)) {
    return false;
  }
  const scenarioRunCounts = value["scenarioRunCounts"];
  if (scenarioRunCounts === undefined || !isJsonObject(scenarioRunCounts)) return false;
  const profile = value["budgetProfile"];
  const validProfile =
    profile === "standard" ||
    profile === "cancellation" ||
    profile === "queue" ||
    profile === "column" ||
    profile === "tree" ||
    profile === "plotly" ||
    profile === "all";
  return (
    isNumber(value["warmupRuns"]) &&
    isNumber(value["observedWorkerConcurrency"]) &&
    (value["columnStorage"] === undefined || value["columnStorage"] === "packed-v1") &&
    validProfile &&
    PERF_SCENARIO_IDS.every((scenarioId) => isNumber(scenarioRunCounts[scenarioId]))
  );
};

const isPerfRunReport = (value: JsonValue): boolean => {
  if (!isJsonObject(value)) {
    return false;
  }
  return (
    value["schemaVersion"] === PERF_REPORT_SCHEMA_VERSION &&
    isString(value["generatedAt"]) &&
    isString(value["commit"]) &&
    isFixture(value["fixture"]) &&
    isEnvironment(value["environment"]) &&
    isProvenance(value["provenance"]) &&
    isConfiguration(value["configuration"]) &&
    (value["parserComparison"] === undefined ||
      (isJsonObject(value["parserComparison"]) &&
        (value["parserComparison"]["defaultParser"] === "wasm" ||
          value["parserComparison"]["defaultParser"] === "ts-only") &&
        Array.isArray(value["parserComparison"]["typescript"]) &&
        value["parserComparison"]["typescript"].every(isScenario))) &&
    Array.isArray(value["scenarios"]) &&
    value["scenarios"].every(isScenario) &&
    (value["typeHoleAudit"] === null || isTypeHoleAudit(value["typeHoleAudit"]))
  );
};

export const parsePerfReport = (
  contents: string,
  sourceName = "performance report",
): PerfRunReport => {
  const parsed = JSON.parse(contents) as JsonValue & PerfRunReport;
  if (!isPerfRunReport(parsed)) {
    throw new TypeError(
      `${sourceName} does not match performance report schema version ${PERF_REPORT_SCHEMA_VERSION}`,
    );
  }
  return parsed;
};

export const readPerfReport = async (path: string): Promise<PerfRunReport> =>
  parsePerfReport(await readFile(path, "utf8"), path);
