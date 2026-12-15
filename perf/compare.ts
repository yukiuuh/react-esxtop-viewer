import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { pathToFileURL } from "node:url";
import { DENSE_FIXTURE_BYTES, PACKED_FIXTURE_BYTES } from "./fixtureStorage";
import { findMetric, readPerfReport } from "./report";
import { assertFormalBaselineReport } from "./update-baseline";
import {
  PERF_COMPARISON_SCHEMA_VERSION,
  PERF_SCENARIO_IDS,
  PerfBudgetCheckResult,
  PerfBudgetProfile,
  PerfBudgetRule,
  PerfComparisonReport,
  PerfCompatibilityField,
  PerfCompatibilityIssue,
  PerfMetricReference,
  PerfRunReport,
} from "./types";

const metricReference = (
  report: PerfMetricReference["report"],
  scenario: PerfMetricReference["scenario"],
  metric: PerfMetricReference["metric"],
  statistic: PerfMetricReference["statistic"],
): PerfMetricReference => ({ report, scenario, metric, statistic });

const currentReference = (
  scenario: PerfMetricReference["scenario"],
  metric: PerfMetricReference["metric"],
  statistic: PerfMetricReference["statistic"],
): PerfMetricReference => metricReference("current", scenario, metric, statistic);

const baseReference = (
  scenario: PerfMetricReference["scenario"],
  metric: PerfMetricReference["metric"],
  statistic: PerfMetricReference["statistic"],
): PerfMetricReference => metricReference("base", scenario, metric, statistic);

export const STANDARD_BUDGET_RULES = [
  {
    id: "standard-r1-load-median",
    description: "R1 load median regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R1", "load.session.durationMs", "median"),
    current: currentReference("R1", "load.session.durationMs", "median"),
    maxPercent: 5,
  },
  {
    id: "standard-r1-peak-heap",
    description: "R1 peak heap regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R1", "heap.peak.bytes", "max"),
    current: currentReference("R1", "heap.peak.bytes", "max"),
    maxPercent: 5,
  },
  {
    id: "standard-r3-after-plot",
    description: "R3 after-plot median regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R3", "chart.afterPlot.durationMs", "median"),
    current: currentReference("R3", "chart.afterPlot.durationMs", "median"),
    maxPercent: 5,
  },
  {
    id: "standard-r3-split-position-commit-maximum",
    description: "R3 commits exactly one split position in every run",
    kind: "exact-value",
    actual: currentReference("R3", "split.positionCommit.count", "max"),
    expectedValue: 1,
  },
  {
    id: "standard-r3-split-position-commit-minimum",
    description: "R3 never omits its split-position commit",
    kind: "exact-value",
    actual: currentReference("R3", "split.positionCommit.count", "min"),
    expectedValue: 1,
  },
  {
    id: "standard-r3-chart-resize-maximum",
    description: "R3 performs exactly one chart resize in every run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.resize.count", "max"),
    expectedValue: 1,
  },
  {
    id: "standard-r3-chart-resize-minimum",
    description: "R3 never omits its chart resize",
    kind: "exact-value",
    actual: currentReference("R3", "chart.resize.count", "min"),
    expectedValue: 1,
  },
  {
    id: "standard-r4-after-plot",
    description: "R4 after-plot median regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R4", "chart.afterPlot.durationMs", "median"),
    current: currentReference("R4", "chart.afterPlot.durationMs", "median"),
    maxPercent: 5,
  },
  {
    id: "standard-r1-max-long-task",
    description: "R1 maximum long task regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R1", "longTask.durationMs", "max"),
    current: currentReference("R1", "longTask.durationMs", "max"),
    maxPercent: 5,
  },
  {
    id: "standard-r7-retained-heap",
    description: "R7 retained heap regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R7", "heap.retained.bytes", "max"),
    current: currentReference("R7", "heap.retained.bytes", "max"),
    maxPercent: 5,
  },
  {
    id: "standard-r8-listeners-per-instance",
    description: "R8 chart listener counts equal chart instance counts for every run",
    kind: "equal-samples",
    left: {
      report: "current",
      scenario: "R8",
      metric: "chart.listener.count",
    },
    right: {
      report: "current",
      scenario: "R8",
      metric: "chart.instance.count",
    },
  },
  {
    id: "standard-r8-listeners-released",
    description: "R8 leaves no chart listeners after clear",
    kind: "exact-value",
    actual: currentReference("R8", "chart.listener.remaining.count", "max"),
    expectedValue: 0,
  },
] satisfies readonly PerfBudgetRule[];

