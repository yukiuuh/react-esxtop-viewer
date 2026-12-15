/// <reference lib="es2021.weakref" />
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { PACKED_FIXTURE_BYTES } from "../perf/fixtureStorage";
import {
  computeRealDataFingerprint,
  type RealDataFingerprint,
  readRealDataFields,
  REAL_FIXTURE_EXPECTED_PATH,
  REAL_FIXTURE_PATH,
  REPRESENTATIVE_CATEGORIES,
} from "../scripts/lib/real-data-fingerprint";

const buildParser = process.env["ESXTOP_CSV_PARSER"] ?? "wasm";
const SMALL_ESXTOP_CSV = Buffer.from(
  ['"Timestamp","\\Host\\CPU\\Usage(%)"', '"01/01/2024 00:00:00","1"', ""].join("\n"),
);

test.describe("split pane interaction", () => {
  test("keeps pointer and keyboard resizing deterministic and accessible", async ({ page }) => {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.__ESXTOP_PERF__));

    const splitPane = page.getByTestId("split-pane");
    const separator = page.getByTestId("split-pane-separator");
    await expect(splitPane).toBeVisible();
    await expect(separator).toBeVisible();
    await expect(separator).toHaveAttribute("role", "separator");
    await expect(separator).toHaveAccessibleName("Resize metric browser and chart");
    await expect(separator).toHaveAttribute("aria-orientation", "vertical");
    await expect(separator).toHaveAttribute("aria-valuemin", "10");
    await expect(separator).toHaveAttribute("aria-valuemax", "90");
    await expect(separator).toHaveAttribute("aria-valuenow", "20");
    await expect(separator).toHaveAttribute("tabindex", "0");
    await expect
      .poll(() => separator.evaluate((element) => getComputedStyle(element).touchAction))
      .toBe("none");

    await separator.focus();
    await separator.press("ArrowRight");
    await expect(separator).toHaveAttribute("aria-valuenow", "21");
    await separator.press("ArrowLeft");
    await expect(separator).toHaveAttribute("aria-valuenow", "20");
    await separator.press("Home");
    await expect(separator).toHaveAttribute("aria-valuenow", "10");
    await separator.press("ArrowLeft");
    await expect(separator).toHaveAttribute("aria-valuenow", "10");
    await separator.press("End");
    await expect(separator).toHaveAttribute("aria-valuenow", "90");
    await separator.press("ArrowRight");
    await expect(separator).toHaveAttribute("aria-valuenow", "90");

    // Leave room on both sides so a captured pointer can move well outside the handle.
    await separator.press("Home");
    await separator.press("ArrowRight");
    await expect(separator).toHaveAttribute("aria-valuenow", "11");

    const splitCommitCount = () =>
      page.evaluate(
        () => window.__ESXTOP_PERF__?.snapshot().diagnostics.splitPositionCommitCount ?? -1,
      );
    const rememberCapturedPointer = async (): Promise<void> => {
      await separator.evaluate((element) => {
        delete element.dataset["e2eCapturedPointerId"];
        element.addEventListener(
          "gotpointercapture",
          (event) => {
            element.dataset["e2eCapturedPointerId"] = String((event as PointerEvent).pointerId);
          },
          { once: true },
        );
      });
    };
    const capturedPointerId = () =>
      separator.evaluate((element) => {
        const value = element.dataset["e2eCapturedPointerId"];
        if (value === undefined) return null;
        const pointerId = Number.parseInt(value, 10);
        return element.hasPointerCapture(pointerId) ? pointerId : null;
      });

    await page.evaluate(() => {
      document.body.style.userSelect = "text";
      window.__ESXTOP_PERF__?.reset("e2e-split-no-move-pointer-up");
    });
    const noMoveSeparatorBox = await separator.boundingBox();
    expect(noMoveSeparatorBox).not.toBeNull();
    if (!noMoveSeparatorBox) throw new Error("Split pane separator is not laid out");

    await page.mouse.move(
      noMoveSeparatorBox.x + noMoveSeparatorBox.width / 2,
      noMoveSeparatorBox.y + noMoveSeparatorBox.height / 2,
    );
    await page.mouse.down();
    await expect.poll(() => page.evaluate(() => document.body.style.userSelect)).toBe("none");
    expect(await splitCommitCount()).toBe(0);
    await page.mouse.up();
    await expect(separator).toHaveAttribute("aria-valuenow", "11");
    await expect.poll(splitCommitCount).toBe(1);
    await expect.poll(() => page.evaluate(() => document.body.style.userSelect)).toBe("text");
    await expect.poll(capturedPointerId).toBeNull();

    await page.evaluate(() => {
      document.body.style.userSelect = "text";
      window.__ESXTOP_PERF__?.reset("e2e-split-pointer-up");
    });
    expect(await splitCommitCount()).toBe(0);
    await rememberCapturedPointer();

    const initialSeparatorBox = await separator.boundingBox();
    const splitPaneBox = await splitPane.boundingBox();
    expect(initialSeparatorBox).not.toBeNull();
    expect(splitPaneBox).not.toBeNull();
    if (!initialSeparatorBox || !splitPaneBox) throw new Error("Split pane is not laid out");

    await page.mouse.move(
      initialSeparatorBox.x + initialSeparatorBox.width / 2,
      initialSeparatorBox.y + initialSeparatorBox.height / 2,
    );
    await page.mouse.down();
    await expect.poll(() => page.evaluate(() => document.body.style.userSelect)).toBe("none");
    expect(await splitCommitCount()).toBe(0);

    await page.mouse.move(
      splitPaneBox.x + splitPaneBox.width - 1,
      initialSeparatorBox.y + initialSeparatorBox.height / 2,
    );
    await expect(separator).toHaveAttribute("aria-valuenow", "90");
    await expect.poll(capturedPointerId).not.toBeNull();
    expect(await splitCommitCount()).toBe(0);

    await page.mouse.up();
    await expect.poll(splitCommitCount).toBe(1);
    await expect.poll(() => page.evaluate(() => document.body.style.userSelect)).toBe("text");
    await expect.poll(capturedPointerId).toBeNull();

    await page.evaluate(() => window.__ESXTOP_PERF__?.reset("e2e-split-pointer-cancel"));
    expect(await splitCommitCount()).toBe(0);
    await rememberCapturedPointer();

    const movedSeparatorBox = await separator.boundingBox();
    expect(movedSeparatorBox).not.toBeNull();
    if (!movedSeparatorBox) throw new Error("Split pane separator is not laid out");

    await page.mouse.move(
      movedSeparatorBox.x + movedSeparatorBox.width / 2,
      movedSeparatorBox.y + movedSeparatorBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(splitPaneBox.x + 1, movedSeparatorBox.y + movedSeparatorBox.height / 2);
    await expect(separator).toHaveAttribute("aria-valuenow", "10");
    await expect.poll(capturedPointerId).not.toBeNull();
    expect(await splitCommitCount()).toBe(0);

    await separator.evaluate((element) => {
      const pointerId = Number.parseInt(element.dataset["e2eCapturedPointerId"] ?? "", 10);
      if (!Number.isFinite(pointerId)) throw new Error("Captured pointer ID is unavailable");
      element.dispatchEvent(
        new PointerEvent("pointercancel", {
          bubbles: true,
          isPrimary: true,
          pointerId,
          pointerType: "mouse",
        }),
      );
    });
    await expect.poll(splitCommitCount).toBe(1);
    await expect.poll(() => page.evaluate(() => document.body.style.userSelect)).toBe("text");
    await expect.poll(capturedPointerId).toBeNull();

    // The physical button release may still produce pointerup; it must not commit again.
    await page.mouse.up();
    await page.waitForTimeout(100);
    expect(await splitCommitCount()).toBe(1);
  });
});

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

  test("releases removed and cleared column buffers without another interaction", async ({
    page,
  }) => {
    await page.goto("/");
    const input = page.getByTestId("file-input");
    const cdp = await page.context().newCDPSession(page);
    const watchColumn = () =>
      page.evaluateHandle(() => {
        const column = window.__ESXTOP_PERF_DRIVER__?.numericColumn(0, 1);
        if (!column) throw new Error("Missing numeric column");
        return new WeakRef(column.buffer);
      });
    const load = async (name: string) => {
      await input.setInputFiles({ name, mimeType: "text/csv", buffer: SMALL_ESXTOP_CSV });
      await expect(page.getByTestId("metric-row").filter({ hasText: name })).toHaveCount(1);
    };
    const removeFirst = async () => {
      if (!(await page.getByTestId("manage-files").count()))
        await page.getByTestId("files-action").click();
      await page.locator("cds-grid-row cds-checkbox").first().click();
      await page.getByTestId("remove-selected").click();
      await page.getByTestId("confirm-file-action").click();
      await expect(page.getByTestId("metric-row")).toHaveCount(1);
    };
    const expectReleased = async (ref: Awaited<ReturnType<typeof watchColumn>>) => {
      await cdp.send("HeapProfiler.collectGarbage");
      expect(await ref.evaluate((buffer) => buffer.deref() === undefined)).toBe(true);
      await ref.dispose();
    };

    await load("first.csv");
    await page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.selectMetric("leaf"));
    await expect(page.locator(".plotly-chart .main-svg").first()).toBeVisible();
    const first = await watchColumn();
    await load("second.csv");
    await removeFirst();
    await expectReleased(first);
    const second = await watchColumn();
    await load("third.csv");
    await removeFirst();
    await expectReleased(second);
    const third = await watchColumn();
    await page.getByTestId("clear-files").click();
    await page.getByTestId("confirm-file-action").click();
    await expect(page.getByTestId("metric-row")).toHaveCount(0);
    await expectReleased(third);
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

  test("clears an in-flight load and commits only the next session", async ({ page }) => {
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

    await page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.clearFiles());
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
    await page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.clearFiles());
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

  test("measures current Plotly renders across rapid selection and chart reuse", async ({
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
    const title = chart.locator(".gtitle");
    const firstTitle = await title.textContent({ timeout: 30_000 });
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
    await expect(title).not.toHaveText(firstTitle ?? "");
    await expect(chart).toHaveAttribute("data-e2e-instance", "same-instance-leaf-switch");
    await page.waitForTimeout(250);
    await expect(chart).toHaveAttribute("data-e2e-afterplot-count", "1");
    await expect(chart).toHaveAttribute("data-e2e-measured-count-at-afterplot", "2");
    expect(
      await page.evaluate(
        () => window.__ESXTOP_PERF__?.snapshot().diagnostics.chartResizeCount ?? -1,
      ),
    ).toBe(0);

    const secondTitle = await title.textContent({ timeout: 30_000 });
    expect(secondTitle).toBeTruthy();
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
    await expect(title).not.toHaveText(secondTitle ?? "");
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
    await expect(chart).toHaveAttribute("data-e2e-before-remount", "present");

    const snapshot = await page.evaluate(() => window.__ESXTOP_PERF__?.snapshot());
    expect(snapshot).toBeDefined();
    if (!snapshot) throw new Error("Performance collector is unavailable");
    const afterPlotSamples = snapshot.durations.filter(({ phase }) => phase === "chart.afterPlot");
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

    await page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.clearFiles());
    await page.waitForFunction(() => {
      const diagnostics = window.__ESXTOP_PERF__?.snapshot().diagnostics;
      return diagnostics?.chartListenerCount === 0 && diagnostics.chartInstanceCount === 0;
    });
    const clearedSnapshot = await page.evaluate(() => window.__ESXTOP_PERF__?.snapshot());
    expect(clearedSnapshot?.diagnostics.errors).toEqual([]);
    expect(runtimeErrors).toEqual([]);
  });

  test("matches the fingerprint after a complete application parse", async ({ page }) => {
    const logs: string[] = [];
    page.on("console", (message) => logs.push(message.text()));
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
      // The fixture's trailing comma adds an empty numeric column.
      columnCount: expectedFingerprint.fieldCount + 1,
      allColumnLengthsMatch: true,
      treeSha256: expectedFingerprint.treeSha256,
      fieldListSha256: expectedFingerprint.fieldListSha256,
      columnChecks: expectedFingerprint.columnChecks,
    });

    expect(logs).toContain(
      `[esxtop:csv] Parsed ${expectedFingerprint.rowCount} rows with parser=${buildParser}`,
    );
    if (buildParser === "wasm")
      expect(logs.some((message) => message.includes("WASM ready"))).toBe(true);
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
    expect(parseMetrics).toEqual({
      errors: [],
      transferBytes: PACKED_FIXTURE_BYTES,
      conversionSamples: [],
      prepareTransferBytes: [PACKED_FIXTURE_BYTES],
    });
  });
  test.describe("WASM import recovery", () => {
    test.skip(buildParser !== "wasm", "WASM build only");

    for (const failure of ["blocked compilation", "stalled body stream"] as const) {
      test(`finishes importing the sample after ${failure} and logs the parser`, async ({
        page,
      }) => {
        const logs: string[] = [];
        page.on("console", (message) => logs.push(message.text()));
        await page.route("**/esxtopParser.worker-*.js", async (route) => {
          const response = await route.fetch();
          // Chromium loads nested workers outside page.route. Keep the
          // injected failure and the body reader in this intercepted worker.
          const headers = {
            ...response.headers(),
            "Content-Security-Policy":
              failure === "blocked compilation"
                ? "worker-src 'none'; script-src 'self'"
                : "worker-src 'none'",
          };
          if (failure === "blocked compilation") {
            await route.fulfill({ response, headers });
            return;
          }
          // Reproduce a pending first read of the body. Keep the
          // original file intact so the real Blob slice fallback must work.
          const setup = `
          const originalStream = Blob.prototype.stream;
          let passes = 0;
          Blob.prototype.stream = function() {
            if (!(this instanceof File) && ++passes === 1) {
              return new ReadableStream({type: "bytes"});
            }
            return originalStream.call(this);
          };
        `;
          await route.fulfill({ response, headers, body: setup + (await response.text()) });
        });
        await page.goto("/", { waitUntil: "domcontentloaded" });
        await page.getByTestId("file-input").setInputFiles(REAL_FIXTURE_PATH);
        await expect(page.getByTestId("file-status")).toContainText("1 loaded", {
          timeout: 20_000,
        });
        await expect(page.getByTestId("slice-action")).toBeEnabled();
        await expect(page.getByTestId("export-csv")).toBeDisabled();
        const expectedParser = failure === "blocked compilation" ? "bytes" : "wasm";
        const reason =
          failure === "blocked compilation" ? "WASM initialization failed" : "Stream stalled";
        expect(logs.some((message) => message.includes(reason))).toBe(true);
        expect(logs).toContain(
          `[esxtop:csv] Parsed ${expectedFingerprint.rowCount} rows with parser=${expectedParser}`,
        );
        const actual = await page.evaluate(
          () =>
            window.__ESXTOP_PERF__
              ?.snapshot()
              .durations.find(({ phase }) => phase === "worker.buildColumns")?.csv,
        );
        expect(actual?.parser).toBe(expectedParser);
        expect(Boolean(actual?.wasmBytes)).toBe(expectedParser === "wasm");
        const data = await page.evaluate(
          (indexes) => window.__ESXTOP_PERF_DRIVER__?.verifyDataset(indexes),
          expectedFingerprint.columnChecks.map(({ fieldIndex }) => fieldIndex),
        );
        expect(data?.columnChecks).toEqual(expectedFingerprint.columnChecks);
      });
    }
  });
});

