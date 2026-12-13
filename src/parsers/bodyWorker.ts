import { CHUNK_BYTES, WorkerParseFailure } from "./byteRows";
import type { CsvImportOptions } from "./importOptions";
import { BLOCK_COLUMN_STORE_LAYOUT, type TransferredMetricColumnStore } from "./workerProtocol";
import { waitForWorkerTask } from "./workerDeadline";
import type { WorkerPerfSample } from "../../perf/types";

interface Measure {
  readonly startedAtMs: number;
  readonly durationMs: number;
}

export interface BuiltColumnStore {
  readonly csv: NonNullable<WorkerPerfSample["csv"]>;
  readonly store: TransferredMetricColumnStore;
  readonly parseRowsMeasure: Measure;
  readonly buildColumnsMeasure: Measure;
}

export interface BodyRequest {
  type: "body";
  body: Blob;
  cut: number;
  options: CsvImportOptions;
}

interface FirstRow {
  width: number;
  length: number;
}

interface Partition extends FirstRow {
  cut: number;
}

export type BodyRange =
  | { cut: number; onFirstRow: (row: Partition) => void }
  | { totalBytes: number; firstRow: FirstRow };

type BodyResponse =
  | { type: "ready"; row: Partition }
  | { type: "progress"; percent: number }
  | { type: "columns"; result: BuiltColumnStore; timeOrigin: number }
  | { type: "failure"; message: string; code: WorkerParseFailure["code"] };

export const columnBuffers = (store: TransferredMetricColumnStore): ArrayBuffer[] =>
  store.layout === BLOCK_COLUMN_STORE_LAYOUT
    ? store.blocks.flatMap(({ index, data }) => [index.buffer, data.buffer])
    : store.columnSlots
      ? [store.numericBuffer, store.columnSlots]
      : [store.numericBuffer];

type ParseBody = (
  body: Blob,
  options: CsvImportOptions,
  progress: (percent: number) => void,
  range?: BodyRange,
) => Promise<BuiltColumnStore>;

export const runBodyWorker = async (request: BodyRequest, parse: ParseBody) => {
  try {
    const result = await parse(
      request.body,
      request.options,
      (percent) => {
        self.postMessage({ type: "progress", percent } satisfies BodyResponse);
      },
      {
        cut: request.cut,
        onFirstRow: (row) => self.postMessage({ type: "ready", row } satisfies BodyResponse),
      },
    );
    self.postMessage(
      { type: "columns", result, timeOrigin: performance.timeOrigin } satisfies BodyResponse,
      { transfer: columnBuffers(result.store).filter((buffer) => buffer.byteLength) },
    );
  } catch (error) {
    self.postMessage({
      type: "failure",
      message: error instanceof Error ? error.message : "CSV body worker failed",
      code: error instanceof WorkerParseFailure ? error.code : "worker-failed",
    } satisfies BodyResponse);
  } finally {
    self.close();
  }
};

// Schedule from input bytes. Compression thresholds use decoded sizes.
const MiB = 1024 * 1024;
const canSplit = (bodyBytes: number, options: CsvImportOptions) =>
  options.compression !== "zero" && (options.parallelism === "on" || bodyBytes >= 128 * MiB);

export const shouldStartBodyWorker = (
  headerBytes: number,
  bodyBytes: number,
  options: CsvImportOptions,
) => {
  if (!bodyBytes || options.parallelism === "off") return false;
  return (
    options.parallelism === "on" ||
    canSplit(bodyBytes, options) ||
    (headerBytes >= MiB && bodyBytes >= 32 * MiB)
  );
};

// Include the byte before the midpoint so a split already on a line
// boundary stays aligned. If no LF is nearby, keep a single stream.
export const splitOffset = async (body: Blob): Promise<number> => {
  const start = Math.max(0, Math.floor(body.size / 2) - 1);
  const bytes = await body.slice(start, start + 2 * CHUNK_BYTES).arrayBuffer();
  const lf = new Uint8Array(bytes).indexOf(10);
  return lf < 0 ? body.size : start + lf + 1;
};

// The worker handling the file also builds the schema. A single child runs
// the same bundled module, with a Blob view instead of a copy of the file.
export const startBodyWorker = async (body: Blob, options: CsvImportOptions) => {
  if (typeof Worker === "undefined" || navigator.hardwareConcurrency < 2) return;
  let worker: Worker;
  try {
    worker = new Worker(self.location.href, { type: "module", name: "csv-body" });
  } catch (error) {
    console.warn("[esxtop:csv] Cannot start body worker. Processing locally.", error);
    return;
  }

  let signalReady: (row: Partition | WorkerParseFailure) => void;
  const ready = new Promise<Partition | WorkerParseFailure>((resolve) => {
    signalReady = resolve;
  });
  let progress: ((percent: number) => void) | undefined;
  const done = new Promise<BuiltColumnStore | WorkerParseFailure>((resolve) => {
    const fail = (error: WorkerParseFailure) => {
      signalReady(error);
      resolve(error);
    };
    worker.onmessage = ({ data }: MessageEvent<BodyResponse>) => {
      switch (data.type) {
        case "ready":
          signalReady(data.row);
          break;
        case "progress":
          progress?.(data.percent);
          break;
        case "failure":
          fail(new WorkerParseFailure(data.code, data.message));
          break;
        case "columns": {
          const shift = data.timeOrigin - performance.timeOrigin;
          const adjust = (m: Measure) => ({ ...m, startedAtMs: m.startedAtMs + shift });
          resolve({
            ...data.result,
            parseRowsMeasure: adjust(data.result.parseRowsMeasure),
            buildColumnsMeasure: adjust(data.result.buildColumnsMeasure),
          });
        }
      }
    };
    worker.onmessageerror = () =>
      fail(new WorkerParseFailure("worker-failed", "Unable to receive CSV columns"));
    worker.onerror = (event) => {
      event.preventDefault();
      fail(new WorkerParseFailure("worker-failed", event.message || "CSV body worker failed"));
    };
  });

  try {
    const proposed = canSplit(body.size, options)
      ? ((await waitForWorkerTask(splitOffset(body), 1000)) ?? body.size)
      : body.size;
    worker.postMessage({
      type: "body",
      body,
      cut: proposed,
      options,
    } satisfies BodyRequest);
    // Wait only for the first row, so the child starts reading before the
    // parent enters synchronous tree construction. Include the stream retry.
    const firstRow = await waitForWorkerTask(ready, 5000);
    if (!firstRow) throw new Error("CSV body worker did not start");
    if (firstRow instanceof WorkerParseFailure) throw firstRow;
    const { cut } = firstRow;
    return {
      async finish(onProgress: (percent: number) => void, parse: ParseBody) {
        let left = 0,
          right = 0;
        const update = () => onProgress((left * cut + right * (body.size - cut)) / body.size);
        progress = (percent) => {
          left = percent;
          update();
        };
        const head = done.then((result) => {
          if (result instanceof WorkerParseFailure) throw result;
          left = 100;
          update();
          return result;
        });
        if (cut === body.size) return [await head] as const;
        const tail = parse(
          body.slice(cut),
          options,
          (percent) => {
            right = percent;
            update();
          },
          { totalBytes: body.size, firstRow },
        );
        return Promise.all([head, tail]);
      },
      terminate() {
        worker.terminate();
      },
    };
  } catch (error) {
    worker.terminate();
    if (error instanceof WorkerParseFailure && error.code !== "worker-failed") throw error;
    console.warn("[esxtop:csv] Body worker unavailable. Processing locally.", error);
    return;
  }
};