export const CANCELLATION_BUDGET_RULES = [
  {
    id: "cancellation-r6-abort-latency",
    description: "R6 maximum abort latency is at most 100 ms",
    kind: "max-value",
    actual: currentReference("R6", "load.abort.durationMs", "max"),
    maxValue: 100,
  },
  {
    id: "cancellation-r6-no-stale-commits",
    description: "R6 has no stale dataset commits",
    kind: "exact-value",
    actual: currentReference("R6", "load.staleCommit.count", "max"),
    expectedValue: 0,
  },
  {
    id: "cancellation-r6-replacement-owns-final",
    description: "R6 replacement session owns the final dataset in every run",
    kind: "exact-value",
    actual: currentReference("R6", "load.replacementOwnsFinal.count", "min"),
    expectedValue: 1,
  },
  {
    id: "cancellation-r7-no-workers-after-clear",
    description: "R7 leaves no active Workers after clear",
    kind: "exact-value",
    actual: currentReference("R7", "worker.remaining.count", "max"),
    expectedValue: 0,
  },
  {
    id: "cancellation-r7-no-datasets-after-clear",
    description: "R7 leaves no datasets after clear",
    kind: "exact-value",
    actual: currentReference("R7", "dataset.remaining.count", "max"),
    expectedValue: 0,
  },
] satisfies readonly PerfBudgetRule[];

export const QUEUE_BUDGET_RULES = [
  {
    id: "queue-r1-load-median",
    description: "R1 load median regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R1", "load.session.durationMs", "median"),
    current: currentReference("R1", "load.session.durationMs", "median"),
    maxPercent: 5,
  },
  {
    id: "queue-r2-peak-heap",
    description: "R2 whole-container peak memory improves by at least 20%",
    kind: "min-improvement-percent",
    baseline: baseReference("R2", "heap.totalPeak.bytes", "max"),
    current: currentReference("R2", "heap.totalPeak.bytes", "max"),
    minPercent: 20,
  },
  {
    id: "queue-r3-after-plot",
    description: "R3 metric selection after-plot median regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R3", "chart.afterPlot.durationMs", "median"),
    current: currentReference("R3", "chart.afterPlot.durationMs", "median"),
    maxPercent: 5,
  },
  {
    id: "queue-r4-after-plot",
    description: "R4 grouped metric selection after-plot median regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R4", "chart.afterPlot.durationMs", "median"),
    current: currentReference("R4", "chart.afterPlot.durationMs", "median"),
    maxPercent: 5,
  },
  {
    id: "queue-r3-series-count",
    description: "R3 metric selection renders at most one series in every run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.series.count", "max"),
    expectedValue: 1,
  },
  {
    id: "queue-r3-series-count-minimum",
    description: "R3 metric selection renders at least one series in every run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.series.count", "min"),
    expectedValue: 1,
  },
  {
    id: "queue-r3-point-count",
    description: "R3 metric selection renders at most 100 points in every run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.point.count", "max"),
    expectedValue: 100,
  },
  {
    id: "queue-r3-point-count-minimum",
    description: "R3 metric selection renders at least 100 points in every run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.point.count", "min"),
    expectedValue: 100,
  },
  {
    id: "queue-r3-after-plot-shape-mismatches",
    description: "R3 has no missing or unexpected after-plot shapes within any run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.afterPlotShapeMismatch.count", "max"),
    expectedValue: 0,
  },
  {
    id: "queue-r4-series-count",
    description: "R4 grouped metric selection renders at most 24 series in every run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.series.count", "max"),
    expectedValue: 24,
  },
  {
    id: "queue-r4-series-count-minimum",
    description: "R4 grouped metric selection renders at least 24 series in every run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.series.count", "min"),
    expectedValue: 24,
  },
  {
    id: "queue-r4-point-count",
    description: "R4 grouped metric selection renders at most 2,400 points in every run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.point.count", "max"),
    expectedValue: 2_400,
  },
  {
    id: "queue-r4-point-count-minimum",
    description: "R4 grouped metric selection renders at least 2,400 points in every run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.point.count", "min"),
    expectedValue: 2_400,
  },
  {
    id: "queue-r4-after-plot-shape-mismatches",
    description: "R4 has no missing or unexpected after-plot shapes within any run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.afterPlotShapeMismatch.count", "max"),
    expectedValue: 0,
  },
  {
    id: "queue-maximum-active-workers",
    description: "Maximum active Worker count across all scenarios is 1",
    kind: "max-observed-worker-concurrency",
    maxValue: 1,
  },
  ...CANCELLATION_BUDGET_RULES,
] satisfies readonly PerfBudgetRule[];