test("opens search from the compact header and preserves the filter across resizes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 768, height: 720 });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const header = page.getByRole("banner");
  const search = header.getByRole("button", { name: "Search", exact: true });
  const close = header.getByRole("button", { name: "Close search" });
  const input = header.getByRole("textbox", { name: "Filter metrics" });
  const gear = header.getByRole("button", { name: "Settings" });
  await expect(search).toHaveAttribute("aria-expanded", "false");
  await expect(input).toBeHidden();
  await search.click();
  await expect(input).toBeFocused();
  await expect(close).toHaveAttribute("aria-expanded", "true");
  await input.fill("CPU");

  await page.setViewportSize({ width: 769, height: 720 });
  await expect(close).toBeHidden();
  await expect(input).toHaveValue("CPU");
  await expect(input).toBeFocused();
  await page.setViewportSize({ width: 768, height: 720 });
  await expect(close).toBeVisible();
  await expect(input).toBeFocused();
  await page.setViewportSize({ width: 1024, height: 720 });
  await expect(close).toBeHidden();
  await gear.focus();
  await page.setViewportSize({ width: 320, height: 640 });
  await expect(close).toBeVisible();
  await expect(input).toHaveValue("CPU");
  await expect(gear).toBeFocused();
  await expect(gear).toBeInViewport({ ratio: 1 });
  await expect(input).toBeInViewport({ ratio: 1 });
  await gear.click();
  const dialog = page.locator("cds-modal");
  await expect(dialog).toBeVisible();
  await dialog.getByText("Cancel", { exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(input).toHaveValue("CPU");

  await input.press("Escape");
  await expect(search).toBeFocused();
  await expect(input).toBeHidden();
  await search.press("Enter");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("");
  await close.click();
  await expect(search).toBeFocused();
  await expect(
    header.locator(".branding").evaluate((element) => element.scrollWidth <= element.clientWidth),
  ).resolves.toBe(true);
});

test("restores all metrics when a compact search is closed", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 720 });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByTestId("file-input").setInputFiles({
    name: "search.csv",
    mimeType: "text/csv",
    buffer: Buffer.from('"Time","\\Host\\CPU\\Usage","\\Host\\Memory\\Used"\n"now","12","10"\n'),
  });
  await expect(page.getByTestId("metric-row")).toHaveCount(1);
  await page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.expandMetricTree());
  const cpu = page.locator('[data-testid="metric-row"][data-field-index="1"]');
  const memory = page.locator('[data-testid="metric-row"][data-field-index="2"]');
  await expect(cpu).toHaveCount(1);
  await expect(memory).toHaveCount(1);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByTestId("metric-filter").fill("cpu");
  await expect(memory).toHaveCount(0);
  await expect(cpu).toHaveCount(1);
  await page.getByRole("button", { name: "Close search" }).click();
  await expect(memory).toHaveCount(1);
});

