import type { BlockCompression } from "./compression";

// Each column has a byte offset and a three-bit tag. Entry zero is all +0.
// The payload is little-endian, with no padding between columns. A block
// without an index contains only contiguous Float64 columns.
const CONSTANT = 1;
const DICTIONARY = 2;
const RAW = 3;
const RUNS = 4;
export const MAX_BLOCK_ROWS = 65_535;

export interface EncodedBlock {
  readonly height: number;
  readonly index: Uint32Array<ArrayBuffer>;
  readonly data: DataView<ArrayBuffer>;
}

const runWidth = (height: number) => (height <= 255 ? 1 : 2);
const runBytes = (height: number, count: number) =>
  runWidth(height) + count * (runWidth(height) + 8);
const codeBits = (count: number) => 32 - Math.clz32(count - 1);
const dictionaryBytes = (height: number, count: number) =>
  1 + count * 8 + Math.ceil((height * codeBits(count)) / 8);

const readLength = (data: DataView, offset: number, size: number) =>
  size === 1 ? data.getUint8(offset) : data.getUint16(offset, true);

const writeLength = (data: DataView, offset: number, size: number, value: number) => {
  if (size === 1) data.setUint8(offset, value);
  else data.setUint16(offset, value, true);
};

// Sample across both dimensions, independently for each block. Estimates
// can only change how much coding work we attempt, never the values stored.
export const sampleBlockMode = (
  values: Float64Array,
  height: number,
  active: Uint8Array,
  mode: BlockCompression,
  stride = height,
): BlockCompression | "off" => {
  const width = active.length;
  const columns = Math.min(width, 128);
  const count = Math.min(height, 64);
  const dense = columns * count * 8;
  // Reuse the encoder's hash table layout across the sampled columns.
  // At most 64 distinct values fit in a sample, including both signed zeros.
  const words = new Uint32Array(values.buffer, values.byteOffset, values.length * 2);
  const slots = new Uint8Array(512);
  const keys = new Float64Array(count);
  let constants = columns * 4;
  let extraSavings = 0;
  for (let i = 0; i < columns; i++) {
    // VMs often repeat the same set of counters. Vary the offset within
    // each stratum deterministically to avoid sampling the same counter.
    const fraction = (Math.imul(i + 1, 0x9e3779b1) >>> 0) / 2 ** 32;
    const c = Math.floor(((i + fraction) * width) / columns);
    if (!active[c]) continue;
    if (mode !== "constant") slots.fill(0);
    let distinct = 0;
    let runs = 0;
    let previous: number | undefined;
    for (let r = 0; r < count; r++) {
      // Eight short windows preserve runs and periodic values even when
      // the distance between windows is an exact multiple of their period.
      const row = r + Math.floor(((r >>> 3) * (height - count)) / 7);
      const pos = c * stride + row;
      const value = values[pos] as number;
      if (Object.is(value, previous)) continue;
      previous = value;
      runs++;
      if (mode === "constant") {
        if (runs > 1) break;
      } else {
        const slot = dictionarySlot(words, pos, value, slots, keys);
        if (!slots[slot]) {
          keys[distinct] = value;
          slots[slot] = ++distinct;
        }
      }
    }
    if (runs === 1) {
      constants += 8;
      continue;
    }
    constants += count * 8;
    if (mode !== "constant") {
      extraSavings +=
        count * 8 - Math.min(count * 8, runBytes(count, runs), dictionaryBytes(count, distinct));
    }
  }
  if (constants - extraSavings > dense * 0.95) return "off";
  return extraSavings < dense * 0.02 && constants < dense ? "constant" : mode;
};

// A dictionary holds at most 255 values. Zero is the empty slot, other
// entries are one-based IDs. Mix both halves of a double into nine bits.
// The lookup always compares the actual value, including the sign of zero.
const dictionarySlot = (
  words: Uint32Array,
  pos: number,
  value: number,
  slots: Uint8Array,
  keys: Float64Array,
): number => {
  const hash = Number.isNaN(value)
    ? 0
    : (words[pos * 2] as number) ^ (words[pos * 2 + 1] as number);
  let slot = Math.imul(hash, 0x9e3779b1) >>> 23;
  while (slots[slot] && !Object.is(keys[(slots[slot] as number) - 1], value)) {
    slot = (slot + 1) & 511;
  }
  return slot;
};