const columnBudgetRules = (fixtureBytes: number): readonly PerfBudgetRule[] => [
  {
    id: "column-r1-main-thread-peak-heap",
    description: "R1 main-thread peak heap improves by at least 25%",
    kind: "min-improvement-percent",
    baseline: baseReference("R1", "heap.mainThreadPeak.bytes", "max"),
    current: currentReference("R1", "heap.mainThreadPeak.bytes", "max"),
    minPercent: 25,
  },
  {
    id: "column-r2-total-peak-heap",
    description: "R2 total peak heap improves by at least 30%",
    kind: "min-improvement-percent",
    baseline: baseReference("R2", "heap.totalPeak.bytes", "max"),
    current: currentReference("R2", "heap.totalPeak.bytes", "max"),
    minPercent: 30,
  },
  {
    id: "column-r1-load-median",
    description: "R1 load median regression is at most 5% for the integrated queue path",
    kind: "max-regression-percent",
    baseline: baseReference("R1", "load.session.durationMs", "median"),
    current: currentReference("R1", "load.session.durationMs", "median"),
    maxPercent: 5,
  },
  {
    id: "column-r1-active-worker-maximum",
    description: "R1 observes at most one active Worker in every run",
    kind: "exact-value",
    actual: currentReference("R1", "worker.active.count", "max"),
    expectedValue: 1,
  },
  {
    id: "column-r1-active-worker-minimum",
    description: "R1 observes an active Worker in every run",
    kind: "exact-value",
    actual: currentReference("R1", "worker.active.count", "min"),
    expectedValue: 1,
  },
  {
    id: "column-r2-active-worker-maximum",
    description: "R2 observes at most one active Worker in every run",
    kind: "exact-value",
    actual: currentReference("R2", "worker.active.count", "max"),
    expectedValue: 1,
  },
  {
    id: "column-r2-active-worker-minimum",
    description: "R2 observes an active Worker in every run",
    kind: "exact-value",
    actual: currentReference("R2", "worker.active.count", "min"),
    expectedValue: 1,
  },
  {
    id: "column-r1-build-tree-count-maximum",
    description: "R1 builds the field tree exactly once in every run",
    kind: "exact-value",
    actual: currentReference("R1", "worker.buildTree.count", "max"),
    expectedValue: 1,
  },
  {
    id: "column-r1-build-tree-count-minimum",
    description: "R1 never omits its one field-tree build",
    kind: "exact-value",
    actual: currentReference("R1", "worker.buildTree.count", "min"),
    expectedValue: 1,
  },
  {
    id: "column-r2-build-tree-count-maximum",
    description: "R2 reuses one schema and builds the field tree exactly once in every run",
    kind: "exact-value",
    actual: currentReference("R2", "worker.buildTree.count", "max"),
    expectedValue: 1,
  },
  {
    id: "column-r2-build-tree-count-minimum",
    description: "R2 never omits the first file's one field-tree build",
    kind: "exact-value",
    actual: currentReference("R2", "worker.buildTree.count", "min"),
    expectedValue: 1,
  },
  {
    id: "column-r1-transfer-bytes",
    description: "R1 transfer bytes equal numeric buffer byte lengths for every run",
    kind: "equal-samples",
    left: {
      report: "current",
      scenario: "R1",
      metric: "worker.transfer.bytes",
    },
    right: {
      report: "current",
      scenario: "R1",
      metric: "worker.numericBuffer.bytes",
    },
  },
  {
    id: "column-r2-transfer-bytes",
    description: "R2 transfer bytes equal numeric buffer byte lengths for every run",
    kind: "equal-samples",
    left: {
      report: "current",
      scenario: "R2",
      metric: "worker.transfer.bytes",
    },
    right: {
      report: "current",
      scenario: "R2",
      metric: "worker.numericBuffer.bytes",
    },
  },
  {
    id: "column-r1-transfer-bytes-exact-maximum",
    description: "R1 transfers one complete real-fixture numeric buffer in every run",
    kind: "exact-value",
    actual: currentReference("R1", "worker.transfer.bytes", "max"),
    expectedValue: fixtureBytes,
  },
  {
    id: "column-r1-transfer-bytes-exact-minimum",
    description: "R1 never omits bytes from its real-fixture numeric buffer",
    kind: "exact-value",
    actual: currentReference("R1", "worker.transfer.bytes", "min"),
    expectedValue: fixtureBytes,
  },
  {
    id: "column-r2-transfer-bytes-exact-maximum",
    description: "R2 transfers two complete real-fixture numeric buffers in every run",
    kind: "exact-value",
    actual: currentReference("R2", "worker.transfer.bytes", "max"),
    expectedValue: fixtureBytes * 2,
  },
  {
    id: "column-r2-transfer-bytes-exact-minimum",
    description: "R2 never omits either real-fixture numeric buffer",
    kind: "exact-value",
    actual: currentReference("R2", "worker.transfer.bytes", "min"),
    expectedValue: fixtureBytes * 2,
  },
  {
    id: "column-main-thread-conversion",
    description: "Main-thread column conversion duration is 0 ms",
    kind: "exact-value",
    actual: currentReference("R1", "main.columnConversion.durationMs", "max"),
    expectedValue: 0,
  },
  {
    id: "column-worker-build-columns-measured",
    description: "R1 records the Worker column-build phase",
    kind: "max-value",
    actual: currentReference("R1", "worker.buildColumns.durationMs", "max"),
    maxValue: Number.MAX_SAFE_INTEGER,
  },
  {
    id: "column-r3-after-plot",
    description: "R3 metric selection after-plot median regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R3", "chart.afterPlot.durationMs", "median"),
    current: currentReference("R3", "chart.afterPlot.durationMs", "median"),
    maxPercent: 5,
  },
  {
    id: "column-r4-after-plot",
    description: "R4 grouped metric selection after-plot median regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R4", "chart.afterPlot.durationMs", "median"),
    current: currentReference("R4", "chart.afterPlot.durationMs", "median"),
    maxPercent: 5,
  },
  {
    id: "column-r3-series-count",
    description: "R3 renders exactly one series in every run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.series.count", "max"),
    expectedValue: 1,
  },
  {
    id: "column-r3-series-count-minimum",
    description: "R3 renders at least one series in every run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.series.count", "min"),
    expectedValue: 1,
  },
  {
    id: "column-r3-point-count",
    description: "R3 renders exactly 100 points in every run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.point.count", "max"),
    expectedValue: 100,
  },
  {
    id: "column-r3-point-count-minimum",
    description: "R3 renders at least 100 points in every run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.point.count", "min"),
    expectedValue: 100,
  },
  {
    id: "column-r3-after-plot-shape-mismatches",
    description: "R3 has no missing or unexpected after-plot shapes within any run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.afterPlotShapeMismatch.count", "max"),
    expectedValue: 0,
  },
  {
    id: "column-r4-series-count",
    description: "R4 renders exactly 24 series in every run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.series.count", "max"),
    expectedValue: 24,
  },
  {
    id: "column-r4-series-count-minimum",
    description: "R4 renders at least 24 series in every run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.series.count", "min"),
    expectedValue: 24,
  },
  {
    id: "column-r4-point-count",
    description: "R4 renders exactly 2,400 points in every run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.point.count", "max"),
    expectedValue: 2_400,
  },
  {
    id: "column-r4-point-count-minimum",
    description: "R4 renders at least 2,400 points in every run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.point.count", "min"),
    expectedValue: 2_400,
  },
  {
    id: "column-r4-after-plot-shape-mismatches",
    description: "R4 has no missing or unexpected after-plot shapes within any run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.afterPlotShapeMismatch.count", "max"),
    expectedValue: 0,
  },
  {
    id: "column-r1-max-long-task",
    description: "R1 maximum long task regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R1", "longTask.durationMs", "max"),
    current: currentReference("R1", "longTask.durationMs", "max"),
    maxPercent: 5,
  },
  {
    id: "column-r7-retained-heap",
    description: "R7 retained heap regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R7", "heap.retained.bytes", "max"),
    current: currentReference("R7", "heap.retained.bytes", "max"),
    maxPercent: 5,
  },
  {
    id: "column-maximum-active-workers",
    description: "Maximum active Worker count across all scenarios is 1",
    kind: "max-observed-worker-concurrency",
    maxValue: 1,
  },
  ...CANCELLATION_BUDGET_RULES,
];

