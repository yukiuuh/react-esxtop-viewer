import { readFile } from "node:fs/promises";
import { test, expect, type Page } from "@playwright/test";
import desktop from "../src-tauri/tauri.conf.json" with { type: "json" };
import { checkCsvZip } from "../scripts/lib/check-csv-zip";
import {
  computeRealDataFingerprint,
  REAL_FIXTURE_PATH,
} from "../scripts/lib/real-data-fingerprint";

const capture = (name: string, host: string, times: string[]) => {
  const header =
    '"(PDH-CSV 4.0) (UTC)(0)","\\\\' + host + '\\CPU\\Usage","\\\\' + host + '\\CPU\\Label",';
  const lines = times.map((time, i) => '"' + time + '","' + i + '.00","待機' + i + '",');
  return {
    file: {
      name,
      mimeType: "text/csv",
      buffer: Buffer.from([header, ...lines].join("\r\n") + "\r\n"),
    },
    rows: (first: number, end: number) =>
      Buffer.from([header, ...lines.slice(first, end)].join("\r\n") + "\r\n"),
  };
};
const clockTimes = (day: string, count: number) =>
  Array.from({ length: count }, (_, i) => day + " 09:00:" + String(i * 2).padStart(2, "0"));
const camera = (page: Page) => page.locator('.plotly-chart .modebar [data-title="Export PNG"]');
const load = async (page: Page, captures: ReturnType<typeof capture>[]) => {
  await page.goto("/");
  await expect(page.getByTestId("slice-action")).toHaveCount(0);
  const csv = page.getByTestId("export-csv");
  await expect(csv).toBeVisible();
  await expect(csv).toBeDisabled();
  await expect(camera(page)).toHaveCount(0);
  await page.getByTestId("file-input").setInputFiles(captures.map((c) => c.file));
  await expect(page.getByTestId("file-status")).toHaveText(captures.length + " loaded");
  await expect(csv).toBeDisabled();
  await expect(camera(page)).toHaveCount(0);
  await expect(page.locator(".ts-actions")).not.toContainText(".csv");
  await expect(page.getByTestId("slice-action")).toHaveText("");
  expect(await page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.selectMetric("leaf"))).toBe(true);
  await expect(page.locator(".plotly-chart .main-svg").first()).toBeVisible();
};
const readPlot = (page: Page) =>
  page.locator(".plotly-chart").evaluate((element) => {
    const chart = element as HTMLElement & {
      data: { x: string[] }[];
      _fullLayout: {
        xaxis: { range: string[] };
        yaxis: { fixedrange: boolean; autorange: boolean; range: number[] };
        title: { text: string };
      };
    };
    return {
      rows: chart.data[0]?.x.length,
      range: chart._fullLayout.xaxis.range,
      yRange: chart._fullLayout.yaxis.range,
      yFixed: chart._fullLayout.yaxis.fixedrange,
      yAuto: chart._fullLayout.yaxis.autorange,
      title: chart._fullLayout.title.text,
    };
  });
const download = async (page: Page, action: string) => {
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId(action).click(),
  ]);
  const path = await file.path();
  return { name: file.suggestedFilename(), bytes: await readFile(path), path };
};

