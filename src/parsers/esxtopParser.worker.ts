import {
  type BodyRequest,
  type BodyRange,
  type BuiltColumnStore,
  columnBuffers,
  shouldStartBodyWorker,
  startBodyWorker,
  runBodyWorker,
} from "./bodyWorker";
import { readChunk, CHUNK_BYTES, streamByteRows, WorkerParseFailure } from "./byteRows";
import { sampleBlockMode, MAX_BLOCK_ROWS } from "./columnCodec";
import { selectCompression, ZERO_MIN_BYTES, type CompressionMode } from "./compression";
import type { CsvImportOptions } from "./importOptions";
import { createStreamColumns } from "./streamColumns";
import { initializeWasmParser } from "./wasmBlock";
import { parseCsvHeaderLine } from "./csvFormat";
import { buildEsxtopTreeIndex, materializeEsxtopTree } from "./esxtopTree";
import type { WorkerPerfSample } from "../../perf/types";
import { parseByteRow } from "./byteNumbers";
import {
  assertNever,
  METRIC_SCHEMA_LAYOUT,
  METRIC_SCHEMA_TRANSFER_LAYOUT,
  type HeaderSha256,
  type KnownMetricSchema,
  type ParsedMetricSchemaTransfer,
  type ParseWorkerCommand,
  type ParseWorkerRequest,
  type ParseWorkerResponse,
} from "./workerProtocol";

type WorkerMeasureData = Omit<WorkerPerfSample, "sessionId">;
type ProgressResponse = Extract<ParseWorkerResponse, { readonly type: "progress" }>;

interface CsvDataDimensions {
  readonly rowCount: number;
  readonly columnCount: number;
}

interface ResolvedCsvHeader {
  readonly fields: string[] | null;
  readonly headerSha256: HeaderSha256;
  readonly knownSchema: KnownMetricSchema | undefined;
}

interface CompletedWorkerMeasure {
  readonly startedAtMs: number;
  readonly durationMs: number;
}

// The small test target forces full and partial flushes with a tiny fixture.
// Larger coding blocks amortize the per-column index and dictionary.
const BLOCK_TARGET_BYTES = import.meta.env.MODE === "test" ? 64 : ZERO_MIN_BYTES;
const CODEC_BLOCK_TARGET_BYTES = import.meta.env.MODE === "test" ? 256 : 32 * 1024 * 1024;

let activeParseRequest: ParseWorkerRequest | null = null;

const concatenateHeaderChunks = (
  chunks: readonly Uint8Array<ArrayBuffer>[],
  byteLength: number,
): Uint8Array<ArrayBuffer> => {
  try {
    const bytes = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } catch (error) {
    throw new WorkerParseFailure(
      "worker-failed",
      error instanceof Error ? error.message : "Failed to allocate the CSV header buffer",
    );
  }
};

const sha256Hex = async (bytes: Uint8Array<ArrayBuffer>): Promise<HeaderSha256> => {
  let digest: ArrayBuffer;
  try {
    digest = await crypto.subtle.digest("SHA-256", bytes);
  } catch (error) {
    throw new WorkerParseFailure(
      "worker-failed",
      error instanceof Error ? error.message : "Failed to fingerprint the CSV header",
    );
  }

  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join(
    "",
  );
};

const readRawCsvHeader = async (
  file: File,
  onRead?: (bytesRead: number) => void,
): Promise<Uint8Array<ArrayBuffer>> => {
  const reader = file.stream().getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let headerByteLength = 0;
  let done = false;
  let loaded = 0;

  while (!done) {
    const readResult = await readChunk(reader);
    if (readResult.done) {
      done = true;
      continue;
    }

    const value = readResult.value;
    if (value === undefined) {
      throw new WorkerParseFailure("read-failed", "CSV stream returned no data");
    }
    loaded += value.length;
    onRead?.(loaded);

    const newlineIndex = value.indexOf(10);

    if (newlineIndex !== -1) {
      const finalChunk = value.subarray(0, newlineIndex);
      chunks.push(finalChunk);
      headerByteLength += finalChunk.byteLength;
      void reader.cancel();
      break;
    }

    chunks.push(value);
    headerByteLength += value.byteLength;
  }

  if (headerByteLength === 0) {
    if (file.size > 0) throw new WorkerParseFailure("invalid-header", "Blank first line");
    throw new WorkerParseFailure("empty-file", "Empty CSV file");
  }

  if (chunks.length === 1 && chunks[0]) return chunks[0];
  return concatenateHeaderChunks(chunks, headerByteLength);
};

