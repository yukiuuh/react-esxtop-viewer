import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  budgetRulesForProfile,
  compareFormalReportFiles,
  comparePerfReports,
  findCompatibilityIssues,
} from "./compare";
import { createMetricSummary, metricUnitForKey, writePerfReport } from "./report";
import { DEFAULT_SCENARIO_RUN_COUNTS } from "./scenarios";
import {
  PERF_REPORT_SCHEMA_VERSION,
  PERF_SCENARIO_IDS,
  TYPE_HOLE_RULES,
  PerfEnvironment,
  PerfMetricKey,
  PerfRunReport,
  PerfScenarioId,
  PerfScenarioReport,
} from "./types";
import { FORMAL_REQUIRED_METRICS } from "./update-baseline";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const environment: PerfEnvironment = {
  profile: "reference-chromium",
  os: "Debian GNU/Linux 12 (bookworm)",
  cpu: "Reference CPU",
  logicalCpuCount: 8,
  memoryBytes: 12 * 1024 * 1024 * 1024,
  sharedMemoryBytes: 2 * 1024 * 1024 * 1024,
  nodeVersion: "v24.4.1",
  chromiumVersion: "Chromium 1",
  headless: true,
  launchArgs: ["--enable-precise-memory-info"],
};

const metric = (key: PerfMetricKey, samples: readonly number[]) =>
  createMetricSummary(
    key,
    key.endsWith("bytes") ? "bytes" : key.endsWith("count") ? "count" : "milliseconds",
    samples,
  );

const scenario = (
  id: PerfScenarioId,
  metrics: readonly ReturnType<typeof metric>[],
): PerfScenarioReport => ({
  id,
  name: id,
  warmupRuns: 1,
  measuredRuns: 5,
  metrics,
});

const createQueueReport = (commit: string, multiplier: number): PerfRunReport => ({
  schemaVersion: PERF_REPORT_SCHEMA_VERSION,
  generatedAt: "2026-08-30T00:00:00.000Z",
  commit,
  fixture: {
    sha256: "fixture",
    fileSizeBytes: 1,
    rowCount: 1,
    fieldCount: 2,
  },
  environment,
  provenance: {
    baseURL: "http://127.0.0.1:4173",
    buildId: "00000000-0000-4000-8000-000000000000",
    buildArtifactSha256: "a".repeat(64),
    revisionSource: "explicit",
  },
  configuration: {
    warmupRuns: 1,
    scenarioRunCounts: {
      R1: 5,
      R2: 5,
      R3: 10,
      R4: 10,
      R5: 10,
      R6: 5,
      R7: 5,
      R8: 5,
      R9: 10,
    },
    observedWorkerConcurrency: 1,
    budgetProfile: "queue",
  },
  scenarios: [
    scenario("R1", [metric("load.session.durationMs", [100 * multiplier])]),
    scenario("R2", [
      metric("heap.totalPeak.bytes", [1000 * multiplier]),
      metric("worker.active.count", [1]),
    ]),
    scenario("R6", [
      metric("load.abort.durationMs", [90]),
      metric("load.staleCommit.count", [0]),
      metric("load.replacementOwnsFinal.count", [1]),
    ]),
    scenario("R7", [metric("worker.remaining.count", [0]), metric("dataset.remaining.count", [0])]),
  ],
  typeHoleAudit: null,
});