export const COLUMN_BUDGET_RULES = columnBudgetRules(PACKED_FIXTURE_BYTES);
const legacyColumnBudgetRules = columnBudgetRules(DENSE_FIXTURE_BYTES);

export const TREE_BUDGET_RULES = [
  {
    id: "tree-build-median",
    description: "R1 field-tree build median improves by at least 15%",
    kind: "min-improvement-percent",
    baseline: baseReference("R1", "worker.buildTree.durationMs", "median"),
    current: currentReference("R1", "worker.buildTree.durationMs", "median"),
    minPercent: 15,
  },
  {
    id: "tree-r1-peak-heap",
    description: "R1 peak heap regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R1", "heap.peak.bytes", "max"),
    current: currentReference("R1", "heap.peak.bytes", "max"),
    maxPercent: 5,
  },
  {
    id: "tree-r1-build-count-maximum",
    description: "R1 builds the field tree exactly once in every run",
    kind: "exact-value",
    actual: currentReference("R1", "worker.buildTree.count", "max"),
    expectedValue: 1,
  },
  {
    id: "tree-r1-build-count-minimum",
    description: "R1 never omits its one field-tree build",
    kind: "exact-value",
    actual: currentReference("R1", "worker.buildTree.count", "min"),
    expectedValue: 1,
  },
  {
    id: "tree-r3-after-plot",
    description: "R3 after-plot median regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R3", "chart.afterPlot.durationMs", "median"),
    current: currentReference("R3", "chart.afterPlot.durationMs", "median"),
    maxPercent: 5,
  },
  {
    id: "tree-r4-after-plot",
    description: "R4 after-plot median regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R4", "chart.afterPlot.durationMs", "median"),
    current: currentReference("R4", "chart.afterPlot.durationMs", "median"),
    maxPercent: 5,
  },
  {
    id: "tree-r3-series-count-maximum",
    description: "R3 renders exactly one series in every run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.series.count", "max"),
    expectedValue: 1,
  },
  {
    id: "tree-r3-series-count-minimum",
    description: "R3 never omits its one series",
    kind: "exact-value",
    actual: currentReference("R3", "chart.series.count", "min"),
    expectedValue: 1,
  },
  {
    id: "tree-r3-point-count-maximum",
    description: "R3 renders exactly 100 points in every run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.point.count", "max"),
    expectedValue: 100,
  },
  {
    id: "tree-r3-point-count-minimum",
    description: "R3 never omits any of its 100 points",
    kind: "exact-value",
    actual: currentReference("R3", "chart.point.count", "min"),
    expectedValue: 100,
  },
  {
    id: "tree-r3-after-plot-shape-mismatches",
    description: "R3 has no missing or unexpected after-plot shapes within any run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.afterPlotShapeMismatch.count", "max"),
    expectedValue: 0,
  },
  {
    id: "tree-r4-series-count-maximum",
    description: "R4 renders exactly 24 series in every run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.series.count", "max"),
    expectedValue: 24,
  },
  {
    id: "tree-r4-series-count-minimum",
    description: "R4 never omits any of its 24 series",
    kind: "exact-value",
    actual: currentReference("R4", "chart.series.count", "min"),
    expectedValue: 24,
  },
  {
    id: "tree-r4-point-count-maximum",
    description: "R4 renders exactly 2,400 points in every run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.point.count", "max"),
    expectedValue: 2_400,
  },
  {
    id: "tree-r4-point-count-minimum",
    description: "R4 never omits any of its 2,400 points",
    kind: "exact-value",
    actual: currentReference("R4", "chart.point.count", "min"),
    expectedValue: 2_400,
  },
  {
    id: "tree-r4-after-plot-shape-mismatches",
    description: "R4 has no missing or unexpected after-plot shapes within any run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.afterPlotShapeMismatch.count", "max"),
    expectedValue: 0,
  },
] satisfies readonly PerfBudgetRule[];

