import { decodeColumn, validateBlock, type EncodedBlock } from "../parsers/columnCodec";
import type { BlockCompression, CompressionMode } from "../parsers/compression";
import type { TreeNode } from "../TreeNode";
import { parseNumericMetricValue } from "../parsers/metricValue";

export type DatasetId = string;
export type DatasetFormat = "esxtop";
export type MetricValue = string | number | null;
export type MetricRow = readonly MetricValue[];
export type MetricColumn = readonly MetricValue[] | Float64Array;

export interface DatasetSource {
  readonly id: DatasetId;
  readonly fileName: string;
  readonly displayName?: string;
  readonly size: number;
  readonly lastModified: number;
  readonly selectionOrdinal: number;
}

export const createDatasetSource = (file: File, selectionOrdinal: number): DatasetSource => ({
  id: `dataset:${encodeURIComponent(file.name)}:${file.size}:${file.lastModified}:${selectionOrdinal}`,
  fileName: file.name,
  size: file.size,
  lastModified: file.lastModified,
  selectionOrdinal,
});

interface NumericStorage {
  readonly mode: Exclude<CompressionMode, "auto">;
  readonly bytes: number;
}

export interface MetricColumnStore {
  readonly storage?: NumericStorage;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly numericColumnCount: number;
  readonly estimatedBytes: number;
  readonly getColumn: (columnIndex: number) => MetricColumn | undefined;
}

const createEagerMetricColumnStore = (
  rowCount: number,
  columns: readonly MetricColumn[],
  numericColumnCount: number,
  estimatedBytes: number,
): MetricColumnStore => ({
  rowCount,
  columnCount: columns.length,
  numericColumnCount,
  estimatedBytes,
  getColumn(columnIndex) {
    return Number.isSafeInteger(columnIndex) && columnIndex >= 0 ? columns[columnIndex] : undefined;
  },
});

export const buildMetricColumnStore = (rows: readonly MetricRow[]): MetricColumnStore => {
  const columnCount = rows[0]?.length ?? 0;
  const rowCount = rows.length;
  const metricColumns: MetricColumn[] = Array.from({ length: columnCount }, () => []);

  if (columnCount === 0) {
    return createEagerMetricColumnStore(rowCount, metricColumns, 0, 0);
  }

  const xColumn: MetricValue[] = Array.from({ length: rowCount }, (_, rowIndex) => {
    return rows[rowIndex]?.[0] ?? null;
  });
  metricColumns[0] = xColumn;

  for (let columnIndex = 1; columnIndex < columnCount; columnIndex += 1) {
    const values = new Float64Array(rowCount);
    for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
      const datum = rows[rowIndex]?.[columnIndex];
      if (typeof datum === "number") {
        values[rowIndex] = Number.isNaN(datum) ? Number.NaN : datum;
        continue;
      }

      if (typeof datum === "string") {
        values[rowIndex] = parseNumericMetricValue(datum);
        continue;
      }

      values[rowIndex] = Number.NaN;
    }
    metricColumns[columnIndex] = values;
  }

  const estimatedBytes =
    xColumn.reduce<number>((total, value) => {
      if (typeof value === "string") {
        return total + value.length * 2;
      }

      return total + 8;
    }, 0) +
    Math.max(0, columnCount - 1) * rowCount * Float64Array.BYTES_PER_ELEMENT;

  return createEagerMetricColumnStore(
    rowCount,
    metricColumns,
    Math.max(0, columnCount - 1),
    estimatedBytes,
  );
};

const assertNonNegativeSafeInteger = (value: number, name: string): void => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
};

interface LazyMetricColumnStoreState {
  readonly rowCount: number;
  readonly numericColumnCount: number;
  readonly timestamps: readonly string[];
  readonly backingValid: () => boolean;
  readonly materializedColumns: Map<number, Float64Array>;
}

const lazyMetricColumnStoreStates = new WeakMap<MetricColumnStore, LazyMetricColumnStoreState>();

