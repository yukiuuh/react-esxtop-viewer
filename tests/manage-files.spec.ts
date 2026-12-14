import { expect, test, type Page } from "@playwright/test";

const csv = (name: string, second = 0) => ({
  name,
  mimeType: "text/csv",
  buffer: Buffer.from(
    '"Timestamp","\\Host\\CPU\\Usage"\n"03/17/2026 09:00:' +
      String(second).padStart(2, "0") +
      '","42"\n',
  ),
});
const open = async (page: Page) => {
  await page.goto("/");
  await page.getByTestId("files-action").click();
  return page.getByTestId("manage-files");
};
const close = async (page: Page) =>
  page
    .getByTestId("manage-files")
    .locator("cds-modal-actions")
    .getByText("Close", { exact: true })
    .click();
const worker = "**/esxtopParser.worker-*.js";

test("selects all matching rows across virtual pages and confirms hidden selections", async ({
  page,
}) => {
  const dialog = await open(page);
  const input = page.getByTestId("file-input");
  const empty = Array.from({ length: 1000 }, (_, i) => ({
    name: "capture-" + i + ".csv",
    mimeType: "text/csv",
    buffer: Buffer.alloc(0),
  }));
  await input.setInputFiles([csv("server-10.csv", 3), csv("server-2.csv", 8), ...empty]);
  const grid = dialog.getByRole("grid");
  await expect(dialog.getByTestId("total")).toContainText("1000 failed");
  await expect(grid).toHaveAttribute("aria-rowcount", "1003");
  expect(await grid.locator("cds-grid-row").count()).toBeLessThan(50);
  const status = dialog.getByRole("combobox", { name: "Filter by status" });
  await status.selectOption("loaded");
  const first = grid.locator("cds-grid-row").first();
  const sort = (label: string) => dialog.getByRole("button", { name: "Sort by " + label }).click();
  await sort("File");
  await expect(first).toHaveAttribute("data-name", "server-2.csv");
  await sort("Start");
  await expect(first).toHaveAttribute("data-name", "server-10.csv");
  await first.locator("cds-checkbox").click();
  await status.selectOption("failed");
  await expect(dialog.getByTestId("selected-count")).toContainText("1 hidden");
  await grid.locator("cds-grid-column cds-checkbox").click();
  await expect(dialog.getByTestId("selected-count")).toHaveText(
    "1001 selected (1 hidden by filters)",
  );
  const head = await grid.locator("cds-grid-column").first().boundingBox();
  await grid.hover();
  await page.mouse.wheel(0, 50000);
  await expect(grid.getByRole("checkbox", { name: "Select capture-999.csv" })).toBeChecked();
  expect(await grid.locator("cds-grid-column").first().boundingBox()).toEqual(head);
  await dialog.getByTestId("remove-selected").click();
  const confirmation = page.getByTestId("confirm-files");
  await expect(confirmation).toContainText("1 selected file is hidden");
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect(grid.getByRole("checkbox", { name: "Select capture-999.csv" })).toBeChecked();
  await dialog.getByRole("searchbox").fill("nonexistent");
  await expect(dialog.getByText("No matching files")).toBeVisible();
  await dialog.getByTestId("remove-selected").click();
  await expect(confirmation).toContainText("1001 selected files are hidden");
  await page.getByTestId("confirm-file-action").click();
  await dialog.getByRole("button", { name: "Clear filters" }).click();
  await expect(first).toHaveAttribute("data-name", "server-2.csv");
  await expect(dialog.getByTestId("remove-selected")).toBeDisabled();
  await expect(page.getByTestId("metric-row")).toHaveText("server-2.csv");
});

test("removing an active file and a queued file leaves the rest running after close", async ({
  page,
}) => {
  // Hold only the first worker so even a fast machine can remove the active row.
  await page.route(
    worker,
    (route) => route.fulfill({ contentType: "text/javascript", body: "self.onmessage=()=>{};" }),
    { times: 1 },
  );
  const dialog = await open(page);
  const input = page.getByTestId("file-input");
  await input.setInputFiles([csv("first.csv"), csv("skip.csv"), csv("keep.csv")]);
  await expect(dialog.locator('[data-phase="loading"]')).toHaveCount(1);
  await input.setInputFiles(csv("added.csv"));
  await expect(dialog.locator('[data-phase="queued"]')).toHaveCount(3);
  for (const name of ["first.csv", "skip.csv"]) {
    await dialog.getByRole("checkbox", { name: "Select " + name }).press("Space");
  }
  await dialog.getByTestId("remove-selected").click();
  await page.getByTestId("confirm-file-action").click();
  await close(page);
  await expect(page.getByTestId("file-status")).toHaveText("2 loaded");
  await expect(page.getByTestId("metric-row")).toHaveText(["keep.csv", "added.csv"]);
  const diagnostics = await page.evaluate(() => window.__ESXTOP_PERF__?.snapshot());
  expect(diagnostics?.datasetCommits.flatMap((commit) => commit.fileNames)).toEqual([
    "keep.csv",
    "added.csv",
  ]);
  expect(diagnostics?.diagnostics.activeWorkerCount).toBe(0);
  expect(diagnostics?.diagnostics.maxActiveWorkerCount).toBe(1);
});

test("clear all includes filtered files and cancels the queue", async ({ page }) => {
  await page.route(worker, (route) =>
    route.fulfill({ contentType: "text/javascript", body: "self.onmessage=()=>{};" }),
  );
  const dialog = await open(page);
  await page.getByTestId("file-input").setInputFiles([csv("active.csv"), csv("queued.csv")]);
  await expect(dialog.locator('[data-phase="loading"]')).toHaveCount(1);
  await dialog.getByRole("searchbox").fill("queued");
  await dialog.getByTestId("clear-files").click();
  await expect(page.getByTestId("confirm-files")).toContainText("including 1 hidden");
  await page.getByTestId("confirm-file-action").click();
  await expect(dialog.getByText("No files open")).toBeVisible();
  await expect(page.getByTestId("export-csv")).toBeDisabled();
  expect(
    await page.evaluate(() => window.__ESXTOP_PERF__?.snapshot().diagnostics.activeWorkerCount),
  ).toBe(0);
});

test("retry restores a failed file in place and does not reparse the next one", async ({
  page,
}) => {
  await page.route(
    worker,
    (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: 'self.onmessage=()=>{throw new Error("worker unavailable")};',
      }),
    { times: 1 },
  );
  const dialog = await open(page);
  await page.getByTestId("file-input").setInputFiles([csv("same.csv", 1), csv("same.csv", 2)]);
  await expect(dialog.getByTestId("total")).toContainText("1 loaded · 1 failed");
  const kept = await page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.datasets()[0]?.id);
  await dialog.locator('[aria-label="Retry same.csv"]').click();
  await expect(dialog.getByTestId("total")).toHaveText("2 files · 2 loaded");
  const ids = await page.evaluate(() => window.__ESXTOP_PERF_DRIVER__?.datasets().map((d) => d.id));
  expect(ids?.[1]).toBe(kept);
  expect(ids?.[0]).not.toBe(kept);
  expect(await page.evaluate(() => window.__ESXTOP_PERF__?.snapshot().datasetCommits.length)).toBe(
    2,
  );
  await expect(dialog.locator("cds-grid-row").first()).toContainText("09:00:01");
});
