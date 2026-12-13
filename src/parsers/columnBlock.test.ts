import { expect, test } from "vite-plus/test";
import { createColumnOutput, writeColumnBlock, type ColumnOutput } from "./columnBlock";

test("skips all-zero columns and writes signed zero, NaN and infinities", () => {
  const values = new Float64Array(
    [
      [0, 0, 0, 0, 0],
      [0, 0, 0, -0, -0],
      [0, NaN, 0, 0, -Infinity],
      [0, 0, Infinity, 0, 0],
    ].flat(),
  );
  const columns = new Float64Array(values.length);
  expect(writeColumnBlock(values, { values: columns }, new Uint8Array([0, 1, 1, 1]), 5, 0, 5)).toBe(
    15,
  );
  expect(columns).toEqual(values);
});

test("writes contiguous columns across widths, scratch reuse and incomplete blocks", () => {
  for (const width of [1, 63, 64, 65, 129]) {
    for (const capacity of [1, 3, 4, 7, 8, 13, 64, 65]) {
      const height = capacity >= 64 ? 143 : 23;
      const scratch = new Float64Array(width * capacity);
      const actual = new Float64Array(width * height);
      const expected = new Float64Array(actual.length);
      for (let start = 0; start < height; start += capacity) {
        const active = new Uint8Array(width);
        const count = Math.min(capacity, height - start);
        for (let r = 0; r < count; r++) {
          for (let c = 0; c < width; c++) {
            const value = (c + start) % 5 === 0 ? 0 : (start + r + 1) * width + c;
            if (value) active[c] = 1;
            scratch[c * capacity + r] = value;
            expected[c * height + start + r] = value;
          }
        }
        writeColumnBlock(scratch, { values: actual }, active, height, start, count, capacity);
      }
      expect(actual).toEqual(expected);
    }
  }
});

test("chooses the dense layout when the first block cannot pay for an index", () => {
  expect(createColumnOutput(new Uint8Array([1, 1]), 100, 8).slots).toBeUndefined();
  const tied = createColumnOutput(new Uint8Array([0, 1]), 1, 1);
  expect(tied.slots).toBeUndefined();
  expect(tied.values.byteLength).toBe(16);
});

test("requires five percent savings until the last row is known", () => {
  const active = new Uint8Array([0, 0, 0, 1]);
  expect(createColumnOutput(active, 8, 8).slots).toEqual(new Uint32Array([0, 0, 0, 1]));
  const fewZeros = new Uint8Array(100).fill(1, 4);
  expect(createColumnOutput(fewZeros, 100, 8).slots).toBeUndefined();
});

test("restores dense order in place if a later burst removes the net savings", () => {
  const initial = new Uint8Array([0, 1, 0, 1, 1]);
  const output = createColumnOutput(initial, 4, 2);
  const buffer = output.values.buffer;
  expect(output.slots).toEqual(new Uint32Array([0, 1, 0, 2, 3]));
  writeColumnBlock(new Float64Array([0, 0, -0, 2, 0, 0, 4, NaN, 5, 6]), output, initial, 4, 0, 2);
  const burst = new Float64Array([9, 0, 7, 0, 0]);
  writeColumnBlock(burst, output, new Uint8Array([1, 0, 1, 0, 0]), 4, 2, 1);
  expect(output.slots).toBeUndefined();
  expect(output.values.buffer).toBe(buffer);
  writeColumnBlock(new Float64Array([1, 2, 3, 4, 5]), output, new Uint8Array(5).fill(1), 4, 3, 1);
  expect(Array.from(output.values)).toEqual([
    0,
    0,
    9,
    1,
    -0,
    2,
    0,
    2,
    0,
    0,
    7,
    3,
    4,
    NaN,
    0,
    4,
    5,
    6,
    0,
    5,
  ]);
});

test("allocates exactly the stored columns when a single block covers the file", () => {
  const flags = new Uint8Array([0, 1, 0, 0]);
  const output = createColumnOutput(flags, 2, 2);
  expect(output.slots).toEqual(new Uint32Array([0, 1, 0, 0]));
  expect(output.values.buffer.resizable).toBe(false);
  expect(
    writeColumnBlock(new Float64Array([0, 0, -0, NaN, 0, 0, 0, 0]), output, flags, 2, 0, 2),
  ).toBe(2);
  expect(Array.from(output.values)).toEqual([-0, NaN]);
});

test("keeps the same output buffer as columns appear late and out of order", () => {
  const width = 61;
  const height = 47;
  for (const capacity of [1, 2, 4, 8, 17]) {
    let output: ColumnOutput | undefined;
    let buffer: ArrayBuffer | undefined;
    const expected = new Float64Array(width * height);
    const rows = new Float64Array(width * capacity);
    for (let start = 0; start < height; start += capacity) {
      const count = Math.min(capacity, height - start);
      const active = new Uint8Array(width);
      for (let r = 0; r < count; r++) {
        for (let c = 0; c < width; c++) {
          const row = start + r;
          const value = c % 3 === 0 || row < width - c || row % 7 === 0 ? 0 : row + c;
          if (value) active[c] = 1;
          rows[c * capacity + r] = value;
          expected[c * height + row] = value;
        }
      }
      output ??= createColumnOutput(active, height, count);
      buffer ??= output.values.buffer;
      writeColumnBlock(rows, output, active, height, start, count, capacity);
      expect(output.values.buffer).toBe(buffer);
    }
    if (!output?.slots) throw new Error("Expected a packed output");
    let stored = 0;
    for (let c = 0; c < width; c++) {
      const slot = output.slots[c] ?? 0;
      const column = expected.subarray(c * height, (c + 1) * height);
      if (!column.some(Boolean)) {
        expect(slot).toBe(0);
        continue;
      }
      stored++;
      expect(output.values.subarray((slot - 1) * height, slot * height)).toEqual(column);
    }
    expect(output.values.length).toBe(stored * height);
  }
});

test("handles cycles, holes and repeated scratch reuse when late rows change the chosen layout", () => {
  // Stagger first appearances in a different order for each input, then
  // activate the remaining columns together. Include one permanently idle
  // column in half of the runs to exercise both final layouts.
  let seed = 13;
  for (const width of [3, 9, 31, 113]) {
    for (let trial = 0; trial < 20; trial++) {
      const height = 12;
      const starts = Array.from({ length: width }, (_, c) => {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        return c === 0 && trial % 2 === 0 ? height : (seed >>> 24) % (height - 1);
      });
      let output: ColumnOutput | undefined;
      const expected = new Float64Array(height * width);
      for (let r = 0; r < height; r++) {
        const row = new Float64Array(width);
        const flags = new Uint8Array(width);
        starts.forEach((start, c) => {
          if (r < start || (r > start && (r + c) % 3 === 0)) return;
          flags[c] = 1;
          row[c] = expected[c * height + r] = r * width + c + 1;
        });
        output ??= createColumnOutput(flags, height, 1);
        writeColumnBlock(row, output, flags, height, r, 1);
      }
      if (!output) throw new Error("Expected output");
      expect(output.values.byteLength + (output.slots?.byteLength ?? 0)).toBeLessThanOrEqual(
        expected.byteLength,
      );
      const logical = new Float64Array(expected.length);
      for (let c = 0; c < width; c++) {
        const slot = output.slots?.[c] ?? c + 1;
        if (slot)
          logical.set(output.values.subarray((slot - 1) * height, slot * height), c * height);
      }
      expect(logical).toEqual(expected);
    }
  }
});
