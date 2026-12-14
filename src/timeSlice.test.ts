import { describe, expect, test } from "vite-plus/test";
import type { MetricColumnStore } from "./models/dataset";
import {
  indices,
  parseStamp,
  plotStamp,
  plotTime,
  restrict,
  stamp,
  updateRange,
  type RangeState,
} from "./timeSlice";

describe("time slices", () => {
  test("round trips timestamps without converting through local time", () => {
    const start = parseStamp("12/31/2024 23:59:59.95");
    const end = parseStamp("2025-01-01T00:00:00.050Z");
    expect(end - start).toBe(100);
    expect(stamp(start, true, true)).toBe("12/31/2024 23:59:59.950");
    expect(plotTime(plotStamp(start))).toBe(start);
    expect(plotTime(plotStamp(end))).toBe(end);
    expect(parseStamp("02/29/2023 08:00:00")).toBeNaN();
    expect(parseStamp("03/16/2026 24:00:00")).toBeNaN();
  });

  test("includes every duplicate on both boundaries and keeps gaps empty", () => {
    const times = [2, 3, 3, 5, 5, 8];
    expect(indices(times, [3, 5])).toEqual({ first: 1, end: 5 });
    expect(indices(times, [3, 3])).toEqual({ first: 1, end: 3 });
    expect(indices(times, [6, 7])).toEqual({ first: 5, end: 5 });
    expect(indices(times, [9, 10])).toEqual({ first: 6, end: 6 });
    expect(indices(times, [-1, 1])).toEqual({ first: 0, end: 0 });
  });

  test("editing a shared draft preserves both original intervals", () => {
    const original: RangeState = { individual: new Map(), shared: null };
    const a = updateRange(original, "a", [1, 2]);
    const b = updateRange(a, "b", [10, 20]);
    const shared = updateRange({ ...b, shared: [10, 20] }, "a", [12, 18]);
    expect(shared.shared).toEqual([12, 18]);
    expect(shared.individual).toBe(b.individual);
    expect(shared.individual.get("a")).toEqual([1, 2]);
    expect(shared.individual.get("b")).toEqual([10, 20]);
    expect(original.individual.size).toBe(0);
    expect(updateRange(shared, "b", [12, 18])).toBe(shared);
  });

  test("reads only requested data columns and shares their numeric buffers", () => {
    const read: number[] = [];
    const data = new Float64Array([1, 2, 3, 4]);
    const store: MetricColumnStore = {
      rowCount: 4,
      columnCount: 128957,
      numericColumnCount: 128956,
      estimatedBytes: 32,
      getColumn(index) {
        read.push(index);
        return data;
      },
    };
    const view = restrict(store, { first: 1, end: 3 }, [0, 1000, 2000, 3000]);
    expect(view.getColumn(0)).toEqual(["1970-01-01 00:00:01.000", "1970-01-01 00:00:02.000"]);
    expect(read).toEqual([]);
    const column = view.getColumn(612);
    expect(column).toEqual(new Float64Array([2, 3]));
    expect(column instanceof Float64Array && column.buffer).toBe(data.buffer);
    expect(view.getColumn(612)).toBe(column);
    expect(read).toEqual([612]);
  });
});
