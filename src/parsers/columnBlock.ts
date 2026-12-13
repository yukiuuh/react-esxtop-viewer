export interface ColumnOutput {
  readonly values: Float64Array<ArrayBuffer>;
  // One-based physical column numbers. Zero means every value so far is +0.
  slots?: Uint32Array<ArrayBuffer>;
}

const assignSlots = (active: Uint8Array, slots: Uint32Array, stored: number): number => {
  for (let c = 0; c < active.length; c++) {
    if (active[c] && slots[c] === 0) slots[c] = ++stored;
  }
  return stored;
};

// Wait for the first block so dense files need neither an index nor a
// growable buffer. With a single block the final size is already known.
export const createColumnOutput = (
  active: Uint8Array,
  height: number,
  firstBlockRows: number,
  manual = false,
): ColumnOutput => {
  const width = active.length;
  const dense = () => ({ values: new Float64Array(width * height) });
  const complete = firstBlockRows === height;
  if (!active.includes(0) || (!complete && typeof ArrayBuffer.prototype.resize !== "function")) {
    return dense();
  }
  const columnBytes = height * Float64Array.BYTES_PER_ELEMENT;
  let candidates = 0;
  for (let c = 0; c < width; c++) {
    if (!active[c]) candidates++;
  }
  const savings = candidates * columnBytes - width * Uint32Array.BYTES_PER_ELEMENT;
  // Later rows can activate more columns. Require 5% projected net
  // savings for multiple blocks. A single block gives an exact decision.
  if (savings <= 0 || (!manual && !complete && savings < width * columnBytes * 0.05))
    return dense();

  const slots = new Uint32Array(width);
  const stored = assignSlots(active, slots, 0);
  const bytes = stored * columnBytes;
  if (complete) return { values: new Float64Array(stored * height), slots };
  try {
    const buffer = new ArrayBuffer(bytes, { maxByteLength: width * columnBytes });
    return { values: new Float64Array(buffer), slots };
  } catch (error) {
    // Some runtimes impose a smaller limit on growable reservations.
    if (error instanceof RangeError) return dense();
    throw error;
  }
};

// Correct the height in physical slot order. Shrink towards the front so
// copying never clobbers an unread column. Keep unwritten rows at +0.
export const resizeColumnOutput = (
  output: ColumnOutput,
  oldHeight: number,
  height: number,
  written: number,
): ColumnOutput => {
  const { values, slots } = output;
  const stored = values.length / oldHeight;
  const size = stored * height * Float64Array.BYTES_PER_ELEMENT;
  const buffer = values.buffer;
  if (
    height < oldHeight &&
    (buffer.resizable || (!slots && typeof buffer.transfer === "function"))
  ) {
    for (let c = 0; c < stored; c++) {
      values.copyWithin(c * height, c * oldHeight, c * oldHeight + written);
      values.fill(0, c * height + written, (c + 1) * height);
    }
    if (buffer.resizable) {
      buffer.resize(size);
      return output;
    }
    return { values: new Float64Array(buffer.transfer(size)) };
  }

  // Packed outputs must still have room to activate previously idle columns.
  const next = slots
    ? new Float64Array(new ArrayBuffer(size, { maxByteLength: slots.length * height * 8 }))
    : new Float64Array(stored * height);
  for (let c = 0; c < stored; c++) {
    next.set(values.subarray(c * oldHeight, c * oldHeight + written), c * height);
  }
  return slots ? { values: next, slots } : { values: next };
};

// Later rows can activate nearly every column. Only the first 'stored'
// physical columns have any previous data. Restore their logical order before
// writing this block, without moving the newly activated columns' zeroes.
const restoreDenseOrder = (
  values: Float64Array,
  slots: Uint32Array,
  stored: number,
  height: number,
  prefix: number,
): number => {
  let writes = 0;
  for (let c = 0; c < slots.length; c++) {
    if ((slots[c] as number) > stored) slots[c] = 0;
  }
  // A destination beyond the old buffer is empty. Each move frees the
  // source for the next move. Only the final hole needs clearing.
  for (let c = stored; c < slots.length; c++) {
    if (!slots[c]) continue;
    let dest = c;
    while (slots[dest]) {
      const source = (slots[dest] as number) - 1;
      slots[dest] = 0;
      values.copyWithin(dest * height, source * height, source * height + prefix);
      writes += prefix;
      dest = source;
    }
    values.fill(0, dest * height, dest * height + prefix);
    writes += prefix;
  }
  // The remaining mappings form disjoint cycles inside the old buffer.
  for (let c = 0; c < stored; c++) {
    let dest = c;
    while (slots[dest]) {
      const source = (slots[dest] as number) - 1;
      slots[dest] = 0;
      if (source === c) break;
      for (let r = 0; r < prefix; r++) {
        const from = source * height + r;
        const to = dest * height + r;
        const value = values[to] as number;
        values[to] = values[from] as number;
        values[from] = value;
      }
      writes += 2 * prefix;
      dest = source;
    }
  }
  return writes;
};

// Grow at most once per block. The length-tracking view stays valid and
// earlier rows of newly discovered columns are already zero-initialized.
const growColumns = (
  output: ColumnOutput,
  active: Uint8Array,
  height: number,
  startRow: number,
): number => {
  const { slots, values } = output;
  if (!slots || startRow === 0) return 0;

  const stored = values.length / height;
  const needed = assignSlots(active, slots, stored);

  const bytes = height * Float64Array.BYTES_PER_ELEMENT;
  if ((active.length - needed) * bytes > slots.byteLength) {
    if (needed !== stored) values.buffer.resize(needed * bytes);
    return 0;
  }
  values.buffer.resize(active.length * bytes);
  delete output.slots;
  return restoreDenseOrder(values, slots, stored, height, startRow);
};

// Each block owns a fresh range in the zero-initialized output. A column
// is active if any of its values differs from +0 (including -0 and NaN).
// Return the number of writes, including any fallback reordering.
export const writeColumnBlock = (
  values: Float64Array,
  output: ColumnOutput,
  active: Uint8Array,
  height: number,
  startRow: number,
  count: number,
  stride = count,
): number => {
  let writes = growColumns(output, active, height, startRow);
  const { slots, values: columns } = output;
  for (let c = 0; c < active.length; c++) {
    if (!active[c]) continue;
    writes += count;
    const physical = slots ? (slots[c] as number) - 1 : c;
    let dest = physical * height + startRow;
    let src = c * stride;
    const end = src + count;
    // Wide captures have only a few rows per block. Avoid creating a
    // temporary typed array for each of their many short columns.
    if (count >= 64) {
      columns.set(values.subarray(src, end), dest);
      continue;
    }
    for (; src + 4 <= end; src += 4, dest += 4) {
      columns[dest] = values[src] as number;
      columns[dest + 1] = values[src + 1] as number;
      columns[dest + 2] = values[src + 2] as number;
      columns[dest + 3] = values[src + 3] as number;
    }
    while (src < end) columns[dest++] = values[src++] as number;
  }
  return writes;
};
