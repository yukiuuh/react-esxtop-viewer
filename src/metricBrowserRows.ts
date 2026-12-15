import { isChartableNode } from "./TreeNode";
import type { TreeNode } from "./TreeNode";
import type { Dataset, DatasetId } from "./models/dataset";
import { datasetTreeRowKey, metricSelectionKeyFromParts } from "./metricSelection";

export interface MetricBrowserRow {
  readonly id: string;
  readonly node: TreeNode;
  readonly depth: number;
  readonly position: number;
  readonly siblings: number;
  readonly isExpanded: boolean;
  readonly datasetId: DatasetId;
  readonly isSelectable: boolean;
}

export const collectExpandedMetricRowIds = (
  nodes: readonly TreeNode[],
  datasetId: DatasetId,
  expandedNodeIds: Set<string>,
): void => {
  for (const node of nodes) {
    if (node.children.length === 0) continue;
    expandedNodeIds.add(metricSelectionKeyFromParts(datasetId, node.path));
    collectExpandedMetricRowIds(node.children, datasetId, expandedNodeIds);
  }
};

export const buildMetricBrowserRows = (
  datasets: readonly Dataset[] | undefined,
  expandedNodes: ReadonlySet<string>,
): MetricBrowserRow[] => {
  if (!datasets) {
    return [];
  }

  const rows: MetricBrowserRow[] = [];
  const buildMetricRows = (
    nodes: readonly TreeNode[],
    depth: number,
    datasetId: DatasetId,
  ): void => {
    let position = 0;
    for (const node of nodes) {
      const rowId = metricSelectionKeyFromParts(datasetId, node.path);
      const isExpanded = node.children.length > 0 && expandedNodes.has(rowId);
      rows.push({
        id: rowId,
        node,
        depth,
        position: ++position,
        siblings: nodes.length,
        isExpanded,
        datasetId,
        isSelectable: isChartableNode(node),
      });

      if (isExpanded) {
        buildMetricRows(node.children, depth + 1, datasetId);
      }
    }
  };

  let filePosition = 0;
  for (const dataset of datasets) {
    const fileNodeId = datasetTreeRowKey(dataset.source.id, dataset.metricFieldTree.path);
    const isFileExpanded = expandedNodes.has(fileNodeId);
    rows.push({
      id: fileNodeId,
      node: {
        id: dataset.source.displayName ?? dataset.source.fileName,
        children: dataset.metricFieldTree.children,
        path: dataset.metricFieldTree.path,
        field_index: -2,
      },
      depth: 0,
      position: ++filePosition,
      siblings: datasets.length,
      isExpanded: isFileExpanded,
      datasetId: dataset.source.id,
      isSelectable: false,
    });

    if (isFileExpanded) {
      buildMetricRows(dataset.metricFieldTree.children, 1, dataset.source.id);
    }
  }

  return rows;
};
