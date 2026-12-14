import { copyFile, mkdir, mkdtemp, open, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import type {
  PerfCollectorSnapshot,
  PerfHeapCheckpoint,
  PerfMetricKey,
  PerfMetricUnit,
  PerfPhase,
  PerfScenarioId,
  PerfScenarioRunCounts,
} from "./types";
import { metricUnitForKey } from "./report";

const SCENARIO_TIMEOUT_MS = 10 * 60 * 1000;
const FILTER_KEYWORD = "Cpu";
const TRACE_OUTPUT_DIRECTORY = join("artifacts", "playwright");
const TRACE_FAILURES = process.env["PERF_TRACE_FAILURES"] === "1";
const runtimeErrorsByPage = new WeakMap<Page, string[]>();
let traceOrdinal = 0;

export const DEFAULT_SCENARIO_RUN_COUNTS: PerfScenarioRunCounts = {
  R1: 5,
  R2: 5,
  R3: 10,
  R4: 10,
  R5: 10,
  R6: 5,
  R7: 5,
  R8: 5,
  R9: 10,
};

export const SMOKE_SCENARIO_RUN_COUNTS: PerfScenarioRunCounts = {
  R1: 1,
  R2: 1,
  R3: 1,
  R4: 1,
  R5: 1,
  R6: 1,
  R7: 1,
  R8: 1,
  R9: 1,
};

export interface ScenarioMetricValue {
  readonly key: PerfMetricKey;
  readonly unit: PerfMetricUnit;
  readonly value: number;
}

export interface ScenarioRunResult {
  readonly metrics: readonly ScenarioMetricValue[];
}

interface ExpectedChartShape {
  readonly seriesCount: number;
  readonly pointCount: number;
}

interface SnapshotMetricRequirements {
  readonly requireLoadHeapCheckpoints?: boolean;
  readonly expectedChartShape?: ExpectedChartShape;
}

export interface PerfScenarioMeasurement {
  resetContainerMemoryPeak(): Promise<void>;
}

export interface PerfScenarioDefinition {
  readonly id: PerfScenarioId;
  readonly name: string;
  run(
    browser: Browser,
    baseURL: string,
    fixturePath: string,
    measurement: PerfScenarioMeasurement,
  ): Promise<ScenarioRunResult>;
}

const metric = (key: PerfMetricKey, value: number): ScenarioMetricValue => ({
  key,
  unit: metricUnitForKey(key),
  value,
});

const maximum = (values: readonly number[]): number =>
  values.length === 0 ? 0 : Math.max(...values);

const sum = (values: readonly number[]): number =>
  values.reduce((total, value) => total + value, 0);

const phaseDurations = (snapshot: PerfCollectorSnapshot, phase: PerfPhase): readonly number[] =>
  snapshot.durations.filter((sample) => sample.phase === phase).map((sample) => sample.durationMs);

const upsertMetric = (metrics: ScenarioMetricValue[], nextMetric: ScenarioMetricValue): void => {
  const index = metrics.findIndex((candidate) => candidate.key === nextMetric.key);
  if (index >= 0) {
    metrics[index] = nextMetric;
  } else {
    metrics.push(nextMetric);
  }
};

const REQUIRED_LOAD_HEAP_CHECKPOINTS = [
  "file.beforeInput",
  "worker.parseComplete",
  "main.workerResultReceived",
  "dataset.committed",
] satisfies readonly PerfHeapCheckpoint[];

const assertPositiveLoadHeapCheckpoints = (snapshot: PerfCollectorSnapshot): void => {
  for (const checkpoint of REQUIRED_LOAD_HEAP_CHECKPOINTS) {
    if (!snapshot.heaps.some((sample) => sample.checkpoint === checkpoint)) {
      throw new Error(`Load measurement is missing heap checkpoint ${checkpoint}`);
    }
  }

  for (const sample of snapshot.heaps) {
    if (!Number.isFinite(sample.usedJSHeapSize) || sample.usedJSHeapSize <= 0) {
      throw new Error(
        `Load measurement heap checkpoint ${sample.checkpoint} has invalid usedJSHeapSize ${sample.usedJSHeapSize}`,
      );
    }
  }
};

export const metricsFromSnapshot = (
  snapshot: PerfCollectorSnapshot,
  requirements: SnapshotMetricRequirements = {},
): ScenarioMetricValue[] => {
  if (requirements.requireLoadHeapCheckpoints) {
    assertPositiveLoadHeapCheckpoints(snapshot);
  }

  const metrics: ScenarioMetricValue[] = [];
  const phases = [...new Set(snapshot.durations.map((sample) => sample.phase))];

  for (const phase of phases) {
    upsertMetric(metrics, metric(`${phase}.durationMs`, sum(phaseDurations(snapshot, phase))));
  }

  const usedHeapSamples = snapshot.heaps.map((sample) => sample.usedJSHeapSize);
  const longTaskDurations = snapshot.longTasks.map((sample) => sample.durationMs);
  const loadLongTaskDurations = snapshot.longTasks
    .filter((sample) => sample.scope === "load")
    .map((sample) => sample.durationMs);
  const chartLongTaskDurations = snapshot.longTasks
    .filter((sample) => sample.scope === "chart")
    .map((sample) => sample.durationMs);
  const afterPlotSamples = snapshot.durations.filter(
    (sample) => sample.phase === "chart.afterPlot",
  );
  const finalAfterPlotSample = afterPlotSamples[afterPlotSamples.length - 1];

  if (usedHeapSamples.length > 0) {
    upsertMetric(metrics, metric("heap.peak.bytes", maximum(usedHeapSamples)));
    upsertMetric(metrics, metric("heap.mainThreadPeak.bytes", maximum(usedHeapSamples)));
    upsertMetric(metrics, metric("heap.totalPeak.bytes", maximum(usedHeapSamples)));
  }
  upsertMetric(metrics, metric("longTask.durationMs", maximum(longTaskDurations)));
  upsertMetric(metrics, metric("longTask.count", longTaskDurations.length));
  upsertMetric(metrics, metric("longTask.totalDurationMs", sum(longTaskDurations)));
  upsertMetric(metrics, metric("longTask.load.durationMs", maximum(loadLongTaskDurations)));
  upsertMetric(metrics, metric("longTask.load.count", loadLongTaskDurations.length));
  upsertMetric(metrics, metric("longTask.load.totalDurationMs", sum(loadLongTaskDurations)));
  upsertMetric(metrics, metric("longTask.chart.durationMs", maximum(chartLongTaskDurations)));
  upsertMetric(metrics, metric("longTask.chart.count", chartLongTaskDurations.length));
  upsertMetric(metrics, metric("longTask.chart.totalDurationMs", sum(chartLongTaskDurations)));
  upsertMetric(metrics, metric("worker.active.count", snapshot.diagnostics.maxActiveWorkerCount));
  upsertMetric(metrics, metric("worker.remaining.count", snapshot.diagnostics.activeWorkerCount));
  upsertMetric(
    metrics,
    metric(
      "worker.buildTree.count",
      snapshot.durations.filter(({ phase }) => phase === "worker.buildTree").length,
    ),
  );
  upsertMetric(metrics, metric("worker.transfer.bytes", snapshot.diagnostics.transferBytes));
  upsertMetric(
    metrics,
    metric(
      "worker.numericBuffer.bytes",
      sum(
        snapshot.durations
          .filter(({ phase }) => phase === "worker.prepareTransfer")
          .map(({ transferBytes }) => transferBytes ?? 0),
      ),
    ),
  );
  upsertMetric(
    metrics,
    metric("metricStore.estimated.bytes", snapshot.diagnostics.metricStoreEstimatedBytes),
  );
  upsertMetric(
    metrics,
    metric(
      "main.columnConversion.durationMs",
      sum(phaseDurations(snapshot, "main.columnConversion")),
    ),
  );
  upsertMetric(metrics, metric("dataset.remaining.count", snapshot.diagnostics.datasetCount));
  upsertMetric(metrics, metric("chart.listener.count", snapshot.diagnostics.maxChartListenerCount));
  upsertMetric(
    metrics,
    metric("chart.listener.remaining.count", snapshot.diagnostics.chartListenerCount),
  );
  upsertMetric(metrics, metric("chart.instance.count", snapshot.diagnostics.maxChartInstanceCount));
  upsertMetric(metrics, metric("chart.resize.count", snapshot.diagnostics.chartResizeCount));
  upsertMetric(
    metrics,
    metric("split.positionCommit.count", snapshot.diagnostics.splitPositionCommitCount),
  );
  upsertMetric(
    metrics,
    metric(
      "chart.series.count",
      finalAfterPlotSample?.seriesCount ?? 0,
    ),
  );
  upsertMetric(
    metrics,
    metric("chart.point.count", finalAfterPlotSample?.pointCount ?? 0),
  );
  if (requirements.expectedChartShape) {
    const { seriesCount, pointCount } = requirements.expectedChartShape;
    const mismatchCount =
      afterPlotSamples.length === 0
        ? 1
        : afterPlotSamples.filter(
            (sample) => sample.seriesCount !== seriesCount || sample.pointCount !== pointCount,
          ).length;
    upsertMetric(metrics, metric("chart.afterPlotShapeMismatch.count", mismatchCount));
  }

  return metrics;
};

const createPage = async (context: BrowserContext): Promise<Page> => {
  const page = await context.newPage();
  const runtimeErrors: string[] = [];
  runtimeErrorsByPage.set(page, runtimeErrors);
  page.on("pageerror", (error) => runtimeErrors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") runtimeErrors.push(`console: ${message.text()}`);
  });
  page.setDefaultTimeout(SCENARIO_TIMEOUT_MS);
  return page;
};