// Packed columns follow first appearance in the input. Each stored column
// must be referenced exactly once. Slot 0 represents an implicit +0 column.
const validateColumnSlots = (index: ArrayBuffer, width: number, stored: number): Uint32Array => {
  if (
    !(index instanceof ArrayBuffer) ||
    width === 0 ||
    index.byteLength !== width * Uint32Array.BYTES_PER_ELEMENT ||
    !Number.isInteger(stored) ||
    stored > width
  ) {
    throw new Error("Packed metric columns do not match their dimensions");
  }
  const slots = new Uint32Array(index);
  const seen = new Uint8Array(stored);
  let count = 0;
  for (let i = 0; i < width; i++) {
    const slot = slots[i] as number;
    if (slot === 0) continue;
    if (slot > stored || seen[slot - 1]) throw new Error("Invalid packed metric column slot");
    seen[slot - 1] = 1;
    count++;
  }
  if (count !== stored) throw new Error("Unreferenced packed metric column");
  return slots;
};

export const buildMetricColumnStoreFromColumnMajorBuffer = (
  timestamps: readonly string[],
  numericBuffer: ArrayBuffer,
  rowCount: number,
  columnCount: number,
  columnSlots?: ArrayBuffer,
): MetricColumnStore => {
  assertNonNegativeSafeInteger(rowCount, "Metric row count");
  assertNonNegativeSafeInteger(columnCount, "Metric column count");
  if (
    !Array.isArray(timestamps) ||
    !timestamps.every((timestamp) => typeof timestamp === "string") ||
    !(numericBuffer instanceof ArrayBuffer) ||
    numericBuffer.detached ||
    numericBuffer === columnSlots
  ) {
    throw new Error("Column-major metric data has an invalid payload");
  }
  if (
    (rowCount === 0 && columnCount !== 0) ||
    (rowCount > 0 && columnCount === 0) ||
    timestamps.length !== rowCount
  ) {
    throw new Error("Column-major metric data dimensions do not match");
  }

  const numericColumnCount = Math.max(0, columnCount - 1);
  if (rowCount > Math.floor(Number.MAX_SAFE_INTEGER / Math.max(1, numericColumnCount))) {
    throw new Error("Column-major metric cell count exceeds the safe integer range");
  }
  const numericCellCount = rowCount * numericColumnCount;
  if (numericCellCount > Math.floor(Number.MAX_SAFE_INTEGER / Float64Array.BYTES_PER_ELEMENT)) {
    throw new Error("Column-major metric byte count exceeds the safe integer range");
  }
  const columnBytes = rowCount * Float64Array.BYTES_PER_ELEMENT;
  const numericBytes = numericBuffer.byteLength;
  const slots =
    columnSlots === undefined
      ? undefined
      : validateColumnSlots(columnSlots, numericColumnCount, numericBytes / columnBytes);
  if (!slots && numericBytes !== numericCellCount * Float64Array.BYTES_PER_ELEMENT) {
    throw new Error("Column-major metric buffer does not match its dimensions");
  }

  if (rowCount === 0) {
    return createEagerMetricColumnStore(0, [], 0, 0);
  }

  return lazyStore(
    timestamps,
    numericColumnCount,
    { mode: slots ? "zero" : "off", bytes: numericBytes + (slots?.byteLength ?? 0) },
    () =>
      !numericBuffer.detached &&
      numericBuffer.byteLength === numericBytes &&
      (!slots || slots.length === numericColumnCount),
    (c) => {
      const slot = slots ? slots[c] : c + 1;
      if (slot === undefined) throw new Error("Missing packed metric column slot");
      // A caller can mutate a Float64Array. Keep requested zero columns independent.
      return slot === 0
        ? new Float64Array(rowCount)
        : new Float64Array(numericBuffer, (slot - 1) * columnBytes, rowCount);
    },
    numericBuffer,
  );
};

