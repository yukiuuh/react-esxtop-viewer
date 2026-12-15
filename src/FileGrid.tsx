import { useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { CdsGrid, CdsGridPlaceholder } from "@cds/react/grid";
import { CdsSearch } from "@cds/react/search";
import { useVirtualizer } from "@tanstack/react-virtual";

interface FileSearchProps {
  query: string;
  onChange: (query: string) => void;
  disabled?: boolean;
}

export function FileSearch({ query, onChange, disabled }: FileSearchProps) {
  return (
    <CdsSearch controlWidth="shrink">
      <input
        type="search"
        aria-label="Filter by file name"
        placeholder="Filter by file name"
        size={22}
        disabled={disabled}
        value={query}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && query) event.preventDefault();
        }}
        onKeyUpCapture={(event) => {
          if (event.key === "Escape" && query) {
            event.stopPropagation();
            onChange("");
          }
        }}
      />
    </CdsSearch>
  );
}

interface Props<T> {
  label: string;
  total: number;
  items: readonly T[];
  columns: ReactNode;
  position?: MutableRefObject<number>;
  scrollKey: string;
  children: (item: T) => ReactNode;
}

export default function FileGrid<T>({
  label,
  total,
  items,
  columns,
  children,
  position,
  scrollKey,
}: Props<T>) {
  const ref = useRef<HTMLElementTagNameMap["cds-grid"]>(null);
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  const [rowHeight, setRowHeight] = useState(36);
  const rows = useVirtualizer({
    count: items.length,
    getScrollElement: () => viewport,
    estimateSize: () => rowHeight,
    overscan: 8,
    initialOffset: () => position?.current ?? 0,
  });
  const virtualRows = rows.getVirtualItems();
  const first = virtualRows[0];
  const bottom = rows.getTotalSize() - (virtualRows.at(-1)?.end ?? 0);

  useLayoutEffect(() => {
    const grid = ref.current;
    if (!grid) return;
    // Use Clarity's own scrolling element so the header and keyboard controls stay in sync.
    void grid.updateComplete.then(() => {
      if (!grid.isConnected) return;
      setViewport(grid.keyNavGrid);
      setRowHeight(grid.columnRow.offsetHeight || 36);
    });
  }, []);

  const previousKey = useRef(scrollKey);
  useLayoutEffect(() => {
    if (previousKey.current !== scrollKey) {
      previousKey.current = scrollKey;
      if (position) position.current = 0;
      viewport?.scrollTo(0, 0);
    }
  }, [viewport, scrollKey, position]);

  useLayoutEffect(() => {
    if (!viewport || !position) return;
    const record = () => {
      position.current = viewport.scrollTop;
    };
    viewport.addEventListener("scroll", record);
    return () => viewport.removeEventListener("scroll", record);
  }, [viewport, position]);

  useLayoutEffect(() => {
    const grid = ref.current;
    if (!grid || !viewport) return;
    // Clarity resets sort and row indices to the mounted subset on every slot change.
    const sync = () => {
      grid.ariaRowCount = String(items.length + 1);
      grid.rows.forEach((row, i) => {
        row.ariaRowIndex = String((first?.index ?? 0) + i + 2);
      });
      grid.columns.forEach((column) => {
        column.ariaSort = column.querySelector("cds-button-sort")?.sort ?? "none";
      });
    };
    const afterSlots = () => void grid.updateComplete.then(sync);
    afterSlots();
    grid.shadowRoot?.addEventListener("slotchange", afterSlots);
    return () => grid.shadowRoot?.removeEventListener("slotchange", afterSlots);
  }, [viewport, items, first?.index]);

  // Size by the unfiltered list so typing in the search field never moves the dialog.
  const height = `calc(min(55vh, 100vh - 14rem, var(--column-height) + ${total} * var(--row-height)) + 2px)`;
  return (
    <CdsGrid
      ref={ref}
      aria-label={label}
      columnLayout="flex"
      selectable="multi"
      rangeSelection={false}
      height={height}
    >
      {columns}
      {!items.length && <CdsGridPlaceholder>No matching files</CdsGridPlaceholder>}
      {first && first.start > 0 && <div aria-hidden="true" style={{ height: first.start }} />}
      {virtualRows.map(({ index }) => children(items[index]!))}
      {bottom > 0 && <div aria-hidden="true" style={{ height: bottom }} />}
    </CdsGrid>
  );
}