const findKnownSchema = (
  schemas: readonly KnownMetricSchema[],
  headerSha256: HeaderSha256,
): KnownMetricSchema | undefined =>
  schemas.find(
    (schema) =>
      schema.layout === METRIC_SCHEMA_LAYOUT &&
      schema.headerSha256 === headerSha256 &&
      Number.isSafeInteger(schema.fieldCount) &&
      schema.fieldCount > 0,
  );

const resolveCsvHeader = async (
  bytes: Uint8Array<ArrayBuffer>,
  knownSchemas: readonly KnownMetricSchema[],
): Promise<ResolvedCsvHeader> => {
  const decode = () => {
    const line = new TextDecoder().decode(bytes);
    return line ? parseCsvHeaderLine(line) : [];
  };
  const digest = sha256Hex(bytes);
  if (knownSchemas.length) {
    // A cache hit skips both UTF-8 decoding and tree construction.
    const headerSha256 = await digest;
    const knownSchema = findKnownSchema(knownSchemas, headerSha256);
    return { fields: knownSchema ? null : decode(), headerSha256, knownSchema };
  }

  // On the first import we can decode while Web Crypto hashes the raw bytes.
  const [headerSha256, fields] = await Promise.all([digest, Promise.resolve().then(decode)]);
  return { fields, headerSha256, knownSchema: undefined };
};

const validateNumericDimensions = ({ columnCount, rowCount }: CsvDataDimensions): void => {
  const numericColumnCount = Math.max(0, columnCount - 1);
  if (
    numericColumnCount > 0 &&
    rowCount > Math.floor(Number.MAX_SAFE_INTEGER / numericColumnCount)
  ) {
    throw new WorkerParseFailure("worker-failed", "CSV numeric value count exceeds the safe limit");
  }

  const numericValueCount = rowCount * numericColumnCount;
  if (numericValueCount > Math.floor(Number.MAX_SAFE_INTEGER / Float64Array.BYTES_PER_ELEMENT)) {
    throw new WorkerParseFailure("worker-failed", "CSV numeric buffer size exceeds the safe limit");
  }
};

// Same column layout as the Rust parser, including the final partial block.
const createByteBlock = (bytes: number, width: number, stride: number) => ({
  stride,
  input: new Uint8Array(bytes),
  values: new Float64Array(stride * width),
  active: new Uint8Array(width),
  takeValues() {
    const values = this.values;
    this.values = new Float64Array(values.length);
    return values;
  },
  reserveInput(length: number) {
    const next = new Uint8Array(Math.max(length, this.input.length * 2));
    next.set(this.input);
    this.input = next;
  },
  newline(start: number, end: number) {
    const lf = this.input.subarray(0, end).indexOf(10, start);
    return lf === -1 ? end : lf;
  },
  expandColumns(rows: number) {
    const values = new Float64Array(rows * width);
    for (let c = 0; c < width; c++) {
      values.set(this.values.subarray(c * this.stride, (c + 1) * this.stride), c * rows);
    }
    this.values = values;
    this.stride = rows;
  },
});

