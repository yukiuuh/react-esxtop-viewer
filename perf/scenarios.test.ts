import { numericTime } from "./parserChecks";
import { describe, expect, test } from "vite-plus/test";
import {
  assertR3SplitInteraction,
  assertR8ChartMounted,
  metricsFromSnapshot,
  retainedHeapAfterGarbageCollection,
} from "./scenarios";
import type {
  PerfCollectorSnapshot,
  PerfDurationSample,
  PerfHeapCheckpoint,
  PerfHeapSample,
  PerfMetricKey,
} from "./types";

const snapshot = (
  durations: readonly PerfDurationSample[],
  transferBytes = 206_331_200,
): PerfCollectorSnapshot => ({
  durations,
  heaps: [],
  longTasks: [],
  datasetCommits: [],
  diagnostics: {
    activeWorkerCount: 0,
    maxActiveWorkerCount: 1,
    chartListenerCount: 0,
    maxChartListenerCount: 0,
    chartInstanceCount: 0,
    maxChartInstanceCount: 0,
    datasetCount: 2,
    chartResizeCount: 0,
    splitPositionCommitCount: 0,
    transferBytes,
    metricStoreEstimatedBytes: 0,
    errors: [],
  },
});

const duration = (phase: PerfDurationSample["phase"], durationMs: number): PerfDurationSample => ({
  phase,
  startedAtMs: 0,
  durationMs,
  sessionId: "scenario-test",
});

const heap = (checkpoint: PerfHeapCheckpoint, usedJSHeapSize = 1_000): PerfHeapSample => ({
  checkpoint,
  capturedAtMs: 0,
  usedJSHeapSize,
  totalJSHeapSize: 2_000,
  jsHeapSizeLimit: 4_000,
  metricStoreEstimatedBytes: 0,
  transferBytes: 0,
  activeWorkerCount: 0,
  chartListenerCount: 0,
});

const requiredLoadHeaps = (): readonly PerfHeapSample[] => [
  heap("file.beforeInput"),
  heap("worker.parseComplete"),
  heap("main.workerResultReceived"),
  heap("dataset.committed"),
];

const metricValue = (result: ReturnType<typeof metricsFromSnapshot>, key: PerfMetricKey): number => {
  const resultMetric = result.find((candidate) => candidate.key === key);
  if (resultMetric === undefined) throw new Error(`Missing metric: ${key}`);
  return resultMetric.value;
};

const splitInteractionSnapshot = (
  splitPositionCommitCount: number,
  chartResizeCount: number,
): PerfCollectorSnapshot => {
  const base = snapshot([]);
  return {
    ...base,
    diagnostics: {
      ...base.diagnostics,
      splitPositionCommitCount,
      chartResizeCount,
    },
  };
};

describe("R3 split-pane interaction", () => {
  test("accepts exactly one position commit and one chart resize", () => {
    expect(() => assertR3SplitInteraction(splitInteractionSnapshot(1, 1))).not.toThrow();
  });

  test("rejects duplicate position commits", () => {
    expect(() => assertR3SplitInteraction(splitInteractionSnapshot(2, 1))).toThrow(
      "R3 expected exactly one committed split position; received 2",
    );
  });

  test("rejects duplicate chart resizes", () => {
    expect(() => assertR3SplitInteraction(splitInteractionSnapshot(1, 2))).toThrow(
      "R3 expected exactly one chart resize after split interaction; received 2",
    );
  });
});

const mountedChartSnapshot = (
  chartListenerCount: number,
  chartInstanceCount: number,
): PerfCollectorSnapshot => {
  const base = snapshot([]);
  return {
    ...base,
    diagnostics: {
      ...base.diagnostics,
      chartListenerCount,
      chartInstanceCount,
    },
  };
};

describe("R8 mounted chart lifecycle", () => {
  test("accepts exactly one active listener and chart instance", () => {
    expect(() => assertR8ChartMounted(mountedChartSnapshot(1, 1), 2)).not.toThrow();
  });

  test("rejects a cycle without exactly one active listener", () => {
    expect(() => assertR8ChartMounted(mountedChartSnapshot(0, 1), 2)).toThrow(
      "R8 cycle 2 expected exactly one active chart listener after render; received 0",
    );
  });

  test("rejects a cycle without exactly one active chart instance", () => {
    expect(() => assertR8ChartMounted(mountedChartSnapshot(1, 2), 3)).toThrow(
      "R8 cycle 3 expected exactly one active chart instance after render; received 2",
    );
  });

  test("requires a positive gc.complete retained-heap sample", () => {
    const base = snapshot([]);
    expect(
      retainedHeapAfterGarbageCollection({ ...base, heaps: [heap("gc.complete", 40_000_000)] }),
    ).toBe(40_000_000);
    expect(() => retainedHeapAfterGarbageCollection(base)).toThrow(
      "Garbage collection did not capture a gc.complete heap checkpoint",
    );
    expect(() =>
      retainedHeapAfterGarbageCollection({ ...base, heaps: [heap("gc.complete", 0)] }),
    ).toThrow("Garbage collection captured invalid usedJSHeapSize 0");
  });
});