export const buildMetricColumnStoreFromBlocks = (
  timestamps: readonly string[],
  rowCount: number,
  columnCount: number,
  blocks: readonly EncodedBlock[],
  mode: BlockCompression | "off",
): MetricColumnStore => {
  const width = columnCount - 1;
  if (
    !Number.isSafeInteger(rowCount) ||
    rowCount <= 0 ||
    !Number.isSafeInteger(columnCount) ||
    width <= 0 ||
    !Number.isSafeInteger(width * rowCount * 8) ||
    !Array.isArray(timestamps) ||
    timestamps.length !== rowCount ||
    !timestamps.every((value) => typeof value === "string") ||
    !["off", "constant", "dictionary", "runs", "best"].includes(mode)
  ) {
    throw new Error("Invalid metric block dimensions");
  }
  let rows = 0;
  let bytes = 0;
  const sizes: number[] = [];
  for (const block of blocks) {
    bytes += validateBlock(block, width);
    sizes.push(block.data.byteLength);
    rows += block.height;
  }
  if (rows !== rowCount) throw new Error("Metric block height mismatch");
  if (mode === "off" && bytes !== width * rowCount * 8)
    throw new Error("Unexpected compressed block");
  return lazyStore(
    timestamps,
    width,
    { mode: bytes < width * rowCount * 8 ? mode : "off", bytes },
    () =>
      blocks.every(
        ({ index, data }, i) =>
          !index.buffer.detached && !data.buffer.detached && data.byteLength === sizes[i],
      ),
    (c) => {
      const column = new Float64Array(rowCount);
      let start = 0;
      for (const block of blocks) {
        decodeColumn(block, c, column.subarray(start, start + block.height));
        start += block.height;
      }
      return column;
    },
  );
};

const lazyStore = (
  timestamps: readonly string[],
  numericColumnCount: number,
  storage: NumericStorage,
  backingValid: () => boolean,
  readColumn: (c: number) => Float64Array,
  sharedBuffer?: ArrayBuffer,
): MetricColumnStore => {
  const rowCount = timestamps.length;
  const timestampBytes = timestamps.reduce((total, timestamp) => total + timestamp.length * 2, 0);
  let estimatedBytes = timestampBytes + storage.bytes;
  if (!Number.isSafeInteger(estimatedBytes)) {
    throw new Error("Column-major metric payload size exceeds the safe integer range");
  }

  const state: LazyMetricColumnStoreState = {
    rowCount,
    numericColumnCount,
    timestamps,
    backingValid,
    materializedColumns: new Map(),
  };
  const store: MetricColumnStore = {
    rowCount,
    columnCount: numericColumnCount + 1,
    storage,
    numericColumnCount,
    get estimatedBytes() {
      return estimatedBytes;
    },
    getColumn(columnIndex) {
      if (
        !Number.isSafeInteger(columnIndex) ||
        columnIndex < 0 ||
        columnIndex > numericColumnCount
      ) {
        return undefined;
      }
      if (columnIndex === 0) return timestamps;

      const existingColumn = state.materializedColumns.get(columnIndex);
      if (existingColumn !== undefined) return existingColumn;

      const column = readColumn(columnIndex - 1);
      if (column.buffer !== sharedBuffer) estimatedBytes += column.byteLength;
      state.materializedColumns.set(columnIndex, column);
      return column;
    },
  };
  lazyMetricColumnStoreStates.set(store, state);
  return store;
};

export const getMaterializedNumericColumnCount = (store: MetricColumnStore): number =>
  lazyMetricColumnStoreStates.get(store)?.materializedColumns.size ?? store.numericColumnCount;

export const hasUniformMetricColumnLengths = (store: MetricColumnStore): boolean => {
  const lazyState = lazyMetricColumnStoreStates.get(store);
  if (lazyState !== undefined) {
    return (
      store.rowCount === lazyState.rowCount &&
      store.numericColumnCount === lazyState.numericColumnCount &&
      store.columnCount === lazyState.numericColumnCount + 1 &&
      lazyState.timestamps.length === lazyState.rowCount &&
      lazyState.backingValid()
    );
  }

  for (let columnIndex = 0; columnIndex < store.columnCount; columnIndex += 1) {
    if (store.getColumn(columnIndex)?.length !== store.rowCount) return false;
  }
  return true;
};

export interface Dataset {
  readonly source: DatasetSource;
  readonly format: DatasetFormat;
  readonly metricFieldTree: TreeNode;
  readonly metricField: readonly string[];
  readonly metricStore: MetricColumnStore;
}
