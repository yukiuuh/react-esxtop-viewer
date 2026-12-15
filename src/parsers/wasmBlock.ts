import { readCsvCell } from "./csvFormat";
import { MetricTextReader } from "./metricValue";
import type { EncodedBlock } from "./columnCodec";

interface CsvExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  init: (rowBytes: number, columns: number, capacity: number) => number;
  reserve_input: (bytes: number) => number;
  expand_columns: (rows: number) => number;
  newline: (start: number, end: number) => number;
  output_ptr: () => number;
  active_ptr: () => number;
  pack: (height: number, constantsOnly: number) => number;
  index_ptr: () => number;
  parse: (offset: number, length: number, slot: number) => number;
}

// Wasm owns the input window, the scratch rows and a byte per numeric column.
// Only the transferable JS result spans the entire file.
export const createWasmBlock = (maxRowBytes: number, width: number, rows: number) => {
  if (maxRowBytes > 0x7fffffff || width * rows > 0x7fffffff / Float64Array.BYTES_PER_ELEMENT) {
    throw new RangeError("CSV scratch block exceeds wasm32 allocation limits");
  }
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const binary = Uint8Array.from(atob(__ESXTOP_CSV_WASM__), (char) => char.charCodeAt(0));
  // The entire small module is already in this dedicated Worker. Compile it
  // directly so conversion never waits on an asynchronous compilation job.
  const module = new WebAssembly.Module(binary);
  let fallback: MetricTextReader | undefined;
  let rowEnd = 0;
  const instance = new WebAssembly.Instance(module, {
    env: {
      parse_fallback(address: number, length: number): number {
        const start = (address >>> 0) - block.input.byteOffset;
        return (fallback ??= new MetricTextReader(block.input, rowEnd)).read(start, start + length);
      },
    },
  });
  const api = instance.exports as CsvExports;
  const inputPtr = api.init(maxRowBytes, width, rows) >>> 0;
  const views = (address: number, bytes: number) => ({
    input: new Uint8Array(api.memory.buffer, address, bytes),
    values: new Float64Array(api.memory.buffer, api.output_ptr() >>> 0, rows * width),
    active: new Uint8Array(api.memory.buffer, api.active_ptr() >>> 0, width),
  });
  const block = {
    ...views(inputPtr, maxRowBytes),
    stride: rows,
    packedBlocks: 0,
    reserveInput(length: number) {
      if (length <= this.input.length) return;
      if (length > 0x7fffffff) throw new RangeError("CSV row exceeds wasm32 allocation limits");
      const size = Math.min(0x7fffffff, Math.max(length, this.input.length * 2));
      // Vec::resize preserves partial rows. memory.grow may detach every old view.
      Object.assign(this, views(api.reserve_input(size) >>> 0, size));
    },
    expandColumns(capacity: number) {
      rows = capacity;
      const size = this.input.length;
      Object.assign(this, views(api.expand_columns(rows) >>> 0, size));
      this.stride = rows;
    },
    newline: api.newline,
    pack(height: number, mode: "constant" | "best"): EncodedBlock | undefined {
      // Allocating the reusable index on first use can detach the input
      // window. It may still contain rows from the next block.
      const { byteOffset, byteLength } = this.input;
      const length = api.pack(height, Number(mode === "constant"));
      const memory = api.memory.buffer;
      if (this.input.buffer !== memory) Object.assign(this, views(byteOffset, byteLength));
      if (length < 0) return undefined;
      this.packedBlocks++;
      const index = new Uint32Array(memory, api.index_ptr() >>> 0, width).slice();
      const payload = new Uint8Array(memory, this.values.byteOffset, length).slice();
      return { height, index, data: new DataView(payload.buffer) };
    },
    parseRow(length: number, slot: number, offset = 0): string {
      rowEnd = offset + length;
      const timestampEnd = api.parse(offset, length, slot);
      // Input offsets are reused across rows and memory.grow replaces views.
      fallback = undefined;
      return readCsvCell(decoder.decode(this.input.subarray(offset, offset + timestampEnd)));
    },
  };
  return block;
};

// Keep initialization errors separate from parse errors. Once rows have
// been processed, a failure must never replay or silently drop those rows.
export const initializeWasmParser = (maxRowBytes: number, width: number, rows: number) => {
  const started = performance.now();
  console.info("[esxtop:csv] Initializing WASM");
  try {
    const block = createWasmBlock(maxRowBytes, width, rows);
    console.info(`[esxtop:csv] WASM ready in ${(performance.now() - started).toFixed(1)} ms`);
    return block;
  } catch (error) {
    console.warn(
      "[esxtop:csv] WASM initialization failed. Using the TypeScript byte parser.",
      error,
    );
    return null;
  }
};