const openPerfApp = async (page: Page, baseURL: string): Promise<void> => {
  await page.goto(baseURL, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => Boolean(window.__ESXTOP_PERF__ && window.__ESXTOP_PERF_DRIVER__),
    undefined,
    { timeout: SCENARIO_TIMEOUT_MS },
  );
};

const assertNoRuntimeErrors = async (page: Page): Promise<void> => {
  const snapshot = await collectorSnapshot(page);
  const errors = [
    ...(runtimeErrorsByPage.get(page) ?? []),
    ...snapshot.diagnostics.errors.map((message) => `collector: ${message}`),
  ];
  if (errors.length > 0) {
    throw new Error(`Browser runtime errors:\n${errors.join("\n")}`);
  }
};

const resetCollector = async (page: Page, sessionId: string): Promise<void> => {
  await page.evaluate((nextSessionId) => {
    window.__ESXTOP_PERF__?.reset(nextSessionId);
  }, sessionId);
};

const collectorSnapshot = async (page: Page): Promise<PerfCollectorSnapshot> =>
  page.evaluate(() => {
    const collector = window.__ESXTOP_PERF__;
    if (!collector) throw new Error("Performance collector is unavailable");
    return collector.snapshot();
  });

export const assertR8ChartMounted = (
  snapshot: PerfCollectorSnapshot,
  cycle: number,
): void => {
  if (snapshot.diagnostics.chartListenerCount !== 1) {
    throw new Error(
      `R8 cycle ${cycle} expected exactly one active chart listener after render; received ${snapshot.diagnostics.chartListenerCount}`,
    );
  }
  if (snapshot.diagnostics.chartInstanceCount !== 1) {
    throw new Error(
      `R8 cycle ${cycle} expected exactly one active chart instance after render; received ${snapshot.diagnostics.chartInstanceCount}`,
    );
  }
};

