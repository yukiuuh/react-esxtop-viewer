import { chartableChildNodes, isChartableNode } from "./TreeNode";
import type { TreeNode } from "./TreeNode";
import type { MetricColumn, MetricColumnStore, MetricValue } from "./models/dataset";

export type ChartSeries = {
  readonly x: MetricColumn;
  readonly y: MetricColumn;
  readonly name?: string;
  readonly markerSize: number;
};

export const sanitizeDatum = (datum: MetricValue | undefined): number | null => {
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

const toChartColumn = (column: MetricColumn | undefined): MetricColumn => column ?? [];

export const buildBaseSeries = (
  node: TreeNode,
  metricStore: MetricColumnStore,
): ChartSeries[] => {
  if (!isChartableNode(node)) {
    return [];
  }

  const x = toChartColumn(metricStore.getColumn(0));

  if (node.field_index < 0) {
    return chartableChildNodes(node).map(
      (leaf) =>
        ({
          x,
          y: toChartColumn(metricStore.getColumn(leaf.field_index)),
          name: leaf.id,
          markerSize: 5,
        }) satisfies ChartSeries,
    );
  }

  return [
    {
      x,
      y: toChartColumn(metricStore.getColumn(node.field_index)),
      markerSize: 3,
    } satisfies ChartSeries,
  ];
};

export const buildSeriesListSignature = (node: TreeNode): string => {
  if (node.field_index < 0) {
    return JSON.stringify(chartableChildNodes(node).map((leaf) => leaf.id));
  }

  return JSON.stringify([""]);
};