const createFormalReport = (): PerfRunReport => {
  const queueReport = createQueueReport("formal", 1);
  return {
    ...queueReport,
    fixture: {
      sha256: "aed77252812e19b4e46736243a3a7d9814d97be610276e0028860c6c409ea431",
      fileSizeBytes: 91_502_707,
      rowCount: 100,
      fieldCount: 128_957,
    },
    environment: {
      ...queueReport.environment,
      cpu: "Intel(R) Xeon(R) Gold 6140 CPU @ 2.30GHz",
      chromiumVersion: "151.0.7922.34",
    },
    configuration: {
      ...queueReport.configuration,
      scenarioRunCounts: DEFAULT_SCENARIO_RUN_COUNTS,
      observedWorkerConcurrency: 2,
      budgetProfile: "standard",
    },
    scenarios: PERF_SCENARIO_IDS.map((id) => {
      const measuredRuns = DEFAULT_SCENARIO_RUN_COUNTS[id];
      return {
        id,
        name: id,
        warmupRuns: 1,
        measuredRuns,
        metrics: FORMAL_REQUIRED_METRICS[id].map((key) =>
          createMetricSummary(
            key,
            metricUnitForKey(key),
            Array.from({ length: measuredRuns }, () =>
              key === "worker.active.count" && id === "R2" ? 2 : 1,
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
  };
};

describe("performance comparison", () => {
  test("passes the queue profile when every threshold is met", () => {
    const base = createQueueReport("base", 1);
    const current = createQueueReport("current", 0.8);

    const comparison = comparePerfReports(base, current, "queue");

    expect(comparison.compatible).toBe(true);
    expect(comparison.passed).toBe(true);
    expect(comparison.checks.every((check) => check.status === "passed")).toBe(true);
  });

  test("fails when a required budget metric is missing", () => {
    const base = createQueueReport("base", 1);
    const current = {
      ...createQueueReport("current", 0.8),
      scenarios: [scenario("R1", [metric("load.session.durationMs", [80])])],
    };

    const comparison = comparePerfReports(base, current, "queue");

    expect(comparison.passed).toBe(false);
    expect(comparison.checks.some((check) => check.status === "missing")).toBe(true);
  });

  test("fails the queue ownership gates for stale or overwritten replacement commits", () => {
    const base = createQueueReport("base", 1);
    const current = {
      ...createQueueReport("current", 0.8),
      scenarios: [
        ...createQueueReport("current", 0.8).scenarios.filter((candidate) => candidate.id !== "R6"),
        scenario("R6", [
          metric("load.abort.durationMs", [90]),
          metric("load.staleCommit.count", [1]),
          metric("load.replacementOwnsFinal.count", [0]),
        ]),
      ],
    };

    const comparison = comparePerfReports(base, current, "queue");

    expect(comparison.passed).toBe(false);
    expect(
      comparison.checks.filter((check) => check.status === "failed").map((check) => check.ruleId),
    ).toEqual(
      expect.arrayContaining([
        "cancellation-r6-no-stale-commits",
        "cancellation-r6-replacement-owns-final",
      ]),
    );
  });

  test("separates cancellation gates from single-worker queue gates", () => {
    const ruleIds = budgetRulesForProfile("cancellation").map((rule) => rule.id);

    expect(ruleIds).toEqual(
      expect.arrayContaining([
        "standard-r1-load-median",
        "standard-r7-retained-heap",
        "cancellation-r6-abort-latency",
        "cancellation-r7-no-workers-after-clear",
        "cancellation-r7-no-datasets-after-clear",
      ]),
    );
    expect(ruleIds).not.toEqual(
      expect.arrayContaining(["queue-r2-peak-heap", "queue-maximum-active-workers"]),
    );
  });

  test("includes cancellation cleanup gates in the cumulative profile", () => {
    const ruleIds = budgetRulesForProfile("all").map((rule) => rule.id);

    expect(ruleIds).toEqual(
      expect.arrayContaining([
        "cancellation-r7-no-workers-after-clear",
        "cancellation-r7-no-datasets-after-clear",
      ]),
    );
  });

  test("rejects comparisons from different CPUs", () => {
    const base = createQueueReport("base", 1);
    const current = {
      ...createQueueReport("current", 0.8),
      environment: { ...environment, cpu: "Different CPU" },
    };

    expect(findCompatibilityIssues(base, current)).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: "environment.cpu" })]),
    );
    expect(comparePerfReports(base, current, "queue").passed).toBe(false);
  });

  test("rejects a different shared-memory capacity", () => {
    const base = createQueueReport("base", 1);
    const current = {
      ...createQueueReport("current", 0.8),
      environment: { ...environment, sharedMemoryBytes: 1024 * 1024 * 1024 },
    };

    expect(findCompatibilityIssues(base, current)).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: "environment.sharedMemoryBytes" })]),
    );
  });

  test("rejects a different served base URL", () => {
    const base = createQueueReport("base", 1);
    const current = {
      ...createQueueReport("current", 0.8),
      provenance: {
        ...createQueueReport("current", 0.8).provenance,
        baseURL: "http://127.0.0.1:4174",
      },
    };

    expect(findCompatibilityIssues(base, current)).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: "provenance.baseURL" })]),
    );
  });

  test("treats observed Worker concurrency as a measured outcome", () => {
    const base = {
      ...createQueueReport("base", 1),
      configuration: {
        ...createQueueReport("base", 1).configuration,
        observedWorkerConcurrency: 2,
      },
    };
    const current = createQueueReport("current", 0.8);

    expect(findCompatibilityIssues(base, current)).toEqual([]);
    expect(comparePerfReports(base, current, "queue").passed).toBe(true);
  });

  test("fails the queue gate when any scenario observes a second Worker", () => {
    const base = createQueueReport("base", 1);
    const current = createQueueReport("current", 0.8);
    const reportWithOverlap: PerfRunReport = {
      ...current,
      configuration: { ...current.configuration, observedWorkerConcurrency: 2 },
    };

    const comparison = comparePerfReports(base, reportWithOverlap, "queue");

    expect(
      comparison.checks.find((check) => check.ruleId === "queue-maximum-active-workers"),
    ).toEqual(expect.objectContaining({ status: "failed", currentValue: 2, limitValue: 1 }));
    expect(comparison.passed).toBe(false);
  });

  test("evaluates column transfer equality and zero main-thread conversion", () => {
    const base: PerfRunReport = {
      ...createQueueReport("base", 1),
      configuration: { ...createQueueReport("base", 1).configuration, budgetProfile: "column" },
      scenarios: [
        scenario("R1", [
          metric("heap.mainThreadPeak.bytes", [1000]),
          metric("load.session.durationMs", [100]),
        ]),
        scenario("R2", [metric("heap.totalPeak.bytes", [1000])]),
      ],
    };
    const current: PerfRunReport = {
      ...base,
      commit: "current",
      scenarios: [
        scenario("R1", [
          metric("heap.mainThreadPeak.bytes", [750]),
          metric("load.session.durationMs", [110]),
          metric("worker.transfer.bytes", [800]),
          metric("worker.numericBuffer.bytes", [800]),
          metric("main.columnConversion.durationMs", [0]),
        ]),
        scenario("R2", [metric("heap.totalPeak.bytes", [700])]),
      ],
    };

    expect(comparePerfReports(base, current, "column").passed).toBe(true);
  });

  test("evaluates Plotly listener and retained-heap invariants", () => {
    const base: PerfRunReport = {
      ...createQueueReport("base", 1),
      configuration: { ...createQueueReport("base", 1).configuration, budgetProfile: "plotly" },
      scenarios: [
        scenario("R3", [metric("chart.afterPlot.durationMs", [100])]),
        scenario("R4", [metric("chart.afterPlot.durationMs", [200])]),
      ],
    };
    const current: PerfRunReport = {
      ...base,
      commit: "current",
      scenarios: [
        scenario("R3", [metric("chart.afterPlot.durationMs", [105])]),
        scenario("R4", [metric("chart.afterPlot.durationMs", [210])]),
        scenario("R8", [
          metric("chart.listener.count", [1]),
          metric("chart.listener.remaining.count", [0]),
          metric("chart.instance.count", [1]),
          metric("heap.cycle1Retained.bytes", [100]),
          metric("heap.cycle3Retained.bytes", [105]),
        ]),
      ],
    };

    expect(comparePerfReports(base, current, "plotly").passed).toBe(true);
  });

  test("checks R8 retained heap as paired cycle samples", () => {
    const base = createQueueReport("base", 1);
    const current: PerfRunReport = {
      ...base,
      commit: "current",
      configuration: { ...base.configuration, budgetProfile: "plotly" },
      scenarios: [
        scenario("R3", [metric("chart.afterPlot.durationMs", [100])]),
        scenario("R4", [metric("chart.afterPlot.durationMs", [100])]),
        scenario("R8", [
          metric("chart.listener.count", [1, 1]),
          metric("chart.listener.remaining.count", [0, 0]),
          metric("chart.instance.count", [1, 1]),
          metric("heap.cycle1Retained.bytes", [100, 1000]),
          metric("heap.cycle3Retained.bytes", [106, 100]),
        ]),
      ],
    };

    const comparison = comparePerfReports(base, current, "plotly");

    expect(comparison.passed).toBe(false);
    expect(
      comparison.checks.find((check) => check.ruleId === "plotly-r8-retained-heap")?.status,
    ).toBe("failed");
  });

  test("keeps partial reports available to programmatic budget evaluation", () => {
    const base = createQueueReport("base", 1);
    const current = createQueueReport("current", 0.8);

    expect(base.scenarios).toHaveLength(4);
    expect(comparePerfReports(base, current, "queue").passed).toBe(true);
  });
});

