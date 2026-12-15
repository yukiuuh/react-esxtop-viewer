import { CdsTree, CdsTreeItem } from "@cds/react/tree-view";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { TreeNode } from "./TreeNode";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Dataset, DatasetId } from "./models/dataset";
import { ClarityIcons, blockIcon, blocksGroupIcon, folderIcon } from "@cds/core/icon";
import { CdsIcon } from "@cds/react/icon";
import { recordPerfDuration } from "./perf/collector";
import {
  createMetricSelection,
  datasetTreeRowKey,
  isSameMetricSelection,
  retainExpandedRows,
} from "./metricSelection";
import type { MetricSelection } from "./metricSelection";
import {
  buildMetricBrowserRows,
  collectExpandedMetricRowIds,
  type MetricBrowserRow,
} from "./metricBrowserRows";
import { bindMetricRowEvents } from "./metricRowEvents";

ClarityIcons.addIcons(blockIcon, blocksGroupIcon, folderIcon);

type Props = {
  datasets?: Dataset[];
  selection?: MetricSelection | null;
  onSelectedChange?: (node: TreeNode, datasetId: DatasetId) => void;
};

export interface MultiFileMetricBrowserHandle {
  expandTo(datasetId: DatasetId, path: string): void;
  expandAll(): boolean;
  rowCount(): number;
}

interface MetricTreeRowProps {
  readonly row: MetricBrowserRow;
  readonly selected: boolean;
  readonly height: number;
  readonly start: number;
  readonly onToggleExpand: (rowId: string) => void;
  readonly onSelectNode: (node: TreeNode, datasetId: DatasetId) => void;
}

const MetricTreeRow = memo((props: MetricTreeRowProps) => {
  const { row, selected, height, start, onToggleExpand, onSelectNode } = props;
  const elementRef = useRef<HTMLElement | null>(null);
  const rowRef = useRef<MetricBrowserRow | null>(row);
  const onToggleExpandRef = useRef<MetricTreeRowProps["onToggleExpand"] | null>(onToggleExpand);
  const onSelectNodeRef = useRef<MetricTreeRowProps["onSelectNode"] | null>(onSelectNode);

  rowRef.current = row;
  onToggleExpandRef.current = onToggleExpand;
  onSelectNodeRef.current = onSelectNode;

  const handleExpandedChange = useCallback(() => {
    const currentRow = rowRef.current;
    if (currentRow) onToggleExpandRef.current?.(currentRow.id);
  }, []);
  const handleSelectedChange = useCallback(() => {
    const currentRow = rowRef.current;
    if (currentRow?.isSelectable) {
      onSelectNodeRef.current?.(currentRow.node, currentRow.datasetId);
    }
  }, []);

  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;

    rowRef.current = row;
    onToggleExpandRef.current = onToggleExpand;
    onSelectNodeRef.current = onSelectNode;
    const unbind = bindMetricRowEvents(element, {
      onExpandedChange: handleExpandedChange,
      onSelectedChange: handleSelectedChange,
    });

    return () => {
      unbind();
      rowRef.current = null;
      onToggleExpandRef.current = null;
      onSelectNodeRef.current = null;
    };
  }, [handleExpandedChange, handleSelectedChange, onSelectNode, onToggleExpand, row]);

  return (
    <CdsTreeItem
      ref={elementRef}
      aria-level={row.depth + 1}
      aria-posinset={row.position}
      aria-setsize={row.siblings}
      data-testid="metric-row"
      data-row-id={row.id}
      data-node-path={row.node.path}
      data-field-index={row.node.field_index}
      data-selectable={row.isSelectable ? "true" : "false"}
      selected={selected}
      expanded={row.isExpanded}
      expandable={row.node.children.length > 0}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        boxSizing: "border-box",
        containerType: "inline-size",
        height: `${height}px`,
        transform: `translateY(${start}px)`,
        paddingInlineStart: `clamp(0px, ${row.depth * 1.2}rem, 100% - 7rem)`,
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
      {/* Leave space for Clarity's expander, icon and gaps so the item stays one row tall. */}
      <span cds-text="truncate" title={row.node.id} style={{ maxWidth: "calc(100cqi - 4.6rem)" }}>
        {row.node.id}
      </span>
    </CdsTreeItem>
  );
});

MetricTreeRow.displayName = "MetricTreeRow";

const MultiFileMetricBrowser = forwardRef<MultiFileMetricBrowserHandle, Props>((props, ref) => {
  const { datasets, selection = null, onSelectedChange } = props;
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(new Set());
  const onSelectedChangeRef = useRef<Props["onSelectedChange"]>(onSelectedChange);
  onSelectedChangeRef.current = onSelectedChange;

  useEffect(() => {
    if (!expandedNodes.size) return;
    const ids = new Set(datasets?.map((d) => d.source.id));
    const next = retainExpandedRows(expandedNodes, ids);
    // A queued updater closure can retain the previous render's datasets.
    if (next !== expandedNodes) setExpandedNodes(next);
  }, [datasets, expandedNodes]);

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
    estimateSize: () => 36,
    // Buffer 216px on either side without mounting extra Clarity elements on large jumps.
    overscan: 6,
  });

  useImperativeHandle(
    ref,
    () => ({
      expandTo(datasetId: DatasetId, path: string) {
        const parts = path.split(" > ");
        setExpandedNodes((previous) => {
          const open = new Set(previous);
          for (let i = 0; i < parts.length; i++)
            open.add(datasetTreeRowKey(datasetId, parts.slice(0, i).join(" > ")));
          return open;
        });
      },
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

  const handleToggleExpand = useCallback((rowId: string) => {
    setExpandedNodes((prev) => {
      const newSet = new Set(prev);
      if (newSet.has(rowId)) {
        newSet.delete(rowId);
      } else {
        newSet.add(rowId);
      }
      return newSet;
    });
  }, []);

  const handleSelectNode = useCallback((node: TreeNode, datasetId: DatasetId) => {
    onSelectedChangeRef.current?.(node, datasetId);
  }, []);

  useEffect(
    () => () => {
      onSelectedChangeRef.current = undefined;
    },
    [],
  );

  return (
    <div
      ref={parentRef}
      data-testid="metric-browser"
      style={{ height: "100%", overflowY: "scroll", overflowX: "clip" }}
    >
      {/* Parents can scroll out of the virtual window. Expose the logical hierarchy
          on mounted items instead of nesting them under unmounted ancestors. */}
      <CdsTree
        aria-label="Metrics"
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
            <MetricTreeRow
              key={row.id}
              row={row}
              selected={
                row.isSelectable &&
                isSameMetricSelection(selection, createMetricSelection(row.datasetId, row.node))
              }
              height={virtualItem.size}
              start={virtualItem.start}
              onToggleExpand={handleToggleExpand}
              onSelectNode={handleSelectNode}
            />
          );
        })}
      </CdsTree>
    </div>
  );
});

MultiFileMetricBrowser.displayName = "MultiFileMetricBrowser";

export default MultiFileMetricBrowser;
