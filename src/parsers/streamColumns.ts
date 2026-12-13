import {
  createColumnOutput,
  resizeColumnOutput,
  writeColumnBlock,
  type ColumnOutput,
} from "./columnBlock";
import {
  decodeColumn,
  encodeBlock,
  MAX_BLOCK_ROWS,
  sampleBlockMode,
  type EncodedBlock,
} from "./columnCodec";
import {
  CONSTANT_MIN_BYTES,
  ZERO_MIN_BYTES,
  selectCompression,
  type CompressionMode,
  type BlockCompression,
} from "./compression";
import {
  BLOCK_COLUMN_STORE_LAYOUT,
  METRIC_COLUMN_STORE_LAYOUT,
  PACKED_COLUMN_STORE_LAYOUT,
  type TransferredMetricColumnStore,
} from "./workerProtocol";

type Strategy = Exclude<CompressionMode, "auto">;
type Columns = {
  values: Float64Array;
  active: Uint8Array;
  stride: number;
  takeValues?(): Float64Array<ArrayBuffer>;
  pack?(height: number, mode: "constant" | "best"): EncodedBlock | undefined;
};

// A full JS block can become the transfer buffer. WASM memory needs one
// contiguous copy. For partial blocks, skip padding as we write the result.
const denseBlock = (source: Columns, height: number): EncodedBlock => {
  const { values, active, stride } = source;
  const size = height * active.length;
  const dense =
    height === stride ? (source.takeValues?.() ?? values.slice(0, size)) : new Float64Array(size);
  if (height !== stride)
    writeColumnBlock(values, { values: dense }, active, height, 0, height, stride);
  return { height, index: new Uint32Array(0), data: new DataView(dense.buffer) };
};

