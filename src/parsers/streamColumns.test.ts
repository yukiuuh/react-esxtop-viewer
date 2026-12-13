import { expect, test } from "vite-plus/test";
import { createStreamColumns } from "./streamColumns";
import {
  BLOCK_COLUMN_STORE_LAYOUT,
  PACKED_COLUMN_STORE_LAYOUT,
  METRIC_COLUMN_STORE_LAYOUT,
} from "./workerProtocol";
import { decodeColumn, validateBlock } from "./columnCodec";

const columns = (stride: number, ...data: number[][]) => {
  const values = new Float64Array(stride * data.length).fill(9999);
  const active = new Uint8Array(data.length);
  data.forEach((col, c) => {
    values.set(col, c * stride);
    if (col.some((v) => !Object.is(v, 0))) active[c] = 1;
  });
  return { values, active, stride };
};

test.each(["off", "zero"] as const)(
  "can expand and trim %s columns without losing late values",
  (mode) => {
    // A long prefix first predicts three rows. The next block predicts six.
    const series = createStreamColumns(4, mode);
    series.push(columns(2, [0, 0], [1, 2], [0, 0], [0, 0]), 2, 60, 100);
    series.push(columns(2, [0, 0], [3, 4], [-0, 0], [0, 0]), 2, 65, 100);
    series.push(columns(2, [0], [5], [0], [NaN]), 1, 100, 100);
    const { store } = series.finish(["a", "b", "c", "d", "e"]);
    expect(store.rowCount).toBe(5);
    expect(store.layout).toBe(
      mode === "zero" ? PACKED_COLUMN_STORE_LAYOUT : METRIC_COLUMN_STORE_LAYOUT,
    );
    if (store.layout === BLOCK_COLUMN_STORE_LAYOUT) throw new Error("Expected flat output");
    if (store.columnSlots)
      expect(Array.from(new Uint32Array(store.columnSlots))).toEqual([0, 1, 2, 3]);
    expect(Array.from(new Float64Array(store.numericBuffer))).toEqual([
      ...(mode === "off" ? [0, 0, 0, 0, 0] : []),
      1,
      2,
      3,
      4,
      5,
      0,
      0,
      -0,
      0,
      0,
      0,
      0,
      0,
      0,
      NaN,
    ]);
  },
);

test("corrects an overly large Auto forecast from already encoded blocks", () => {
  const series = createStreamColumns(4, "auto");
  const zeros = Array.from({ length: 8 }, () => 0);
  const values = [1, 2, 1, 2, 1, 2, 1, 2];
  const signed = Array.from({ length: 8 }, () => -0);
  const missing = Array.from({ length: 8 }, () => NaN);
  series.push(columns(8, zeros, values, signed, missing), 8, 100, 125_000_000);
  series.push(columns(8, [4], [3], [5], [6]), 1, 125_000_000, 125_000_000);
  const result = series.finish(Array.from({ length: 9 }, () => "t"));
  expect(result.compression).toBe("off");
  if (result.store.layout !== METRIC_COLUMN_STORE_LAYOUT) throw new Error("Expected raw output");
  expect(Array.from(new Float64Array(result.store.numericBuffer))).toEqual([
    ...zeros,
    4,
    ...values,
    3,
    ...signed,
    5,
    ...missing,
    6,
  ]);
});

test("selects zero compression at exactly 8 MiB even when early rows predicted a smaller file", () => {
  const width = 256;
  const stride = 1024;
  const series = createStreamColumns(width, "auto");
  const values = new Float64Array(width * stride);
  const active = new Uint8Array(width);
  active[width - 1] = 1;
  for (const [i, position] of [70, 80, 90, 100].entries()) {
    values.fill(i + 1, values.length - stride);
    series.push({ values, active, stride }, stride, position, 100);
  }
  const { compression, store } = series.finish(Array.from({ length: 4096 }, () => "t"));
  expect(compression).toBe("zero");
  if (store.layout !== PACKED_COLUMN_STORE_LAYOUT) throw new Error("Expected zero packing");
  const slots = new Uint32Array(store.columnSlots);
  expect(slots[width - 1]).toBe(1);
  expect(new Float64Array(store.numericBuffer)).toEqual(
    Float64Array.from({ length: 4096 }, (_, i) => Math.floor(i / stride) + 1),
  );
});

test("writes only live rows from a padded, reused column buffer", () => {
  const series = createStreamColumns(3, "best");
  series.push(columns(4, [0, 0, 0, 0], [1, 1, 1, 1], [0, 2, -0, 4]), 4, 50, 100);
  series.push(columns(4, [NaN], [0], [5]), 1, 100, 100);
  const { store } = series.finish(["a", "b", "c", "d", "e"]);
  if (store.layout !== BLOCK_COLUMN_STORE_LAYOUT) throw new Error("Expected compressed blocks");
  expect(store.blocks.map((b) => b.height)).toEqual([4, 1]);
  for (const b of store.blocks) expect(validateBlock(b, 3)).toBeLessThanOrEqual(24 * b.height);
  expect(store.blocks.flatMap((b) => Array.from(decodeColumn(b, 0)))).toEqual([0, 0, 0, 0, NaN]);
  expect(store.blocks.flatMap((b) => Array.from(decodeColumn(b, 2)))).toEqual([0, 2, -0, 4, 5]);
});