test("keeps CSV import preferences local and applies them only on Save", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const gear = page.getByRole("button", { name: "Settings", exact: true });
  await expect(gear).toBeVisible();
  const position = await gear.boundingBox();
  expect(position?.x).toBeGreaterThan((page.viewportSize()?.width ?? 0) * 0.9);
  const panel = page.locator("cds-modal");
  const save = page.getByTestId("settings-save");
  await expect(panel).toHaveCount(0);
  await gear.click();
  await expect(panel).toBeVisible();
  const compression = panel.getByRole("group", { name: "Compression" });
  const parallel = panel.getByRole("group", { name: "Parallel loading" });
  const block = panel.getByRole("combobox", { name: "Block size" });
  await expect(parallel.getByRole("radio", { name: "Auto" })).toBeChecked();
  await expect(block).toHaveValue("auto");
  await expect(panel.getByRole("button", { name: "Save" })).toBeDisabled();
  const hint = compression.locator("cds-control-message");
  await expect(hint).toBeVisible();
  await expect(hint).toContainText("file size and content");
  const content = panel.locator("cds-modal-content");
  await expect.poll(async () => (await content.boundingBox())?.width ?? 0).toBeGreaterThan(400);
  const cancel = panel.getByText("Cancel", { exact: true });
  await expect
    .poll(async () => {
      const left = await cancel.boundingBox();
      const right = await save.boundingBox();
      return Boolean(left && right && left.x < right.x && Math.abs(left.y - right.y) < 2);
    })
    .toBe(true);
  await expect(compression.getByRole("radio", { name: "Auto", exact: true })).toBeChecked();
  await expect(panel).not.toContainText(/dictionary|run length|best per column|zero columns/i);
  await compression.getByText("Off", { exact: true }).click();
  await expect(hint).toContainText("Skip compression");
  await parallel.getByText("On", { exact: true }).click();
  await block.selectOption("64");
  await cancel.click();
  await expect(panel).toHaveCount(0);

  const rows = 100;
  const file = Buffer.from('"Time","\\Host\\CPU\\Usage(%)"\n' + '"now","12"\n'.repeat(rows));
  await page.getByTestId("file-input").setInputFiles({
    name: "compressed.csv",
    mimeType: "text/csv",
    buffer: file,
  });
  const transferred = () =>
    page.evaluate(() => window.__ESXTOP_PERF__?.snapshot().diagnostics.transferBytes);
  await expect.poll(transferred).toBe(rows * 8);
  await gear.click();
  await expect(compression.getByRole("radio", { name: "Auto", exact: true })).toBeChecked();
  await expect(parallel.getByRole("radio", { name: "Auto" })).toBeChecked();
  await expect(block).toHaveValue("auto");
  await parallel.getByText("Off", { exact: true }).click();
  await block.selectOption("128");
  await compression.getByText("On", { exact: true }).click();
  await expect(hint).toContainText("Loading may take longer");
  expect(await transferred()).toBe(rows * 8);
  await expect(save).toHaveText("Save");
  await save.click();
  await expect.poll(transferred).toBe(12);
  await expect
    .poll(() => page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.numericColumn(0, 1)?.[99]))
    .toBe(12);
  await expect(page.getByTestId("file-status")).not.toContainText(/dictionary|best per column/i);
  await page.reload();
  await gear.click();
  await expect(compression.getByRole("radio", { name: "On" })).toBeChecked();
  await expect(parallel.getByRole("radio", { name: "Off" })).toBeChecked();
  await expect(block).toHaveValue("128");
  await compression.getByText("Off", { exact: true }).click();
  await expect(save).toHaveText("Save");
  await save.click();
  await expect(panel).toHaveCount(0);
  await page.evaluate(() => {
    localStorage.setItem("esxtop.compression", "invalid");
    localStorage.setItem("esxtop.parallelism", "invalid");
    localStorage.setItem("esxtop.blockSizeMiB", "4096");
  });
  await page.reload();
  await gear.click();
  await expect(compression.getByRole("radio", { name: "Auto", exact: true })).toBeChecked();
  await expect(parallel.getByRole("radio", { name: "Auto" })).toBeChecked();
  await expect(block).toHaveValue("auto");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
});

