import { monitoringSummary } from "./monitor";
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
  nodeVersion: "v24.24.0",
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
    scenario("R3", [
      metric("chart.afterPlot.durationMs", [100 * multiplier]),
      metric("chart.series.count", [1]),
      metric("chart.point.count", [100]),
      metric("chart.afterPlotShapeMismatch.count", [0]),
    ]),
    scenario("R4", [
      metric("chart.afterPlot.durationMs", [200 * multiplier]),
      metric("chart.series.count", [24]),
      metric("chart.point.count", [2_400]),
      metric("chart.afterPlotShapeMismatch.count", [0]),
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
              key === "worker.active.count" && id === "R2"
                ? 2
                : key === "load.staleCommit.count" || key.endsWith(".remaining.count")
                  ? 0
                  : 1,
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
  test("enforces deterministic split interaction and chart lifecycle in the standard profile", () => {
    const base = createFormalReport();
    const passingCurrent: PerfRunReport = {
      ...base,
      commit: "current",
      scenarios: base.scenarios.map((candidate) => {
        if (candidate.id !== "R3") return candidate;
        return {
          ...candidate,
          metrics: [
            ...candidate.metrics,
            metric(
              "split.positionCommit.count",
              Array.from({ length: candidate.measuredRuns }, () => 1),
            ),
          ],
        };
      }),
    };

    expect(comparePerfReports(base, passingCurrent, "standard").passed).toBe(true);

    const failingCurrent: PerfRunReport = {
      ...passingCurrent,
      scenarios: passingCurrent.scenarios.map((candidate) => {
        if (candidate.id === "R3") {
          return {
            ...candidate,
            metrics: candidate.metrics.map((candidateMetric) => {
              if (candidateMetric.key === "split.positionCommit.count") {
                return metric(candidateMetric.key, [0, 2, ...candidateMetric.samples.slice(2)]);
              }
              if (candidateMetric.key === "chart.resize.count") {
                return metric(candidateMetric.key, [0, 2, ...candidateMetric.samples.slice(2)]);
              }
              return candidateMetric;
            }),
          };
        }
        if (candidate.id === "R8") {
          return {
            ...candidate,
            metrics: candidate.metrics.map((candidateMetric) => {
              if (candidateMetric.key === "chart.instance.count") {
                return metric(candidateMetric.key, [2, ...candidateMetric.samples.slice(1)]);
              }
              if (candidateMetric.key === "chart.listener.remaining.count") {
                return metric(candidateMetric.key, [1, ...candidateMetric.samples.slice(1)]);
              }
              return candidateMetric;
            }),
          };
        }
        return candidate;
      }),
    };
    const comparison = comparePerfReports(base, failingCurrent, "standard");

    expect(comparison.passed).toBe(false);
    expect(
      comparison.checks.filter((check) => check.status === "failed").map((check) => check.ruleId),
    ).toEqual(
      expect.arrayContaining([
        "standard-r3-split-position-commit-maximum",
        "standard-r3-split-position-commit-minimum",
        "standard-r3-chart-resize-maximum",
        "standard-r3-chart-resize-minimum",
        "standard-r8-listeners-per-instance",
        "standard-r8-listeners-released",
      ]),
    );
  });

  test("passes the queue profile when every threshold is met", () => {
    const base = createQueueReport("base", 1);
    const current = createQueueReport("current", 0.8);

    const comparison = comparePerfReports(base, current, "queue");

    expect(comparison.compatible).toBe(true);
    expect(comparison.passed).toBe(true);
    expect(comparison.checks.every((check) => check.status === "passed")).toBe(true);
  });

  test("allows exactly 5% R3 and R4 after-plot regressions with the expected chart shape", () => {
    const base = createQueueReport("base", 1);
    const current = {
      ...createQueueReport("current", 0.8),
      scenarios: createQueueReport("current", 0.8).scenarios.map((candidate) => {
        if (candidate.id === "R3") {
          return scenario("R3", [
            metric("chart.afterPlot.durationMs", [105]),
            metric("chart.series.count", [1]),
            metric("chart.point.count", [100]),
            metric("chart.afterPlotShapeMismatch.count", [0]),
          ]);
        }
        if (candidate.id === "R4") {
          return scenario("R4", [
            metric("chart.afterPlot.durationMs", [210]),
            metric("chart.series.count", [24]),
            metric("chart.point.count", [2_400]),
            metric("chart.afterPlotShapeMismatch.count", [0]),
          ]);
        }
        return candidate;
      }),
    };

    const comparison = comparePerfReports(base, current, "queue");

    expect(comparison.passed).toBe(true);
    expect(
      comparison.checks
        .filter(
          (check) => check.ruleId.startsWith("queue-r3-") || check.ruleId.startsWith("queue-r4-"),
        )
        .every((check) => check.status === "passed"),
    ).toBe(true);
  });

  test("fails queue R3 and R4 speed and chart-shape regressions", () => {
    const base = createQueueReport("base", 1);
    const current = {
      ...createQueueReport("current", 0.8),
      scenarios: createQueueReport("current", 0.8).scenarios.map((candidate) => {
        if (candidate.id === "R3") {
          return scenario("R3", [
            metric("chart.afterPlot.durationMs", [105.01]),
            metric("chart.series.count", [2]),
            metric("chart.point.count", [101]),
            metric("chart.afterPlotShapeMismatch.count", [1]),
          ]);
        }
        if (candidate.id === "R4") {
          return scenario("R4", [
            metric("chart.afterPlot.durationMs", [210.01]),
            metric("chart.series.count", [25]),
            metric("chart.point.count", [2_401]),
            metric("chart.afterPlotShapeMismatch.count", [1]),
          ]);
        }
        return candidate;
      }),
    };

    const comparison = comparePerfReports(base, current, "queue");

    expect(comparison.passed).toBe(false);
    expect(
      comparison.checks.filter((check) => check.status === "failed").map((check) => check.ruleId),
    ).toEqual(
      expect.arrayContaining([
        "queue-r3-after-plot",
        "queue-r4-after-plot",
        "queue-r3-series-count",
        "queue-r3-point-count",
        "queue-r4-series-count",
        "queue-r4-point-count",
      ]),
    );
  });

  test("fails when any queue chart run renders fewer series or points", () => {
    const base = createQueueReport("base", 1);
    const current = {
      ...createQueueReport("current", 0.8),
      scenarios: createQueueReport("current", 0.8).scenarios.map((candidate) => {
        if (candidate.id === "R3") {
          return scenario("R3", [
            metric("chart.afterPlot.durationMs", [80, 80]),
            metric("chart.series.count", [1, 0]),
            metric("chart.point.count", [100, 99]),
            metric("chart.afterPlotShapeMismatch.count", [0, 1]),
          ]);
        }
        if (candidate.id === "R4") {
          return scenario("R4", [
            metric("chart.afterPlot.durationMs", [160, 160]),
            metric("chart.series.count", [24, 23]),
            metric("chart.point.count", [2_400, 2_399]),
            metric("chart.afterPlotShapeMismatch.count", [0, 1]),
          ]);
        }
        return candidate;
      }),
    };

    const comparison = comparePerfReports(base, current, "queue");

    expect(comparison.passed).toBe(false);
    expect(
      comparison.checks.filter((check) => check.status === "failed").map((check) => check.ruleId),
    ).toEqual(
      expect.arrayContaining([
        "queue-r3-series-count-minimum",
        "queue-r3-point-count-minimum",
        "queue-r4-series-count-minimum",
        "queue-r4-point-count-minimum",
      ]),
    );
  });

  test("fails the exact chart-shape gate when an earlier after-plot mismatched", () => {
    const base = createQueueReport("base", 1);
    const currentReport = createQueueReport("current", 0.8);
    const current: PerfRunReport = {
      ...currentReport,
      scenarios: currentReport.scenarios.map((candidate) =>
        candidate.id === "R3"
          ? scenario("R3", [
              metric("chart.afterPlot.durationMs", [80]),
              metric("chart.series.count", [1]),
              metric("chart.point.count", [100]),
              metric("chart.afterPlotShapeMismatch.count", [1]),
            ])
          : candidate,
      ),
    };

    const comparison = comparePerfReports(base, current, "queue");

    expect(
      comparison.checks.find(
        (check) => check.ruleId === "queue-r3-after-plot-shape-mismatches",
      ),
    ).toEqual(expect.objectContaining({ status: "failed", currentValue: 1, limitValue: 0 }));
    expect(comparison.passed).toBe(false);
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

  test("keeps exact chart-shape gates in the Plotly profile", () => {
    const ruleIds = budgetRulesForProfile("plotly").map((rule) => rule.id);

    expect(ruleIds).toEqual(
      expect.arrayContaining([
        "plotly-r3-series-count-maximum",
        "plotly-r3-series-count-minimum",
        "plotly-r3-point-count-maximum",
        "plotly-r3-point-count-minimum",
        "plotly-r3-after-plot-shape-mismatches",
        "plotly-r4-series-count-maximum",
        "plotly-r4-series-count-minimum",
        "plotly-r4-point-count-maximum",
        "plotly-r4-point-count-minimum",
        "plotly-r4-after-plot-shape-mismatches",
      ]),
    );
  });

  test("enforces inclusive tree, heap, and exact chart boundaries", () => {
    const baseReport = createQueueReport("base", 1);
    const base: PerfRunReport = {
      ...baseReport,
      scenarios: [
        scenario("R1", [
          metric("worker.buildTree.durationMs", [100]),
          metric("heap.peak.bytes", [100]),
        ]),
        ...baseReport.scenarios.filter(
          (candidate) => candidate.id === "R3" || candidate.id === "R4",
        ),
      ],
    };
    const current: PerfRunReport = {
      ...base,
      commit: "current",
      scenarios: [
        scenario("R1", [
          metric("worker.buildTree.durationMs", [85]),
          metric("worker.buildTree.count", [1]),
          metric("heap.peak.bytes", [105]),
        ]),
        scenario("R3", [
          metric("chart.afterPlot.durationMs", [105]),
          metric("chart.series.count", [1]),
          metric("chart.point.count", [100]),
          metric("chart.afterPlotShapeMismatch.count", [0]),
        ]),
        scenario("R4", [
          metric("chart.afterPlot.durationMs", [210]),
          metric("chart.series.count", [24]),
          metric("chart.point.count", [2_400]),
          metric("chart.afterPlotShapeMismatch.count", [0]),
        ]),
      ],
    };

    expect(comparePerfReports(base, current, "tree").passed).toBe(true);

    const regressed: PerfRunReport = {
      ...current,
      scenarios: current.scenarios.map((candidate) => {
        if (candidate.id === "R1") {
          return scenario("R1", [
            metric("worker.buildTree.durationMs", [85.01]),
            metric("worker.buildTree.count", [0, 2]),
            metric("heap.peak.bytes", [105.01]),
          ]);
        }
        if (candidate.id === "R3") {
          return scenario("R3", [
            metric("chart.afterPlot.durationMs", [105.01]),
            metric("chart.series.count", [0, 2]),
            metric("chart.point.count", [99, 101]),
            metric("chart.afterPlotShapeMismatch.count", [1]),
          ]);
        }
        return scenario("R4", [
          metric("chart.afterPlot.durationMs", [210.01]),
          metric("chart.series.count", [23, 25]),
          metric("chart.point.count", [2_399, 2_401]),
          metric("chart.afterPlotShapeMismatch.count", [1]),
        ]);
      }),
    };

    const failedRuleIds = comparePerfReports(base, regressed, "tree").checks
      .filter((check) => check.status === "failed")
      .map((check) => check.ruleId);
    expect(failedRuleIds).toEqual(
      expect.arrayContaining([
        "tree-build-median",
        "tree-r1-peak-heap",
        "tree-r1-build-count-maximum",
        "tree-r1-build-count-minimum",
        "tree-r3-after-plot",
        "tree-r4-after-plot",
        "tree-r3-series-count-maximum",
        "tree-r3-series-count-minimum",
        "tree-r3-point-count-maximum",
        "tree-r3-point-count-minimum",
        "tree-r3-after-plot-shape-mismatches",
        "tree-r4-series-count-maximum",
        "tree-r4-series-count-minimum",
        "tree-r4-point-count-maximum",
        "tree-r4-point-count-minimum",
        "tree-r4-after-plot-shape-mismatches",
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

  test.each([
    { layout: "dense", bytes: 103_165_600 },
    { layout: "packed", bytes: 27_578_228 },
  ])("checks exact $layout columns and schema reuse", ({ layout, bytes }) => {
    const base: PerfRunReport = {
      ...createQueueReport("base", 1),
      configuration: { ...createQueueReport("base", 1).configuration, budgetProfile: "column" },
      scenarios: [
        scenario("R1", [
          metric("heap.mainThreadPeak.bytes", [1000]),
          metric("load.session.durationMs", [100]),
          metric("longTask.durationMs", [100]),
        ]),
        scenario("R2", [metric("heap.totalPeak.bytes", [1000])]),
        scenario("R3", [metric("chart.afterPlot.durationMs", [100])]),
        scenario("R4", [metric("chart.afterPlot.durationMs", [200])]),
        scenario("R7", [metric("heap.retained.bytes", [1000])]),
      ],
    };
    const current: PerfRunReport = {
      ...base,
      commit: "current",
      configuration:
        layout === "packed"
          ? { ...base.configuration, columnStorage: "packed-v1" }
          : base.configuration,
      scenarios: [
        scenario("R1", [
          metric("heap.mainThreadPeak.bytes", [750]),
          metric("load.session.durationMs", [105]),
          metric("longTask.durationMs", [105]),
          metric("worker.active.count", [1]),
          metric("worker.buildTree.count", [1]),
          metric("worker.transfer.bytes", [bytes]),
          metric("worker.numericBuffer.bytes", [bytes]),
          metric("main.columnConversion.durationMs", [0]),
          metric("worker.buildColumns.durationMs", [10]),
        ]),
        scenario("R2", [
          metric("heap.totalPeak.bytes", [700]),
          metric("worker.active.count", [1]),
          metric("worker.buildTree.count", [1]),
          metric("worker.transfer.bytes", [2 * bytes]),
          metric("worker.numericBuffer.bytes", [2 * bytes]),
        ]),
        scenario("R3", [
          metric("chart.afterPlot.durationMs", [105]),
          metric("chart.series.count", [1]),
          metric("chart.point.count", [100]),
          metric("chart.afterPlotShapeMismatch.count", [0]),
        ]),
        scenario("R4", [
          metric("chart.afterPlot.durationMs", [210]),
          metric("chart.series.count", [24]),
          metric("chart.point.count", [2_400]),
          metric("chart.afterPlotShapeMismatch.count", [0]),
        ]),
        scenario("R6", [
          metric("load.abort.durationMs", [90]),
          metric("load.staleCommit.count", [0]),
          metric("load.replacementOwnsFinal.count", [1]),
        ]),
        scenario("R7", [
          metric("worker.remaining.count", [0]),
          metric("dataset.remaining.count", [0]),
          metric("heap.retained.bytes", [1050]),
        ]),
        scenario("R8", [
          metric("heap.cycle1Retained.bytes", [1000]),
          metric("heap.cycle3Retained.bytes", [1050]),
        ]),
      ],
    };

    expect(comparePerfReports(base, current, "column").passed).toBe(true);
    const wrongLayout: PerfRunReport = {
      ...current,
      configuration:
        layout === "dense"
          ? { ...base.configuration, columnStorage: "packed-v1" }
          : base.configuration,
    };
    const checks = comparePerfReports(base, wrongLayout, "column").checks;
    expect(checks.filter(({ status }) => status === "failed")).toHaveLength(4);
  });

  test("rejects extra or missing field-tree builds in R1 and R2", () => {
    const base = createQueueReport("base", 1);
    const currentReport = createQueueReport("current", 0.8);
    const current: PerfRunReport = {
      ...currentReport,
      scenarios: currentReport.scenarios.map((candidate) => {
        if (candidate.id === "R1") {
          return scenario("R1", [
            metric("load.session.durationMs", [80]),
            metric("worker.buildTree.count", [1, 2]),
          ]);
        }
        if (candidate.id === "R2") {
          return scenario("R2", [
            metric("heap.totalPeak.bytes", [700]),
            metric("worker.buildTree.count", [0, 1]),
          ]);
        }
        return candidate;
      }),
    };

    const checks = comparePerfReports(base, current, "column").checks;

    expect(
      checks
        .filter((check) => check.ruleId.includes("build-tree-count"))
        .map(({ ruleId, status }) => ({ ruleId, status })),
    ).toEqual([
      { ruleId: "column-r1-build-tree-count-maximum", status: "failed" },
      { ruleId: "column-r1-build-tree-count-minimum", status: "passed" },
      { ruleId: "column-r2-build-tree-count-maximum", status: "passed" },
      { ruleId: "column-r2-build-tree-count-minimum", status: "failed" },
    ]);
  });

  test("rejects an R2 transfer total that differs from its numeric buffers", () => {
    const base = createQueueReport("base", 1);
    const currentReport = createQueueReport("current", 0.8);
    const current: PerfRunReport = {
      ...currentReport,
      scenarios: currentReport.scenarios.map((candidate) =>
        candidate.id === "R2"
          ? scenario("R2", [
              metric("heap.totalPeak.bytes", [700]),
              metric("worker.transfer.bytes", [1_600]),
              metric("worker.numericBuffer.bytes", [1_592]),
            ])
          : candidate,
      ),
    };

    expect(
      comparePerfReports(base, current, "column").checks.find(
        (check) => check.ruleId === "column-r2-transfer-bytes",
      ),
    ).toEqual(expect.objectContaining({ status: "failed" }));
  });

  test("rejects equal R2 byte totals when one real-fixture transfer is missing", () => {
    const base = createQueueReport("base", 1);
    const currentReport = createQueueReport("current", 0.8);
    const current: PerfRunReport = {
      ...currentReport,
      scenarios: currentReport.scenarios.map((candidate) =>
        candidate.id === "R2"
          ? scenario("R2", [
              metric("heap.totalPeak.bytes", [700]),
              metric("worker.transfer.bytes", [103_165_600]),
              metric("worker.numericBuffer.bytes", [103_165_600]),
            ])
          : candidate,
      ),
    };

    const checks = comparePerfReports(base, current, "column").checks;
    expect(checks.find((check) => check.ruleId === "column-r2-transfer-bytes")).toEqual(
      expect.objectContaining({ status: "passed" }),
    );
    expect(
      checks
        .filter((check) => check.ruleId.startsWith("column-r2-transfer-bytes-exact-"))
        .map(({ status }) => status),
    ).toEqual(["failed", "failed"]);
  });

  test("requires R1 and R2 to actually observe exactly one Worker in the column profile", () => {
    const base = createQueueReport("base", 1);
    const currentReport = createQueueReport("current", 0.8);
    const current: PerfRunReport = {
      ...currentReport,
      configuration: { ...currentReport.configuration, observedWorkerConcurrency: 0 },
      scenarios: currentReport.scenarios.map((candidate) => {
        if (candidate.id === "R1") {
          return scenario("R1", [
            metric("load.session.durationMs", [80]),
            metric("worker.active.count", [0]),
          ]);
        }
        if (candidate.id === "R2") {
          return scenario("R2", [
            metric("heap.totalPeak.bytes", [700]),
            metric("worker.active.count", [0]),
          ]);
        }
        return candidate;
      }),
    };

    const comparison = comparePerfReports(base, current, "column");

    expect(
      comparison.checks
        .filter(
          (check) =>
            check.ruleId.startsWith("column-r1-active-worker") ||
            check.ruleId.startsWith("column-r2-active-worker"),
        )
        .map(({ ruleId, status }) => ({ ruleId, status })),
    ).toEqual([
      { ruleId: "column-r1-active-worker-maximum", status: "failed" },
      { ruleId: "column-r1-active-worker-minimum", status: "failed" },
      { ruleId: "column-r2-active-worker-maximum", status: "failed" },
      { ruleId: "column-r2-active-worker-minimum", status: "failed" },
    ]);
    expect(
      comparison.checks.find((check) => check.ruleId === "column-maximum-active-workers"),
    ).toEqual(expect.objectContaining({ status: "passed", currentValue: 0 }));
    expect(comparison.passed).toBe(false);
  });

  test("keeps queue, cancellation, and metric-switch gates in the integrated column profile", () => {
    const ruleIds = budgetRulesForProfile("column").map((rule) => rule.id);

    expect(ruleIds).toEqual(
      expect.arrayContaining([
        "column-r1-load-median",
        "column-r1-active-worker-minimum",
        "column-r2-active-worker-minimum",
        "column-r1-build-tree-count-minimum",
        "column-r2-build-tree-count-minimum",
        "column-r2-transfer-bytes",
        "column-r1-transfer-bytes-exact-maximum",
        "column-r2-transfer-bytes-exact-minimum",
        "column-worker-build-columns-measured",
        "column-r3-after-plot",
        "column-r4-after-plot",
        "column-r3-series-count",
        "column-r4-point-count",
        "column-r3-after-plot-shape-mismatches",
        "column-r4-after-plot-shape-mismatches",
        "column-r1-max-long-task",
        "column-r7-retained-heap",
        "column-maximum-active-workers",
        "cancellation-r6-abort-latency",
        "cancellation-r7-no-workers-after-clear",
      ]),
    );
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
        scenario("R3", [
          metric("chart.afterPlot.durationMs", [105]),
          metric("chart.series.count", [1]),
          metric("chart.point.count", [100]),
          metric("chart.afterPlotShapeMismatch.count", [0]),
        ]),
        scenario("R4", [
          metric("chart.afterPlot.durationMs", [210]),
          metric("chart.series.count", [24]),
          metric("chart.point.count", [2_400]),
          metric("chart.afterPlotShapeMismatch.count", [0]),
        ]),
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
        scenario("R3", [
          metric("chart.afterPlot.durationMs", [100]),
          metric("chart.series.count", [1]),
          metric("chart.point.count", [100]),
          metric("chart.afterPlotShapeMismatch.count", [0]),
        ]),
        scenario("R4", [
          metric("chart.afterPlot.durationMs", [100]),
          metric("chart.series.count", [24]),
          metric("chart.point.count", [2_400]),
          metric("chart.afterPlotShapeMismatch.count", [0]),
        ]),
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

    expect(base.scenarios.map((candidate) => candidate.id)).toEqual([
      "R1",
      "R2",
      "R3",
      "R4",
      "R6",
      "R7",
    ]);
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
    ).rejects.toThrow("exactly 8 R1-R8");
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
    ).rejects.toThrow("exactly 8 R1-R8");
    await expect(access(outputPath)).rejects.toBeDefined();
  });
});

test("monitoring compares paired medians without enforcing a speed threshold", () => {
  const base = createFormalReport();
  const slower = {
    ...base,
    scenarios: base.scenarios.map((s) => ({
      ...s,
      metrics: s.metrics.map((m) => metric(m.key, [2])),
    })),
  };
  expect(monitoringSummary(base, slower)).toContain(
    "| R1 | load.session.durationMs | 1.00 | 2.00 | 100.0% |",
  );
  expect(() =>
    monitoringSummary(base, { ...base, environment: { ...base.environment, cpu: "different" } }),
  ).toThrow("environment.cpu");
  expect(monitoringSummary(null, base)).toContain(`Chromium ${base.environment.chromiumVersion}`);
  expect(() =>
    monitoringSummary(base, {
      ...base,
      environment: { ...base.environment, chromiumVersion: "different" },
    }),
  ).toThrow("environment.chromiumVersion");
});

test("monitoring keeps paired rows and standalone measurements after scenario failures", () => {
  const report = createFormalReport();
  const partial = { ...report, scenarios: report.scenarios.filter((s) => s.id !== "R6") };
  const summary = monitoringSummary(partial, report);
  expect(summary).toContain("| R6 | load.abort.durationMs | — | 1.00 | — |");
  expect(summary).toContain("| R7 | dataset.clear.durationMs | 1.00 | 1.00 | 0.0% |");
  expect(monitoringSummary(report, partial)).toContain(
    "| R6 | load.abort.durationMs | 1.00 | — | — |",
  );
  expect(monitoringSummary(null, report)).toContain(
    "| R1 | load.session.durationMs | — | 1.00 | — |",
  );
  const broken = { ...report, scenarios: report.scenarios.map((s) => ({ ...s, metrics: [] })) };
  expect(() => monitoringSummary(report, broken)).toThrow("Missing R1");
});

const dualReport = (ts: number, wasm: number): PerfRunReport => {
  const report = createFormalReport();
  const load = (value: number) =>
    scenario("R1", [
      metric("load.session.durationMs", [value]),
      metric("worker.numeric.durationMs", [value / 2]),
      metric("heap.totalPeak.bytes", [2 ** 20]),
      metric("worker.transfer.bytes", [2 ** 19]),
    ]);
  return {
    ...report,
    parserComparison: { defaultParser: "wasm", typescript: [load(ts)] },
    scenarios: [load(wasm)],
  };
};

test("CSV monitoring separates same-parser regressions, WASM savings and the default change", () => {
  const current = dualReport(8, 4);
  const output = monitoringSummary(dualReport(10, 5), current);
  expect(output).toContain("| R1 | Load ms | 10.00 | 5.00 | 8.00 | 4.00 |");
  expect(output).toContain("| R1 | Load ms | -20.0% | -20.0% | -50.0% |");
  expect(output).toContain("| R1 | Transfer MiB | 0.50 | 0.50 | 0.50 | 0.50 |");
  expect(output).not.toContain("worker.parseRows");
  expect(monitoringSummary(null, current)).toContain("| R1 | Load ms | — | — | 8.00 | 4.00 |");
});

test("a TS-only base supplies no WASM or numeric parse baseline", () => {
  const base: PerfRunReport = {
    ...createFormalReport(),
    parserComparison: { defaultParser: "ts-only", typescript: [] },
    scenarios: [
      scenario("R1", [
        metric("load.session.durationMs", [20]),
        metric("worker.parseRows.durationMs", [10]),
      ]),
    ],
  };
  const output = monitoringSummary(base, dualReport(8, 4));
  expect(output).toContain("| R1 | Load ms | 20.00 | — | 8.00 | 4.00 |");
  expect(output).toContain("| R1 | Load ms | -60.0% | -80.0% | -50.0% |");
  expect(output).toContain("| R1 | Numeric parse ms | — | — | 4.00 | 2.00 |");
});

test("missing WASM measurements never substitute TS as the default", () => {
  const output = monitoringSummary(dualReport(10, 5), { ...dualReport(8, 4), scenarios: [] });
  expect(output).toContain("| R1 | Load ms | 10.00 | 5.00 | 8.00 | — |");
  expect(output).toContain("| R1 | Load ms | -20.0% | — | — |");
});
