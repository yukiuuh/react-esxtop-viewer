import { CdsTree, CdsTreeItem } from "@cds/react/tree-view";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { TreeNode } from "./TreeNode";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Dataset, DatasetId } from "./models/dataset";
import { ClarityIcons, blockIcon, blocksGroupIcon, folderIcon } from "@cds/core/icon";
import { CdsIcon } from "@cds/react/icon";
import { recordPerfDuration } from "./perf/collector";
import { createMetricSelection, datasetTreeRowKey, isSameMetricSelection } from "./metricSelection";
import type { MetricSelection } from "./metricSelection";
import { buildMetricBrowserRows, collectExpandedMetricRowIds } from "./metricBrowserRows";

ClarityIcons.addIcons(blockIcon, blocksGroupIcon, folderIcon);

type Props = {
  loading?: boolean;
  datasets?: Dataset[];
  resetKey?: string;
  selection?: MetricSelection | null;
  onSelectedChange?: (node: TreeNode, datasetId: DatasetId) => void;
};

export interface MultiFileMetricBrowserHandle {
  expandAll(): boolean;
  rowCount(): number;
}

const MultiFileMetricBrowser = forwardRef<MultiFileMetricBrowserHandle, Props>((props, ref) => {
  const { loading, datasets, resetKey, selection = null, onSelectedChange } = props;
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(new Set());

  useEffect(() => {
    setExpandedNodes(new Set());
  }, [resetKey]);

  const flatRows = useMemo(() => {
    const startedAtMs = performance.now();
    const rows = buildMetricBrowserRows(datasets, expandedNodes);
    recordPerfDuration("tree.flatten", startedAtMs);
    return rows;
  }, [datasets, expandedNodes]);

  const parentRef = useRef<HTMLDivElement>(null);

  const rowVirtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 36, // 1行の高さをより現実に即した36pxに修正
    overscan: 10,
  });

  useImperativeHandle(
    ref,
    () => ({
      expandAll() {
        if (!datasets || datasets.length === 0) return false;
        const expandedNodeIds = new Set<string>();
        datasets.forEach((dataset) => {
          const fileNodeId = datasetTreeRowKey(dataset.source.id, dataset.metricFieldTree.path);
          expandedNodeIds.add(fileNodeId);
          collectExpandedMetricRowIds(
            dataset.metricFieldTree.children,
            dataset.source.id,
            expandedNodeIds,
          );
        });
        setExpandedNodes(expandedNodeIds);
        return true;
      },
      rowCount() {
        return flatRows.length;
      },
    }),
    [datasets, flatRows.length],
  );

  const handleToggleExpand = (rowId: string) => {
    setExpandedNodes((prev) => {
      const newSet = new Set(prev);
      if (newSet.has(rowId)) {
        newSet.delete(rowId);
      } else {
        newSet.add(rowId);
      }
      return newSet;
    });
  };

  const handleSelectNode = (node: TreeNode, datasetId: DatasetId) => {
    onSelectedChange?.(node, datasetId);
  };

  if (loading) {
    return <></>;
  }

  return (
    <div
      ref={parentRef}
      data-testid="metric-browser"
      style={{ height: "100%", overflowY: "scroll", overflowX: "clip" }}
    >
      <div style={{ overflow: "visible", width: "90vw" }}>
        <CdsTree
          style={{
            height: `${rowVirtualizer.getTotalSize()}px`,
            width: "100%",
            position: "relative",
            userSelect: "none",
          }}
        >
          {rowVirtualizer.getVirtualItems().map((virtualItem) => {
            const row = flatRows[virtualItem.index];
            if (!row) return null;
            return (
              <CdsTreeItem
                key={row.id}
                data-testid="metric-row"
                data-row-id={row.id}
                data-node-path={row.node.path}
                data-field-index={row.node.field_index}
                data-selectable={row.isSelectable ? "true" : "false"}
                selected={
                  row.isSelectable &&
                  isSameMetricSelection(selection, createMetricSelection(row.datasetId, row.node))
                }
                expanded={row.isExpanded}
                expandable={row.node.children.length > 0}
                onExpandedChange={() => handleToggleExpand(row.id)}
                onSelectedChange={() =>
                  row.isSelectable && handleSelectNode(row.node, row.datasetId)
                }
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  height: `${virtualItem.size}px`,
                  transform: `translateY(${virtualItem.start}px)`,
                  paddingLeft: `${row.depth * 1.2}rem`,
                  cursor: row.isSelectable ? "pointer" : "default",
                }}
              >
                <CdsIcon
                  shape={
                    row.node.children.length == 0
                      ? "block"
                      : row.node.children.some((child) => child.field_index == -1)
                        ? "folder"
                        : "blocks-group"
                  }
                />
                {row.node.id}
              </CdsTreeItem>
            );
          })}
        </CdsTree>
      </div>
    </div>
  );
});

MultiFileMetricBrowser.displayName = "MultiFileMetricBrowser";

export default MultiFileMetricBrowser;