test("adding files keeps the expanded tree and time slice and continues past failures", async ({
  page,
}) => {
  const current = capture("current.csv", "host-a", clockTimes("03/16/2026", 10));
  const next = capture("next.csv", "host-b", clockTimes("03/17/2026", 5));
  await load(page, [current]);
  await page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.expandMetricTree());
  const leaf = page.locator('[data-testid="metric-row"][data-field-index="1"]');
  await expect(leaf).toBeVisible();
  await page.getByTestId("slice-action").click();
  await page.getByTestId("start-time").fill("09:00:04");
  await page.getByTestId("end-time").fill("09:00:10");
  await page.getByTestId("slice-apply").click();
  await expect.poll(async () => (await readPlot(page)).rows).toBe(4);
  const { title, range } = await readPlot(page);
  const chart = page.locator(".plotly-chart");
  const before = await chart.boundingBox();
  await page.getByTestId("files-action").click();
  const dlg = page.getByTestId("manage-files");
  const error = page.waitForEvent("console", (msg) =>
    msg.text().startsWith("[esxtop:csv] Import failed"),
  );
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    dlg.getByRole("button", { name: "Add files" }).click(),
  ]);
  await chooser.setFiles([
    { name: "empty.csv", mimeType: "text/csv", buffer: Buffer.alloc(0) },
    { name: "bad-header.csv", mimeType: "text/csv", buffer: Buffer.from(",,,\n1,2,3") },
    next.file,
  ]);
  await expect(dlg.getByTestId("total")).toHaveText("4 files · 2 loaded · 2 failed");
  expect(await (await error).args()[1]?.jsonValue()).toMatchObject({
    fileName: "empty.csv",
    fileNumber: 1,
    fileCount: 3,
    fileSizeBytes: 0,
    code: "empty-file",
    stage: "detect",
    bytesRead: 0,
    message: "Empty CSV file",
    settings: { compression: "auto" },
  });
  await expect(dlg.locator('[data-name="empty.csv"]')).toContainText("Empty file");
  await expect(dlg.locator('[data-name="bad-header.csv"]')).toContainText("Invalid CSV header");
  const details = dlg.getByRole("button", { name: "Error details for empty.csv" });
  await details.press("Enter");
  await expect(page.locator("cds-signpost")).toContainText("is empty (0 bytes)");
  await expect(page.locator("cds-signpost span")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(details).toBeFocused();
  await dlg.getByRole("checkbox", { name: "Select next.csv" }).press("Space");
  await dlg.locator("cds-modal-actions").getByText("Close", { exact: true }).click();
  await expect(leaf).toBeVisible();
  await expect(page.getByTestId("slice-action")).toHaveAttribute("data-active", "true");
  await expect(camera(page)).toBeVisible();
  expect(await chart.boundingBox()).toEqual(before);
  expect(await readPlot(page)).toMatchObject({ title, range, rows: 4 });
  await page.getByTestId("export-csv").click();
  const csv = page.getByTestId("csv-dialog");
  await expect(csv.locator("cds-grid-row")).toHaveCount(2);
  await expect(csv.getByRole("checkbox", { name: "next.csv" })).not.toBeChecked();
  await expect(csv.getByRole("checkbox", { name: "current.csv" })).toBeChecked();
  expect((await download(page, "csv-confirm")).bytes.equals(current.rows(2, 6))).toBe(true);

  await page.getByTestId("files-action").click();
  await dlg.getByRole("button", { name: "Deselect all" }).click();
  await dlg.getByRole("checkbox", { name: "Select current.csv" }).press("Space");
  await dlg.getByTestId("remove-selected").click();
  await page.getByTestId("confirm-file-action").click();
  await dlg.locator("cds-modal-actions").getByText("Close", { exact: true }).click();
  await expect(page.getByTestId("metric-row")).toHaveText("next.csv");
  await expect(page.getByTestId("slice-action")).toHaveAttribute("data-active", "false");
  await expect(camera(page)).toHaveCount(0);
  await expect(page.getByTestId("export-csv")).toBeDisabled();
});

test("a bad first import reports its header and can be removed with the other failures", async ({
  page,
}) => {
  await page.goto("/");
  const input = page.getByTestId("file-input");
  const bad = { name: "broken.csv", mimeType: "text/csv", buffer: Buffer.from(",,,\n1,2,3") };
  const error = page.waitForEvent("console", (msg) =>
    msg.text().startsWith("[esxtop:csv] Import failed"),
  );
  const dlg = page.getByTestId("manage-files");
  await input.setInputFiles(bad);
  await expect(dlg.locator("cds-grid-row")).toContainText("Invalid CSV header");
  await expect(dlg.locator('div[title*="Check the CSV header"]')).toHaveCount(1);
  expect(await (await error).args()[1]?.jsonValue()).toMatchObject({
    stage: "read-header",
    code: "invalid-header",
    workerStack: expect.stringContaining("Expected column names"),
  });
  await expect(page.getByTestId("export-csv")).toBeDisabled();
  await expect(input).toHaveValue("");
  await input.setInputFiles(bad);
  await expect(dlg.getByTestId("total")).toContainText("2 failed");
  await dlg.locator("cds-grid-column cds-checkbox").click();
  await dlg.getByTestId("remove-selected").click();
  await page.getByTestId("confirm-file-action").click();
  await expect(dlg.getByText("No files open")).toBeVisible();
  await expect(page.getByTestId("metric-row")).toHaveCount(0);
});