// Use the observed row lengths to place the first block directly in its
// likely final buffer. A different row count only affects allocation, never
// the dimensions, compression thresholds or numeric data returned at EOF.
export const createStreamColumns = (
  width: number,
  requested: CompressionMode,
  rangeMode?: BlockCompression | "off",
) => {
  let output: ColumnOutput | undefined;
  let capacity = 0;
  let written = 0;
  let outputWriteBytes = 0;
  let plan: Strategy | undefined;
  let blocks: EncodedBlock[] = [];
  let blockMode: BlockCompression | "off" = "off";

  const appendEncoded = (source: Columns, height: number, strategy: BlockCompression | "off") => {
    const { values, active, stride } = source;
    const mode =
      requested === "auto" && strategy !== "off"
        ? sampleBlockMode(values, height, active, strategy, stride)
        : strategy;
    // Successful in-place packing consumes this block. A declined attempt
    // leaves all its numbers intact for the general encoder.
    const packed = mode === "best" || mode === "constant" ? source.pack?.(height, mode) : undefined;
    const block =
      mode === "off"
        ? denseBlock(source, height)
        : (packed ?? encodeBlock(source.values, height, mode, source.active, stride));
    if (block.index.length && (blockMode === "off" || mode !== "constant")) blockMode = mode;
    blocks.push(block);
    if (block.data.buffer !== values.buffer) outputWriteBytes += block.data.byteLength;
  };

  const appendFlat = (source: Columns, height: number, strategy: "zero" | "off") => {
    const { values, active, stride } = source;
    output ??=
      strategy === "off"
        ? { values: new Float64Array(capacity * width) }
        : createColumnOutput(active, capacity, height, requested === "zero");
    if (!written && capacity === height && !output.slots && height === stride) {
      output.values.set(values.subarray(0, height * width));
      outputWriteBytes += height * width * 8;
      return;
    }
    outputWriteBytes +=
      writeColumnBlock(values, output, active, capacity, written, height, stride) * 8;
  };

  const append = (source: Columns, height: number, strategy: Strategy) => {
    if (strategy === "off" || strategy === "zero") {
      // Once every column has a nonzero value, no later row can make it
      // eligible for zero packing. Large raw files can also keep whole
      // blocks and avoid a second, full-file allocation and scattered writes.
      const keepBlocks =
        blocks.length > 0 ||
        (!written &&
          height < capacity &&
          (strategy === "zero"
            ? !source.active.includes(0)
            : capacity * width * 8 >= ZERO_MIN_BYTES));
      if (keepBlocks) appendEncoded(source, height, "off");
      else appendFlat(source, height, strategy);
    } else appendEncoded(source, height, strategy);
    written += height;
  };

  // Irregular row lengths can change the projected height or cross a size
  // threshold. Replay the already parsed numbers in bounded column blocks.
  // This never reopens the file or parses a CSV cell twice.
  const revise = (strategy: Strategy, rows: number, scratchRows: number) => {
    const prior = output;
    const oldCapacity = capacity;
    const count = written;
    const previous = blocks;
    output = undefined;
    blocks = [];
    written = 0;
    capacity = rows;
    blockMode = "off";
    const stride = Math.min(count, scratchRows, MAX_BLOCK_ROWS);
    const source = {
      values: new Float64Array(width * stride),
      active: new Uint8Array(width),
      stride,
    };
    const fill = (height: number, read: (column: number, dest: Float64Array) => void) => {
      for (let c = 0; c < width; c++) {
        const col = source.values.subarray(c * stride, c * stride + height);
        read(c, col);
        source.active[c] = 0;
        for (const value of col) {
          if (!Object.is(value, 0)) {
            source.active[c] = 1;
            break;
          }
        }
      }
      append(source, height, strategy);
    };
    if (prior) {
      while (written < count) {
        fill(Math.min(stride, count - written), (c, dest) => {
          const slot = prior.slots ? prior.slots[c] : c + 1;
          if (!slot) dest.fill(0);
          else {
            const offset = (slot - 1) * oldCapacity + written;
            dest.set(prior.values.subarray(offset, offset + dest.length));
          }
        });
      }
    } else {
      for (const block of previous) {
        fill(block.height, (c, dest) => {
          decodeColumn(block, c, dest);
        });
      }
    }
  };

  return {
    push(source: Columns, height: number, position: number, bytes: number) {
      // Independently parsed ranges must remain concatenable until the
      // total height (and thus the actual Auto tier) is known.
      if (rangeMode) {
        plan = rangeMode;
        appendEncoded(source, height, rangeMode);
        written += height;
        return;
      }
      const total = written + height;
      const complete = position === bytes;
      if (!plan || complete || (output && total > capacity)) {
        const forecast = complete
          ? total
          : Math.max(total + 1, Math.round((bytes / position) * total));
        const next = selectCompression(requested, forecast * width * 8);
        let rows = forecast;
        if (!complete && (next === "off" || next === "zero")) {
          // Bound speculative allocations when the first few lines are very
          // short. Grow geometrically if the count was underestimated.
          const limit = Math.floor(CONSTANT_MIN_BYTES / 8 / Math.max(1, width));
          rows = Math.max(
            total + 1,
            Math.min(forecast, Math.max(limit, total * 2)),
            Math.ceil(capacity * 1.25),
          );
        }
        if (plan && next !== plan) {
          revise(next, rows, source.stride);
        } else if (output && rows !== capacity) {
          outputWriteBytes += written * (output.values.length / capacity) * 8;
          output = resizeColumnOutput(output, capacity, rows, written);
        }
        plan = next;
        capacity = rows;
      }
      append(source, height, plan);
    },
    join(
      first: TransferredMetricColumnStore,
      second: TransferredMetricColumnStore,
      estimated: Strategy,
    ) {
      if (
        written ||
        first.layout !== BLOCK_COLUMN_STORE_LAYOUT ||
        second.layout !== BLOCK_COLUMN_STORE_LAYOUT ||
        first.columnCount !== width + 1 ||
        second.columnCount !== width + 1
      ) {
        throw new Error("Invalid CSV column ranges");
      }
      blocks = [...first.blocks, ...second.blocks];
      written = first.rowCount + second.rowCount;
      blockMode =
        first.compression === "off" ||
        (first.compression === "constant" && second.compression !== "off")
          ? second.compression
          : first.compression;
      plan = selectCompression(requested, written * width * 8);
      if (estimated !== plan) {
        const stride = blocks.reduce((max, block) => Math.max(max, block.height), 0);
        revise(plan, written, stride);
      }
    },
    finish(timestamps: string[]) {
      if (timestamps.length !== written) throw new Error("Invalid streamed row count");
      const dimensions = { timestamps, rowCount: written, columnCount: written ? width + 1 : 0 };
      const store: TransferredMetricColumnStore = blocks.length
        ? {
            ...dimensions,
            layout: BLOCK_COLUMN_STORE_LAYOUT,
            blocks,
            compression: blockMode,
          }
        : output?.slots
          ? {
              ...dimensions,
              layout: PACKED_COLUMN_STORE_LAYOUT,
              columnSlots: output.slots.buffer,
              numericBuffer: output.values.buffer,
            }
          : {
              ...dimensions,
              layout: METRIC_COLUMN_STORE_LAYOUT,
              numericBuffer: output?.values.buffer ?? new ArrayBuffer(0),
            };
      return {
        store,
        outputWriteBytes,
        compression: plan ?? "off",
        columnIndexBytes:
          output?.slots?.byteLength ?? blocks.reduce((sum, b) => sum + b.index.byteLength, 0),
      };
    },
  };
};