test("switches parsers for the open file only on Save and remembers the choice", async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem("esxtop.parallelism", "on"));
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const gear = page.getByRole("button", { name: "Settings", exact: true });
  const group = page.getByRole("group", { name: "CSV parser" });
  const wasm = group.getByRole("radio", { name: "WebAssembly" });
  const ts = group.getByRole("radio", { name: "TypeScript" });
  const save = page.getByTestId("settings-save");
  await gear.click();
  await expect(page.locator("cds-modal")).toBeVisible();
  if (buildParser !== "wasm") {
    await expect(group).toHaveCount(0);
    return;
  }
  await expect(wasm).toBeChecked();
  await group.getByText("TypeScript", { exact: true }).click();
  await page.getByText("Cancel", { exact: true }).click();

  const streams = await page.evaluate(() => (navigator.hardwareConcurrency >= 2 ? 2 : 1));
  const current = () =>
    page.evaluate(() => {
      const csv = window.__ESXTOP_PERF__?.snapshot().durations.find((item) => item.csv)?.csv;
      const values = window.__ESXTOP_PERF_DRIVER__?.numericColumn(0, 1);
      return [
        csv?.parser,
        Boolean(csv?.wasmBytes),
        csv?.parallelism ?? 1,
        values?.[0],
        values?.[15],
      ];
    });
  const rows = Array.from({ length: 16 }, (_, i) => `"now","${i + 1}"`);
  await page.getByTestId("file-input").setInputFiles({
    name: "switch.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(['"Time","\\Host\\CPU\\Usage"', ...rows, ""].join("\n")),
  });
  const expectedWasm = ["wasm", true, streams, 1, 16];
  await expect.poll(current).toEqual(expectedWasm);
  await gear.click();
  await group.getByText("TypeScript", { exact: true }).click();
  expect(await current()).toEqual(expectedWasm);
  await save.click();
  await expect.poll(current).toEqual(["js", false, streams, 1, 16]);
  await gear.click();
  await group.getByText("WebAssembly", { exact: true }).click();
  await save.click();
  await expect.poll(current).toEqual(expectedWasm);
  await gear.click();
  await group.getByText("TypeScript", { exact: true }).click();
  await save.click();
  await expect.poll(current).toEqual(["js", false, streams, 1, 16]);
  await page.reload();
  await gear.click();
  await expect(ts).toBeChecked();
  await page.evaluate(() => localStorage.setItem("esxtop.parser", "invalid"));
  await page.reload();
  await gear.click();
  await expect(wasm).toBeChecked();
});

