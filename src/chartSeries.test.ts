import { describe, expect, test } from "vite-plus/test";
import {
  applyLegendVisibility,
  buildBaseSeries,
  buildChartTitle,
  buildLegendSettings,
  buildSeriesListSignature,
  reconcileLegendSettings,
  sanitizeDatum,
} from "./chartSeries";
import {
  buildMetricColumnStore,
  buildMetricColumnStoreFromColumnMajorBuffer,
  getMaterializedNumericColumnCount,
} from "./models/dataset";
import { TreeNode } from "./TreeNode";

describe("chartSeries helpers", () => {
  test("sanitizeDatum normalizes chart values", () => {
    expect(sanitizeDatum("nan")).toBeNull();
    expect(sanitizeDatum("12.5")).toBe(12.5);
    expect(sanitizeDatum(4)).toBe(4);
  });

  test("buildChartTitle prefers node path for grouped nodes", () => {
    const node: TreeNode = {
      id: "CPU",
      field_index: -1,
      path: "Host > CPU",
      children: [],
    };

    expect(buildChartTitle(node, ["Timestamp", "CPU Usage"])).toBe("Host > CPU");
  });

  test("buildBaseSeries builds grouped leaf series", () => {
    const metricData = [
      ["t1", "1", "2"],
      ["t2", "3", "nan"],
    ];
    const node: TreeNode = {
      id: "CPU",
      field_index: -1,
      path: "Host > CPU",
      children: [
        {
          id: "Usage",
          field_index: 1,
          path: "Host > CPU > Usage",
          children: [],
        },
        {
          id: "Ready",
          field_index: 2,
          path: "Host > CPU > Ready",
          children: [],
        },
      ],
    };

    const series = buildBaseSeries(node, buildMetricColumnStore(metricData));

    expect(series).toHaveLength(2);
    expect(series[0]?.name).toBe("Usage");
    expect(Array.from(series[0]?.y as Float64Array)).toEqual([1, 3]);
    const readySeries = series[1]?.y as Float64Array | undefined;
    expect(readySeries).toBeDefined();
    expect(Number.isNaN(readySeries?.[1] ?? 0)).toBe(true);
  });

  test("buildBaseSeries lazily reuses zero-copy views for a 24-series group", () => {
    const rowCount = 3;
    const seriesCount = 24;
    const numericSlab = new Float64Array(rowCount * seriesCount);
    for (let seriesIndex = 0; seriesIndex < seriesCount; seriesIndex += 1) {
      for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
        numericSlab[seriesIndex * rowCount + rowIndex] = seriesIndex * 100 + rowIndex;
      }
    }
    const store = buildMetricColumnStoreFromColumnMajorBuffer(
      ["t1", "t2", "t3"],
      numericSlab.buffer,
      rowCount,
      seriesCount + 1,
    );
    const node: TreeNode = {
      id: "CPU",
      field_index: -1,
      path: "Host > CPU",
      children: Array.from({ length: seriesCount }, (_, seriesIndex) => ({
        id: `Metric ${seriesIndex + 1}`,
        field_index: seriesIndex + 1,
        path: `Host > CPU > Metric ${seriesIndex + 1}`,
        children: [],
      })),
    };

    expect(getMaterializedNumericColumnCount(store)).toBe(0);
    const firstBuild = buildBaseSeries(node, store);

    expect(firstBuild).toHaveLength(seriesCount);
    expect(getMaterializedNumericColumnCount(store)).toBe(seriesCount);
    expect(
      firstBuild.every((series) => (series.y as Float64Array).buffer === numericSlab.buffer),
    ).toBe(true);
    expect(Array.from(firstBuild[23]?.y as Float64Array)).toEqual([2300, 2301, 2302]);

    const secondBuild = buildBaseSeries(node, store);
    expect(secondBuild.map((series) => series.y)).toEqual(firstBuild.map((series) => series.y));
    expect(getMaterializedNumericColumnCount(store)).toBe(seriesCount);
  });

  test("buildBaseSeries rejects the same non-chartable containers as the tree", () => {
    const nestedContainer: TreeNode = {
      id: "Host",
      field_index: -1,
      path: "Host",
      children: [
        {
          id: "CPU",
          field_index: -1,
          path: "Host > CPU",
          children: [
            {
              id: "Usage",
              field_index: 1,
              path: "Host > CPU > Usage",
              children: [],
            },
          ],
        },
      ],
    };

    expect(buildBaseSeries(nestedContainer, buildMetricColumnStore([["t1", 1]]))).toEqual([]);
  });

  test("buildBaseSeries preserves a metric that is also a tree branch", () => {
    const metricBranch: TreeNode = {
      id: "Metric",
      field_index: 1,
      path: "Host > Metric",
      children: [
        {
          id: "Nested",
          field_index: -1,
          path: "Host > Metric > Nested",
          children: [],
        },
      ],
    };

    const series = buildBaseSeries(
      metricBranch,
      buildMetricColumnStore([
        ["t1", "10"],
        ["t2", "20"],
      ]),
    );

    expect(series).toHaveLength(1);
    expect(Array.from(series[0]?.y as Float64Array)).toEqual([10, 20]);
  });

  test("buildMetricColumnStore transposes row-major metric data", () => {
    const store = buildMetricColumnStore([
      ["t1", "1", "2"],
      ["t2", "3", "4"],
    ]);

    expect(store.rowCount).toBe(2);
    expect(store.numericColumnCount).toBe(2);
    expect(store.getColumn(0)).toEqual(["t1", "t2"]);
    expect(Array.from(store.getColumn(1) as Float64Array)).toEqual([1, 3]);
    expect(Array.from(store.getColumn(2) as Float64Array)).toEqual([2, 4]);
    expect(store.estimatedBytes).toBeGreaterThan(0);
  });

  test("applyLegendVisibility hides series marked invisible", () => {
    const visible = applyLegendVisibility(
      [
        { name: "Usage", y: [1, 2] },
        { name: "Ready", y: [3, 4] },
      ],
      [{ name: "Ready", visible: false }],
    );

    expect(visible[0]?.visible).toBe(true);
    expect(visible[1]?.visible).toBe("legendonly");
  });

  test("buildLegendSettings treats Plotly legend-only traces as hidden", () => {
    expect(
      buildLegendSettings([
        { name: "Usage", visible: true },
        { name: "Ready", visible: "legendonly" },
      ]),
    ).toEqual([
      { name: "Usage", visible: true },
      { name: "Ready", visible: false },
    ]);
  });

  test("reconcileLegendSettings preserves selection for the same series list", () => {
    const previousSettings = [
      { name: "Usage", visible: true },
      { name: "Ready", visible: false },
    ];
    const nextDefaultSettings = buildLegendSettings([
      { name: "Usage", y: [10, 20] },
      { name: "Ready", y: [30, 40] },
    ]);

    expect(reconcileLegendSettings(previousSettings, nextDefaultSettings)).toBe(previousSettings);
  });

  test("reconcileLegendSettings resets selection when the series list changes", () => {
    const previousSettings = [
      { name: "Usage", visible: true },
      { name: "Ready", visible: false },
    ];
    const nextDefaultSettings = buildLegendSettings([
      { name: "Usage", y: [10, 20] },
      { name: "Wait", y: [30, 40] },
    ]);

    expect(reconcileLegendSettings(previousSettings, nextDefaultSettings)).toEqual(
      nextDefaultSettings,
    );
  });

  test("buildSeriesListSignature is stable across metric paths with the same series list", () => {
    const firstMetric: TreeNode = {
      id: "CPU 0",
      field_index: -1,
      path: "Host > CPU > CPU 0",
      children: [
        { id: "Usage", field_index: 1, path: "Host > CPU > CPU 0 > Usage", children: [] },
        { id: "Ready", field_index: 2, path: "Host > CPU > CPU 0 > Ready", children: [] },
      ],
    };
    const secondMetric: TreeNode = {
      id: "CPU 1",
      field_index: -1,
      path: "Host > CPU > CPU 1",
      children: [
        { id: "Usage", field_index: 3, path: "Host > CPU > CPU 1 > Usage", children: [] },
        { id: "Ready", field_index: 4, path: "Host > CPU > CPU 1 > Ready", children: [] },
      ],
    };

    expect(buildSeriesListSignature(firstMetric)).toBe(buildSeriesListSignature(secondMetric));
  });
});