const datasetFileNames = async (page: Page): Promise<readonly string[]> =>
  page.evaluate(
    () => window.__ESXTOP_PERF_DRIVER__?.datasets().map((dataset) => dataset.fileName) ?? [],
  );

const waitForDatasets = async (page: Page, expectedFileNames: readonly string[]): Promise<void> => {
  await page.waitForFunction(
    (expected) => {
      const driver = window.__ESXTOP_PERF_DRIVER__;
      const collector = window.__ESXTOP_PERF__;
      if (!driver || !collector) return false;
      const actual = driver.datasets().map((dataset) => dataset.fileName);
      return (
        collector.snapshot().diagnostics.activeWorkerCount === 0 &&
        actual.length === expected.length &&
        actual.every((fileName, index) => fileName === expected[index])
      );
    },
    [...expectedFileNames],
    { timeout: SCENARIO_TIMEOUT_MS },
  );
};

const loadFiles = async (page: Page, filePaths: readonly string[]): Promise<number> => {
  const startedAtMs = performance.now();
  await page.getByTestId("file-input").setInputFiles([...filePaths]);
  await waitForDatasets(
    page,
    filePaths.map((filePath) => basename(filePath)),
  );
  return performance.now() - startedAtMs;
};

const clearFiles = async (page: Page): Promise<void> => {
  await page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.clearFiles());
  await waitForDatasets(page, []);
};

