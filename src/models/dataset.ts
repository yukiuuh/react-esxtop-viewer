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

export interface MetricColumnStore {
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
    return Number.isSafeInteger(columnIndex) && columnIndex >= 0
      ? columns[columnIndex]
      : undefined;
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
  readonly numericBuffer: ArrayBuffer;
  readonly materializedColumns: Map<number, Float64Array>;
}

const lazyMetricColumnStoreStates = new WeakMap<MetricColumnStore, LazyMetricColumnStoreState>();

export const buildMetricColumnStoreFromColumnMajorBuffer = (
  timestamps: readonly string[],
  numericBuffer: ArrayBuffer,
  rowCount: number,
  columnCount: number,
): MetricColumnStore => {
  assertNonNegativeSafeInteger(rowCount, "Metric row count");
  assertNonNegativeSafeInteger(columnCount, "Metric column count");
  if (
    !Array.isArray(timestamps) ||
    !timestamps.every((timestamp) => typeof timestamp === "string") ||
    !(numericBuffer instanceof ArrayBuffer)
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
  const expectedNumericBytes = numericCellCount * Float64Array.BYTES_PER_ELEMENT;
  if (numericBuffer.byteLength !== expectedNumericBytes) {
    throw new Error("Column-major metric buffer does not match its dimensions");
  }

  if (rowCount === 0) {
    return createEagerMetricColumnStore(0, [], 0, 0);
  }

  const timestampBytes = timestamps.reduce((total, timestamp) => total + timestamp.length * 2, 0);
  const estimatedBytes = timestampBytes + expectedNumericBytes;
  if (!Number.isSafeInteger(estimatedBytes)) {
    throw new Error("Column-major metric payload size exceeds the safe integer range");
  }

  const state: LazyMetricColumnStoreState = {
    rowCount,
    numericColumnCount,
    timestamps,
    numericBuffer,
    materializedColumns: new Map(),
  };
  const store: MetricColumnStore = {
    rowCount,
    columnCount,
    numericColumnCount,
    estimatedBytes,
    getColumn(columnIndex) {
      if (
        !Number.isSafeInteger(columnIndex) ||
        columnIndex < 0 ||
        columnIndex >= columnCount
      ) {
        return undefined;
      }
      if (columnIndex === 0) return timestamps;

      const existingColumn = state.materializedColumns.get(columnIndex);
      if (existingColumn !== undefined) return existingColumn;

      const column = new Float64Array(
        numericBuffer,
        (columnIndex - 1) * rowCount * Float64Array.BYTES_PER_ELEMENT,
        rowCount,
      );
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
      lazyState.numericBuffer.byteLength ===
        lazyState.rowCount * lazyState.numericColumnCount * Float64Array.BYTES_PER_ELEMENT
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