test.each(["auto", "off"] as const)("keeps large raw blocks intact with %s", (mode) => {
  const width = 512;
  const stride = 1024;
  const series = createStreamColumns(width, mode);
  const source = {
    values: new Float64Array(width * stride).fill(5),
    active: new Uint8Array(width).fill(1),
    stride,
    takeValues() {
      const full = this.values;
      this.values = new Float64Array(full.length);
      return full;
    },
  };
  if (mode === "off") {
    source.values.fill(0, 0, stride);
    source.active[0] = 0;
  }
  const first = source.values.buffer;
  series.push(source, stride, 30, 100);
  source.active.fill(0);
  series.push(source, stride, 78, 100);
  source.active[2] = 1;
  source.values.set([-0, NaN], 2 * stride);
  series.push(source, 2, 100, 100);
  const { store, compression, outputWriteBytes } = series.finish(
    Array<string>(2 * stride + 2).fill("t"),
  );
  expect(compression).toBe(mode === "auto" ? "zero" : "off");
  if (store.layout !== BLOCK_COLUMN_STORE_LAYOUT) throw new Error("Expected raw blocks");
  expect(store.compression).toBe("off");
  expect(store.blocks[0]?.data.buffer).toBe(first);
  expect(outputWriteBytes).toBe(2 * width * 8);
  for (const block of store.blocks)
    expect(validateBlock(block, width)).toBe(block.height * width * 8);
  expect(store.blocks.flatMap((block) => Array.from(decodeColumn(block, 2)))).toEqual([
    ...Array<number>(stride).fill(5),
    ...Array<number>(stride).fill(0),
    -0,
    NaN,
  ]);
});

test("replays dense blocks if the actual size falls below the Auto threshold", () => {
  const series = createStreamColumns(2, "auto");
  const scratch = columns(2, [1, 2], [-0, 4]);
  series.push(scratch, 2, 1, 300_000);
  scratch.values.fill(NaN);
  series.push(scratch, 1, 300_000, 300_000);
  const { compression, store } = series.finish(["a", "b", "c"]);
  expect(compression).toBe("off");
  if (store.layout !== METRIC_COLUMN_STORE_LAYOUT) throw new Error("Expected flat output");
  expect(Array.from(new Float64Array(store.numericBuffer))).toEqual([1, 2, NaN, -0, 4, NaN]);
});

test("joins independent ranges in order without copying their column payloads", () => {
  const first = createStreamColumns(2, "auto", "best");
  const last = createStreamColumns(2, "auto", "best");
  first.push(columns(4, [1, 2], [0, -0]), 2, 12, 12);
  last.push(columns(2, [NaN], [99]), 1, 7, 7);
  const a = first.finish(["a", "b"]).store;
  const b = last.finish(["c"]).store;
  const joined = createStreamColumns(2, "best");
  joined.join(a, b, "best");
  const { store, outputWriteBytes } = joined.finish(["a", "b", "c"]);
  if (
    store.layout !== BLOCK_COLUMN_STORE_LAYOUT ||
    a.layout !== BLOCK_COLUMN_STORE_LAYOUT ||
    b.layout !== BLOCK_COLUMN_STORE_LAYOUT
  ) {
    throw new Error("Expected block stores");
  }
  expect(outputWriteBytes).toBe(0);
  expect(store.blocks[0]?.data.buffer).toBe(a.blocks[0]?.data.buffer);
  expect(store.blocks[1]?.data.buffer).toBe(b.blocks[0]?.data.buffer);
  expect(store.blocks.flatMap((block) => Array.from(decodeColumn(block, 0)))).toEqual([1, 2, NaN]);
  expect(store.blocks.flatMap((block) => Array.from(decodeColumn(block, 1)))).toEqual([0, -0, 99]);
});

test("corrects an Auto estimate using the combined row count of both ranges", () => {
  const left = createStreamColumns(2, "auto", "constant");
  const right = createStreamColumns(2, "auto", "constant");
  left.push(columns(8, Array<number>(8).fill(0), Array<number>(8).fill(3)), 8, 64, 64);
  right.push(columns(4, [-0, NaN], [2, -4]), 2, 25, 25);
  const a = left.finish(Array<string>(8).fill("a")).store;
  const b = right.finish(["b", "c"]).store;
  const joined = createStreamColumns(2, "auto");
  joined.join(a, b, "constant");
  const { store, compression } = joined.finish(a.timestamps.concat(b.timestamps));
  expect(compression).toBe("off");
  if (store.layout !== METRIC_COLUMN_STORE_LAYOUT) throw new Error("Expected flat output");
  expect(Array.from(new Float64Array(store.numericBuffer))).toEqual([
    ...Array<number>(8).fill(0),
    -0,
    NaN,
    ...Array<number>(8).fill(3),
    2,
    -4,
  ]);
  expect(() => createStreamColumns(3, "auto").join(a, b, "constant")).toThrow(
    "Invalid CSV column ranges",
  );
});