export const PLOTLY_BUDGET_RULES = [
  {
    id: "plotly-r3-after-plot",
    description: "R3 after-plot median regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R3", "chart.afterPlot.durationMs", "median"),
    current: currentReference("R3", "chart.afterPlot.durationMs", "median"),
    maxPercent: 5,
  },
  {
    id: "plotly-r4-after-plot",
    description: "R4 after-plot median regression is at most 5%",
    kind: "max-regression-percent",
    baseline: baseReference("R4", "chart.afterPlot.durationMs", "median"),
    current: currentReference("R4", "chart.afterPlot.durationMs", "median"),
    maxPercent: 5,
  },
  {
    id: "plotly-r3-series-count-maximum",
    description: "R3 renders exactly one series in every run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.series.count", "max"),
    expectedValue: 1,
  },
  {
    id: "plotly-r3-series-count-minimum",
    description: "R3 never omits its one series",
    kind: "exact-value",
    actual: currentReference("R3", "chart.series.count", "min"),
    expectedValue: 1,
  },
  {
    id: "plotly-r3-point-count-maximum",
    description: "R3 renders exactly 100 points in every run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.point.count", "max"),
    expectedValue: 100,
  },
  {
    id: "plotly-r3-point-count-minimum",
    description: "R3 never omits any of its 100 points",
    kind: "exact-value",
    actual: currentReference("R3", "chart.point.count", "min"),
    expectedValue: 100,
  },
  {
    id: "plotly-r3-after-plot-shape-mismatches",
    description: "R3 has no missing or unexpected after-plot shapes within any run",
    kind: "exact-value",
    actual: currentReference("R3", "chart.afterPlotShapeMismatch.count", "max"),
    expectedValue: 0,
  },
  {
    id: "plotly-r4-series-count-maximum",
    description: "R4 renders exactly 24 series in every run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.series.count", "max"),
    expectedValue: 24,
  },
  {
    id: "plotly-r4-series-count-minimum",
    description: "R4 never omits any of its 24 series",
    kind: "exact-value",
    actual: currentReference("R4", "chart.series.count", "min"),
    expectedValue: 24,
  },
  {
    id: "plotly-r4-point-count-maximum",
    description: "R4 renders exactly 2,400 points in every run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.point.count", "max"),
    expectedValue: 2_400,
  },
  {
    id: "plotly-r4-point-count-minimum",
    description: "R4 never omits any of its 2,400 points",
    kind: "exact-value",
    actual: currentReference("R4", "chart.point.count", "min"),
    expectedValue: 2_400,
  },
  {
    id: "plotly-r4-after-plot-shape-mismatches",
    description: "R4 has no missing or unexpected after-plot shapes within any run",
    kind: "exact-value",
    actual: currentReference("R4", "chart.afterPlotShapeMismatch.count", "max"),
    expectedValue: 0,
  },
  {
    id: "plotly-listeners-per-instance",
    description: "R8 chart listener counts equal chart instance counts for every run",
    kind: "equal-samples",
    left: {
      report: "current",
      scenario: "R8",
      metric: "chart.listener.count",
    },
    right: {
      report: "current",
      scenario: "R8",
      metric: "chart.instance.count",
    },
  },
  {
    id: "plotly-r8-listeners-released",
    description: "R8 leaves no chart listeners after clear",
    kind: "exact-value",
    actual: currentReference("R8", "chart.listener.remaining.count", "max"),
    expectedValue: 0,
  },
  {
    id: "plotly-r8-retained-heap",
    description: "R8 cycle-three retained heap is at most 5% above cycle one in every run",
    kind: "max-paired-relative-percent",
    left: {
      report: "current",
      scenario: "R8",
      metric: "heap.cycle3Retained.bytes",
    },
    right: {
      report: "current",
      scenario: "R8",
      metric: "heap.cycle1Retained.bytes",
    },
    maxPercent: 5,
  },
] satisfies readonly PerfBudgetRule[];

