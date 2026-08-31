import type { Data, Datum, PlotData } from "plotly.js";
import type { TreeNode } from "./TreeNode";
import type { MetricColumn } from "./models/dataset";

export type LegendSetting = {
  name: string;
  visible: boolean;
};

export type ScatterGlSeries = Partial<PlotData> & {
  type: "scattergl";
  x: PlotData["x"];
  y: PlotData["y"];
  marker: {
    symbol: "circle";
    opacity: number;
    size: number;
  };
  mode: "lines+markers";
};

export const sanitizeDatum = (datum: Datum): number | null => {
  if (datum === null || datum === undefined) {
    return null;
  }

  if (typeof datum === "number") {
    return isNaN(datum) ? null : datum;
  }

  if (typeof datum === "string") {
    if (datum.toLowerCase() === "nan") {
      return null;
    }

    const num = parseFloat(datum);
    return isNaN(num) ? null : num;
  }

  return null;
};

export const buildChartTitle = (node: TreeNode, metricField: readonly string[]): string => {
  return node.field_index < 0 ? node.path : (metricField[node.field_index] ?? node.path);
};

const toPlotlyColumn = (column: MetricColumn | undefined): PlotData["x"] => {
  if (column === undefined) {
    return [];
  }

  return column instanceof Float64Array ? column : Array.from(column);
};

export const buildBaseSeries = (
  node: TreeNode,
  metricColumns: readonly MetricColumn[],
): ScatterGlSeries[] => {
  const x = toPlotlyColumn(metricColumns[0]);

  if (node.field_index < 0) {
    return node.children
      .filter((child) => child.children.length === 0 && child.field_index > 0)
      .map(
        (leaf) =>
          ({
            type: "scattergl",
            x,
            y: toPlotlyColumn(metricColumns[leaf.field_index]),
            name: leaf.id,
            marker: { symbol: "circle", opacity: 1, size: 5 },
            mode: "lines+markers",
          }) satisfies ScatterGlSeries,
      );
  }

  return [
    {
      type: "scattergl",
      x,
      y: toPlotlyColumn(metricColumns[node.field_index]),
      marker: { symbol: "circle", opacity: 1, size: 3 },
      mode: "lines+markers",
    } satisfies ScatterGlSeries,
  ];
};

export const buildSeriesListSignature = (node: TreeNode): string => {
  if (node.field_index < 0) {
    return JSON.stringify(
      node.children
        .filter((child) => child.children.length === 0 && child.field_index > 0)
        .map((leaf) => leaf.id),
    );
  }

  return JSON.stringify([""]);
};

export const buildLegendSettings = (series: readonly Data[]): LegendSetting[] =>
  series.map((item) => ({
    name: item.name || "",
    visible: !("visible" in item) || item.visible === undefined || item.visible === true,
  }));

export const hasSameLegendSeries = (
  previousSettings: LegendSetting[],
  nextSettings: LegendSetting[],
): boolean =>
  previousSettings.length === nextSettings.length &&
  previousSettings.every((setting, index) => setting.name === nextSettings[index]?.name);

export const reconcileLegendSettings = (
  previousSettings: LegendSetting[],
  nextDefaultSettings: LegendSetting[],
): LegendSetting[] => {
  if (hasSameLegendSeries(previousSettings, nextDefaultSettings)) {
    return previousSettings;
  }

  return nextDefaultSettings;
};

export const applyLegendVisibility = (
  series: readonly Partial<PlotData>[],
  legendSettings: readonly LegendSetting[],
): Partial<PlotData>[] => {
  return series.map((item) => {
    const visible = legendSettings.find((setting) => setting.name === item.name)?.visible;

    return {
      ...item,
      visible: visible || visible === undefined ? true : "legendonly",
    };
  });
};