export const buildColumnStore = async (
  body: Blob,
  options: CsvImportOptions,
  onProgress: (percent: number) => void,
  range?: BodyRange,
): Promise<BuiltColumnStore> => {
  const start = performance.now();
  const { compression: requested, blockSizeMiB } = options;
  const timestamps: string[] = [];
  let columns = createStreamColumns(0, requested);
  const selected = __ESXTOP_CSV_PARSER__ === "wasm" ? options.parser : __ESXTOP_CSV_PARSER__;
  let parser: "js" | "bytes" | "wasm" = selected;
  let outputMs = 0;
  let numericMs = 0;
  let wasmBytes = 0;
  let wasmPackedBlocks = 0;
  let scratchBytes = 0;
  let startedAtMs = start;

  const begin = (rowWidth: number, length: number) => {
    startedAtMs = performance.now();
    // Both parts inherit the first data row's width, even when the first
    // row after the split is short. Use one whole-file compression estimate.
    const tail = range && "firstRow" in range ? range : undefined;
    const first = tail?.firstRow ?? { width: rowWidth, length };
    const width = first.width;
    const total = tail?.totalBytes ?? body.size;
    const estimate = total / (first.length + 1);
    const mode = selectCompression(requested, estimate * width * 8);
    let endOffset = body.size;
    if (range && "cut" in range) {
      // Zero packing needs one slot map spanning the entire capture.
      if (
        mode !== "zero" &&
        (mode !== "off" || requested === "off" || options.parallelism === "on") &&
        width > 0 &&
        range.cut > length + 1
      )
        endOffset = range.cut;
      range.onFirstRow({ ...first, cut: endOffset });
    }
    columns = createStreamColumns(
      width,
      requested,
      total !== endOffset && mode !== "zero" ? mode : undefined,
    );
    const rowsFor = (bytes: number) => {
      const rows = Math.min(
        MAX_BLOCK_ROWS,
        Math.max(1, Math.floor(bytes / 8 / Math.max(width, 1))),
      );
      // Shift long strides that are multiples of 1 KiB by one cache line
      // to spread a row's writes across more cache sets.
      return rows >= 256 && rows % 128 === 0 ? rows - 8 : rows;
    };
    const advanced = mode !== "zero" && mode !== "off";
    const adaptive = blockSizeMiB === "auto" && requested === "auto" && advanced;
    const fullStride = rowsFor(
      blockSizeMiB === "auto" ? CODEC_BLOCK_TARGET_BYTES : blockSizeMiB * 1024 * 1024,
    );
    // A size is a per-worker target. Avoid allocating a full block for a
    // short capture, even with compression forced on. An underestimate
    // only affects the first allocation, never how many rows we read.
    const fixed = blockSizeMiB !== "auto" || (advanced && !adaptive);
    const expectedRows = Math.max(1, Math.ceil(endOffset / (first.length + 1)));
    const initialRows = rowsFor(BLOCK_TARGET_BYTES);
    const denseRows = Math.min(initialRows, Math.max(8, rowsFor(BLOCK_TARGET_BYTES / 2)));
    const stride = Math.min(
      expectedRows,
      fixed ? fullStride : adaptive || requested === "off" ? denseRows : initialRows,
    );
    // Keep space for the next read and a partial row. Longer rows grow on demand.
    const bytes = Math.min(body.size, CHUNK_BYTES + Math.ceil(length * 1.4));
    const wasm = selected === "wasm" ? initializeWasmParser(bytes, width, stride) : null;
    if (selected === "wasm" && !wasm) parser = "bytes";
    console.info(`[esxtop:csv] Reading metric columns with parser=${parser}`);
    const scratch = wasm ?? createByteBlock(bytes, width, stride);
    let count = 0;
    const append = (timestamp: string, position: number) => {
      timestamps.push(timestamp);
      count++;
      if (count !== scratch.stride && position !== endOffset) return;
      validateNumericDimensions({ rowCount: timestamps.length, columnCount: width + 1 });
      const before = import.meta.env.VITE_ESXTOP_PERF === "1" ? performance.now() : 0;
      if (
        position < endOffset &&
        count < fullStride &&
        (fixed ||
          (adaptive &&
            timestamps.length === stride &&
            sampleBlockMode(scratch.values, count, scratch.active, mode, stride) !== "off"))
      ) {
        // A long first row can underestimate the range. Grow towards the
        // target using observed rows instead of jumping straight to it.
        const nextRows = fixed
          ? Math.min(fullStride, Math.max(2 * count, Math.ceil((endOffset / position) * count)))
          : fullStride;
        scratch.expandColumns(nextRows);
      } else {
        columns.push(scratch, count, position, endOffset);
        count = 0;
      }
      if (import.meta.env.VITE_ESXTOP_PERF === "1") outputMs += performance.now() - before;
      wasmPackedBlocks = wasm?.packedBlocks ?? 0;
      const indexBytes = wasmPackedBlocks ? width * Uint32Array.BYTES_PER_ELEMENT : 0;
      scratchBytes =
        scratch.input.byteLength +
        scratch.values.byteLength +
        scratch.active.byteLength +
        indexBytes;
      wasmBytes = wasm?.values.buffer.byteLength ?? 0;
    };
    return {
      endOffset,
      get input() {
        return scratch.input;
      },
      reserveInput(size: number) {
        scratch.reserveInput(size);
      },
      newline: scratch.newline.bind(scratch),
      parse(offset: number, size: number, position: number) {
        const before = import.meta.env.VITE_ESXTOP_PERF === "1" ? performance.now() : 0;
        const stamp = wasm
          ? wasm.parseRow(size, count, offset)
          : parseByteRow(
              scratch.input.subarray(offset, offset + size),
              scratch.values,
              count,
              scratch.active,
              scratch.stride,
            );
        if (import.meta.env.VITE_ESXTOP_PERF === "1") numericMs += performance.now() - before;
        append(stamp, position);
      },
    };
  };

  const input = await streamByteRows(body, begin, onProgress);
  if (!body.size) onProgress(100);
  const { store, ...stats } = columns.finish(timestamps);
  return {
    store,
    csv: {
      parser,
      ...stats,
      ...input,
      numericMs,
      outputMs,
      wasmBytes,
      wasmPackedBlocks,
      scratchBytes,
    },
    parseRowsMeasure: { startedAtMs: start, durationMs: startedAtMs - start },
    buildColumnsMeasure: { startedAtMs, durationMs: performance.now() - startedAtMs },
  };
};