const selectMetric = async (
  page: Page,
  kind: "leaf" | "group",
  ordinal = 0,
  previousAfterPlotCount?: number,
): Promise<number> => {
  const { startedAtMs, baselineAfterPlotCount } = await page.evaluate(
    ({ selectionKind, selectionOrdinal, previousCount }) => {
      const startedAt = performance.now();
      const baselineAfterPlotCount =
        previousCount ??
        (window.__ESXTOP_PERF__?.snapshot().durations.filter(
          (sample) => sample.phase === "chart.afterPlot",
        ).length ?? 0);
      const selected =
        window.__ESXTOP_PERF_DRIVER__?.selectMetric(selectionKind, selectionOrdinal) ?? false;
      if (!selected) throw new Error(`No ${selectionKind} metric is available in the fixture`);
      return { startedAtMs: startedAt, baselineAfterPlotCount };
    },
    { selectionKind: kind, selectionOrdinal: ordinal, previousCount: previousAfterPlotCount },
  );

  await page.waitForFunction(
    (minimumAfterPlotCount) => {
      const afterPlotCount =
        window.__ESXTOP_PERF__?.snapshot().durations.filter(
          (sample) => sample.phase === "chart.afterPlot",
        ).length ?? 0;
      return afterPlotCount > minimumAfterPlotCount;
    },
    baselineAfterPlotCount,
    { timeout: SCENARIO_TIMEOUT_MS },
  );
  return await page.evaluate((startedAt) => performance.now() - startedAt, startedAtMs);
};

const settleAnimationFrames = async (page: Page): Promise<void> => {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
};

const dragSplitPaneFromInitialPosition = async (page: Page): Promise<void> => {
  const separator = page.getByTestId("split-pane-separator");
  const geometry = await separator.evaluate((element) => {
    const container = element.parentElement;
    if (container === null) return null;
    const separatorRect = element.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    return {
      startX: separatorRect.left + separatorRect.width / 2,
      targetX: containerRect.left + containerRect.width * 0.25,
      y: separatorRect.top + separatorRect.height / 2,
    };
  });
  if (geometry === null) throw new Error("R3 split-pane separator has no container");

  await page.mouse.move(geometry.startX, geometry.y);
  await page.mouse.down();
  await page.mouse.move(geometry.targetX, geometry.y);
  await page.mouse.up();

  await page.waitForFunction(
    () => {
      const diagnostics = window.__ESXTOP_PERF__?.snapshot().diagnostics;
      return Boolean(
        diagnostics &&
          diagnostics.splitPositionCommitCount >= 1 &&
          diagnostics.chartResizeCount >= 1,
      );
    },
    undefined,
    { timeout: SCENARIO_TIMEOUT_MS },
  );
  await settleAnimationFrames(page);
};

export const assertR3SplitInteraction = (snapshot: PerfCollectorSnapshot): void => {
  if (snapshot.diagnostics.splitPositionCommitCount !== 1) {
    throw new Error(
      `R3 expected exactly one committed split position; received ${snapshot.diagnostics.splitPositionCommitCount}`,
    );
  }
  if (snapshot.diagnostics.chartResizeCount !== 1) {
    throw new Error(
      `R3 expected exactly one chart resize after split interaction; received ${snapshot.diagnostics.chartResizeCount}`,
    );
  }
};

const collectGarbage = async (page: Page): Promise<number> => {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("HeapProfiler.enable");
    await cdp.send("HeapProfiler.collectGarbage");
  } finally {
    await cdp.send("HeapProfiler.disable").catch(() => undefined);
    await cdp.detach();
  }
  await page.evaluate(() => {
    window.__ESXTOP_PERF__?.checkpoint({ checkpoint: "gc.complete" });
  });
  const snapshot = await collectorSnapshot(page);
  return retainedHeapAfterGarbageCollection(snapshot);
};

export const retainedHeapAfterGarbageCollection = (
  snapshot: PerfCollectorSnapshot,
): number => {
  const sample = snapshot.heaps[snapshot.heaps.length - 1];
  if (sample?.checkpoint !== "gc.complete") {
    throw new Error("Garbage collection did not capture a gc.complete heap checkpoint");
  }
  if (!Number.isFinite(sample.usedJSHeapSize) || sample.usedJSHeapSize <= 0) {
    throw new Error(
      `Garbage collection captured invalid usedJSHeapSize ${sample.usedJSHeapSize}`,
    );
  }
  return sample.usedJSHeapSize;
};