test("uses the selected worker and block settings for the open file", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const gear = page.getByRole("button", { name: "Settings", exact: true });
  const panel = page.locator("cds-modal");
  const parallel = panel.getByRole("group", { name: "Parallel loading" });
  const size = panel.getByRole("combobox", { name: "Block size" });
  const save = page.getByTestId("settings-save");
  await gear.click();
  await panel.getByRole("group", { name: "Compression" }).getByText("On", { exact: true }).click();
  await parallel.getByText("Off", { exact: true }).click();
  await size.selectOption("8");
  await save.click();

  // Each constant column needs a 4-byte index and one double per block.
  const width = 2048;
  const rows = 1200;
  const header = Array.from({ length: width }, (_, i) => '"\\\\Host\\CPU(' + i + ')\\Usage"').join(
    ",",
  );
  const line = '"now"' + ',"12"'.repeat(width) + "\n";
  await page.getByTestId("file-input").setInputFiles({
    name: "blocks.csv",
    mimeType: "text/csv",
    buffer: Buffer.from('"Time",' + header + "\n" + line.repeat(rows)),
  });
  const expectBlocks = async (count: number, streams: number) => {
    await expect
      .poll(() =>
        page.evaluate(() => {
          const perf = window.__ESXTOP_PERF__?.snapshot();
          const csv = perf?.durations.find((item) => item.csv)?.csv;
          return [perf?.diagnostics.transferBytes, csv?.parallelism ?? 1];
        }),
      )
      .toEqual([count * 12 * width, streams]);
    await expect
      .poll(() =>
        page.evaluate(
          ({ width, rows }) => window.__ESXTOP_PERF_DRIVER__?.numericColumn(0, width)?.[rows - 1],
          { width, rows },
        ),
      )
      .toBe(12);
  };
  await expectBlocks(3, 1);
  await gear.click();
  await size.selectOption("128");
  await save.click();
  await expectBlocks(1, 1);
  // A 128 MiB target must not allocate 128 MiB for a 19 MiB range.
  const scratch = await page.evaluate(
    () => window.__ESXTOP_PERF__?.snapshot().durations.find((d) => d.csv)?.csv?.scratchBytes,
  );
  expect(scratch).toBeLessThan(24 * 1024 * 1024);

  await gear.click();
  await parallel.getByText("On", { exact: true }).click();
  await size.selectOption("8");
  await save.click();
  const multicore = await page.evaluate(() => navigator.hardwareConcurrency >= 2);
  await expectBlocks(multicore ? 4 : 3, multicore ? 2 : 1);
  await gear.click();
  await parallel.getByText("Auto", { exact: true }).click();
  await save.click();
  await expectBlocks(3, 1);
});
