import { describe, expect, test } from "vite-plus/test";
import {
  buildMetricColumnStoreFromColumnMajorBuffer,
  createDatasetSource,
  getMaterializedNumericColumnCount,
  hasUniformMetricColumnLengths,
} from "./dataset";

describe("createDatasetSource", () => {
  test("derives a stable ID from file metadata and selection ordinal", () => {
    const file = new File(["data"], "nested/name:sample.csv", {
      lastModified: 1_725_000_000_000,
      type: "text/csv",
    });

    expect(createDatasetSource(file, 3)).toEqual({
      id: "dataset:nested%2Fname%3Asample.csv:4:1725000000000:3",
      fileName: "nested/name:sample.csv",
      size: 4,
      lastModified: 1_725_000_000_000,
      selectionOrdinal: 3,
    });
    expect(createDatasetSource(file, 3).id).toBe(createDatasetSource(file, 3).id);
  });

  test("distinguishes identical file metadata by selection ordinal", () => {
    const file = new File(["same"], "same.csv", {
      lastModified: 123,
      type: "text/csv",
    });

    expect(createDatasetSource(file, 0).id).not.toBe(createDatasetSource(file, 1).id);
  });

  test("materializes shared column-major views only when a numeric column is requested", () => {
    const timestamps = ["t1", "t2", "t3"];
    const numericSlab = new Float64Array([
      1,
      2,
      3,
      10,
      Number.NaN,
      -0,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      30,
    ]);
    const store = buildMetricColumnStoreFromColumnMajorBuffer(
      timestamps,
      numericSlab.buffer,
      timestamps.length,
      4,
    );

    expect(store.columnCount).toBe(4);
    expect(store.getColumn(0)).toBe(timestamps);
    expect(getMaterializedNumericColumnCount(store)).toBe(0);

    const trailingColumn = store.getColumn(3) as Float64Array;
    expect(Array.from(trailingColumn)).toEqual([
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      30,
    ]);
    expect(trailingColumn.buffer).toBe(numericSlab.buffer);
    expect(trailingColumn.byteOffset).toBe(6 * Float64Array.BYTES_PER_ELEMENT);
    expect(getMaterializedNumericColumnCount(store)).toBe(1);

    expect(store.getColumn(3)).toBe(trailingColumn);
    expect(getMaterializedNumericColumnCount(store)).toBe(1);
    expect(Array.from(store.getColumn(1) as Float64Array)).toEqual([1, 2, 3]);
    expect(getMaterializedNumericColumnCount(store)).toBe(2);
    expect(Object.is((store.getColumn(2) as Float64Array)[2], -0)).toBe(true);
    expect(getMaterializedNumericColumnCount(store)).toBe(3);
    expect(store.estimatedBytes).toBe(84);
    expect(store.getColumn(-1)).toBeUndefined();
    expect(store.getColumn(1.5)).toBeUndefined();
    expect(store.getColumn(4)).toBeUndefined();
  });

  test("checks lazy column lengths without materializing numeric views", () => {
    const numericSlab = new Float64Array(24 * 2);
    const store = buildMetricColumnStoreFromColumnMajorBuffer(
      ["t1", "t2"],
      numericSlab.buffer,
      2,
      25,
    );

    expect(hasUniformMetricColumnLengths(store)).toBe(true);
    expect(getMaterializedNumericColumnCount(store)).toBe(0);
  });

  test("does not pre-create views for a real-fixture-sized column count", () => {
    const numericColumnCount = 128_957;
    const numericSlab = new Float64Array(numericColumnCount);
    numericSlab[numericColumnCount - 1] = 42;
    const store = buildMetricColumnStoreFromColumnMajorBuffer(
      ["t1"],
      numericSlab.buffer,
      1,
      numericColumnCount + 1,
    );

    expect(store.columnCount).toBe(numericColumnCount + 1);
    expect(getMaterializedNumericColumnCount(store)).toBe(0);
    const lastColumn = store.getColumn(numericColumnCount) as Float64Array;
    expect(Array.from(lastColumn)).toEqual([42]);
    expect(getMaterializedNumericColumnCount(store)).toBe(1);
  });

  test("keeps header-only and timestamp-only column counts exact", () => {
    const headerOnlyStore = buildMetricColumnStoreFromColumnMajorBuffer(
      [],
      new ArrayBuffer(0),
      0,
      0,
    );
    expect(headerOnlyStore.columnCount).toBe(0);
    expect(headerOnlyStore.getColumn(0)).toBeUndefined();

    const timestamps = ["t1", "t2"];
    const timestampOnlyStore = buildMetricColumnStoreFromColumnMajorBuffer(
      timestamps,
      new ArrayBuffer(0),
      2,
      1,
    );
    expect(timestampOnlyStore.columnCount).toBe(1);
    expect(timestampOnlyStore.getColumn(0)).toBe(timestamps);
    expect(timestampOnlyStore.getColumn(1)).toBeUndefined();
    expect(getMaterializedNumericColumnCount(timestampOnlyStore)).toBe(0);
    expect(timestampOnlyStore.estimatedBytes).toBe(8);
    expect(hasUniformMetricColumnLengths(timestampOnlyStore)).toBe(true);
  });

  test("detects a detached lazy numeric slab without creating views", () => {
    const numericSlab = new Float64Array([1, 2]);
    const store = buildMetricColumnStoreFromColumnMajorBuffer(
      ["t1", "t2"],
      numericSlab.buffer,
      2,
      2,
    );

    structuredClone(numericSlab.buffer, { transfer: [numericSlab.buffer] });

    expect(hasUniformMetricColumnLengths(store)).toBe(false);
    expect(getMaterializedNumericColumnCount(store)).toBe(0);
  });

  test("validates column-major dimensions before exposing lazy views", () => {
    expect(() =>
      buildMetricColumnStoreFromColumnMajorBuffer(["t1"], new ArrayBuffer(0), 1, 2),
    ).toThrow("Column-major metric buffer does not match its dimensions");
    expect(() =>
      buildMetricColumnStoreFromColumnMajorBuffer([], new ArrayBuffer(0), 0, 1),
    ).toThrow("Column-major metric data dimensions do not match");
  });
});