export const budgetRulesForProfile = (
  profile: PerfBudgetProfile,
  packedColumns = true,
): readonly PerfBudgetRule[] => {
  const columns = packedColumns ? COLUMN_BUDGET_RULES : legacyColumnBudgetRules;
  if (profile === "standard") return STANDARD_BUDGET_RULES;
  if (profile === "cancellation") {
    return [...STANDARD_BUDGET_RULES, ...CANCELLATION_BUDGET_RULES];
  }
  if (profile === "queue") return QUEUE_BUDGET_RULES;
  if (profile === "column") return columns;
  if (profile === "tree") return TREE_BUDGET_RULES;
  if (profile === "plotly") return PLOTLY_BUDGET_RULES;

  const byId = new Map<string, PerfBudgetRule>();
  for (const rule of [
    ...STANDARD_BUDGET_RULES,
    ...CANCELLATION_BUDGET_RULES,
    ...QUEUE_BUDGET_RULES,
    ...columns,
    ...TREE_BUDGET_RULES,
    ...PLOTLY_BUDGET_RULES,
  ]) {
    byId.set(rule.id, rule);
  }
  return [...byId.values()];
};

const stringifyComparable = (
  value: boolean | number | string | readonly number[] | readonly string[] | object,
): string => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));

const compareField = (
  issues: PerfCompatibilityIssue[],
  field: PerfCompatibilityField,
  baseValue: boolean | number | string | readonly number[] | readonly string[] | object,
  currentValue: boolean | number | string | readonly number[] | readonly string[] | object,
): void => {
  const baseText = stringifyComparable(baseValue);
  const currentText = stringifyComparable(currentValue);
  if (baseText !== currentText) {
    issues.push({ field, baseValue: baseText, currentValue: currentText });
  }
};

export const findCompatibilityIssues = (
  base: PerfRunReport,
  current: PerfRunReport,
): readonly PerfCompatibilityIssue[] => {
  const issues: PerfCompatibilityIssue[] = [];
  compareField(issues, "schemaVersion", base.schemaVersion, current.schemaVersion);
  compareField(issues, "fixture.sha256", base.fixture.sha256, current.fixture.sha256);
  compareField(
    issues,
    "environment.profile",
    base.environment.profile,
    current.environment.profile,
  );
  compareField(issues, "environment.os", base.environment.os, current.environment.os);
  compareField(issues, "environment.cpu", base.environment.cpu, current.environment.cpu);
  compareField(
    issues,
    "environment.logicalCpuCount",
    base.environment.logicalCpuCount,
    current.environment.logicalCpuCount,
  );
  compareField(
    issues,
    "environment.memoryBytes",
    base.environment.memoryBytes,
    current.environment.memoryBytes,
  );
  compareField(
    issues,
    "environment.sharedMemoryBytes",
    base.environment.sharedMemoryBytes,
    current.environment.sharedMemoryBytes,
  );
  compareField(
    issues,
    "environment.nodeVersion",
    base.environment.nodeVersion,
    current.environment.nodeVersion,
  );
  compareField(
    issues,
    "environment.chromiumVersion",
    base.environment.chromiumVersion,
    current.environment.chromiumVersion,
  );
  compareField(
    issues,
    "environment.headless",
    base.environment.headless,
    current.environment.headless,
  );
  compareField(
    issues,
    "environment.launchArgs",
    base.environment.launchArgs,
    current.environment.launchArgs,
  );
  compareField(issues, "provenance.baseURL", base.provenance.baseURL, current.provenance.baseURL);
  compareField(
    issues,
    "configuration.warmupRuns",
    base.configuration.warmupRuns,
    current.configuration.warmupRuns,
  );
  compareField(
    issues,
    "configuration.scenarioRunCounts",
    PERF_SCENARIO_IDS.map((scenarioId) => base.configuration.scenarioRunCounts[scenarioId]),
    PERF_SCENARIO_IDS.map((scenarioId) => current.configuration.scenarioRunCounts[scenarioId]),
  );
  return issues;
};

const reportFor = (
  reference: Pick<PerfMetricReference, "report">,
  base: PerfRunReport,
  current: PerfRunReport,
): PerfRunReport => (reference.report === "base" ? base : current);

const metricValue = (
  reference: PerfMetricReference,
  base: PerfRunReport,
  current: PerfRunReport,
): number | null => {
  const metric = findMetric(
    reportFor(reference, base, current),
    reference.scenario,
    reference.metric,
  );
  return metric?.statistics[reference.statistic] ?? null;
};

const missingResult = (rule: PerfBudgetRule): PerfBudgetCheckResult => ({
  ruleId: rule.id,
  description: rule.description,
  status: "missing",
  baseValue: null,
  currentValue: null,
  limitValue: null,
  message: "A metric required by this budget was not measured",
});

