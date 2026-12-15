import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { createMetricSummary, metricUnitForKey, writePerfReport } from "./report";
import { DEFAULT_SCENARIO_RUN_COUNTS } from "./scenarios";
import {
  PERF_REPORT_SCHEMA_VERSION,
  PERF_SCENARIO_IDS,
  TYPE_HOLE_RULES,
  type PerfMetricKey,
  type PerfRunReport,
  type PerfScenarioId,
} from "./types";
import {
  assertFormalBaselineReport,
  parseUpdateBaselineCliOptions,
  updateBaseline,
} from "./update-baseline";

const temporaryDirectories: string[] = [];

const requiredTestMetrics: Readonly<Record<PerfScenarioId, readonly PerfMetricKey[]>> = {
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

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const createFormalReport = (): PerfRunReport => ({
  schemaVersion: PERF_REPORT_SCHEMA_VERSION,
  generatedAt: "2026-08-30T00:00:00.000Z",
  commit: "0123456789abcdef0123456789abcdef01234567",
  fixture: {
    sha256: "aed77252812e19b4e46736243a3a7d9814d97be610276e0028860c6c409ea431",
    fileSizeBytes: 91_502_707,
    rowCount: 100,
    fieldCount: 128_957,
  },
  environment: {
    profile: "reference-chromium",
    os: "Debian GNU/Linux 12 (bookworm)",
    cpu: "Intel(R) Xeon(R) Gold 6140 CPU @ 2.30GHz",
    logicalCpuCount: 8,
    memoryBytes: 12 * 1024 * 1024 * 1024,
    sharedMemoryBytes: 2 * 1024 * 1024 * 1024,
    nodeVersion: "v24.24.0",
    chromiumVersion: "151.0.7922.34",
    headless: true,
    launchArgs: ["--enable-precise-memory-info"],
  },
  provenance: {
    baseURL: "http://127.0.0.1:4173",
    buildId: "00000000-0000-4000-8000-000000000000",
    buildArtifactSha256: "a".repeat(64),
    revisionSource: "explicit",
  },
  configuration: {
    warmupRuns: 1,
    scenarioRunCounts: DEFAULT_SCENARIO_RUN_COUNTS,
    observedWorkerConcurrency: 2,
    budgetProfile: "standard",
  },
  scenarios: PERF_SCENARIO_IDS.map((id) => {
    const measuredRuns = DEFAULT_SCENARIO_RUN_COUNTS[id];
    const workerCount = id === "R2" ? 2 : 1;
    return {
      id,
      name: id,
      warmupRuns: 1,
      measuredRuns,
      metrics: requiredTestMetrics[id].map((key) =>
        createMetricSummary(
          key,
          metricUnitForKey(key),
          Array.from({ length: measuredRuns }, () =>
            key === "worker.active.count" ? workerCount : 1,
          ),
        ),
      ),
    };
  }),
  typeHoleAudit: {
    generatedAt: "2026-08-30T00:00:00.000Z",
    mode: "audit",
    scannedFileCount: 1,
    findingCount: 0,
    counts: TYPE_HOLE_RULES.map((rule) => ({ rule, count: 0 })),
    findings: [],
  },
});

const replaceR1Metric = (
  report: PerfRunReport,
  replace: (
    metric: PerfRunReport["scenarios"][number]["metrics"][number],
  ) => PerfRunReport["scenarios"][number]["metrics"][number],
): PerfRunReport => ({
  ...report,
  scenarios: report.scenarios.map((scenario) =>
    scenario.id === "R1"
      ? { ...scenario, metrics: scenario.metrics.map((metric) => replace(metric)) }
      : scenario,
  ),
});

describe("formal performance baseline guard", () => {
  test("accepts a complete internally consistent formal report", () => {
    expect(() => assertFormalBaselineReport(createFormalReport())).not.toThrow();
  });

  test("requires column-build, schema-reuse, and R2 transfer metrics only for column profiles", () => {
    const preColumnReport = createFormalReport();
    expect(() =>
      assertFormalBaselineReport({
        ...preColumnReport,
        configuration: { ...preColumnReport.configuration, budgetProfile: "cancellation" },
      }),
    ).not.toThrow();

    const columnReport: PerfRunReport = {
      ...preColumnReport,
      configuration: { ...preColumnReport.configuration, budgetProfile: "column" },
    };
    expect(() => assertFormalBaselineReport(columnReport)).toThrow(
      "R1 is missing required metrics: worker.buildColumns.durationMs, worker.buildTree.count",
    );

    const completeColumnReport: PerfRunReport = {
      ...columnReport,
      scenarios: columnReport.scenarios.map((scenario) =>
        scenario.id === "R1"
          ? {
              ...scenario,
              metrics: [
                ...scenario.metrics,
                createMetricSummary(
                  "worker.buildColumns.durationMs",
                  "milliseconds",
                  Array.from({ length: scenario.measuredRuns }, () => 1),
                ),
                createMetricSummary(
                  "worker.buildTree.count",
                  "count",
                  Array.from({ length: scenario.measuredRuns }, () => 1),
                ),
              ],
            }
          : scenario.id === "R2"
            ? {
                ...scenario,
                metrics: [
                  ...scenario.metrics,
                  ...([
                    "worker.buildTree.count",
                    "worker.transfer.bytes",
                    "worker.numericBuffer.bytes",
                  ] satisfies readonly PerfMetricKey[]).map((key) =>
                    createMetricSummary(
                      key,
                      metricUnitForKey(key),
                      Array.from({ length: scenario.measuredRuns }, () => 1),
                    ),
                  ),
                ],
              }
            : scenario.id === "R3" || scenario.id === "R4"
              ? {
                  ...scenario,
                  metrics: [
                    ...scenario.metrics,
                    createMetricSummary(
                      "chart.afterPlotShapeMismatch.count",
                      "count",
                      Array.from({ length: scenario.measuredRuns }, () => 0),
                    ),
                  ],
                }
              : scenario,
      ),
    };
    expect(() => assertFormalBaselineReport(completeColumnReport)).not.toThrow();
  });

  test("rejects an implicit working-tree revision", () => {
    expect(() =>
      assertFormalBaselineReport({ ...createFormalReport(), commit: "working-tree" }),
    ).toThrow("explicit revision");
  });

  test("requires locally served build provenance and an explicit revision source", () => {
    const formal = createFormalReport();
    expect(() =>
      assertFormalBaselineReport({
        ...formal,
        provenance: { ...formal.provenance, revisionSource: "repository" },
      }),
    ).toThrow("provenance.revisionSource=explicit");
    expect(() =>
      assertFormalBaselineReport({
        ...formal,
        provenance: { ...formal.provenance, baseURL: "http://127.0.0.1:4174" },
      }),
    ).toThrow("provenance.baseURL");
    expect(() =>
      assertFormalBaselineReport({
        ...formal,
        provenance: { ...formal.provenance, buildArtifactSha256: "not-a-hash" },
      }),
    ).toThrow("buildArtifactSha256");
  });

  test("rejects a complete report from a monitoring environment", () => {
    const formal = createFormalReport();
    expect(() =>
      assertFormalBaselineReport({
        ...formal,
        environment: {
          ...formal.environment,
          profile: "github-hosted-monitoring",
          logicalCpuCount: 2,
          memoryBytes: 6 * 1024 * 1024 * 1024,
        },
      }),
    ).toThrow("environment.profile must match perf/environment.json");
  });

  test("requires the checked-in real fixture identity", () => {
    const formal = createFormalReport();
    expect(() =>
      assertFormalBaselineReport({
        ...formal,
        fixture: { ...formal.fixture, sha256: "a".repeat(64) },
      }),
    ).toThrow("fixture.sha256 must match tests/fixtures/esxtop_sample.expected.json");
  });

  test("requires a complete and internally consistent type-hole audit", () => {
    const formal = createFormalReport();
    expect(() => assertFormalBaselineReport({ ...formal, typeHoleAudit: null })).toThrow(
      "complete typeHoleAudit",
    );
    const audit = formal.typeHoleAudit;
    if (audit === null) throw new Error("Test fixture is missing its audit");
    const invalidModeAudit = { ...audit };
    Reflect.set(invalidModeAudit, "mode", "invalid");
    expect(() =>
      assertFormalBaselineReport({ ...formal, typeHoleAudit: invalidModeAudit }),
    ).toThrow("typeHoleAudit.mode");
    expect(() =>
      assertFormalBaselineReport({
        ...formal,
        typeHoleAudit: { ...audit, findingCount: 1 },
      }),
    ).toThrow("findings has 0 entries; expected 1");
  });

  test("rejects partial smoke reports without preventing their generation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "esxtop-partial-report-"));
    temporaryDirectories.push(directory);
    const currentPath = join(directory, "partial.json");
    const baselinePath = join(directory, "baseline.json");
    const formal = createFormalReport();
    const partial: PerfRunReport = {
      ...formal,
      configuration: {
        ...formal.configuration,
        scenarioRunCounts: Object.fromEntries(PERF_SCENARIO_IDS.map((id) => [id, 1])) as Record<
          (typeof PERF_SCENARIO_IDS)[number],
          number
        >,
      },
      scenarios: formal.scenarios.slice(0, 1).map((scenario) => ({
        ...scenario,
        measuredRuns: 1,
        metrics: [createMetricSummary("worker.active.count", "count", [1])],
      })),
    };

    await writePerfReport(partial, currentPath);
    await expect(readFile(currentPath, "utf8")).resolves.toContain('"scenarios"');
    await expect(updateBaseline({ currentPath, baselinePath })).rejects.toThrow("exactly 9 R1-R9");
    await expect(access(baselinePath)).rejects.toBeDefined();
  });

  test("rejects non-formal warm-up and measured run counts", () => {
    const formal = createFormalReport();
    expect(() =>
      assertFormalBaselineReport({
        ...formal,
        configuration: { ...formal.configuration, warmupRuns: 0 },
      }),
    ).toThrow("configuration.warmupRuns=1");
    expect(() =>
      assertFormalBaselineReport({
        ...formal,
        configuration: {
          ...formal.configuration,
          scenarioRunCounts: { ...formal.configuration.scenarioRunCounts, R1: 1 },
        },
      }),
    ).toThrow("scenarioRunCounts.R1=5");
    expect(() =>
      assertFormalBaselineReport({
        ...formal,
        scenarios: formal.scenarios.map((scenario) =>
          scenario.id === "R1" ? { ...scenario, measuredRuns: 1 } : scenario,
        ),
      }),
    ).toThrow("R1.measuredRuns=5");
  });

  test("requires every R1-R9 scenario exactly once", () => {
    const formal = createFormalReport();
    const r8 = formal.scenarios.find((scenario) => scenario.id === "R8");
    if (r8 === undefined) throw new Error("Test fixture is missing R8");
    expect(() =>
      assertFormalBaselineReport({
        ...formal,
        scenarios: formal.scenarios.map((scenario) => (scenario.id === "R9" ? r8 : scenario)),
      }),
    ).toThrow("exactly one R8");
  });

  test("rejects a scenario that omits a required metric", () => {
    const formal = createFormalReport();
    expect(() =>
      assertFormalBaselineReport({
        ...formal,
        scenarios: formal.scenarios.map((scenario) =>
          scenario.id === "R6"
            ? {
                ...scenario,
                metrics: scenario.metrics.filter(
                  (metric) => metric.key !== "load.replacementOwnsFinal.count",
                ),
              }
            : scenario,
        ),
      }),
    ).toThrow("R6 is missing required metrics: load.replacementOwnsFinal.count");
  });

  test("rejects inconsistent samples, count, units, and statistics", () => {
    const formal = createFormalReport();
    expect(() =>
      assertFormalBaselineReport(
        replaceR1Metric(formal, (metric) => ({ ...metric, samples: metric.samples.slice(1) })),
      ),
    ).toThrow("4 samples; expected 5");
    expect(() =>
      assertFormalBaselineReport(
        replaceR1Metric(formal, (metric) => ({
          ...metric,
          statistics: { ...metric.statistics, count: 4 },
        })),
      ),
    ).toThrow("statistics.count is 4; expected 5");
    expect(() =>
      assertFormalBaselineReport(
        replaceR1Metric(formal, (metric) => ({ ...metric, unit: "bytes" })),
      ),
    ).toThrow("expected milliseconds");
    expect(() =>
      assertFormalBaselineReport(
        replaceR1Metric(formal, (metric) => ({
          ...metric,
          statistics: { ...metric.statistics, max: 99 },
        })),
      ),
    ).toThrow("statistics.max");
  });

  test("requires configuration.observedWorkerConcurrency to equal the observed maximum", () => {
    const formal = createFormalReport();
    expect(() =>
      assertFormalBaselineReport({
        ...formal,
        configuration: { ...formal.configuration, observedWorkerConcurrency: 1 },
      }),
    ).toThrow("observed 2");
  });

  test("writes a validated report atomically", async () => {
    const directory = await mkdtemp(join(tmpdir(), "esxtop-formal-baseline-"));
    temporaryDirectories.push(directory);
    const currentPath = join(directory, "current.json");
    const baselinePath = join(directory, "baseline.json");
    const report = createFormalReport();
    await writePerfReport(report, currentPath);

    await updateBaseline({ currentPath, baselinePath });

    await expect(readFile(baselinePath, "utf8")).resolves.toBe(
      `${JSON.stringify(report, null, 2)}\n`,
    );
  });

  test("refuses to replace initial.json without explicit bootstrap authorization", async () => {
    const directory = await mkdtemp(join(tmpdir(), "esxtop-initial-baseline-guard-"));
    temporaryDirectories.push(directory);
    const currentPath = join(directory, "current.json");
    const baselinePath = join(directory, "initial.json");

    await expect(updateBaseline({ currentPath, baselinePath })).rejects.toThrow(
      "without --bootstrap-initial",
    );
    await expect(access(baselinePath)).rejects.toBeDefined();
  });

  test("bootstraps initial.json only when the CLI flag is carried into the update", async () => {
    const directory = await mkdtemp(join(tmpdir(), "esxtop-initial-baseline-bootstrap-"));
    temporaryDirectories.push(directory);
    const currentPath = join(directory, "current.json");
    const baselinePath = join(directory, "initial.json");
    const report = createFormalReport();
    await writePerfReport(report, currentPath);

    const withoutBootstrap = parseUpdateBaselineCliOptions([
      "--current",
      currentPath,
      "--output",
      baselinePath,
    ]);
    const withBootstrap = parseUpdateBaselineCliOptions([
      "--current",
      currentPath,
      "--output",
      baselinePath,
      "--bootstrap-initial",
    ]);

    expect(withoutBootstrap.bootstrapInitial).toBe(false);
    expect(withBootstrap.bootstrapInitial).toBe(true);
    await updateBaseline(withBootstrap);
    await expect(readFile(baselinePath, "utf8")).resolves.toBe(
      `${JSON.stringify(report, null, 2)}\n`,
    );
  });

  test("continues to update previous.json without the bootstrap flag", async () => {
    const directory = await mkdtemp(join(tmpdir(), "esxtop-previous-baseline-"));
    temporaryDirectories.push(directory);
    const currentPath = join(directory, "current.json");
    const baselinePath = join(directory, "previous.json");
    const report = createFormalReport();
    await writePerfReport(report, currentPath);

    await updateBaseline({ currentPath, baselinePath });

    await expect(readFile(baselinePath, "utf8")).resolves.toBe(
      `${JSON.stringify(report, null, 2)}\n`,
    );
  });
});