describe("metricsFromSnapshot", () => {
  test("reports independent transfer totals and zero final-store conversion", () => {
    const metrics = metricsFromSnapshot(
      snapshot([
        duration("main.commitDataset", 12),
        {
          ...duration("worker.prepareTransfer", 1),
          transferBytes: 206_331_200,
        },
      ]),
    );

    expect(metricValue(metrics, "worker.transfer.bytes")).toBe(206_331_200);
    expect(metricValue(metrics, "worker.numericBuffer.bytes")).toBe(206_331_200);
    expect(metricValue(metrics, "main.commitDataset.durationMs")).toBe(12);
    expect(metricValue(metrics, "main.columnConversion.durationMs")).toBe(0);
    expect(metricValue(metrics, "split.positionCommit.count")).toBe(0);
  });

  test("does not derive numeric buffer bytes from the received transfer diagnostic", () => {
    const metrics = metricsFromSnapshot(
      snapshot(
        [
          {
            ...duration("worker.prepareTransfer", 1),
            transferBytes: 103_165_600,
          },
        ],
        103_165_608,
      ),
    );

    expect(metricValue(metrics, "worker.transfer.bytes")).toBe(103_165_608);
    expect(metricValue(metrics, "worker.numericBuffer.bytes")).toBe(103_165_600);
  });

  test("sums only explicit fallback column-conversion samples", () => {
    const metrics = metricsFromSnapshot(
      snapshot([
        duration("main.columnConversion", 4),
        duration("main.columnConversion", 5),
        duration("main.commitDataset", 20),
      ]),
    );

    expect(metricValue(metrics, "main.columnConversion.durationMs")).toBe(9);
    expect(metricValue(metrics, "main.commitDataset.durationMs")).toBe(20);
  });

  test("counts field-tree builds independently from their summed duration", () => {
    const metrics = metricsFromSnapshot(
      snapshot([duration("worker.buildTree", 4), duration("worker.buildTree", 7)]),
    );

    expect(metricValue(metrics, "worker.buildTree.durationMs")).toBe(11);
    expect(metricValue(metrics, "worker.buildTree.count")).toBe(2);
  });

  test("rejects missing and non-positive load heap checkpoints instead of synthesizing zero", () => {
    expect(metricsFromSnapshot(snapshot([])).some((metric) => metric.key === "heap.peak.bytes")).toBe(
      false,
    );
    expect(() =>
      metricsFromSnapshot(snapshot([]), { requireLoadHeapCheckpoints: true }),
    ).toThrow("missing heap checkpoint file.beforeInput");

    const missingCheckpoint = {
      ...snapshot([]),
      heaps: requiredLoadHeaps().filter(
        (sample) => sample.checkpoint !== "main.workerResultReceived",
      ),
    };
    expect(() =>
      metricsFromSnapshot(missingCheckpoint, { requireLoadHeapCheckpoints: true }),
    ).toThrow("missing heap checkpoint main.workerResultReceived");

    const nonPositiveCheckpoint = {
      ...snapshot([]),
      heaps: requiredLoadHeaps().map((sample) =>
        sample.checkpoint === "worker.parseComplete" ? { ...sample, usedJSHeapSize: 0 } : sample,
      ),
    };
    expect(() =>
      metricsFromSnapshot(nonPositiveCheckpoint, { requireLoadHeapCheckpoints: true }),
    ).toThrow("worker.parseComplete has invalid usedJSHeapSize 0");
  });

  test("reports the final after-plot shape and counts every within-run mismatch", () => {
    const firstMismatch = {
      ...duration("chart.afterPlot", 2),
      seriesCount: 2,
      pointCount: 200,
    };
    const expectedFinal = {
      ...duration("chart.afterPlot", 3),
      seriesCount: 1,
      pointCount: 100,
    };
    const metrics = metricsFromSnapshot(snapshot([firstMismatch, expectedFinal]), {
      expectedChartShape: { seriesCount: 1, pointCount: 100 },
    });

    expect(metricValue(metrics, "chart.series.count")).toBe(1);
    expect(metricValue(metrics, "chart.point.count")).toBe(100);
    expect(metricValue(metrics, "chart.afterPlotShapeMismatch.count")).toBe(1);
  });

  test("does not let a valid earlier after-plot hide a missing final shape", () => {
    const expectedFirst = {
      ...duration("chart.afterPlot", 2),
      seriesCount: 24,
      pointCount: 2_400,
    };
    const missingFinalShape = duration("chart.afterPlot", 3);
    const metrics = metricsFromSnapshot(snapshot([expectedFirst, missingFinalShape]), {
      expectedChartShape: { seriesCount: 24, pointCount: 2_400 },
    });

    expect(metricValue(metrics, "chart.series.count")).toBe(0);
    expect(metricValue(metrics, "chart.point.count")).toBe(0);
    expect(metricValue(metrics, "chart.afterPlotShapeMismatch.count")).toBe(1);
  });
});

test("CSV monitoring validates every worker and counts only numeric conversion time", () => {
  const sample = (parser: "js" | "wasm" | "bytes", wasmBytes = 0) => ({
    ...duration("worker.buildColumns", 100),
    csv: { parser, wasmBytes, numericMs: 8, inputMs: 1, inputBytes: 100, scratchBytes: 20 },
  });
  const wasm = sample("wasm", 1024);
  const fallback = sample("bytes");
  expect(numericTime(snapshot([wasm, wasm]), "wasm", 2)).toBe(16);
  expect(numericTime(snapshot([sample("js")]), "js", 1)).toBe(8);
  expect(numericTime(snapshot([fallback]), "bytes", 1)).toBe(8);
  expect(() => numericTime(snapshot([wasm, fallback]), "wasm", 2)).toThrow("observed bytes");
  expect(() => numericTime(snapshot([fallback]), "js", 1)).toThrow("observed bytes");
  expect(() => numericTime(snapshot([sample("wasm")]), "wasm", 1)).toThrow("allocation");
  expect(() => numericTime(snapshot([wasm]), "wasm", 2)).toThrow("each file");
});
