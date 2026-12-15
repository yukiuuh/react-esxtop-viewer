import { describe, expect, test, vi } from "vite-plus/test";
import type { ChartSeries } from "../chartSeries";
import {
  applyLegendVisibility,
  buildLegendSettings,
  buildPlotlyBaseSeries,
  consumeNextPlotlyAfterPlot,
  consumePlotlyUpdateFallback,
  hasSameLegendSettings,
  MARKER_POINT_LIMIT,
  normalizeRelayoutEvent,
  observePlotlyResize,
  reconcileLegendSettings,
  type PlotlyResizeRuntime,
} from "./plotlyAdapter";

vi.mock("plotly.js-dist-min", () => ({
  default: {
    Plots: { resize: vi.fn() },
    toImage: vi.fn(),
  },
}));

vi.mock("react-plotly.js/factory.js", () => ({
  default: () => () => null,
}));

const chartSeries = (pointCount: number, name = "Usage"): ChartSeries => ({
  name,
  x: Array.from({ length: pointCount }, (_, index) => `t${index}`),
  y: Float64Array.from({ length: pointCount }, (_, index) =>
    index === pointCount - 1 ? Number.NaN : index,
  ),
  markerSize: 5,
});

describe("Plotly adapter", () => {
  test("compacts selected columns without changing shape, order, or NaN values", () => {
    const first = chartSeries(100, "Usage");
    const second = chartSeries(100, "Ready");
    const plotlySeries = buildPlotlyBaseSeries([first, second]);
    const firstPlotlySeries = plotlySeries[0];
    const secondPlotlySeries = plotlySeries[1];
    if (firstPlotlySeries === undefined || secondPlotlySeries === undefined) {
      throw new Error("Expected two Plotly series");
    }

    expect(plotlySeries.map(({ name }) => name)).toEqual(["Usage", "Ready"]);
    expect(plotlySeries.map(({ y }) => y?.length)).toEqual([100, 100]);
    expect(plotlySeries.every(({ mode }) => mode === "lines+markers")).toBe(true);
    expect((firstPlotlySeries.y as Float64Array).buffer).not.toBe((first.y as Float64Array).buffer);
    expect(Number.isNaN((secondPlotlySeries.y as Float64Array)[99] ?? 0)).toBe(true);
  });

  test("reuses compacted columns when a chart update keeps the same dataset", () => {
    const source = chartSeries(3);
    const cache = new WeakMap<typeof source.x, ReturnType<typeof buildPlotlyBaseSeries>[number]["x"]>();
    const first = buildPlotlyBaseSeries([source], cache)[0];
    const second = buildPlotlyBaseSeries([source], cache)[0];
    if (first === undefined || second === undefined) throw new Error("Expected one Plotly series");

    expect(second.x).toBe(first.x);
    expect(second.y).toBe(first.y);
  });

  test("switches only the display mode above the aggregate marker threshold", () => {
    const boundary = buildPlotlyBaseSeries([chartSeries(MARKER_POINT_LIMIT)]);
    const overBoundary = buildPlotlyBaseSeries([
      chartSeries(MARKER_POINT_LIMIT / 2, "First"),
      chartSeries(MARKER_POINT_LIMIT / 2 + 1, "Second"),
    ]);

    expect(boundary[0]?.mode).toBe("lines+markers");
    expect(overBoundary.every(({ mode }) => mode === "lines")).toBe(true);
    expect(overBoundary.reduce((total, series) => total + (series.y?.length ?? 0), 0)).toBe(
      MARKER_POINT_LIMIT + 1,
    );
  });

  test("normalizes legend visibility and preserves settings for the same series list", () => {
    const baseSeries = buildPlotlyBaseSeries([
      chartSeries(2, "Usage"),
      chartSeries(2, "Ready"),
    ]);
    const hidden = applyLegendVisibility(baseSeries, [{ name: "Ready", visible: false }]);
    expect(hidden.map(({ visible }) => visible)).toEqual([true, "legendonly"]);

    const currentSettings = [
      { name: "Usage", visible: true },
      { name: "Ready", visible: false },
    ];
    const nextSettings = buildLegendSettings(hidden);
    expect(nextSettings).toEqual(currentSettings);
    expect(hasSameLegendSettings(currentSettings, nextSettings)).toBe(true);
    expect(reconcileLegendSettings(currentSettings, nextSettings)).toBe(currentSettings);
    expect(
      reconcileLegendSettings(currentSettings, [
        { name: "Usage", visible: true },
        { name: "Wait", visible: true },
      ]),
    ).toEqual([
      { name: "Usage", visible: true },
      { name: "Wait", visible: true },
    ]);
  });

  test("normalizes only supported relayout values", () => {
    expect(normalizeRelayoutEvent({ "xaxis.range": [0, 5] })).toEqual({
      xRangeStart: 0,
      xRangeEnd: 5,
    });
    expect(
      normalizeRelayoutEvent({
        "xaxis.range[0]": "2024-01-01T00:00:00Z",
        "xaxis.range[1]": "2024-01-01T01:00:00Z",
        "yaxis.autorange": true,
      }),
    ).toEqual({
      xRangeStart: "2024-01-01T00:00:00Z",
      xRangeEnd: "2024-01-01T01:00:00Z",
      yAutorange: true,
    });
  });

  test("rejects a queued callback after a later macrotask commits newer inputs", async () => {
    const first = { data: [], layout: { datarevision: 1 }, afterPlotConsumed: false };
    const second = { data: [], layout: { datarevision: 2 }, afterPlotConsumed: false };
    const queue = [first];
    let latest = first;

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    latest = second;
    queue.push(second);

    expect(consumeNextPlotlyAfterPlot(queue, first, latest)).toEqual({
      expected: first,
      matchesLatestInputs: false,
    });
    expect(first.afterPlotConsumed).toBe(true);
    expect(consumePlotlyUpdateFallback(queue, first, second, latest)).toBeUndefined();
    expect(consumeNextPlotlyAfterPlot(queue, second, latest)).toEqual({
      expected: second,
      matchesLatestInputs: true,
    });
    expect(second.afterPlotConsumed).toBe(true);
    expect(consumePlotlyUpdateFallback(queue, second, second, latest)).toBeUndefined();
    expect(consumeNextPlotlyAfterPlot(queue, second, latest)).toBeUndefined();
  });

  test("does not let an unrelated resize afterplot consume a pending render", () => {
    const pending = { data: [], layout: { datarevision: 2 }, afterPlotConsumed: false };
    const queue = [pending];

    expect(
      consumeNextPlotlyAfterPlot(
        queue,
        { data: [], layout: { datarevision: 1 } },
        pending,
      ),
    ).toBeUndefined();
    expect(queue).toEqual([pending]);
    expect(pending.afterPlotConsumed).toBe(false);
    expect(consumeNextPlotlyAfterPlot(queue, pending, pending)).toEqual({
      expected: pending,
      matchesLatestInputs: true,
    });
  });

  test("accepts a latest render that coalesces older queued inputs", () => {
    const first = { data: [], layout: { datarevision: 1 }, afterPlotConsumed: false };
    const latest = { data: [], layout: { datarevision: 2 }, afterPlotConsumed: false };
    const queue = [first, latest];

    expect(consumeNextPlotlyAfterPlot(queue, latest, latest)).toEqual({
      expected: latest,
      matchesLatestInputs: true,
    });
    expect(first.afterPlotConsumed).toBe(true);
    expect(latest.afterPlotConsumed).toBe(true);
    expect(queue).toEqual([]);
  });

  test("coalesces resize observations and cancels pending work on cleanup", () => {
    let observerCallback: (() => void) | undefined;
    let frameCallback: FrameRequestCallback | undefined;
    const observe = vi.fn();
    const disconnect = vi.fn();
    const cancelFrame = vi.fn();
    const resize = vi.fn();
    const requestFrame = vi.fn((callback: FrameRequestCallback) => {
      frameCallback = callback;
      return 7;
    });
    const runtime: PlotlyResizeRuntime = {
      createObserver(callback) {
        observerCallback = callback;
        return { observe, disconnect };
      },
      requestFrame,
      cancelFrame,
    };
    let width = 100;
    const target = {
      getBoundingClientRect: () => ({ width, height: 50 }),
    } as Element;

    const cleanup = observePlotlyResize(target, resize, runtime);
    observerCallback?.();
    expect(resize).not.toHaveBeenCalled();
    width = 101;
    observerCallback?.();
    width = 102;
    observerCallback?.();
    expect(observe).toHaveBeenCalledWith(target);
    expect(resize).not.toHaveBeenCalled();
    expect(requestFrame).toHaveBeenCalledTimes(1);

    frameCallback?.(0);
    expect(resize).toHaveBeenCalledTimes(1);

    width = 101;
    observerCallback?.();
    expect(requestFrame).toHaveBeenCalledTimes(2);
    cleanup();
    cleanup();
    frameCallback?.(0);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(cancelFrame).toHaveBeenCalledWith(7);
    expect(resize).toHaveBeenCalledTimes(1);
  });
});