export const withTemporaryCsvFiles = async <Result>(
  fixturePath: string | undefined,
  count: number,
  operation: (paths: readonly string[]) => Promise<Result>,
): Promise<Result> => {
  const directory = await mkdtemp(join(tmpdir(), "esxtop-perf-"));
  const copies = Array.from({ length: count }, (_, index) =>
    join(directory, `esxtop_sample_${index + 1}.csv`),
  );

  try {
    if (fixturePath) await Promise.all(copies.map((copyPath) => copyFile(fixturePath, copyPath)));
    return await operation(copies);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const runWithPage = async (
  browser: Browser,
  baseURL: string,
  operation: (page: Page) => Promise<ScenarioRunResult>,
): Promise<ScenarioRunResult> => {
  const context = await browser.newContext({ acceptDownloads: true });
  let page: Page | null = null;
  let tracing = false;
  try {
    page = await createPage(context);
    if (TRACE_FAILURES) {
      await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
      tracing = true;
    }
    await openPerfApp(page, baseURL);
    const result = await operation(page);
    await assertNoRuntimeErrors(page);
    return result;
  } catch (error) {
    const consoleErrors = page ? (runtimeErrorsByPage.get(page) ?? []) : [];
    let collectorDiagnostics: PerfCollectorSnapshot["diagnostics"] | null = null;
    let diagnosticsReadError: string | null = null;
    if (page) {
      try {
        collectorDiagnostics = (await collectorSnapshot(page)).diagnostics;
      } catch (diagnosticsError) {
        diagnosticsReadError =
          diagnosticsError instanceof Error
            ? diagnosticsError.message
            : "Unknown collector diagnostics error";
      }
    }
    console.error(
      `[perf] runWithPage failure diagnostics\n${JSON.stringify(
        {
          error: error instanceof Error ? (error.stack ?? error.message) : String(error),
          consoleErrors,
          collectorDiagnostics,
          diagnosticsReadError,
        },
        null,
        2,
      )}`,
    );

    if (tracing) {
      const tracePath = join(
        TRACE_OUTPUT_DIRECTORY,
        `perf-${Date.now()}-${process.pid}-${++traceOrdinal}.zip`,
      );
      try {
        await mkdir(TRACE_OUTPUT_DIRECTORY, { recursive: true });
        await context.tracing.stop({ path: tracePath });
        tracing = false;
        console.error(`[perf] failure trace saved to ${tracePath}`);
      } catch (traceError) {
        console.error(
          `[perf] failed to save failure trace: ${
            traceError instanceof Error ? traceError.message : String(traceError)
          }`,
        );
      }
    }
    throw error;
  } finally {
    if (tracing) {
      await context.tracing.stop().catch((traceError) => {
        console.error(
          `[perf] failed to discard successful trace: ${
            traceError instanceof Error ? traceError.message : String(traceError)
          }`,
        );
      });
    }
    await context.close();
  }
};

const R1: PerfScenarioDefinition = {
  id: "R1",
  name: "single real-data file load",
  run: (browser, baseURL, fixturePath, measurement) =>
    runWithPage(browser, baseURL, async (page) => {
      await resetCollector(page, "R1");
      await measurement.resetContainerMemoryPeak();
      const totalDurationMs = await loadFiles(page, [fixturePath]);
      const snapshot = await collectorSnapshot(page);
      const metrics = metricsFromSnapshot(snapshot, { requireLoadHeapCheckpoints: true });
      upsertMetric(metrics, metric("load.total.durationMs", totalDurationMs));
      return { metrics };
    }),
};

const R2: PerfScenarioDefinition = {
  id: "R2",
  name: "two renamed real-data files load",
  run: (browser, baseURL, fixturePath, measurement) =>
    withTemporaryCsvFiles(fixturePath, 2, (copies) =>
      runWithPage(browser, baseURL, async (page) => {
        await resetCollector(page, "R2");
        await measurement.resetContainerMemoryPeak();
        const totalDurationMs = await loadFiles(page, copies);
        const snapshot = await collectorSnapshot(page);
        const metrics = metricsFromSnapshot(snapshot, { requireLoadHeapCheckpoints: true });
        upsertMetric(metrics, metric("load.total.durationMs", totalDurationMs));
        return { metrics };
      }),
    ),
};

const chartScenario = (
  id: "R3" | "R4",
  name: string,
  kind: "leaf" | "group",
): PerfScenarioDefinition => ({
  id,
  name,
  run: (browser, baseURL, fixturePath, measurement) =>
    runWithPage(browser, baseURL, async (page) => {
      await loadFiles(page, [fixturePath]);
      await resetCollector(page, id);
      await measurement.resetContainerMemoryPeak();
      await selectMetric(page, kind);
      if (id === "R3") await dragSplitPaneFromInitialPosition(page);
      const snapshot = await collectorSnapshot(page);
      if (id === "R3") assertR3SplitInteraction(snapshot);
      const metrics = metricsFromSnapshot(snapshot, {
        expectedChartShape:
          kind === "leaf"
            ? { seriesCount: 1, pointCount: 100 }
            : { seriesCount: 24, pointCount: 2_400 },
      });
      const switchDurationMs = await selectMetric(
        page,
        kind,
        1,
        snapshot.durations.filter((sample) => sample.phase === "chart.afterPlot").length,
      );
      upsertMetric(metrics, metric("chart.metricSwitch.durationMs", switchDurationMs));
      return {
        metrics,
      };
    }),
});

const R5: PerfScenarioDefinition = {
  id: "R5",
  name: "fixed keyword filter",
  run: (browser, baseURL, fixturePath, measurement) =>
    runWithPage(browser, baseURL, async (page) => {
      await loadFiles(page, [fixturePath]);
      const expansionStarted = await page.evaluate(
        () => window.__ESXTOP_PERF_DRIVER__?.expandMetricTree() ?? false,
      );
      if (!expansionStarted) throw new Error("R5 could not expand the metric tree");
      await page.waitForFunction(
        () => (window.__ESXTOP_PERF_DRIVER__?.metricRowCount() ?? 0) > 1_000,
        undefined,
        { timeout: SCENARIO_TIMEOUT_MS },
      );
      const expandedRowCount = await page.evaluate(
        () => window.__ESXTOP_PERF_DRIVER__?.metricRowCount() ?? 0,
      );
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      await resetCollector(page, "R5");
      await measurement.resetContainerMemoryPeak();
      const virtualListStartedAtMs = performance.now();
      await page.getByTestId("metric-filter").fill(FILTER_KEYWORD);
      await page.waitForFunction(
        ({ maximumRowCount }) => {
          const snapshot = window.__ESXTOP_PERF__?.snapshot();
          const rowCount = window.__ESXTOP_PERF_DRIVER__?.metricRowCount() ?? 0;
          return Boolean(
            snapshot &&
            snapshot.durations.some((sample) => sample.phase === "tree.filter") &&
            snapshot.durations.some((sample) => sample.phase === "tree.flatten") &&
            rowCount > 1 &&
            rowCount < maximumRowCount,
          );
        },
        { maximumRowCount: expandedRowCount },
        { timeout: SCENARIO_TIMEOUT_MS },
      );
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      const snapshot = await collectorSnapshot(page);
      const filterSamples = phaseDurations(snapshot, "tree.filter");
      const flattenSamples = phaseDurations(snapshot, "tree.flatten");
      if (filterSamples.length === 0 || flattenSamples.length === 0) {
        throw new Error("R5 did not measure both filtering and flattened-row generation");
      }
      const metrics = metricsFromSnapshot(snapshot);
      upsertMetric(
        metrics,
        metric("tree.virtualList.durationMs", performance.now() - virtualListStartedAtMs),
      );
      return { metrics };
    }),
};

const R6: PerfScenarioDefinition = {
  id: "R6",
  name: "clear an in-flight load and open another capture",
  run: (browser, baseURL, fixturePath, measurement) =>
    withTemporaryCsvFiles(fixturePath, 1, (copies) =>
      runWithPage(browser, baseURL, async (page) => {
        const replacement = copies[0];
        if (!replacement) throw new Error("R6 replacement fixture was not created");
        await resetCollector(page, "R6");
        await measurement.resetContainerMemoryPeak();
        await page.getByTestId("file-input").setInputFiles(fixturePath);
        await page.waitForFunction(
          () => (window.__ESXTOP_PERF__?.snapshot().diagnostics.activeWorkerCount ?? 0) >= 1,
          undefined,
          { timeout: SCENARIO_TIMEOUT_MS },
        );
        await clearFiles(page);
        await page.getByTestId("file-input").setInputFiles(replacement);
        await page.waitForFunction(
          () => {
            const snapshot = window.__ESXTOP_PERF__?.snapshot();
            const completedLoadSessions = new Set(
              snapshot?.durations
                .filter((sample) => sample.phase === "load.session")
                .map((sample) => sample.sessionId),
            );
            return Boolean(
              snapshot &&
              ((snapshot.diagnostics.activeWorkerCount === 0 && completedLoadSessions.size >= 2) ||
                snapshot.diagnostics.errors.length > 0),
            );
          },
          undefined,
          { timeout: SCENARIO_TIMEOUT_MS },
        );
        let snapshot = await collectorSnapshot(page);
        if (snapshot.diagnostics.errors.length > 0) {
          throw new Error(`R6 captured runtime errors: ${snapshot.diagnostics.errors.join("; ")}`);
        }
        if (snapshot.diagnostics.activeWorkerCount !== 0) {
          throw new Error("R6 retained an active parser worker after reaching quiescence");
        }

        const replacementName = basename(replacement);
        await page.waitForFunction(
          (expectedReplacementName) => {
            const currentSnapshot = window.__ESXTOP_PERF__?.snapshot();
            return Boolean(
              currentSnapshot?.datasetCommits.some(
                (commit) =>
                  commit.isActiveSession &&
                  commit.fileNames.length === 1 &&
                  commit.fileNames[0] === expectedReplacementName,
              ),
            );
          },
          replacementName,
          { timeout: SCENARIO_TIMEOUT_MS },
        );
        await page.evaluate(
          () =>
            new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            }),
        );
        const actualNames = await datasetFileNames(page);
        snapshot = await collectorSnapshot(page);
        if (snapshot.diagnostics.errors.length > 0) {
          throw new Error(`R6 captured runtime errors: ${snapshot.diagnostics.errors.join("; ")}`);
        }
        const replacementCommit = snapshot.datasetCommits.find(
          (commit) =>
            commit.isActiveSession &&
            commit.fileNames.length === 1 &&
            commit.fileNames[0] === replacementName,
        );
        if (!replacementCommit) {
          throw new Error("R6 did not record the replacement session commit");
        }
        const abortSamples = snapshot.durations.filter((sample) => sample.phase === "load.abort");
        if (abortSamples.length !== 1) {
          throw new Error(`R6 expected exactly one abort sample; received ${abortSamples.length}`);
        }
        const abortSample = abortSamples[0];
        if (
          !abortSample ||
          abortSample.sessionId === replacementCommit.sessionId ||
          !Number.isFinite(abortSample.durationMs) ||
          abortSample.durationMs < 0
        ) {
          throw new Error("R6 recorded an invalid abort sample for the replaced session");
        }
        const metrics = metricsFromSnapshot(snapshot);
        upsertMetric(
          metrics,
          metric(
            "load.staleCommit.count",
            snapshot.datasetCommits.filter((commit) => !commit.isActiveSession).length,
          ),
        );
        upsertMetric(
          metrics,
          metric(
            "load.replacementOwnsFinal.count",
            actualNames.length === 1 && actualNames[0] === replacementName ? 1 : 0,
          ),
        );
        return { metrics };
      }),
    ),
};