const checkedResult = (
  rule: PerfBudgetRule,
  passed: boolean,
  baseValue: number | null,
  currentValue: number | null,
  limitValue: number | null,
  message: string,
): PerfBudgetCheckResult => ({
  ruleId: rule.id,
  description: rule.description,
  status: passed ? "passed" : "failed",
  baseValue,
  currentValue,
  limitValue,
  message,
});

const evaluateBudgetRule = (
  rule: PerfBudgetRule,
  base: PerfRunReport,
  current: PerfRunReport,
): PerfBudgetCheckResult => {
  if (rule.kind === "max-regression-percent") {
    const baseValue = metricValue(rule.baseline, base, current);
    const currentValue = metricValue(rule.current, base, current);
    if (baseValue === null || currentValue === null) return missingResult(rule);
    const limitValue = baseValue * (1 + rule.maxPercent / 100);
    return checkedResult(
      rule,
      currentValue <= limitValue,
      baseValue,
      currentValue,
      limitValue,
      `${currentValue} <= ${limitValue}`,
    );
  }

  if (rule.kind === "min-improvement-percent") {
    const baseValue = metricValue(rule.baseline, base, current);
    const currentValue = metricValue(rule.current, base, current);
    if (baseValue === null || currentValue === null) return missingResult(rule);
    const limitValue = baseValue * (1 - rule.minPercent / 100);
    return checkedResult(
      rule,
      currentValue <= limitValue,
      baseValue,
      currentValue,
      limitValue,
      `${currentValue} <= ${limitValue}`,
    );
  }

  if (rule.kind === "max-value") {
    const actual = metricValue(rule.actual, base, current);
    if (actual === null) return missingResult(rule);
    return checkedResult(
      rule,
      actual <= rule.maxValue,
      null,
      actual,
      rule.maxValue,
      `${actual} <= ${rule.maxValue}`,
    );
  }

  if (rule.kind === "exact-value") {
    const actual = metricValue(rule.actual, base, current);
    if (actual === null) return missingResult(rule);
    return checkedResult(
      rule,
      actual === rule.expectedValue,
      null,
      actual,
      rule.expectedValue,
      `${actual} === ${rule.expectedValue}`,
    );
  }

  if (rule.kind === "max-observed-worker-concurrency") {
    const actual = current.configuration.observedWorkerConcurrency;
    return checkedResult(
      rule,
      actual <= rule.maxValue,
      null,
      actual,
      rule.maxValue,
      `${actual} <= ${rule.maxValue}`,
    );
  }

  if (rule.kind === "max-paired-relative-percent") {
    const leftMetric = findMetric(
      reportFor(rule.left, base, current),
      rule.left.scenario,
      rule.left.metric,
    );
    const rightMetric = findMetric(
      reportFor(rule.right, base, current),
      rule.right.scenario,
      rule.right.metric,
    );
    if (leftMetric === null || rightMetric === null) return missingResult(rule);
    if (leftMetric.samples.length !== rightMetric.samples.length) {
      return checkedResult(
        rule,
        false,
        rightMetric.samples.length,
        leftMetric.samples.length,
        null,
        "Paired sample counts differ",
      );
    }
    const relativePercentages = leftMetric.samples.map((left, index) => {
      const right = rightMetric.samples[index] ?? 0;
      if (right === 0) return left === 0 ? 0 : Number.MAX_SAFE_INTEGER;
      return ((left - right) / right) * 100;
    });
    const maximumRelativePercentage = Math.max(...relativePercentages);
    return checkedResult(
      rule,
      maximumRelativePercentage <= rule.maxPercent,
      null,
      maximumRelativePercentage,
      rule.maxPercent,
      `${maximumRelativePercentage}% <= ${rule.maxPercent}% for every paired run`,
    );
  }

  const leftMetric = findMetric(
    reportFor(rule.left, base, current),
    rule.left.scenario,
    rule.left.metric,
  );
  const rightMetric = findMetric(
    reportFor(rule.right, base, current),
    rule.right.scenario,
    rule.right.metric,
  );
  if (leftMetric === null || rightMetric === null) return missingResult(rule);
  const equal =
    leftMetric.samples.length === rightMetric.samples.length &&
    leftMetric.samples.every((sample, index) => sample === rightMetric.samples[index]);
  return checkedResult(
    rule,
    equal,
    rightMetric.statistics.median,
    leftMetric.statistics.median,
    null,
    equal ? "Sample series are equal" : "Sample series differ",
  );
};

export const comparePerfReports = (
  base: PerfRunReport,
  current: PerfRunReport,
  profile: PerfBudgetProfile = current.configuration.budgetProfile,
): PerfComparisonReport => {
  const compatibilityIssues = findCompatibilityIssues(base, current);
  const checks = budgetRulesForProfile(
    profile,
    current.configuration.columnStorage === "packed-v1",
  ).map((rule) => evaluateBudgetRule(rule, base, current));
  const compatible = compatibilityIssues.length === 0;
  return {
    schemaVersion: PERF_COMPARISON_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    profile,
    baseCommit: base.commit,
    currentCommit: current.commit,
    compatible,
    passed: compatible && checks.every((check) => check.status === "passed"),
    compatibilityIssues,
    checks,
  };
};