// The final block can have fewer populated rows than the scratch stride.
export const encodeBlock = (
  values: Float64Array,
  height: number,
  mode: BlockCompression,
  active: Uint8Array,
  stride = height,
): EncodedBlock => {
  const width = active.length;
  const bytes = height * width * 8;
  if (
    !Number.isInteger(height) ||
    height < 1 ||
    height > MAX_BLOCK_ROWS ||
    !Number.isInteger(stride) ||
    stride < height ||
    stride * width > values.length ||
    bytes >= 2 ** 29
  ) {
    throw new RangeError("Invalid metric block dimensions");
  }

  const index = new Uint32Array(width);
  // Commit payload pages as needed. Shrinking a dense reservation can
  // otherwise zero the entire unused tail of every compressed block.
  const step = (MAX_BLOCK_ROWS + 1) * Float64Array.BYTES_PER_ELEMENT;
  const buffer =
    typeof ArrayBuffer.prototype.resize === "function"
      ? new ArrayBuffer(Math.min(step, bytes), { maxByteLength: bytes })
      : new ArrayBuffer(bytes);
  const data = new DataView(buffer);
  const slots = new Uint8Array(512);
  const keys = new Float64Array(255);
  const words = new Uint32Array(values.buffer, values.byteOffset, values.length * 2);
  // Once a dictionary is as large as a raw column, new values cannot help.
  let maxKeys = mode === "dictionary" || mode === "best" ? Math.min(255, height) : 0;
  while (maxKeys > 1 && dictionaryBytes(height, maxKeys) >= height * 8) maxKeys--;
  const checkRuns = mode === "runs" || mode === "best";
  const codes = new Uint8Array(height);
  let offset = 0;
  for (let c = 0; c < width; c++) {
    if (!active[c]) continue;
    if (offset + height * 8 > buffer.byteLength) {
      buffer.resize(Math.min(bytes, buffer.byteLength + step));
    }
    const base = c * stride;
    const first = values[base] as number;
    let r = 1;
    while (r < height && Object.is(values[base + r], first)) r++;
    if (r === height) {
      if (Object.is(first, 0)) continue;
      index[c] = offset * 8 + CONSTANT;
      data.setFloat64(offset, first, true);
      offset += 8;
      continue;
    }

    let tag = RAW;
    let bestBytes = height * 8;
    let runs = 1;
    let count = 0;
    let considerDictionary = maxKeys > 1;
    if (considerDictionary) slots.fill(0);
    if (checkRuns || considerDictionary) {
      let previous = first;
      let id = 0;
      for (let i = 0; i < height; i++) {
        const pos = base + i;
        const value = values[pos] as number;
        if (i && Object.is(previous, value)) {
          if (considerDictionary) codes[i] = id;
          continue;
        }
        if (i) runs++;
        previous = value;
        if (!considerDictionary) continue;

        const slot = dictionarySlot(words, pos, value, slots, keys);
        id = (slots[slot] as number) - 1;
        if (id < 0) {
          if (count === maxKeys) {
            considerDictionary = false;
            if (!checkRuns) break;
            continue;
          }
          id = count++;
          slots[slot] = count;
          keys[id] = value;
        }
        codes[i] = id;
      }
      const size = runBytes(height, runs);
      if (checkRuns && size < bestBytes) {
        bestBytes = size;
        tag = RUNS;
      }
      if (considerDictionary && dictionaryBytes(height, count) < bestBytes) tag = DICTIONARY;
    }

    index[c] = offset * 8 + tag;
    if (tag === RUNS) {
      const size = runWidth(height);
      writeLength(data, offset, size, runs);
      offset += size;
      let from = 0;
      for (let i = r; i <= height; i++) {
        const value = values[base + from] as number;
        if (i < height && Object.is(values[base + i], value)) continue;
        writeLength(data, offset, size, i - from);
        data.setFloat64(offset + size, value, true);
        offset += size + 8;
        from = i;
      }
    } else if (tag === DICTIONARY) {
      data.setUint8(offset++, count);
      for (let id = 0; id < count; id++) {
        data.setFloat64(offset, keys[id] as number, true);
        offset += 8;
      }
      const bits = codeBits(count);
      let word = 0;
      let pending = 0;
      for (let i = 0; i < height; i++) {
        word |= (codes[i] as number) << pending;
        pending += bits;
        if (pending >= 8) {
          data.setUint8(offset++, word);
          word >>>= 8;
          pending -= 8;
        }
      }
      if (pending) data.setUint8(offset++, word);
    } else {
      for (let i = 0; i < height; i++) {
        data.setFloat64(offset, values[base + i] as number, true);
        offset += 8;
      }
    }
  }

  if (offset + index.byteLength >= bytes) {
    // If the index ate the savings, reuse this buffer in dense order.
    if (offset !== bytes) {
      if (buffer.byteLength < bytes) buffer.resize(bytes);
      for (let c = 0; c < width; c++) {
        const base = c * stride;
        for (let i = 0; i < height; i++) {
          data.setFloat64((c * height + i) * 8, values[base + i] as number, true);
        }
      }
    }
    return { height, index: new Uint32Array(0), data };
  }
  if (!buffer.resizable) return { height, index, data: new DataView(buffer.slice(0, offset)) };
  buffer.resize(offset);
  return { height, index, data };
};