const R7: PerfScenarioDefinition = {
  id: "R7",
  name: "clear loaded data and collect garbage",
  run: (browser, baseURL, fixturePath, measurement) =>
    runWithPage(browser, baseURL, async (page) => {
      await loadFiles(page, [fixturePath]);
      await selectMetric(page, "leaf");
      await measurement.resetContainerMemoryPeak();
      await clearFiles(page);
      const retainedHeapBytes = await collectGarbage(page);
      const snapshot = await collectorSnapshot(page);
      if (snapshot.diagnostics.activeWorkerCount !== 0) {
        throw new Error("R7 retained an active parser worker after clear");
      }
      if (snapshot.diagnostics.datasetCount !== 0) {
        throw new Error("R7 retained a dataset after clear");
      }
      if (snapshot.diagnostics.chartListenerCount !== 0) {
        throw new Error("R7 retained a chart listener after clear");
      }
      if (snapshot.diagnostics.chartInstanceCount !== 0) {
        throw new Error("R7 retained a chart instance after clear");
      }
      const metrics = metricsFromSnapshot(snapshot);
      upsertMetric(metrics, metric("heap.retained.bytes", retainedHeapBytes));
      return { metrics };
    }),
};

const R8: PerfScenarioDefinition = {
  id: "R8",
  name: "three load-render-clear cycles",
  run: (browser, baseURL, fixturePath, measurement) =>
    runWithPage(browser, baseURL, async (page) => {
      const retained: number[] = [];
      const cycleSnapshots: PerfCollectorSnapshot[] = [];
      let lastSnapshot: PerfCollectorSnapshot | null = null;
      await measurement.resetContainerMemoryPeak();
      for (let cycle = 1; cycle <= 3; cycle += 1) {
        await loadFiles(page, [fixturePath]);
        await selectMetric(page, "leaf");
        assertR8ChartMounted(await collectorSnapshot(page), cycle);
        await clearFiles(page);
        retained.push(await collectGarbage(page));
        lastSnapshot = await collectorSnapshot(page);
        cycleSnapshots.push(lastSnapshot);
      }
      if (!lastSnapshot) throw new Error("R8 did not execute any cycles");
      for (const [index, snapshot] of cycleSnapshots.entries()) {
        if (snapshot.diagnostics.activeWorkerCount !== 0) {
          throw new Error(`R8 cycle ${index + 1} retained an active parser worker`);
        }
        if (snapshot.diagnostics.datasetCount !== 0) {
          throw new Error(`R8 cycle ${index + 1} retained a dataset`);
        }
        if (snapshot.diagnostics.chartListenerCount !== 0) {
          throw new Error(`R8 cycle ${index + 1} retained a chart listener`);
        }
        if (snapshot.diagnostics.chartInstanceCount !== 0) {
          throw new Error(`R8 cycle ${index + 1} retained a chart instance`);
        }
        if (
          snapshot.diagnostics.maxChartListenerCount !== snapshot.diagnostics.maxChartInstanceCount
        ) {
          throw new Error(`R8 cycle ${index + 1} chart listener/instance counts diverged`);
        }
        if (snapshot.diagnostics.errors.length > 0) {
          throw new Error(
            `R8 cycle ${index + 1} captured errors: ${snapshot.diagnostics.errors.join("; ")}`,
          );
        }
      }
      const metrics = metricsFromSnapshot(lastSnapshot);
      upsertMetric(metrics, metric("heap.cycle1Retained.bytes", retained[0] ?? 0));
      upsertMetric(metrics, metric("heap.cycle3Retained.bytes", retained[2] ?? 0));
      upsertMetric(metrics, metric("heap.retained.bytes", retained[2] ?? 0));
      return { metrics };
    }),
};