describe("performance comparison CLI report guard", () => {
  test("rejects a partial base report before writing comparison output", async () => {
    const directory = await mkdtemp(join(tmpdir(), "esxtop-compare-partial-base-"));
    temporaryDirectories.push(directory);
    const formalPath = join(directory, "formal.json");
    const formal = createFormalReport();
    const partialPath = join(directory, "partial-base.json");
    const outputPath = join(directory, "comparison.json");
    await writePerfReport(formal, formalPath);
    await writePerfReport({ ...formal, scenarios: formal.scenarios.slice(0, 1) }, partialPath);

    await expect(
      compareFormalReportFiles({
        basePath: partialPath,
        currentPath: formalPath,
        outputPath,
        profile: "standard",
      }),
    ).rejects.toThrow("exactly 9 R1-R9");
    await expect(access(outputPath)).rejects.toBeDefined();
  });

  test("rejects a partial current report before writing comparison output", async () => {
    const directory = await mkdtemp(join(tmpdir(), "esxtop-compare-partial-current-"));
    temporaryDirectories.push(directory);
    const formalPath = join(directory, "formal.json");
    const formal = createFormalReport();
    const partialPath = join(directory, "partial-current.json");
    const outputPath = join(directory, "comparison.json");
    await writePerfReport(formal, formalPath);
    await writePerfReport({ ...formal, scenarios: formal.scenarios.slice(0, 1) }, partialPath);

    await expect(
      compareFormalReportFiles({
        basePath: formalPath,
        currentPath: partialPath,
        outputPath,
        profile: "standard",
      }),
    ).rejects.toThrow("exactly 9 R1-R9");
    await expect(access(outputPath)).rejects.toBeDefined();
  });
});