test("virtual tree preserves hierarchy and fits long names in one row", async ({ page }) => {
  const name = "capture-" + "x".repeat(90) + ".csv";
  await load(page, [capture(name, "host", clockTimes("03/16/2026", 4))]);
  await page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.expandMetricTree());
  const tree = page.getByRole("tree", { name: "Metrics" });
  const file = tree.getByRole("treeitem").first();
  await expect(file).toHaveAttribute("aria-level", "1");
  await expect(file).toHaveAttribute("aria-setsize", "1");
  await expect(tree.getByRole("treeitem").nth(1)).toHaveAttribute("aria-level", "2");
  const label = file.locator("span[title]");
  await expect(label).toHaveAttribute("title", name);
  expect(await label.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await file.evaluate((el) => el.scrollHeight <= el.clientHeight)).toBe(true);
});

test("file grids and time controls fit the initial desktop window", async ({ page }) => {
  const main = desktop.app.windows[0]!;
  await page.setViewportSize({ width: main.width, height: main.height });
  const times = clockTimes("03/16/2026", 10);
  await load(page, [
    capture("host-a.csv", "host-a", times),
    capture("host-b.csv", "host-b", times),
  ]);

  const checkGrid = async (dialogId: string) => {
    const dialog = page.getByTestId(dialogId);
    const grid = dialog.getByRole("grid");
    await expect(grid.getByText("host-a.csv", { exact: true })).toBeInViewport({ ratio: 1 });
    await expect(grid.locator("cds-grid-column:visible").last()).toBeInViewport({ ratio: 1 });
    // Clarity can render a minimum-width header on top of the next column.
    const columns = await grid.locator("cds-grid-column:visible").evaluateAll((elements) =>
      elements.map((el) => {
        const { left, right } = el.getBoundingClientRect();
        return { left, right };
      }),
    );
    for (let i = 1; i < columns.length; i++) {
      expect(columns[i]!.left).toBeGreaterThanOrEqual(columns[i - 1]!.right - 1);
    }
  };

  await page.getByTestId("files-action").click();
  await checkGrid("manage-files");
  await expect(page.getByTestId("clear-files")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await page.getByTestId("slice-action").click();
  await expect(page.getByText("Use shared range")).toBeInViewport({ ratio: 1 });
  await page.getByTestId("start-time").fill("09:00:04");
  await expect(page.getByTestId("slice-apply")).toBeInViewport({ ratio: 1 });
  await page.getByTestId("slice-apply").click();
  await page.getByTestId("export-csv").click();
  await checkGrid("csv-dialog");
  await expect(page.getByTestId("csv-confirm")).toBeInViewport({ ratio: 1 });
});

test("a long rejected name is logged in full and never resizes the chart", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 640 });
  const current = capture("current.csv", "host-a", clockTimes("03/16/2026", 10));
  await load(page, [current]);
  const chart = page.locator(".plotly-chart");
  const csv = page.getByTestId("export-csv");
  const chartBox = await chart.boundingBox();
  const exportBox = await csv.boundingBox();
  const name = "esxtop-" + "a".repeat(150) + "-backup.zip";
  const error = page.waitForEvent("console", (msg) =>
    msg.text().startsWith("[esxtop:csv] Import failed"),
  );
  await page
    .getByTestId("file-input")
    .setInputFiles({ name, mimeType: "application/zip", buffer: Buffer.from("unsupported") });
  await expect(page.getByTestId("file-status")).toContainText("1 failed");
  expect(await chart.boundingBox()).toEqual(chartBox);
  expect(await csv.boundingBox()).toEqual(exportBox);
  expect(await (await error).args()[1]?.jsonValue()).toMatchObject({
    code: "unsupported-file",
    fileName: name,
  });
  await page.getByTestId("files-action").click();
  const row = page.locator('cds-grid-row[data-phase="failed"]');
  await expect(row).toContainText("Unsupported file type");
  await expect(row.locator("span[title]").first()).toHaveAttribute("title", name);
});