const R9: PerfScenarioDefinition = {
  id: "R9",
  name: "PNG export",
  run: (browser, baseURL, fixturePath, measurement) =>
    runWithPage(browser, baseURL, async (page) => {
      await loadFiles(page, [fixturePath]);
      await resetCollector(page, "R9");
      await selectMetric(page, "leaf");
      await measurement.resetContainerMemoryPeak();
      const exportStartedAtMs = performance.now();
      const downloadPromise = page.waitForEvent("download", { timeout: SCENARIO_TIMEOUT_MS });
      const exportPromise = page.evaluate(async () => {
        const driver = window.__ESXTOP_PERF_DRIVER__;
        if (!driver) throw new Error("Performance driver is unavailable");
        await driver.exportChart();
      });
      const [download] = await Promise.all([downloadPromise, exportPromise]);
      if (download.suggestedFilename() !== "export.png") {
        throw new Error(`R9 exported an unexpected filename: ${download.suggestedFilename()}`);
      }
      const downloadPath = await download.path();
      if (downloadPath === null) throw new Error("R9 did not persist the exported PNG");
      const exportDurationMs = performance.now() - exportStartedAtMs;
      const imageStats = await stat(downloadPath);
      const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10] as const;
      const imageHeader = Buffer.alloc(pngSignature.length);
      const imageFile = await open(downloadPath, "r");
      let bytesRead = 0;
      try {
        ({ bytesRead } = await imageFile.read(imageHeader, 0, imageHeader.length, 0));
      } finally {
        await imageFile.close();
      }
      if (
        imageStats.size <= pngSignature.length ||
        bytesRead !== pngSignature.length ||
        !pngSignature.every((byte, index) => imageHeader[index] === byte)
      ) {
        throw new Error("R9 exported an invalid or empty PNG");
      }
      const snapshot = await collectorSnapshot(page);
      if (phaseDurations(snapshot, "chart.export").length !== 1) {
        throw new Error("R9 expected exactly one successful chart export measurement");
      }
      const metrics = metricsFromSnapshot(snapshot);
      upsertMetric(metrics, metric("chart.export.total.durationMs", exportDurationMs));
      return { metrics };
    }),
};

export const PERF_SCENARIOS: readonly PerfScenarioDefinition[] = [
  R1,
  R2,
  chartScenario("R3", "leaf metric render", "leaf"),
  chartScenario("R4", "group metric render", "group"),
  R5,
  R6,
  R7,
  R8,
  R9,
];