const joinRanges = (
  first: BuiltColumnStore,
  second: BuiltColumnStore,
  requested: CompressionMode,
): BuiltColumnStore => {
  const a = first.csv;
  const b = second.csv;
  if (!a.compression || a.compression !== b.compression)
    throw new WorkerParseFailure("worker-failed", "Inconsistent CSV compression");
  const width = first.store.columnCount - 1;
  validateNumericDimensions({
    columnCount: width + 1,
    rowCount: first.store.rowCount + second.store.rowCount,
  });
  const columns = createStreamColumns(width, requested);
  const started = performance.now();
  columns.join(first.store, second.store, a.compression);
  const { store, ...stats } = columns.finish(
    first.store.timestamps.concat(second.store.timestamps),
  );
  const end = performance.now();
  return {
    store,
    csv: {
      parser: a.parser === b.parser ? a.parser : "bytes",
      ...stats,
      readMs: (a.readMs ?? 0) + (b.readMs ?? 0),
      newlineMs: (a.newlineMs ?? 0) + (b.newlineMs ?? 0),
      inputMs: a.inputMs + b.inputMs,
      inputBytes: a.inputBytes + b.inputBytes,
      numericMs: (a.numericMs ?? 0) + (b.numericMs ?? 0),
      outputMs: (a.outputMs ?? 0) + (b.outputMs ?? 0) + end - started,
      outputWriteBytes:
        (a.outputWriteBytes ?? 0) + (b.outputWriteBytes ?? 0) + stats.outputWriteBytes,
      wasmBytes: a.wasmBytes + b.wasmBytes,
      wasmPackedBlocks: (a.wasmPackedBlocks ?? 0) + (b.wasmPackedBlocks ?? 0),
      scratchBytes: a.scratchBytes + b.scratchBytes,
      parallelism: 2,
    },
    parseRowsMeasure: first.parseRowsMeasure,
    buildColumnsMeasure: {
      startedAtMs: first.buildColumnsMeasure.startedAtMs,
      durationMs: end - first.buildColumnsMeasure.startedAtMs,
    },
  };
};