test("a failed PNG export shows a dismissible alert without resizing the chart", async ({
  page,
}) => {
  await load(page, [capture("cpu.csv", "host", clockTimes("03/16/2026", 4))]);
  const chart = page.locator(".plotly-chart");
  const size = await chart.boundingBox();
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = (input, options) =>
      typeof input === "string" && input.startsWith("data:image/")
        ? Promise.reject(new Error("PNG read failed"))
        : original(input, options);
  });
  await camera(page).click();
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("Could not save the PNG");
  expect(await chart.boundingBox()).toEqual(size);
  await alert.getByRole("button").click();
  await expect(alert).toHaveCount(0);
});

test("the chart toolbar keeps zoom, pan and reset without point selection", async ({ page }) => {
  await load(page, [capture("cpu.csv", "host", clockTimes("03/16/2026", 21))]);
  await page.mouse.move(0, 0);
  const toolbar = page.locator(".plotly-chart .modebar");
  await expect(toolbar).not.toHaveClass(/modebar--hover/);
  await expect(page.locator(".ts-actions")).not.toContainText(/export png/i);
  await expect(camera(page)).toHaveCount(1);
  for (const title of ["Zoom", "Pan", "Reset axes", "Export PNG"]) {
    await expect(toolbar.locator(`[data-title="${title}"]`)).toBeVisible();
  }
  await expect(
    toolbar.locator('[data-title="Box Select"], [data-title="Lasso Select"]'),
  ).toHaveCount(0);
});

// The sample has a single header line followed by 100 one-based data rows.
const fixtureRows = async () => {
  const raw = await readFile(REAL_FIXTURE_PATH);
  const starts = [0];
  for (let i = raw.indexOf(10); i >= 0; i = raw.indexOf(10, i + 1)) starts.push(i + 1);
  return (first: number, last: number) =>
    Buffer.concat([raw.subarray(0, starts[1]), raw.subarray(starts[first], starts[last + 1])]);
};

test("a diagonal drag zooms only time and the exported rows survive reimport", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("file-input").setInputFiles(REAL_FIXTURE_PATH);
  await expect(page.getByTestId("file-status")).toHaveText("1 loaded");
  expect(await page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.selectMetric("leaf"))).toBe(true);
  const area = page.locator(".plotly-chart .nsewdrag").first();
  await expect(area).toBeVisible();
  await expect.poll(async () => (await readPlot(page)).rows).toBe(100);
  const box = await area.boundingBox();
  if (!box) throw new Error("Missing plot");
  // The 100 samples are evenly spaced, so the middle 10% contains rows 46–55.
  await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.8, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => readPlot(page)).toMatchObject({ rows: 10, yFixed: true, yAuto: true });
  const output = await download(page, "export-csv");
  const rows = await fixtureRows();
  const original = rows(46, 55);
  expect(output.bytes.equals(original)).toBe(true);
  await area.dblclick();
  await expect.poll(async () => (await readPlot(page)).rows).toBe(100);
  await expect(page.getByTestId("slice-action")).toHaveAttribute("data-active", "false");

  await expect(page.getByTestId("export-csv")).toBeDisabled();
  const expected = await computeRealDataFingerprint(output.path);
  await page.reload();
  await page
    .getByTestId("file-input")
    .setInputFiles({ name: output.name, mimeType: "text/csv", buffer: output.bytes });
  await expect(page.getByTestId("file-status")).toHaveText("1 loaded");
  const parsed = await page.evaluate(
    (indexes) => window.__ESXTOP_PERF_DRIVER__?.verifyDataset(indexes),
    expected.columnChecks.map(({ fieldIndex }) => fieldIndex),
  );
  expect(parsed).toMatchObject({
    rowCount: 10,
    fieldCount: expected.fieldCount,
    allColumnLengthsMatch: true,
    treeSha256: expected.treeSha256,
    fieldListSha256: expected.fieldListSha256,
    columnChecks: expected.columnChecks,
  });
});

test("ZIP keeps independent slices of two full-width captures", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("file-input").setInputFiles([REAL_FIXTURE_PATH, REAL_FIXTURE_PATH]);
  await expect(page.getByTestId("file-status")).toHaveText("2 loaded");
  await page.getByTestId("slice-action").click();
  await page.getByTestId("end-time").fill("05:25:14");
  await page.getByTestId("slice-file").selectOption({ index: 1 });
  await page.getByTestId("start-time").fill("05:27:54");
  await page.getByTestId("slice-apply").click();
  await page.getByTestId("export-csv").click();
  await expect(page.getByTestId("csv-all")).toBeChecked();
  const zip = await download(page, "csv-confirm");
  const rows = await fixtureRows();
  checkCsvZip(zip.bytes, {
    "esxtop_sample.csv": rows(1, 10),
    "esxtop_sample (2).csv": rows(90, 100),
  });
});

