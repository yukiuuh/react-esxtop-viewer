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

    const datasets = await page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.datasets() ?? []);
    expect(datasets.map(({ fileName }) => fileName)).toEqual(["same-name.csv", "same-name.csv"]);
    expect(new Set(datasets.map(({ id }) => id)).size).toBe(2);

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

    const collectorErrors = await page.evaluate(
      () => window.__ESXTOP_PERF__?.snapshot().diagnostics.errors ?? [],
    );
    expect(collectorErrors).toEqual([]);
  });
});
