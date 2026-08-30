import { CdsTree, CdsTreeItem } from "@cds/react/tree-view";
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { TreeNode } from "./TreeNode";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Dataset } from "./models/dataset";
import { ClarityIcons, blockIcon, blocksGroupIcon, folderIcon } from "@cds/core/icon";
import { CdsIcon } from "@cds/react/icon";
import { recordPerfDuration } from "./perf/collector";

ClarityIcons.addIcons(blockIcon, blocksGroupIcon, folderIcon);

type Props = {
  loading?: boolean;
  datasets?: Dataset[];
  resetKey?: string;
  onSelectedChange?: (node: TreeNode, selectedDatasetIndex: number) => void;
};

interface FlatRow {
  id: string;
  node: TreeNode;
  depth: number;
  isExpanded: boolean;
  dataIndex: number;
  isSelectable: boolean;
}

export interface MultiFileMetricBrowserHandle {
  expandAll(): boolean;
  rowCount(): number;
}

const collectExpandedNodeIds = (
  nodes: readonly TreeNode[],
  parentPath: string,
  expandedNodeIds: Set<string>,
): void => {
  for (const node of nodes) {
    const currentPath = `${parentPath}/${node.id}`;
    expandedNodeIds.add(currentPath);
    collectExpandedNodeIds(node.children, currentPath, expandedNodeIds);
  }
};

const MultiFileMetricBrowser = forwardRef<MultiFileMetricBrowserHandle, Props>((props, ref) => {
  const { loading, datasets, resetKey, onSelectedChange } = props;
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(new Set());
  const [selectedNodePath, setSelectedNodePath] = useState<string>("");

  useEffect(() => {
    setExpandedNodes(new Set());
    setSelectedNodePath("");
  }, [resetKey]);

  const flatRows = useMemo((): FlatRow[] => {
    const startedAtMs = performance.now();
    const rows: FlatRow[] = [];
    if (!datasets) {
      recordPerfDuration("tree.flatten", startedAtMs);
      return rows;
    }

    const buildMetricRows = (
      nodes: TreeNode[],
      depth: number,
      dataIndex: number,
      parentPath: string,
    ) => {
      nodes.forEach((node) => {
        const currentPath = `${parentPath}/${node.id}`;
        const isExpanded = expandedNodes.has(currentPath);
        rows.push({
          id: currentPath,
          node,
          depth,
          isExpanded,
          dataIndex,
          isSelectable: true,
        });

        if (isExpanded && node.children) {
          buildMetricRows(node.children, depth + 1, dataIndex, currentPath);
        }
      });
    };

    datasets.forEach((dataset, index) => {
      // フィルタリングによって子が空になった場合でもファイル名は表示する
      if (!dataset.metricFieldTree) return;

      const fileNodeId = `file-${index}`;
      const isFileExpanded = expandedNodes.has(fileNodeId);

      rows.push({
        id: fileNodeId,
        node: {
          id: dataset.fileName,
          children: dataset.metricFieldTree.children,
          path: fileNodeId,
          field_index: -2,
        },
        depth: 0,
        isExpanded: isFileExpanded,
        dataIndex: index,
        isSelectable: false,
      });

      if (isFileExpanded) {
        buildMetricRows(dataset.metricFieldTree.children, 1, index, fileNodeId);
      }
    });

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
        datasets.forEach((dataset, index) => {
          const fileNodeId = `file-${index}`;
          expandedNodeIds.add(fileNodeId);
          collectExpandedNodeIds(dataset.metricFieldTree.children, fileNodeId, expandedNodeIds);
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

  const handleSelectNode = (node: TreeNode, dataIndex: number) => {
    onSelectedChange?.(node, dataIndex);
    setSelectedNodePath(node.path);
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
                selected={selectedNodePath === row.node.path && row.isSelectable}
                expanded={row.isExpanded}
                expandable={row.node.children.length > 0}
                onExpandedChange={() => handleToggleExpand(row.id)}
                onSelectedChange={() =>
                  row.isSelectable && handleSelectNode(row.node, row.dataIndex)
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