test("vertical drags leave the chart unchanged and the Y axis scales with the time slice", async ({
  page,
}) => {
  await load(page, [capture("cpu.csv", "host", clockTimes("03/16/2026", 21))]);
  const area = page.locator(".plotly-chart .nsewdrag").first();
  const box = await area.boundingBox();
  if (!box) throw new Error("Missing plot");
  const before = await readPlot(page);
  const x = box.x + box.width / 2;
  await page.mouse.move(x, box.y + box.height * 0.2);
  await page.mouse.down();
  await page.mouse.move(x, box.y + box.height * 0.8, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => readPlot(page)).toEqual(before);
  await expect(page.getByTestId("slice-action")).toHaveAttribute("data-active", "false");

  // The values increase from 0 to 20. The first half only needs a scale up to 10.
  await page.getByTestId("slice-action").click();
  await page.getByTestId("end-time").fill("09:00:20");
  await page.getByTestId("slice-apply").click();
  await expect.poll(() => readPlot(page)).toMatchObject({ rows: 11, yFixed: true, yAuto: true });
  expect((await readPlot(page)).yRange[1]).toBeLessThan(before.yRange[1]!);
});

test("slider previews without resizing the chart, Cancel restores it and Apply exports the original rows", async ({
  page,
}) => {
  const input = capture("cpu.csv", "host", clockTimes("03/16/2026", 21));
  await load(page, [input]);
  const plot = page.locator(".plotly-chart");
  const before = await readPlot(page);
  const size = await plot.boundingBox();
  const clock = page.getByTestId("slice-action");
  const dialog = page.getByTestId("slice-dialog");
  await clock.click();
  await expect(page.getByTestId("share-time")).toHaveCount(0);
  await expect(dialog).toBeVisible();
  const rail = page.locator(".ts-rail");
  await rail.hover();
  const box = await rail.boundingBox();
  if (!box) throw new Error("Missing slider");
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x - 7, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 4 - 7, y, { steps: 5 });
  await expect(dialog).toHaveAttribute("data-adjusting", "true");
  await expect.poll(async () => (await readPlot(page)).rows).toBe(16);
  await page.mouse.move(box.x + box.width / 2 - 7, y, { steps: 5 });
  await expect.poll(async () => (await readPlot(page)).rows).toBe(11);
  expect(await plot.boundingBox()).toEqual(size);
  await page.mouse.up();
  await expect(dialog).toHaveAttribute("data-adjusting", "false");
  await page.getByTestId("slice-cancel").click();
  await expect.poll(() => readPlot(page)).toEqual(before);
  await expect(clock).toBeFocused();
  const csv = page.getByTestId("export-csv");
  await expect(csv).toBeDisabled();
  await page.getByRole("button", { name: "About CSV export" }).click();
  await expect(page.locator("cds-signpost")).toContainText("Apply a time slice");
  await expect(page.locator("cds-signpost span")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await clock.click();
  const start = page.getByTestId("start-time");
  await start.fill("09:00:59");
  await start.press("Enter");
  await expect(dialog.getByRole("alert")).toBeVisible();
  await start.fill("09:00:05");
  await page.getByTestId("end-time").fill("09:00:12");
  await expect(page.locator(".ts-count")).toHaveText("4 of 21 rows");
  await page.getByTestId("slice-apply").click();
  await expect.poll(async () => (await readPlot(page)).rows).toBe(4);
  await expect(clock).toHaveAttribute("data-active", "true");
  await expect(csv).toBeEnabled();
  await expect(csv).toHaveAccessibleDescription("Export CSV using the selected range.");
  await clock.click();
  await page.getByRole("slider", { name: "Start of range" }).press("ArrowRight");
  await expect(start).toHaveValue("09:00:06");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  const [png] = await Promise.all([page.waitForEvent("download"), camera(page).click()]);
  expect(png.suggestedFilename()).toBe("export.png");
  expect((await readFile(await png.path())).subarray(0, 8).toString("hex")).toBe(
    "89504e470d0a1a0a",
  );
  expect((await readPlot(page)).rows).toBe(4);
  const output = await download(page, "export-csv");
  expect(output.name).toContain("cpu_03162026-090005_03162026-090012");
  expect(output.bytes.equals(input.rows(3, 7))).toBe(true);
  await page.getByTestId("files-action").click();
  await page.getByTestId("clear-files").click();
  await page.getByTestId("confirm-file-action").click();
  await expect(clock).toHaveCount(0);
  await expect(page.getByTestId("export-csv")).toBeVisible();
  await expect(page.getByTestId("export-csv")).toBeDisabled();
});

