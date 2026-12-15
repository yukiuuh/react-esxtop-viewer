import { expect, test, vi } from "vite-plus/test";
import { openBodyReader, readChunk, streamByteRows } from "./byteRows";

test("reuses the full BYOB buffer and stops at the known size without an EOF read", async () => {
  const body = new Blob(["abc"]);
  const capacities: number[] = [];
  const stream = new ReadableStream({
    type: "bytes",
    pull(controller) {
      capacities.push(controller.byobRequest?.view?.byteLength ?? 0);
      if (capacities.length === 1) {
        controller.enqueue(new Uint8Array([97]));
      } else if (capacities.length === 2) {
        controller.enqueue(new Uint8Array([98, 99]));
        // Deliberately leave the stream open, as observed with Chromium File slices.
      } else {
        controller.error(new Error("Unexpected read past end of Blob"));
      }
    },
  });
  vi.spyOn(body, "stream").mockReturnValue(stream);
  const reader = openBodyReader(body);
  const first = await readChunk(reader);
  expect(first.value).toEqual(new Uint8Array([97]));
  const second = await readChunk(reader);
  expect(first.value?.buffer.byteLength).toBe(0);
  expect(second.value).toEqual(new Uint8Array([98, 99]));
  expect(capacities).toEqual([3, 3]);
  expect((await readChunk(reader)).done).toBe(true);
  expect(capacities).toHaveLength(2);
  reader.releaseLock();
  expect(stream.locked).toBe(false);
});

test("resumes a stalled stream at the exact byte offset without waiting for cancellation", async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const bytes = new TextEncoder().encode("a,計測\nb,123");
  const body = new Blob([bytes]);
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const stream = new ReadableStream({
    type: "bytes",
    start(controller) {
      controller.enqueue(bytes.slice(0, 3));
    },
    cancel,
  });
  vi.spyOn(body, "stream").mockReturnValue(stream);
  const reader = openBodyReader(body);
  try {
    const first = await readChunk(reader);
    expect(first.value).toEqual(bytes.slice(0, 3));
    const second = readChunk(reader);
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await second).value).toEqual(bytes.slice(3));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("body byte 3"));
    expect((await readChunk(reader)).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    reader.releaseLock();
    warn.mockRestore();
    vi.useRealTimers();
  }
  expect(stream.locked).toBe(false);
});

const collectRows = async (body: Blob, endOffset = body.size) => {
  const progress = vi.fn();
  const lines: string[] = [];
  const offsets: number[] = [];
  const decoder = new TextDecoder();
  let columns = 0;
  const copy = await streamByteRows(
    body,
    (width, length) => {
      columns = width;
      return {
        endOffset,
        input: new Uint8Array(length),
        reserveInput(size) {
          const next = new Uint8Array(size);
          next.set(this.input);
          this.input = next;
        },
        newline(start, end) {
          const lf = this.input.subarray(0, end).indexOf(10, start);
          return lf < 0 ? end : lf;
        },
        parse(start, size, position) {
          offsets.push(position);
          lines.push(decoder.decode(this.input.subarray(start, start + size)));
        },
      };
    },
    progress,
  );
  return { ...copy, progress, lines, offsets, columns };
};

test("reads the body once, grows past the input window and keeps byte offsets", async () => {
  const long = "x".repeat(1024 * 1024 + 17);
  const body = new Blob([long, ",1\n\nz,2"]);
  const read = vi.spyOn(body, "stream");
  const result = await collectRows(body);
  expect(read).toHaveBeenCalledTimes(1);
  expect(result.columns).toBe(1);
  expect(result.lines).toEqual([long + ",1", "", "z,2"]);
  expect(result.offsets).toEqual([long.length + 3, long.length + 4, body.size]);
  expect(result.inputBytes).toBe(body.size - 2);
  expect(result.progress).toHaveBeenLastCalledWith(100);
});

test("handles UTF-8, empty rows, split CRLF and a longer final row at every chunk size", async () => {
  const lines = ["a,1\r", "", "🚀,2\r", "終,1234567890123456789"];
  const bytes = new TextEncoder().encode(lines.join("\n"));
  for (let size = 1; size <= bytes.length; size++) {
    const body = new Blob([bytes]);
    const read = vi.spyOn(body, "stream").mockReturnValue(
      new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(controller) {
          for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
          controller.close();
        },
      }),
    );
    const result = await collectRows(body);
    expect(read).toHaveBeenCalledTimes(1);
    expect(result.lines).toEqual(lines);
    expect(result.columns).toBe(1);
    expect(result.offsets).toEqual([5, 6, 14, body.size]);
    expect(result.inputBytes).toBe(body.size - 3);
    expect(result.progress).toHaveBeenLastCalledWith(100);
  }
});

test("does not append a phantom row after LF or index the whole body", async () => {
  expect((await collectRows(new Blob([]))).lines).toEqual([]);
  expect((await collectRows(new Blob(["\n"]))).lines).toEqual([""]);
  const result = await collectRows(new Blob(["\n".repeat(70_000), "x\nyz\n"]));
  expect(result.lines.length).toBe(70_002);
  expect(result.lines.slice(-2)).toEqual(["x", "yz"]);
});

test("reports read failures and unlocks the stream", async () => {
  const body = new Blob(["data"]);
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.error(new Error("read interrupted"));
    },
  });
  vi.spyOn(body, "stream").mockReturnValue(stream);
  await expect(collectRows(body)).rejects.toMatchObject({
    code: "read-failed",
    message: "read interrupted",
  });
  expect(stream.locked).toBe(false);
});

test("rejects a BYOB stream that ends before the declared size", async () => {
  const body = new Blob(["abc"]);
  const stream = new ReadableStream({
    type: "bytes",
    start(controller) {
      controller.enqueue(new Uint8Array([97]));
      controller.close();
    },
  });
  vi.spyOn(body, "stream").mockReturnValue(stream);
  await expect(collectRows(body)).rejects.toMatchObject({
    code: "read-failed",
    message: "CSV body length changed during reading",
  });
  expect(stream.locked).toBe(false);
});

test("stops at a complete row inside a chunk and cancels the unused stream", async () => {
  const prefix = new TextEncoder().encode("日時,1\r\n二,2\r\n");
  const body = new Blob([prefix, "三,3\n四,4\n".repeat(3)]);
  const bytes = new Uint8Array(await body.arrayBuffer());
  for (const size of [2, prefix.length - 1, prefix.length, prefix.length + 2, bytes.length]) {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
      },
      cancel,
    });
    vi.spyOn(body, "stream").mockReturnValue(stream);
    const result = await collectRows(body, prefix.length);
    expect(result.lines).toEqual(["日時,1\r", "二,2\r"]);
    expect(result.offsets.at(-1)).toBe(prefix.length);
    expect(result.inputBytes).toBe(prefix.length - 2);
    expect(result.progress).toHaveBeenLastCalledWith(100);
    expect(stream.locked).toBe(false);
    if (size !== bytes.length) expect(cancel).toHaveBeenCalledOnce();
    else expect(cancel).not.toHaveBeenCalled();
  }
});
