import type { Dataset, DatasetId } from "./models/dataset";
import { findTreeNodeByPath, isChartableNode } from "./TreeNode";
import type { TreeNode } from "./TreeNode";

export interface MetricSelection {
  readonly datasetId: DatasetId;
  readonly nodePath: string;
}

export interface ResolvedMetricSelection {
  readonly dataset: Dataset;
  readonly node: TreeNode;
}

export const createMetricSelection = (datasetId: DatasetId, node: TreeNode): MetricSelection => ({
  datasetId,
  nodePath: node.path,
});

export const metricSelectionKeyFromParts = (datasetId: DatasetId, nodePath: string): string =>
  `${datasetId.length}:${datasetId}${nodePath}`;

export const metricSelectionKey = (selection: MetricSelection): string =>
  metricSelectionKeyFromParts(selection.datasetId, selection.nodePath);

export const datasetTreeRowKey = (datasetId: DatasetId, rootPath = ""): string =>
  metricSelectionKeyFromParts(datasetId, rootPath);

export function retainExpandedRows(expanded: Set<string>, ids: ReadonlySet<DatasetId>) {
  if (!expanded.size) return expanded;
  const kept = new Set<string>();
  for (const key of expanded) {
    const start = key.indexOf(":") + 1;
    const length = Number(key.slice(0, start - 1));
    if (ids.has(key.slice(start, start + length))) kept.add(key);
  }
  return kept.size === expanded.size ? expanded : kept;
}

export const resolveMetricSelection = (
  datasets: readonly Dataset[],
  selection: MetricSelection | null,
): ResolvedMetricSelection | null => {
  if (!selection) {
    return null;
  }

  const dataset = datasets.find((candidate) => candidate.source.id === selection.datasetId);
  if (!dataset) {
    return null;
  }

  const node = findTreeNodeByPath(dataset.metricFieldTree, selection.nodePath);
  return node && isChartableNode(node) ? { dataset, node } : null;
};

export const isSameMetricSelection = (
  left: MetricSelection | null,
  right: MetricSelection | null,
): boolean =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.datasetId === right.datasetId &&
    left.nodePath === right.nodePath);
