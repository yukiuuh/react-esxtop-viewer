import { afterEach, expect, test, vi } from "vite-plus/test";
import {
  shouldStartBodyWorker,
  splitOffset,
  startBodyWorker,
  type BodyRequest,
} from "./bodyWorker";
import { csvImportOptions } from "./importOptions";
import { CHUNK_BYTES } from "./byteRows";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("starts a worker only for a large split or enough header work to overlap", () => {
  const MiB = 1024 * 1024;
  expect(shouldStartBodyWorker(1, 128 * MiB, csvImportOptions({}))).toBe(true);
  expect(shouldStartBodyWorker(1, 128 * MiB, csvImportOptions({ compression: "zero" }))).toBe(
    false,
  );
  expect(shouldStartBodyWorker(1, 32 * MiB, csvImportOptions({ compression: "off" }))).toBe(false);
  expect(shouldStartBodyWorker(MiB, 32 * MiB, csvImportOptions({ compression: "zero" }))).toBe(
    true,
  );
  expect(shouldStartBodyWorker(MiB, 32 * MiB - 1, csvImportOptions({}))).toBe(false);
});

test("parallel overrides respect an empty body and bypass the size threshold", () => {
  const on = csvImportOptions({ parallelism: "on" });
  const off = csvImportOptions({ parallelism: "off" });
  expect(shouldStartBodyWorker(1, 0, on)).toBe(false);
  expect(shouldStartBodyWorker(1, 32, on)).toBe(true);
  expect(shouldStartBodyWorker(1024 * 1024, 512 * 1024 * 1024, off)).toBe(false);
});

test("keeps aligned splits and advances past a complete line for a ragged split", async () => {
  const half = new Blob(["時刻,1\r\n"]);
  expect(await splitOffset(new Blob([half, half]))).toBe(half.size);
  const row = new Blob(["1,2\n", "時刻,123\r\n"]);
  expect(await splitOffset(new Blob([row, "x"]))).toBe(row.size);
  const long = new Blob(["x".repeat(6 * CHUNK_BYTES), "\nend"]);
  expect(await splitOffset(long)).toBe(long.size);
});

test("a blocked nested worker leaves the body available to the parser", async () => {
  vi.stubGlobal("navigator", { hardwareConcurrency: 4 });
  vi.stubGlobal("self", { location: { href: "worker.js" } });
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        throw new Error("blocked");
      }
    },
  );
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const body = new Blob(["t,42\n"]);
  await expect(startBodyWorker(body, csvImportOptions({}))).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
  expect(await body.text()).toBe("t,42\n");
});

test("a worker that never starts is terminated and falls back to local processing", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("navigator", { hardwareConcurrency: 4 });
  vi.stubGlobal("self", { location: { href: "worker.js" } });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const terminate = vi.fn();
  vi.stubGlobal(
    "Worker",
    class {
      postMessage = vi.fn();
      terminate = terminate;
    },
  );
  const ready = startBodyWorker(new Blob(["t,42\n"]), csvImportOptions({}));
  await vi.advanceTimersByTimeAsync(5000);
  await expect(ready).resolves.toBeUndefined();
  expect(terminate).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test.each([true, false])("propagates a read error without retrying (ready=%s)", async (ready) => {
  vi.stubGlobal("navigator", { hardwareConcurrency: 4 });
  vi.stubGlobal("self", { location: { href: "worker.js" } });
  vi.stubGlobal(
    "Worker",
    class {
      onmessage?: (event: MessageEvent) => void;
      postMessage(request: BodyRequest) {
        if (ready)
          this.onmessage?.(
            new MessageEvent("message", {
              data: { type: "ready", row: { width: 1, length: 4, cut: request.body.size } },
            }),
          );
        this.onmessage?.(
          new MessageEvent("message", {
            data: { type: "failure", code: "read-failed", message: "read interrupted" },
          }),
        );
      }
      terminate = vi.fn();
    },
  );
  const start = startBodyWorker(new Blob(["t,42\n"]), csvImportOptions({}));
  if (!ready) {
    await expect(start).rejects.toMatchObject({ code: "read-failed", message: "read interrupted" });
    return;
  }
  const worker = await start;
  if (!worker) throw new Error("Expected a worker");
  const parse = vi.fn();
  await expect(worker.finish(vi.fn(), parse)).rejects.toMatchObject({
    code: "read-failed",
    message: "read interrupted",
  });
  expect(parse).not.toHaveBeenCalled();
  worker.terminate();
});
