import { waitForWorkerTask } from "./workerDeadline";
import type { WorkerErrorCode } from "./workerProtocol";

export class WorkerParseFailure extends Error {
  readonly code: WorkerErrorCode;

  constructor(code: WorkerErrorCode, message: string) {
    super(message);
    this.name = "WorkerParseFailure";
    this.code = code;
  }
}

type ChunkReader = Pick<
  ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>,
  "read" | "releaseLock"
>;

export const CHUNK_BYTES = 1024 * 1024;

// Keep one reusable buffer for BYOB reads, even after a short read. Header
// chunks must stay valid and use a separate default reader.
const streamBody = (body: Blob) => {
  const stream = body.stream();
  let reader: ReadableStreamBYOBReader;
  try {
    reader = stream.getReader({ mode: "byob" });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return stream.getReader();
  }
  let buffer = new ArrayBuffer(Math.min(body.size, CHUNK_BYTES));
  return {
    async read() {
      const chunk = await reader.read(new Uint8Array(buffer));
      if (!chunk.done) buffer = chunk.value.buffer;
      return chunk;
    },
    cancel: () => reader.cancel(),
    releaseLock: () => reader.releaseLock(),
  };
};

export const openBodyReader = (body: Blob): ChunkReader & { cancel: () => void } => {
  const reader = streamBody(body);
  let position = 0;
  let useSlices = false;
  const cancel = () => {
    if (useSlices || position === body.size) return;
    void reader
      .cancel()
      .catch((error: Error) => console.warn("[esxtop:csv] Stream cancellation failed", error));
  };
  return {
    async read() {
      // A final BYOB EOF probe can stay pending on Chromium File slices.
      if (position === body.size) return { done: true, value: undefined };
      if (!useSlices) {
        const chunk = await waitForWorkerTask(reader.read(), 3_000);
        if (chunk) {
          if (
            chunk.done ||
            !chunk.value.byteLength ||
            position + chunk.value.byteLength > body.size
          ) {
            throw new Error("CSV body length changed during reading");
          }
          position += chunk.value.byteLength;
          return chunk;
        }
        // A stalled stream may never settle, even when cancelled. Resume
        // exactly at the first unread byte, preserving partial rows.
        cancel();
        useSlices = true;
        console.warn(
          `[esxtop:csv] Stream stalled at body byte ${position}. Resuming with Blob slices.`,
        );
      }
      const end = Math.min(position + CHUNK_BYTES, body.size);
      const value = new Uint8Array(await body.slice(position, end).arrayBuffer());
      if (value.byteLength !== end - position)
        throw new Error("CSV slice length changed during reading");
      position = end;
      return { done: false, value };
    },
    cancel,
    releaseLock: () => reader.releaseLock(),
  };
};

export const readChunk = async (
  reader: ChunkReader,
): Promise<ReadableStreamReadResult<Uint8Array<ArrayBuffer>>> => {
  try {
    return await reader.read();
  } catch (error) {
    throw new WorkerParseFailure(
      "read-failed",
      error instanceof Error ? error.message : "Failed to read CSV file",
    );
  }
};

interface RowWindow {
  // A parallel range ends immediately after a complete row.
  readonly endOffset?: number;
  input: Uint8Array;
  reserveInput(length: number): void;
  newline(start: number, end: number): number;
  parse(offset: number, length: number, position: number): void;
}

// Discover the width from the first body row. From then on, append each
// chunk to the input window and carry only an unfinished row across reads.
// The window can move when either WASM buffer grows, even inside parse().
export const streamByteRows = async (
  body: Blob,
  begin: (width: number, length: number) => RowWindow,
  progress: (percent: number) => void,
) => {
  let target: RowWindow | undefined;
  let limit = body.size;
  let first = new Uint8Array(0);
  let loaded = 0;
  let pending = 0;
  let inputMs = 0;
  let readMs = 0;
  let newlineMs = 0;
  let inputBytes = 0;
  const reader = openBodyReader(body);
  try {
    for (;;) {
      const readStart = import.meta.env.VITE_ESXTOP_PERF === "1" ? performance.now() : 0;
      const chunk = await readChunk(reader);
      if (import.meta.env.VITE_ESXTOP_PERF === "1") readMs += performance.now() - readStart;
      if (chunk.done) break;
      let bytes = chunk.value;
      loaded += bytes.length;
      if (!target) {
        const lf = bytes.indexOf(10);
        const end = lf < 0 ? bytes.length : lf;
        const length = pending + end;
        if (lf < 0 && loaded !== body.size) {
          if (length > first.length) {
            const next = new Uint8Array(Math.max(length, first.length * 2));
            next.set(first);
            first = next;
          }
          first.set(bytes, pending);
          pending = length;
          progress((loaded / body.size) * 100);
          continue;
        }
        let width = 0;
        for (let i = 0; i < pending; i++) if (first[i] === 44) width++;
        for (let i = 0; i < end; i++) if (bytes[i] === 44) width++;
        target = begin(width, length);
        limit = target.endOffset ?? body.size;
        const t = import.meta.env.VITE_ESXTOP_PERF === "1" ? performance.now() : 0;
        target.input.set(first.subarray(0, pending));
        target.input.set(bytes.subarray(0, end), pending);
        if (import.meta.env.VITE_ESXTOP_PERF === "1") inputMs += performance.now() - t;
        inputBytes += length;
        first = new Uint8Array(0);
        pending = 0;
        bytes = bytes.subarray(end + 1);
        target.parse(0, length, loaded - bytes.length);
      }
      if (loaded > limit) {
        bytes = bytes.subarray(0, bytes.length - (loaded - limit));
        loaded = limit;
      }
      const size = pending + bytes.length;
      if (size > target.input.length) target.reserveInput(size);
      const t = import.meta.env.VITE_ESXTOP_PERF === "1" ? performance.now() : 0;
      target.input.set(bytes, pending);
      if (import.meta.env.VITE_ESXTOP_PERF === "1") inputMs += performance.now() - t;
      let start = 0;
      let search = pending;
      while (search < size) {
        const scan = import.meta.env.VITE_ESXTOP_PERF === "1" ? performance.now() : 0;
        const end = target.newline(search, size);
        if (import.meta.env.VITE_ESXTOP_PERF === "1") newlineMs += performance.now() - scan;
        if (end === size) break;
        target.parse(start, end - start, loaded - size + end + 1);
        inputBytes += end - start;
        start = search = end + 1;
      }
      pending = size - start;
      if (pending && loaded === limit) {
        target.parse(start, pending, loaded);
        inputBytes += pending;
      } else if (pending && start) {
        const carry = import.meta.env.VITE_ESXTOP_PERF === "1" ? performance.now() : 0;
        target.input.copyWithin(0, start, size);
        if (import.meta.env.VITE_ESXTOP_PERF === "1") inputMs += performance.now() - carry;
      }
      progress((loaded / limit) * 100);
      if (loaded === limit) {
        // A range may finish before the end of the underlying Blob.
        reader.cancel();
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { inputMs, inputBytes, readMs, newlineMs };
};