// Check offsets and declared sizes once, without allocating decoded columns.
export const validateBlock = ({ height, data, index }: EncodedBlock, width: number): number => {
  if (
    !Number.isInteger(height) ||
    height < 1 ||
    height > MAX_BLOCK_ROWS ||
    !(data instanceof DataView) ||
    !(index instanceof Uint32Array) ||
    !(data.buffer instanceof ArrayBuffer) ||
    !(index.buffer instanceof ArrayBuffer) ||
    data.buffer.detached ||
    index.buffer.detached ||
    data.buffer === index.buffer ||
    data.buffer.byteLength !== data.byteLength ||
    index.buffer.byteLength !== index.byteLength
  ) {
    throw new Error("Invalid metric block");
  }
  const bytes = height * width * 8;
  if (index.length === 0 && data.byteLength === bytes) return bytes;
  const stored = index.byteLength + data.byteLength;
  if (index.length !== width || stored >= bytes) throw new Error("Invalid metric block size");
  let offset = 0;
  for (let c = 0; c < width; c++) {
    const entry = index[c];
    if (!entry) continue;
    if (entry >>> 3 !== offset) throw new Error("Invalid column offset");
    switch (entry & 7) {
      case CONSTANT:
        offset += 8;
        break;
      case RAW:
        offset += height * 8;
        break;
      case DICTIONARY: {
        const count = data.getUint8(offset);
        if (count < 2 || count > height) throw new Error("Invalid dictionary size");
        offset += dictionaryBytes(height, count);
        break;
      }
      case RUNS: {
        const count = readLength(data, offset, runWidth(height));
        if (count < 2 || count > height) throw new Error("Invalid run count");
        offset += runBytes(height, count);
        break;
      }
      default:
        throw new Error("Unknown metric column encoding");
    }
  }
  if (offset !== data.byteLength) throw new Error("Invalid metric block payload");
  return stored;
};

export const decodeColumn = (
  { height, index, data }: EncodedBlock,
  c: number,
  output: Float64Array = new Float64Array(height),
): Float64Array => {
  const entry = index.length === 0 ? RAW : index[c];
  if (entry === undefined || output.length !== height) throw new RangeError("Invalid column");
  if (entry === 0) return output.fill(0);
  let offset = index.length === 0 ? c * height * 8 : entry >>> 3;
  const tag = entry & 7;
  if (tag === CONSTANT) return output.fill(data.getFloat64(offset, true));
  if (tag === RAW) {
    for (let r = 0; r < height; r++) output[r] = data.getFloat64(offset + r * 8, true);
    return output;
  }
  if (tag === RUNS) {
    const size = runWidth(height);
    const runs = readLength(data, offset, size);
    offset += size;
    let row = 0;
    for (let i = 0; i < runs; i++) {
      const length = readLength(data, offset, size);
      if (!length) throw new RangeError("Empty metric run");
      output.fill(data.getFloat64(offset + size, true), row, row + length);
      row += length;
      offset += size + 8;
    }
    if (row !== height) throw new RangeError("Invalid metric runs");
    return output;
  }
  const count = data.getUint8(offset++);
  const table = offset;
  offset += count * 8;
  const bits = codeBits(count);
  const mask = (1 << bits) - 1;
  let word = 0;
  let pending = 0;
  for (let r = 0; r < height; r++) {
    if (pending < bits) {
      word |= data.getUint8(offset++) << pending;
      pending += 8;
    }
    const code = word & mask;
    if (code >= count) throw new RangeError("Invalid metric dictionary code");
    output[r] = data.getFloat64(table + 8 * code, true);
    word >>>= bits;
    pending -= bits;
  }
  return output;
};
