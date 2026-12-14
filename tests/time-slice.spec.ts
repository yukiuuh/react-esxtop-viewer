import { test, expect, type Page } from "@playwright/test";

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
  };
};
const clockTimes = (day: string, count: number) =>
  Array.from({ length: count }, (_, i) => day + " 09:00:" + String(i * 2).padStart(2, "0"));
const load = async (page: Page, captures: ReturnType<typeof capture>[]) => {
  await page.goto("/");
  await page.getByTestId("file-input").setInputFiles(captures.map((c) => c.file));
  await expect(page.locator("cds-file")).toContainText("Loaded");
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

test("the chart toolbar keeps zoom, pan and reset without point selection", async ({ page }) => {
  await load(page, [capture("cpu.csv", "host", clockTimes("03/16/2026", 21))]);
  await page.locator(".plotly-chart").hover();
  const toolbar = page.locator(".plotly-chart .modebar");
  for (const title of ["Zoom", "Pan", "Reset axes"]) {
    await expect(toolbar.locator(`[data-title="${title}"]`)).toBeVisible();
  }
  await expect(
    toolbar.locator('[data-title="Box Select"], [data-title="Lasso Select"]'),
  ).toHaveCount(0);
});

test("vertical drags leave the chart unchanged", async ({ page }) => {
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
});