const parseFile = async (request: ParseWorkerRequest): Promise<void> => {
  const { file, requestId, sessionId } = request;
  const postResponse = (response: ParseWorkerResponse): void => {
    self.postMessage(response);
  };
  const emitProgress = (event: ProgressResponse): void => {
    postResponse(event);
  };
  const emitCompletedMeasure = (
    phase: WorkerMeasureData["phase"],
    measure: CompletedWorkerMeasure,
    details: Omit<WorkerMeasureData, "durationMs" | "phase" | "startedAtMs"> = {},
  ): void => {
    const sample: WorkerPerfSample = {
      ...details,
      phase,
      ...measure,
      sessionId,
    };
    postResponse({ type: "measure", requestId, sessionId, sample });
  };
  const emitMeasure = (
    phase: WorkerMeasureData["phase"],
    startedAtMs: number,
    details: Omit<WorkerMeasureData, "durationMs" | "phase" | "startedAtMs"> = {},
  ): void => {
    emitCompletedMeasure(
      phase,
      {
        durationMs: performance.now() - startedAtMs,
        startedAtMs,
      },
      details,
    );
  };

  let background: Awaited<ReturnType<typeof startBodyWorker>>;
  try {
    emitProgress({
      type: "progress",
      requestId,
      sessionId,
      event: {
        fileName: file.name,
        stage: "read-header",
        message: `Loading header from ${file.name}`,
        bytesRead: 0,
        totalBytes: file.size,
      },
    });
    const headerStartedAtMs = performance.now();
    const header = await readRawCsvHeader(file, (bytesRead) => {
      emitProgress({
        type: "progress",
        requestId,
        sessionId,
        event: {
          fileName: file.name,
          stage: "read-header",
          message: `Loading header from ${file.name}`,
          bytesRead,
          totalBytes: file.size,
        },
      });
    });
    const dataOffset = Math.min(header.byteLength + 1, file.size);
    const { options } = request;
    if (shouldStartBodyWorker(header.byteLength, file.size - dataOffset, options)) {
      background = await startBodyWorker(file.slice(dataOffset), options);
    }
    const { fields, headerSha256, knownSchema } = await resolveCsvHeader(
      header,
      request.knownSchemas,
    );
    emitMeasure("worker.readHeader", headerStartedAtMs, {
      fileName: file.name,
      fileSizeBytes: file.size,
      fieldCount: knownSchema?.fieldCount ?? fields?.length ?? 0,
    });

    let schema: ParsedMetricSchemaTransfer;
    let fieldCount: number;
    if (knownSchema === undefined) {
      if (fields === null) {
        throw new WorkerParseFailure("worker-failed", "Parser header fields are unavailable");
      }
      if (fields.length === 0) {
        throw new WorkerParseFailure("invalid-header", "Expected column names in the CSV header.");
      }
      emitProgress({
        type: "progress",
        requestId,
        sessionId,
        event: {
          fileName: file.name,
          stage: "build-tree",
          message: `Computing field tree from ${file.name}`,
          percent: 0,
        },
      });
      const treeStartedAtMs = performance.now();
      const index = buildEsxtopTreeIndex(fields, (percent) => {
        emitProgress({
          type: "progress",
          requestId,
          sessionId,
          event: {
            fileName: file.name,
            stage: "build-tree",
            message: `Computing field tree from ${file.name}`,
            percent,
          },
        });
      });
      fieldCount = fields.length;
      emitMeasure("worker.buildTree", treeStartedAtMs, {
        fileName: file.name,
        fileSizeBytes: file.size,
        fieldCount,
      });
      const schemaTransferStartedAtMs = performance.now();
      schema =
        import.meta.env.MODE === "test"
          ? {
              type: "full",
              layout: METRIC_SCHEMA_LAYOUT,
              headerSha256,
              fields,
              fieldTree: materializeEsxtopTree(index, fieldCount),
            }
          : {
              type: "flat",
              layout: METRIC_SCHEMA_LAYOUT,
              transferLayout: METRIC_SCHEMA_TRANSFER_LAYOUT,
              headerSha256,
              fieldCount,
              fieldParts: index.fieldParts.buffer,
              stringBytes: new TextEncoder().encode(JSON.stringify(index.ids)).buffer,
              nodeIdStringIndexes: index.nodeIdStringIndexes.buffer,
              nodeFieldIndexes: index.nodeFieldIndexes.buffer,
              nodeParentIndexes: index.nodeParentIndexes.buffer,
            };
      if (schema.type === "flat") {
        emitMeasure("worker.prepareSchemaTransfer", schemaTransferStartedAtMs, {
          fileName: file.name,
          fileSizeBytes: file.size,
          fieldCount,
        });
      }
    } else {
      fieldCount = knownSchema.fieldCount;
      schema = {
        type: "reference",
        layout: METRIC_SCHEMA_LAYOUT,
        headerSha256: knownSchema.headerSha256,
        fieldCount,
      };
    }

    emitProgress({
      type: "progress",
      requestId,
      sessionId,
      event: {
        fileName: file.name,
        stage: "trim-header",
        message: `Preparing data parse from ${file.name}`,
      },
    });
    emitProgress({
      type: "progress",
      requestId,
      sessionId,
      event: {
        fileName: file.name,
        stage: "parse-data",
        message: `Parsing data from ${file.name}`,
        percent: 0,
      },
    });

    const onProgress = (percent: number) => {
      emitProgress({
        type: "progress",
        requestId,
        sessionId,
        event: {
          fileName: file.name,
          stage: "parse-data",
          message: `Building metric columns from ${file.name}`,
          percent,
        },
      });
    };
    const [first, second] = background
      ? await background.finish(onProgress, buildColumnStore)
      : [await buildColumnStore(file.slice(dataOffset), options, onProgress)];
    const { buildColumnsMeasure, parseRowsMeasure, store, csv } = second
      ? joinRanges(first, second, options.compression)
      : first;
    emitCompletedMeasure("worker.parseRows", parseRowsMeasure, {
      fileName: file.name,
      fileSizeBytes: file.size,
      rowCount: store.rowCount,
      fieldCount,
    });
    emitCompletedMeasure("worker.buildColumns", buildColumnsMeasure, {
      ...(import.meta.env.VITE_ESXTOP_PERF === "1" ? { csv } : {}),
      fileName: file.name,
      fileSizeBytes: file.size,
      rowCount: store.rowCount,
      fieldCount,
    });

    const transferStartedAtMs = performance.now();
    const numericBuffers = columnBuffers(store);
    const transferredNumericBytes = numericBuffers.reduce(
      (sum, buffer) => sum + buffer.byteLength,
      0,
    );
    emitMeasure("worker.prepareTransfer", transferStartedAtMs, {
      fileName: file.name,
      fileSizeBytes: file.size,
      rowCount: store.rowCount,
      fieldCount,
      transferBytes: transferredNumericBytes,
    });

    const workerPostStartedAtEpochMs = performance.timeOrigin + performance.now();
    const response: ParseWorkerResponse = {
      type: "done",
      requestId,
      sessionId,
      result: {
        schema,
        store,
        transferredNumericBytes,
        workerPostStartedAtEpochMs,
      },
    };
    const transfer = [
      ...numericBuffers.filter((buffer) => buffer.byteLength > 0),
      ...(schema.type === "flat"
        ? [
            schema.stringBytes,
            schema.fieldParts,
            schema.nodeIdStringIndexes,
            schema.nodeFieldIndexes,
            schema.nodeParentIndexes,
          ]
        : []),
    ];
    console.info(`[esxtop:csv] Parsed ${store.rowCount} rows with parser=${csv.parser}`);
    self.postMessage(response, { transfer });
  } catch (error) {
    const code = error instanceof WorkerParseFailure ? error.code : "worker-failed";
    const message = error instanceof Error ? error.message : "Parser worker failed";
    try {
      postResponse({
        type: "error",
        requestId,
        sessionId,
        error: {
          code,
          message,
          fileName: file.name,
          ...(error instanceof Error && error.stack ? { workerStack: error.stack } : {}),
        },
      });
    } catch {
      // The Worker is closed below even if its terminal error cannot be posted.
    }
  } finally {
    background?.terminate();
    self.close();
  }
};

self.onmessage = (event: MessageEvent<ParseWorkerCommand | BodyRequest>): void => {
  const commandType = event.data.type;
  switch (commandType) {
    case "body":
      void runBodyWorker(event.data, buildColumnStore);
      return;
    case "parse": {
      if (activeParseRequest !== null) {
        self.postMessage({
          type: "error",
          requestId: event.data.requestId,
          sessionId: event.data.sessionId,
          error: {
            code: "worker-failed",
            message: "Parser worker received an overlapping parse request",
            fileName: event.data.file.name,
          },
        } satisfies ParseWorkerResponse);
        return;
      }
      activeParseRequest = event.data;
      void parseFile(event.data).finally(() => {
        activeParseRequest = null;
      });
      return;
    }
    default:
      assertNever(commandType);
  }
};
