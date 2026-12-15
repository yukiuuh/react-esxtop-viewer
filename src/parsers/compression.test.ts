import { expect, test } from "vite-plus/test";
import { compressionMode, selectCompression } from "./compression";
import {
  decodeColumn,
  encodeBlock,
  sampleBlockMode,
  validateBlock,
  MAX_BLOCK_ROWS,
} from "./columnCodec";

test("uses exact dense sizes at the boundaries and respects explicit choices", () => {
  const MiB = 1024 * 1024;
  for (const [bytes, mode] of [
    [0, "off"],
    [8 * MiB - 1, "off"],
    [8 * MiB, "zero"],
    [128 * MiB - 1, "zero"],
    [128 * MiB, "constant"],
    [256 * MiB - 1, "constant"],
    [256 * MiB, "best"],
    [5 * 1024 * MiB, "best"],
  ] as const) {
    expect(selectCompression("auto", bytes)).toBe(mode);
  }
  for (const mode of ["zero", "off", "best", "runs", "dictionary", "constant"] as const) {
    expect(selectCompression(mode, 16)).toBe(mode);
    expect(selectCompression(mode, 512 * MiB)).toBe(mode);
    expect(selectCompression(mode, 0)).toBe("off");
  }
  for (const value of [null, undefined, "constructor", "new-mode"])
    expect(compressionMode(value)).toBe("auto");
});

test("samples across the block and skips costly encoders for varying data", () => {
  const active = new Uint8Array(512).fill(1);
  const height = 512;
  const values = Float64Array.from({ length: active.length * height }, (_, i) => i);
  expect(sampleBlockMode(values, height, active, "best")).toBe("off");
  values.fill(123, 0, 256 * height);
  expect(sampleBlockMode(values, height, active, "best")).toBe("constant");
  for (let i = 256 * height; i < values.length; i++) values[i] = (i % height) % 7;
  expect(sampleBlockMode(values, height, active, "best")).toBe("best");
});

test("counts distinct samples across collisions, offsets, signed zeros and NaNs", () => {
  const height = 64;
  const stride = 72;
  const active = new Uint8Array(8).fill(1);
  const values = new Float64Array(stride * active.length + 1).subarray(1);
  const words = new Uint32Array(values.buffer, values.byteOffset, values.length * 2);
  const sample = () => sampleBlockMode(values, height, active, "best", stride);
  for (let i = 0; i < values.length; i++) {
    // The two equal halves hash to zero for all 64 distinct doubles.
    words[2 * i] = words[2 * i + 1] = 0x3ff00000 + (i % stride);
  }
  expect(sample()).toBe("off");
  for (let i = 0; i < values.length; i++) values[i] = i % 2 ? -0 : 0;
  expect(sample()).toBe("best");
  values.fill(NaN);
  expect(sample()).toBe("constant");
});

test("sampling avoids aliasing with repeated counters and long time series", () => {
  const width = 4096;
  const height = 32;
  const active = new Uint8Array(width).fill(1);
  // Sampling the middle counter of each VM sees only changing values.
  const values = Float64Array.from({ length: width * height }, (_, i) =>
    Math.floor(i / height) % 32 < 16 ? i % 4 : i,
  );
  expect(sampleBlockMode(values, height, active, "best")).toBe("best");
  const long = Float64Array.from({ length: 8192 }, (_, i) => 1 + Math.floor(i / 32));
  expect(sampleBlockMode(long, long.length, new Uint8Array([1]), "best")).toBe("best");
  for (let i = 0; i < long.length; i++) long[i] = i % 4;
  expect(sampleBlockMode(long, long.length, new Uint8Array([1]), "best")).toBe("best");
});

test.each(["constant", "dictionary", "runs", "best"] as const)(
  "round-trips %s columns without reading padding from a previous block",
  (mode) => {
    for (const height of [1, 2, 15, 32, 255, 256, 1025]) {
      const pattern = [0, -0, NaN, Infinity, -Infinity, -3.25, 1.5];
      const width = 7;
      const stride = height + 2;
      const values = new Float64Array(width * stride).fill(9999);
      for (let r = 0; r < height; r++) {
        values[r] = 0;
        values[stride + r] = -0;
        values[2 * stride + r] = NaN;
        values[3 * stride + r] = r < height / 2 ? -0 : 7;
        values[4 * stride + r] = pattern[r % pattern.length] as number;
        values[5 * stride + r] = r + 0.5;
        values[6 * stride + r] = r === height - 1 ? -Infinity : 1;
      }
      const active = new Uint8Array([0, 1, 1, 1, 1, 1, 1]);
      const block = encodeBlock(values, height, mode, active, stride);
      expect(validateBlock(block, width)).toBeLessThanOrEqual(height * width * 8);
      for (let c = 0; c < width; c++) {
        expect(decodeColumn(block, c)).toEqual(values.subarray(c * stride, c * stride + height));
      }
    }
  },
);

