import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  computeRealDataFingerprint,
  type RealDataFingerprint,
  readRealDataFields,
  REAL_FIXTURE_EXPECTED_PATH,
  REAL_FIXTURE_PATH,
  REPRESENTATIVE_CATEGORIES,
} from "../scripts/lib/real-data-fingerprint";

const SMALL_ESXTOP_CSV = Buffer.from(
  ['"Timestamp","\\Host\\CPU\\Usage(%)"', '"01/01/2024 00:00:00","1"', ""].join("\n"),
);

test.describe("real esxtop fixture", () => {
  let actualFingerprint: RealDataFingerprint;
  let expectedFingerprint: RealDataFingerprint;

  test.beforeAll(async () => {
    const [actual, expectedJson] = await Promise.all([
      computeRealDataFingerprint(REAL_FIXTURE_PATH),
      readFile(REAL_FIXTURE_EXPECTED_PATH, "utf8"),
    ]);

    actualFingerprint = actual;
    expectedFingerprint = JSON.parse(expectedJson) as RealDataFingerprint;
  });

  test("matches the complete checked-in fingerprint", async () => {
    expect(actualFingerprint).toEqual(expectedFingerprint);
    expect(actualFingerprint.columnChecks).toHaveLength(REPRESENTATIVE_CATEGORIES.length);
  });

  test("retains the fixture anonymization constraints", async () => {
    const fields = await readRealDataFields(REAL_FIXTURE_PATH);
    const serialized = fields.join(",");

    expect(fields[1]).toContain("\\esxtop-host.local\\");
    expect(serialized).not.toMatch(/\\[^\\]+\.lab\\/);
    expect(serialized).not.toMatch(/\b[A-Za-z][A-Za-z0-9_-]*\.\d{4,}\b/);
  });

  test("keeps same-name files as independently identified browser datasets", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.__ESXTOP_PERF_DRIVER__));

    await page.getByTestId("file-input").setInputFiles([
      { name: "same-name.csv", mimeType: "text/csv", buffer: SMALL_ESXTOP_CSV },
      { name: "same-name.csv", mimeType: "text/csv", buffer: SMALL_ESXTOP_CSV },
    ]);
    await page.waitForFunction(
      () =>
        window.__ESXTOP_PERF__?.snapshot().diagnostics.activeWorkerCount === 0 &&
        window.__ESXTOP_PERF_DRIVER__?.datasets().length === 2,
    );

    const { datasets, maximumActiveWorkers } = await page.evaluate(() => ({
      datasets: window.__ESXTOP_PERF_DRIVER__?.datasets() ?? [],
      maximumActiveWorkers:
        window.__ESXTOP_PERF__?.snapshot().diagnostics.maxActiveWorkerCount ?? 0,
    }));
    expect(datasets.map(({ fileName }) => fileName)).toEqual(["same-name.csv", "same-name.csv"]);
    expect(new Set(datasets.map(({ id }) => id)).size).toBe(2);
    expect(maximumActiveWorkers).toBe(1);

    const datasetRows = page.locator('[data-testid="metric-row"][data-selectable="false"]');
    await expect(datasetRows).toHaveCount(2);
    const rowIds = await datasetRows.evaluateAll((rows) =>
      rows.map((row) => row.getAttribute("data-row-id")),
    );
    expect(new Set(rowIds).size).toBe(2);
  });

  test("commits one filter update after a search input settles", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.__ESXTOP_PERF__));
    const filterSampleCount = () =>
      page.evaluate(
        () =>
          window.__ESXTOP_PERF__
            ?.snapshot()
            .durations.filter(({ phase }) => phase === "tree.filter").length ?? 0,
      );
    const initialCount = await filterSampleCount();

    await page.getByTestId("metric-filter").fill("Cpu");
    await expect.poll(filterSampleCount).toBe(initialCount + 1);
    await page.waitForTimeout(750);

    expect(await filterSampleCount()).toBe(initialCount + 1);
  });

  test("aborts a replaced load and commits only the replacement session", async ({ page }) => {
    const replacementName = "replacement.csv";

    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() =>
      Boolean(window.__ESXTOP_PERF__ && window.__ESXTOP_PERF_DRIVER__),
    );
    await page.evaluate(() => window.__ESXTOP_PERF__?.reset("e2e-session-ownership"));

    await page.getByTestId("file-input").setInputFiles(REAL_FIXTURE_PATH);
    await page.waitForFunction(
      () => (window.__ESXTOP_PERF__?.snapshot().diagnostics.activeWorkerCount ?? 0) >= 1,
    );

    await page.getByTestId("file-input").setInputFiles({
      name: replacementName,
      mimeType: "text/csv",
      buffer: SMALL_ESXTOP_CSV,
    });
    await page.waitForFunction((expectedName) => {
      const collector = window.__ESXTOP_PERF__;
      const driver = window.__ESXTOP_PERF_DRIVER__;
      if (!collector || !driver) return false;

      const snapshot = collector.snapshot();
      const datasets = driver.datasets();
      return (
        snapshot.diagnostics.activeWorkerCount === 0 &&
        snapshot.durations.some((sample) => sample.phase === "load.abort") &&
        datasets.length === 1 &&
        datasets[0]?.fileName === expectedName
      );
    }, replacementName);

    const outcome = await page.evaluate(() => ({
      datasets: window.__ESXTOP_PERF_DRIVER__?.datasets() ?? [],
      snapshot: window.__ESXTOP_PERF__?.snapshot(),
    }));
    expect(outcome.snapshot).toBeDefined();
    if (!outcome.snapshot) throw new Error("Performance collector is unavailable");

    expect(outcome.datasets.map(({ fileName }) => fileName)).toEqual([replacementName]);
    expect(outcome.snapshot.diagnostics.activeWorkerCount).toBe(0);
    expect(outcome.snapshot.diagnostics.errors).toEqual([]);

    const replacementCommit = outcome.snapshot.datasetCommits.find(
      (commit) => commit.isActiveSession && commit.fileNames[0] === replacementName,
    );
    expect(replacementCommit).toBeDefined();
    expect(outcome.snapshot.datasetCommits.filter((commit) => !commit.isActiveSession)).toEqual([]);

    const abortSamples = outcome.snapshot.durations.filter(
      (sample) => sample.phase === "load.abort",
    );
    expect(abortSamples).toHaveLength(1);
    expect(abortSamples[0]?.sessionId).not.toBe(replacementCommit?.sessionId);
    expect(abortSamples[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(abortSamples[0]?.durationMs).toBeLessThanOrEqual(100);
  });

  test("aborts an in-flight load when the file selection is cleared", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() =>
      Boolean(window.__ESXTOP_PERF__ && window.__ESXTOP_PERF_DRIVER__),
    );

    await page.getByTestId("file-input").setInputFiles(REAL_FIXTURE_PATH);
    await page.waitForFunction(
      () => (window.__ESXTOP_PERF__?.snapshot().diagnostics.activeWorkerCount ?? 0) >= 1,
    );
    await page.getByTestId("file-input").setInputFiles([]);
    await page.waitForFunction(() => {
      const collector = window.__ESXTOP_PERF__;
      const driver = window.__ESXTOP_PERF_DRIVER__;
      if (!collector || !driver) return false;

      const snapshot = collector.snapshot();
      return (
        snapshot.diagnostics.activeWorkerCount === 0 &&
        snapshot.durations.some((sample) => sample.phase === "load.abort") &&
        driver.datasets().length === 0
      );
    });

    const outcome = await page.evaluate(() => ({
      datasets: window.__ESXTOP_PERF_DRIVER__?.datasets() ?? [],
      snapshot: window.__ESXTOP_PERF__?.snapshot(),
    }));
    expect(outcome.snapshot).toBeDefined();
    if (!outcome.snapshot) throw new Error("Performance collector is unavailable");

    const abortSamples = outcome.snapshot.durations.filter(
      (sample) => sample.phase === "load.abort",
    );
    expect(outcome.datasets).toEqual([]);
    expect(outcome.snapshot.datasetCommits).toEqual([]);
    expect(outcome.snapshot.diagnostics.activeWorkerCount).toBe(0);
    expect(outcome.snapshot.diagnostics.datasetCount).toBe(0);
    expect(outcome.snapshot.diagnostics.errors).toEqual([]);
    expect(abortSamples).toHaveLength(1);
    expect(abortSamples[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(abortSamples[0]?.durationMs).toBeLessThanOrEqual(100);
  });

  test("measures current Plotly renders across rapid selection and keyed remounts", async ({
    page,
  }) => {
    const runtimeErrors: string[] = [];
    page.on("pageerror", (error) => runtimeErrors.push(`pageerror: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") runtimeErrors.push(`console: ${message.text()}`);
    });

    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => Boolean(window.__ESXTOP_PERF__ && window.__ESXTOP_PERF_DRIVER__),
      undefined,
      { timeout: 10 * 60 * 1000 },
    );
    await page.getByTestId("file-input").setInputFiles(REAL_FIXTURE_PATH);
    await page.waitForFunction(
      () => {
        const collector = window.__ESXTOP_PERF__;
        const driver = window.__ESXTOP_PERF_DRIVER__;
        return (
          collector?.snapshot().diagnostics.activeWorkerCount === 0 &&
          driver?.datasets().length === 1
        );
      },
      undefined,
      { timeout: 10 * 60 * 1000 },
    );
    await page.evaluate(() => window.__ESXTOP_PERF__?.reset("e2e-same-instance-leaf-switch"));

    const selectLeaf = async (ordinal: number, expectedAfterPlotCount: number): Promise<void> => {
      const selected = await page.evaluate(
        (nextOrdinal) => window.__ESXTOP_PERF_DRIVER__?.selectMetric("leaf", nextOrdinal) ?? false,
        ordinal,
      );
      expect(selected).toBe(true);
      await page.waitForFunction(
        (expectedCount) =>
          (window.__ESXTOP_PERF__?.snapshot().durations ?? []).filter(
            ({ phase }) => phase === "chart.afterPlot",
          ).length >= expectedCount,
        expectedAfterPlotCount,
        { timeout: 10 * 60 * 1000 },
      );
    };

    await selectLeaf(0, 1);
    await page.waitForTimeout(250);
    const chart = page.locator(".plotly-chart");
    const firstTitle = await chart.locator(".gtitle").textContent();
    expect(firstTitle).toBeTruthy();
    await chart.evaluate((chartElement) => {
      const plotlyChart = chartElement as HTMLElement & {
        on?: (eventName: string, callback: () => void) => void;
      };
      if (!plotlyChart.on) throw new Error("Plotly chart event emitter is unavailable");
      chartElement.setAttribute("data-e2e-instance", "same-instance-leaf-switch");
      chartElement.setAttribute("data-e2e-afterplot-count", "0");
      plotlyChart.on("plotly_afterplot", () => {
        const count = Number.parseInt(
          chartElement.getAttribute("data-e2e-afterplot-count") ?? "0",
          10,
        );
        const measuredCount =
          window.__ESXTOP_PERF__
            ?.snapshot()
            .durations.filter(({ phase }) => phase === "chart.afterPlot").length ?? 0;
        chartElement.setAttribute("data-e2e-afterplot-count", String(count + 1));
        chartElement.setAttribute("data-e2e-measured-count-at-afterplot", String(measuredCount));
      });
    });

    await selectLeaf(1, 2);
    await expect(chart.locator(".gtitle")).not.toHaveText(firstTitle ?? "");
    await expect(chart).toHaveAttribute(
      "data-e2e-instance",
      "same-instance-leaf-switch",
    );
    await page.waitForTimeout(250);
    await expect(chart).toHaveAttribute("data-e2e-afterplot-count", "1");
    await expect(chart).toHaveAttribute("data-e2e-measured-count-at-afterplot", "2");
    expect(
      await page.evaluate(
        () => window.__ESXTOP_PERF__?.snapshot().diagnostics.chartResizeCount ?? -1,
      ),
    ).toBe(0);

    const secondTitle = await chart.locator(".gtitle").textContent();
    const rapidSelections = await page.evaluate(async () => {
      const driver = window.__ESXTOP_PERF_DRIVER__;
      const first = driver?.selectMetric("leaf", 2) ?? false;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const second = driver?.selectMetric("leaf", 3) ?? false;
      return [first, second];
    });
    expect(rapidSelections).toEqual([true, true]);
    await page.waitForFunction(
      () =>
        (window.__ESXTOP_PERF__?.snapshot().durations ?? []).filter(
          ({ phase }) => phase === "chart.afterPlot",
        ).length >= 4,
      undefined,
      { timeout: 10 * 60 * 1000 },
    );
    await page.waitForTimeout(250);
    await expect(chart.locator(".gtitle")).not.toHaveText(secondTitle ?? "");
    await expect(chart).toHaveAttribute("data-e2e-afterplot-count", "3");
    await expect(chart).toHaveAttribute("data-e2e-measured-count-at-afterplot", "4");

    await chart.evaluate((chartElement) =>
      chartElement.setAttribute("data-e2e-before-remount", "present"),
    );
    const selectedGroup = await page.evaluate(
      () => window.__ESXTOP_PERF_DRIVER__?.selectMetric("group") ?? false,
    );
    expect(selectedGroup).toBe(true);
    await page.waitForFunction(
      () =>
        (window.__ESXTOP_PERF__?.snapshot().durations ?? []).filter(
          ({ phase }) => phase === "chart.afterPlot",
        ).length >= 5,
      undefined,
      { timeout: 10 * 60 * 1000 },
    );
    await expect(chart).not.toHaveAttribute("data-e2e-before-remount", "present");

    const snapshot = await page.evaluate(() => window.__ESXTOP_PERF__?.snapshot());
    expect(snapshot).toBeDefined();
    if (!snapshot) throw new Error("Performance collector is unavailable");
    const afterPlotSamples = snapshot.durations.filter(
      ({ phase }) => phase === "chart.afterPlot",
    );
    expect(afterPlotSamples).toHaveLength(5);
    expect(
      afterPlotSamples.map(({ seriesCount, pointCount }) => ({ seriesCount, pointCount })),
    ).toEqual([
      { seriesCount: 1, pointCount: 100 },
      { seriesCount: 1, pointCount: 100 },
      { seriesCount: 1, pointCount: 100 },
      { seriesCount: 1, pointCount: 100 },
      { seriesCount: 24, pointCount: 2_400 },
    ]);
    expect(snapshot.diagnostics.chartListenerCount).toBe(1);
    expect(snapshot.diagnostics.chartInstanceCount).toBe(1);

    await page.getByTestId("file-input").setInputFiles([]);
    await page.waitForFunction(() => {
      const diagnostics = window.__ESXTOP_PERF__?.snapshot().diagnostics;
      return diagnostics?.chartListenerCount === 0 && diagnostics.chartInstanceCount === 0;
    });
    const clearedSnapshot = await page.evaluate(() => window.__ESXTOP_PERF__?.snapshot());
    expect(clearedSnapshot?.diagnostics.errors).toEqual([]);
    expect(runtimeErrors).toEqual([]);
  });

  test("matches the fingerprint after a complete application parse", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => Boolean(window.__ESXTOP_PERF__ && window.__ESXTOP_PERF_DRIVER__),
      undefined,
      { timeout: 10 * 60 * 1000 },
    );

    await page.getByTestId("file-input").setInputFiles(REAL_FIXTURE_PATH);
    await page.waitForFunction(
      () => {
        const collector = window.__ESXTOP_PERF__;
        const driver = window.__ESXTOP_PERF_DRIVER__;
        return (
          collector?.snapshot().diagnostics.activeWorkerCount === 0 &&
          driver?.datasets().length === 1
        );
      },
      undefined,
      { timeout: 10 * 60 * 1000 },
    );

    const verification = await page.evaluate(
      async (fieldIndexes) => {
        const driver = window.__ESXTOP_PERF_DRIVER__;
        if (!driver) throw new Error("Performance driver is unavailable");

        const result = await driver.verifyDataset(fieldIndexes);
        if (!result) throw new Error("Parsed dataset is unavailable");
        return result;
      },
      expectedFingerprint.columnChecks.map(({ fieldIndex }) => fieldIndex),
    );

    expect(verification).toEqual({
      rowCount: expectedFingerprint.rowCount,
      fieldCount: expectedFingerprint.fieldCount,
      // The existing parser retains the fixture's terminal comma as an empty
      // data column. Commit 1 records that behavior instead of changing it.
      columnCount: expectedFingerprint.fieldCount + 1,
      allColumnLengthsMatch: true,
      treeSha256: expectedFingerprint.treeSha256,
      fieldListSha256: expectedFingerprint.fieldListSha256,
      columnChecks: expectedFingerprint.columnChecks,
    });

    const parseMetrics = await page.evaluate(() => {
      const snapshot = window.__ESXTOP_PERF__?.snapshot();
      return {
        errors: snapshot?.diagnostics.errors ?? [],
        transferBytes: snapshot?.diagnostics.transferBytes ?? -1,
        conversionSamples:
          snapshot?.durations.filter(({ phase }) => phase === "main.columnConversion") ?? [],
        prepareTransferBytes:
          snapshot?.durations
            .filter(({ phase }) => phase === "worker.prepareTransfer")
            .map(({ transferBytes }) => transferBytes ?? -1) ?? [],
      };
    });
    const expectedNumericBytes =
      expectedFingerprint.rowCount *
      expectedFingerprint.fieldCount *
      Float64Array.BYTES_PER_ELEMENT;
    expect(parseMetrics).toEqual({
      errors: [],
      transferBytes: expectedNumericBytes,
      conversionSamples: [],
      prepareTransferBytes: [expectedNumericBytes],
    });
  });
});