test("midnight: a shared axis uses each capture's own samples, even for duplicate filenames", async ({
  page,
}) => {
  const a = capture("host.csv", "host-a", [
    "03/16/2026 23:59:50",
    "03/16/2026 23:59:55",
    "03/17/2026 00:00:00",
    "03/17/2026 00:00:05",
  ]);
  const b = capture("host.csv", "host-b", [
    "03/16/2026 23:59:56",
    "03/17/2026 00:00:06",
    "03/17/2026 00:00:16",
  ]);
  await load(page, [a, b]);
  const clock = page.getByTestId("slice-action");
  await clock.click();
  await expect(page.getByTestId("share-time")).not.toBeChecked();
  await page.getByTestId("start-time").fill("03/16/2026 23:59:54");
  await page.getByTestId("end-time").fill("03/17/2026 00:00:07");
  await page.getByText("Use shared range").click();
  await expect(page.getByTestId("share-time")).toBeChecked();
  await expect(page.locator(".ts-count")).toHaveText("3 of 4 rows");
  await page.getByTestId("slice-apply").click();
  const range = ["2026-03-16 23:59:54.000", "2026-03-17 00:00:07.000"];
  await expect.poll(() => readPlot(page)).toMatchObject({ range, rows: 3 });
  await clock.click();
  await page.getByTestId("slice-file").selectOption({ index: 1 });
  await expect(page.locator(".ts-count")).toHaveText("2 of 3 rows");
  await page.getByTestId("slice-apply").click();
  await expect.poll(() => readPlot(page)).toMatchObject({ range, rows: 2 });
  await expect(page.getByTestId("export-csv")).toHaveAccessibleDescription(
    "Export CSV using the shared time range.",
  );
  await page.getByTestId("export-csv").click();
  await expect(page.getByRole("checkbox", { name: "host (2).csv" })).toBeChecked();
  await expect(page.getByTestId("csv-all")).toBeChecked();
  const zip = await download(page, "csv-confirm");
  expect(zip.name).toMatch(/\.zip$/);
  checkCsvZip(zip.bytes, { "host.csv": a.rows(1, 4), "host (2).csv": b.rows(0, 2) });

  // Removing the other copy must leave this file's rows and source bytes intact.
  await page.getByTestId("files-action").click();
  const manager = page.getByTestId("manage-files");
  await manager.getByRole("checkbox", { name: "Select host (2).csv" }).press("Space");
  await page.getByTestId("remove-selected").click();
  await expect(page.getByTestId("confirm-files")).toContainText("host (2).csv");
  await page.getByTestId("confirm-files").getByRole("button", { name: "Cancel" }).click();
  await manager.getByRole("checkbox", { name: "Select host (2).csv" }).press("Space");
  await manager.getByRole("checkbox", { name: "Select host.csv" }).press("Space");
  await page.getByTestId("remove-selected").click();
  await page.getByTestId("confirm-file-action").click();
  await page
    .getByTestId("manage-files")
    .locator("cds-modal-actions")
    .getByText("Close", { exact: true })
    .click();
  await expect.poll(async () => (await readPlot(page)).rows).toBe(2);
  await expect(page.getByTestId("metric-row").first()).toHaveText("host (2).csv");
  const remaining = await download(page, "export-csv");
  expect(remaining.name).toMatch(/^host \(2\)_/);
  expect(remaining.bytes.equals(b.rows(0, 2))).toBe(true);
});