test("selects the smallest encoding for runs and short dictionaries", () => {
  const rows = new Float64Array(MAX_BLOCK_ROWS * 2);
  for (let r = 0; r < MAX_BLOCK_ROWS; r++) {
    rows[r] = r > 40_000 ? -0 : 12;
    rows[MAX_BLOCK_ROWS + r] = r % 2;
  }
  const block = encodeBlock(rows, MAX_BLOCK_ROWS, "best", new Uint8Array([1, 1]));
  expect(validateBlock(block, 2)).toBe(8 + 2 + 2 * 10 + 1 + 16 + 8192);
  expect(decodeColumn(block, 0)).toEqual(rows.subarray(0, MAX_BLOCK_ROWS));
  expect(decodeColumn(block, 1)).toEqual(rows.subarray(MAX_BLOCK_ROWS));
});

test("keeps raw data when the index cancels out the savings", () => {
  const rows = new Float64Array([0, -0, 3.25, NaN]);
  const block = encodeBlock(rows, 1, "best", new Uint8Array([0, 1, 1, 1]));
  expect(block.index.length).toBe(0);
  expect(validateBlock(block, 4)).toBe(rows.byteLength);
  expect(Array.from(rows, (_, c) => decodeColumn(block, c)[0] as number)).toEqual(Array.from(rows));
});

test("validates the index and payload before exposing columns", () => {
  const block = encodeBlock(new Float64Array(40).fill(123), 20, "best", new Uint8Array([1, 1]));
  expect(validateBlock(block, 2)).toBe(24);
  expect(() => validateBlock(block, 1)).toThrow();
  expect(() => validateBlock({ ...block, height: 0 }, 2)).toThrow();
  expect(() => validateBlock({ ...block, data: new DataView(new ArrayBuffer(8)) }, 2)).toThrow();
  block.index[1] = 1;
  expect(() => validateBlock(block, 2)).toThrow("offset");
  block.index[0] = 7;
  expect(() => validateBlock(block, 2)).toThrow("encoding");
});

test("round-trips constant columns, signed zero, unaligned dictionaries and raw values", () => {
  const height = 100;
  const pattern = [0, -0, Number.NaN, Infinity, -Infinity];
  const columns = [
    new Float64Array(height),
    new Float64Array(height).fill(-0),
    new Float64Array(height).fill(NaN),
    Float64Array.from({ length: height }, (_, i) => pattern[i % pattern.length] as number),
    Float64Array.from({ length: height }, (_, i) => i + 0.125),
    new Float64Array(height).fill(-1),
  ];
  const values = new Float64Array(height * columns.length);
  columns.forEach((column, c) => values.set(column, c * height));
  for (const mode of ["constant", "dictionary"] as const) {
    const encoded = encodeBlock(values, height, mode, new Uint8Array([0, 1, 1, 1, 1, 1]));
    expect(encoded.data.byteLength).toBe(3 * 8 + 800 + (mode === "dictionary" ? 1 + 40 + 38 : 800));
    for (const [c, column] of columns.entries()) {
      expect(Array.from(decodeColumn(encoded, c))).toEqual(Array.from(column));
    }
  }
});

test("round-trips dictionary codes crossing byte boundaries at every bit width", () => {
  for (const count of [2, 3, 5, 9, 17, 33, 65, 129, 255]) {
    const values = Float64Array.from({ length: 255 }, (_, i) => (i % count) - 10);
    const encoded = encodeBlock(values, values.length, "dictionary", new Uint8Array([1]));
    expect(decodeColumn(encoded, 0)).toEqual(values);
    expect(encoded.data.byteLength).toBeLessThanOrEqual(values.byteLength);
  }
});

test("resolves hash collisions up to the dictionary limit and falls back on overflow", () => {
  for (const count of [255, 256]) {
    // Identical high and low words give every double the same hash.
    const bits = BigUint64Array.from({ length: 1024 }, (_, i) => BigInt(i % count) * 0x100000001n);
    const values = new Float64Array(bits.buffer);
    const block = encodeBlock(values, values.length, "best", new Uint8Array([1]));
    expect(validateBlock(block, 1)).toBe(
      count === 255 ? 4 + 1 + 255 * 8 + 1024 : values.byteLength,
    );
    expect(decodeColumn(block, 0)).toEqual(values);
  }
});

test("grows compressed payloads across page boundaries and trims the unused tail", () => {
  const height = 1024;
  const active = new Uint8Array(130).fill(1, 0, 70);
  const rows = new Float64Array(height * active.length);
  for (let i = 0; i < height * 70; i++) rows[i] = i % height;
  const block = encodeBlock(rows, height, "constant", active);
  expect(validateBlock(block, active.length)).toBe(70 * height * 8 + active.length * 4);
  expect(decodeColumn(block, 69)).toEqual(Float64Array.from({ length: height }, (_, i) => i));
  expect(decodeColumn(block, 129)).toEqual(new Float64Array(height));
});

test("restores the full dense payload when the index outweighs the last zero column", () => {
  const width = 32769;
  const rows = new Float64Array(2 * width);
  for (let c = 0; c < width - 1; c++) rows[2 * c + 1] = 1;
  const active = new Uint8Array(width).fill(1, 0, width - 1);
  const block = encodeBlock(rows, 2, "constant", active);
  expect(validateBlock(block, width)).toBe(rows.byteLength);
  expect(block.index.length).toBe(0);
  expect(decodeColumn(block, width - 2)).toEqual(new Float64Array([0, 1]));
  expect(decodeColumn(block, width - 1)).toEqual(new Float64Array(2));
});
