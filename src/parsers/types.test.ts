import { describe, expect, test } from "vite-plus/test";
import type { FileParser, ParsedMetricData } from "./types";
import { getParsedMetricRowCount, toDataset } from "./types";
import {
  buildMetricColumnStoreFromColumnMajorBuffer,
  createDatasetSource,
} from "../models/dataset";

describe("toDataset", () => {
  test("consumes parser-owned rows after building the column store", () => {
    const rows = [
      ["t1", 1],
      ["t2", Number.NaN],
    ];
    const parsed: ParsedMetricData = {
      fields: ["Timestamp", "CPU"],
      fieldTree: { id: "root", field_index: -1, path: "", children: [] },
      storage: { type: "rows", rows },
    };
    const parser: FileParser = {
      format: "esxtop",
      canParse: () => true,
      parse: () => Promise.resolve(parsed),
    };
    const file = new File(["csv"], "sample.csv", { type: "text/csv" });

    const dataset = toDataset(createDatasetSource(file, 0), parser, parsed);

    expect(rows).toHaveLength(0);
    expect(dataset.metricStore.rowCount).toBe(2);
    expect(dataset.metricStore.getColumn(0)).toEqual(["t1", "t2"]);
    expect(dataset.metricStore.getColumn(1)?.[0]).toBe(1);
    expect(dataset.metricStore.getColumn(1)?.[1]).toBeNaN();
  });

  test("preserves first-row width semantics for short and long row storage", () => {
    const rows = [
      ["t1", "1", "2"],
      ["t2", "3"],
      ["t3", "4", "5", "ignored"],
    ];
    const parsed: ParsedMetricData = {
      fields: ["Timestamp", "CPU"],
      fieldTree: { id: "root", field_index: -1, path: "", children: [] },
      storage: { type: "rows", rows },
    };
    const parser: FileParser = {
      format: "esxtop",
      canParse: () => true,
      parse: () => Promise.resolve(parsed),
    };
    const file = new File(["csv"], "sample.csv", { type: "text/csv" });

    const dataset = toDataset(createDatasetSource(file, 0), parser, parsed);

    expect(dataset.metricStore.columnCount).toBe(3);
    expect(Array.from(dataset.metricStore.getColumn(1) as Float64Array)).toEqual([1, 3, 4]);
    const finalColumn = dataset.metricStore.getColumn(2) as Float64Array;
    expect(finalColumn[0]).toBe(2);
    expect(finalColumn[1]).toBeNaN();
    expect(finalColumn[2]).toBe(5);
  });

  test("adopts a parser-validated transferred column store without copying it", () => {
    const timestamps = ["t1", "t2"];
    const numericSlab = new Float64Array([1, Number.NaN, -0, Number.POSITIVE_INFINITY]);
    const metricStore = buildMetricColumnStoreFromColumnMajorBuffer(
      timestamps,
      numericSlab.buffer,
      2,
      3,
    );
    const parsed: ParsedMetricData = {
      // A trailing data column is valid even when it has no corresponding field.
      fields: ["Timestamp", "CPU"],
      fieldTree: { id: "root", field_index: -1, path: "", children: [] },
      storage: {
        type: "column-store",
        metricStore,
        transferredNumericBytes: numericSlab.byteLength,
      },
    };
    const parser: FileParser = {
      format: "esxtop",
      canParse: () => true,
      parse: () => Promise.resolve(parsed),
    };
    const file = new File(["csv"], "sample.csv", { type: "text/csv" });

    const dataset = toDataset(createDatasetSource(file, 0), parser, parsed);

    expect(getParsedMetricRowCount(parsed)).toBe(2);
    expect(dataset.metricStore).toBe(metricStore);
    expect(dataset.metricStore.getColumn(0)).toBe(timestamps);
    expect((dataset.metricStore.getColumn(1) as Float64Array).buffer).toBe(numericSlab.buffer);
    expect((dataset.metricStore.getColumn(2) as Float64Array).buffer).toBe(numericSlab.buffer);
    expect(Object.is(dataset.metricStore.getColumn(2)?.[0], -0)).toBe(true);
  });

  test("accepts a timestamp-only transferred column store with zero transfer bytes", () => {
    const timestamps = ["t1", "t2"];
    const metricStore = buildMetricColumnStoreFromColumnMajorBuffer(
      timestamps,
      new ArrayBuffer(0),
      2,
      1,
    );
    const parsed: ParsedMetricData = {
      fields: ["Timestamp"],
      fieldTree: { id: "root", field_index: -1, path: "", children: [] },
      storage: {
        type: "column-store",
        metricStore,
        transferredNumericBytes: 0,
      },
    };
    const parser: FileParser = {
      format: "esxtop",
      canParse: () => true,
      parse: () => Promise.resolve(parsed),
    };
    const file = new File(["csv"], "timestamps.csv", { type: "text/csv" });

    const dataset = toDataset(createDatasetSource(file, 0), parser, parsed);

    expect(dataset.metricStore).toBe(metricStore);
    expect(dataset.metricStore.getColumn(0)).toBe(timestamps);
  });

  test("accepts an empty transferred column store without adding header-shaped columns", () => {
    const metricStore = buildMetricColumnStoreFromColumnMajorBuffer([], new ArrayBuffer(0), 0, 0);
    const parsed: ParsedMetricData = {
      fields: ["Timestamp", "CPU"],
      fieldTree: { id: "root", field_index: -1, path: "", children: [] },
      storage: {
        type: "column-store",
        metricStore,
        transferredNumericBytes: 0,
      },
    };
    const parser: FileParser = {
      format: "esxtop",
      canParse: () => true,
      parse: () => Promise.resolve(parsed),
    };
    const file = new File(["csv"], "header-only.csv", { type: "text/csv" });

    const dataset = toDataset(createDatasetSource(file, 0), parser, parsed);

    expect(dataset.metricStore).toBe(metricStore);
    expect(getParsedMetricRowCount(parsed)).toBe(0);
  });
});