test("independent captures remember their ranges after switching off shared time", async ({
  page,
}) => {
  const first = capture("first.csv", "host", clockTimes("03/16/2026", 10));
  const last = capture("last.csv", "host", clockTimes("03/19/2026", 10));
  await load(page, [first, last]);
  const clock = page.getByTestId("slice-action");
  const file = page.getByTestId("slice-file");
  const share = page.getByTestId("share-time");
  const start = page.getByTestId("start-time");
  await clock.click();
  await start.fill("09:00:06");
  await file.selectOption({ index: 1 });
  await expect(start).toHaveValue("09:00:00");
  await start.fill("09:00:14");
  await page.getByText("Use shared range").click();
  await expect(share).toBeChecked();
  await file.selectOption({ index: 0 });
  await page.getByTestId("slice-apply").click();
  await expect(page.locator(".ts-empty")).toContainText("No samples");
  await page.getByTestId("export-csv").click();
  await expect(page.getByRole("checkbox", { name: "first.csv" })).toBeDisabled();
  await expect(page.getByTestId("csv-all")).toBeChecked();
  expect((await download(page, "csv-confirm")).bytes.equals(last.rows(7, 10))).toBe(true);
  await clock.click();
  await share.press("Space");
  await expect(share).not.toBeChecked();
  await expect(start).toHaveValue("09:00:06");
  await file.selectOption({ index: 1 });
  await expect(start).toHaveValue("09:00:14");
  await page.getByTestId("slice-apply").click();
  await expect.poll(async () => (await readPlot(page)).rows).toBe(3);
  await page.getByTestId("export-csv").click();
  await expect(page.getByTestId("csv-all")).toBeChecked();
  const zip = await download(page, "csv-confirm");
  checkCsvZip(zip.bytes, { "first.csv": first.rows(3, 10), "last.csv": last.rows(7, 10) });
});

test("CSV help and time slice hints are keyboard reachable and restore focus", async ({ page }) => {
  const input = capture("cpu.csv", "host", clockTimes("03/16/2026", 4));
  await load(page, [input]);
  const csv = page.getByTestId("export-csv");
  const tip = page.locator("cds-signpost");
  const explanation = page.getByRole("button", { name: "About CSV export" });
  await page.getByTestId("files-action").focus();
  await page.keyboard.press("Tab");
  await expect(explanation).toBeFocused();
  await explanation.press("Enter");
  await expect(tip).toContainText("Apply a time slice");
  await page.keyboard.press("Escape");
  await expect(tip).toBeHidden();
  await expect(explanation).toBeFocused();
  const clock = page.getByTestId("slice-action");
  await clock.focus();
  await expect(clock.getByRole("tooltip")).toBeInViewport();
  await clock.press("Escape");
  await expect(clock.getByRole("tooltip")).toHaveCount(0);
  await page.getByTestId("slice-action").click();
  const start = page.getByTestId("start-time");
  await expect(start).toHaveAccessibleName("From (UTC)");
  await expect(start).toHaveAccessibleDescription("03/16/2026");
  await expect(page.getByTestId("end-time")).toHaveAccessibleName("To (UTC)");
  await expect(page.getByRole("slider", { name: "Start of range" })).toHaveAttribute(
    "aria-valuetext",
    "03/16/2026 09:00:00 UTC",
  );
  await start.fill("invalid");
  await start.press("Enter");
  await expect(start).toHaveAccessibleDescription(/03\/16\/2026 Use HH:MM:SS/);
  await start.fill("09:00:02");
  await page.getByTestId("slice-apply").click();
  await page.getByTestId("files-action").focus();
  await page.keyboard.press("Tab");
  await expect(csv).toBeFocused();
  await expect(csv).toHaveAccessibleDescription("Export CSV using the selected range.");
  await page.keyboard.press("Tab");
  await expect(explanation).toBeFocused();
  await explanation.press("Space");
  await expect(tip).toContainText("using the selected range");
  await page.keyboard.press("Escape");
  await expect(explanation).toBeFocused();
});

test("row fallback labels identify row numbers", async ({ page }) => {
  await load(page, [capture("rows.csv", "host", ["bad", "times"])]);
  await page.getByTestId("slice-action").click();
  await expect(page.getByTestId("start-time")).toHaveAccessibleName("From row");
  await expect(page.getByTestId("end-time")).toHaveAccessibleName("To row");
  await expect(page.getByRole("slider", { name: "End of range" })).toHaveAttribute(
    "aria-valuetext",
    "Row 2",
  );
});