export const formatComparisonMarkdown = (comparison: PerfComparisonReport): string => {
  const lines = [
    "# esxtop performance comparison",
    "",
    `- Base: \`${comparison.baseCommit}\``,
    `- Current: \`${comparison.currentCommit}\``,
    `- Budget profile: ${comparison.profile}`,
    `- Environment compatible: ${comparison.compatible ? "yes" : "no"}`,
    `- Result: ${comparison.passed ? "PASS" : "FAIL"}`,
  ];

  if (comparison.compatibilityIssues.length > 0) {
    lines.push("", "## Compatibility issues", "", "| Field | Base | Current |", "|---|---|---|");
    for (const issue of comparison.compatibilityIssues) {
      lines.push(`| ${issue.field} | ${issue.baseValue} | ${issue.currentValue} |`);
    }
  }

  lines.push(
    "",
    "## Budget checks",
    "",
    "| Status | Rule | Base/reference | Current/actual | Limit |",
    "|---|---|---:|---:|---:|",
  );
  for (const check of comparison.checks) {
    lines.push(
      `| ${check.status} | ${check.description} | ${check.baseValue ?? "-"} | ${check.currentValue ?? "-"} | ${check.limitValue ?? "-"} |`,
    );
  }
  return `${lines.join("\n")}\n`;
};

const markdownPathFor = (jsonPath: string): string => {
  const extension = extname(jsonPath);
  return extension.length === 0 ? `${jsonPath}.md` : `${jsonPath.slice(0, -extension.length)}.md`;
};

export const writeComparisonReport = async (
  comparison: PerfComparisonReport,
  jsonPath: string,
): Promise<void> => {
  const markdownPath = markdownPathFor(jsonPath);
  await Promise.all([
    mkdir(dirname(jsonPath), { recursive: true }),
    mkdir(dirname(markdownPath), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(jsonPath, `${JSON.stringify(comparison, null, 2)}\n`, "utf8"),
    writeFile(markdownPath, formatComparisonMarkdown(comparison), "utf8"),
  ]);
};

export interface CompareCliOptions {
  readonly basePath: string;
  readonly currentPath: string;
  readonly outputPath: string;
  readonly profile: PerfBudgetProfile | null;
}

const readArgument = (args: readonly string[], name: string): string | null => {
  const index = args.indexOf(name);
  return index >= 0 ? (args[index + 1] ?? null) : null;
};

const isBudgetProfile = (value: string): value is PerfBudgetProfile =>
  value === "standard" ||
  value === "cancellation" ||
  value === "queue" ||
  value === "column" ||
  value === "tree" ||
  value === "plotly" ||
  value === "all";

const defaultComparisonOutputPath = (basePath: string, currentPath: string): string => {
  const withoutExtension = (path: string): string => {
    const fileName = basename(path);
    const extension = extname(fileName);
    return extension.length === 0 ? fileName : fileName.slice(0, -extension.length);
  };
  return `.perf/compare-${withoutExtension(basePath)}-to-${withoutExtension(currentPath)}.json`;
};

export const parseCompareCliOptions = (args: readonly string[]): CompareCliOptions => {
  const basePath = readArgument(args, "--base");
  const currentPath = readArgument(args, "--current");
  if (basePath === null || currentPath === null) {
    throw new Error(
      "Usage: perf:compare --base <report.json> --current <report.json> [--profile <profile>] [--output <comparison.json>]",
    );
  }
  const requestedProfile = readArgument(args, "--profile");
  if (requestedProfile !== null && !isBudgetProfile(requestedProfile)) {
    throw new Error(`Unsupported budget profile: ${requestedProfile}`);
  }
  return {
    basePath,
    currentPath,
    outputPath:
      readArgument(args, "--output") ?? defaultComparisonOutputPath(basePath, currentPath),
    profile: requestedProfile,
  };
};

export const compareFormalReportFiles = async (
  options: CompareCliOptions,
): Promise<PerfComparisonReport> => {
  const [base, current] = await Promise.all([
    readPerfReport(options.basePath),
    readPerfReport(options.currentPath),
  ]);

  assertFormalBaselineReport(base);
  assertFormalBaselineReport(current);

  const comparison = comparePerfReports(
    base,
    current,
    options.profile ?? current.configuration.budgetProfile,
  );
  await writeComparisonReport(comparison, options.outputPath);
  return comparison;
};

const runCli = async (): Promise<void> => {
  const options = parseCompareCliOptions(process.argv.slice(2));
  const comparison = await compareFormalReportFiles(options);
  console.log(
    `${comparison.passed ? "PASS" : "FAIL"}: ${comparison.checks.length} checks, ${comparison.compatibilityIssues.length} compatibility issues (${options.outputPath})`,
  );
  if (!comparison.passed) process.exitCode = 1;
};

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : "Performance comparison failed");
    process.exitCode = 1;
  });
}