test("CSV distinguishes an empty slice from an unsliced file", async ({ page }) => {
  await load(page, [capture("host.csv", "a", clockTimes("03/17/2026", 4))]);
  await page.getByTestId("slice-action").click();
  await page.getByTestId("start-time").fill("09:00:01");
  await page.getByTestId("end-time").fill("09:00:01");
  await page.getByTestId("slice-apply").click();
  const csv = page.getByTestId("export-csv");
  await expect(csv).toBeDisabled();
  await expect(csv).toHaveAccessibleDescription("No samples in the selected range.");
});

test("CSV filtering and sorting preserve selected files and leave the chart unchanged", async ({
  page,
}) => {
  const a = capture("active.csv", "main", clockTimes("01/01/2026", 4));
  const b = capture("host-10.csv", "b", clockTimes("12/31/2025", 10));
  const c = capture("host-2.csv", "c", clockTimes("01/02/2026", 3));
  const other = capture("other.csv", "d", clockTimes("01/02/2026", 5));
  await load(page, [a, b, c, other]);
  await page.getByTestId("slice-action").click();
  const file = page.getByTestId("slice-file");
  await file.selectOption({ index: 1 });
  await page.getByTestId("start-time").fill("09:00:02");
  await file.selectOption({ index: 0 });
  await page.getByTestId("slice-apply").click();
  await expect(page.getByTestId("export-csv")).toHaveAccessibleDescription(
    "Export CSV using each file’s selected range.",
  );
  const before = await readPlot(page);
  await page.getByTestId("export-csv").click();
  const dialog = page.getByTestId("csv-dialog");
  const filter = dialog.getByRole("searchbox");
  const names = dialog.locator("cds-grid-row label");
  const sort = (column: string) =>
    dialog.getByRole("button", { name: "Sort by " + column }).click();

  const active = dialog.getByRole("checkbox", { name: "active.csv" });
  await expect(active).not.toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "host-10.csv" })).toBeChecked();
  await active.press("Space");
  await filter.fill("HOST-");
  await expect(dialog.getByRole("status")).toContainText("1 selected file is hidden");
  await sort("File");
  await expect(names).toHaveText(["host-2.csv", "host-10.csv"]);
  await sort("First sample");
  await expect(names.first()).toHaveText("host-10.csv");
  await sort("Rows");
  await expect(names.first()).toHaveText("host-2.csv");
  await dialog.locator("cds-grid-column cds-checkbox").click();
  await expect(dialog.getByRole("status")).toContainText("3 files selected");
  await dialog.getByText("host-2.csv", { exact: true }).click();
  await filter.fill("absent");
  await expect(dialog.getByText("No matching files")).toBeVisible();
  await expect(dialog.getByTestId("csv-all")).toBeDisabled();
  await filter.press("Escape");
  await expect(names).toHaveCount(4);
  await expect(dialog.getByTestId("csv-confirm")).toHaveText("Download ZIP");
  const zip = await download(page, "csv-confirm");
  checkCsvZip(zip.bytes, { [a.file.name]: a.file.buffer, [b.file.name]: b.rows(1, 10) });
  expect(await readPlot(page)).toEqual(before);
});

test("CSV select all includes matching files outside the grid viewport", async ({ page }) => {
  const files = Array.from({ length: 60 }, (_, i) =>
    capture("host-" + i + ".csv", "host-" + i, clockTimes("03/16/2026", 4)),
  );
  await load(page, files);
  await page.getByTestId("slice-action").click();
  await page.getByTestId("start-time").fill("09:00:02");
  await page.getByTestId("slice-apply").click();
  await page.getByTestId("export-csv").click();
  const dialog = page.getByTestId("csv-dialog");
  const grid = dialog.getByRole("grid");
  await expect(grid).toHaveAttribute("aria-rowcount", "61");
  await expect(grid.getByText("host-59.csv", { exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Deselect all" }).click();
  await expect(dialog.getByTestId("csv-confirm")).toBeDisabled();
  await dialog.getByTestId("csv-all").press("Space");
  await expect(dialog.getByRole("status")).toContainText("60 files selected");
  await grid.hover();
  await page.mouse.wheel(0, 3000);
  await expect(grid.getByRole("checkbox", { name: "host-59.csv" })).toBeChecked();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.getByTestId("export-csv").click();
  await expect(dialog.getByTestId("csv-confirm")).toHaveText("Download CSV");
  await expect(grid.getByRole("checkbox", { name: "host-0.csv" })).toBeChecked();
});
