import { parseCsvHeaderLine } from "./csvFormat";
import { computeEsxtopFieldTree } from "./esxtopTree";
import type { TreeNode } from "../TreeNode";
import type { WorkerPerfSample } from "../../perf/types";
import { parseNumericMetricValue } from "./metricValue";
import {
  assertNever,
  METRIC_COLUMN_STORE_LAYOUT,
  METRIC_SCHEMA_LAYOUT,
  METRIC_SCHEMA_TRANSFER_LAYOUT,
  type HeaderSha256,
  type KnownMetricSchema,
  type ParsedMetricSchemaTransfer,
  type ParseWorkerCommand,
  type ParseWorkerRequest,
  type ParseWorkerResponse,
  type TransferredMetricColumnStore,
  type WorkerErrorCode,
} from "./workerProtocol";

type WorkerMeasureData = Omit<WorkerPerfSample, "sessionId">;
type ProgressResponse = Extract<ParseWorkerResponse, { readonly type: "progress" }>;

interface CsvDataDimensions {
  readonly rowCount: number;
  readonly columnCount: number;
}

interface RawCsvHeader {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly sha256: HeaderSha256;
}

interface ResolvedCsvHeader {
  readonly fields: string[] | null;
  readonly headerSha256: HeaderSha256;
  readonly knownSchema: KnownMetricSchema | undefined;
}

interface BuiltColumnStore {
  readonly store: TransferredMetricColumnStore;
  readonly numericBuffer: ArrayBuffer;
  readonly parseRowsMeasure: CompletedWorkerMeasure;
  readonly buildColumnsMeasure: CompletedWorkerMeasure;
}

interface CompletedWorkerMeasure {
  readonly startedAtMs: number;
  readonly durationMs: number;
}

// The small test target forces full and partial flushes with a tiny fixture.
// Vite replaces MODE at build time, so production Workers use one ~8 MiB block.
const ROW_MAJOR_BLOCK_TARGET_BYTES = import.meta.env.MODE === "test" ? 64 : 8 * 1024 * 1024;

let activeParseRequest: ParseWorkerRequest | null = null;

class WorkerParseFailure extends Error {
  readonly code: WorkerErrorCode;

  constructor(code: WorkerErrorCode, message: string) {
    super(message);
    this.name = "WorkerParseFailure";
    this.code = code;
  }
}

const readChunk = async (
  reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>,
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
): Promise<RawCsvHeader> => {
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
      const finalChunk = value.slice(0, newlineIndex);
      chunks.push(finalChunk);
      headerByteLength += finalChunk.byteLength;
      void reader.cancel();
      break;
    }

    chunks.push(value);
    headerByteLength += value.byteLength;
  }

  if (headerByteLength === 0) {
    throw new WorkerParseFailure("empty-file", "Empty CSV file");
  }

  const bytes = concatenateHeaderChunks(chunks, headerByteLength);
  chunks.length = 0;
  return { bytes, sha256: await sha256Hex(bytes) };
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
      schema.fieldCount >= 0,
  );

const resolveCsvHeader = async (
  file: File,
  knownSchemas: readonly KnownMetricSchema[],
  onRead?: (bytesRead: number) => void,
): Promise<ResolvedCsvHeader> => {
  const { bytes, sha256: headerSha256 } = await readRawCsvHeader(file, onRead);
  const knownSchema = findKnownSchema(knownSchemas, headerSha256);
  if (knownSchema !== undefined) {
    return { fields: null, headerSha256, knownSchema };
  }

  const fields = parseCsvHeaderLine(new TextDecoder().decode(bytes));
  return { fields, headerSha256, knownSchema: undefined };
};

const countCsvCells = (line: string): number => {
  let cellCount = 1;
  for (let index = 0; index < line.length; index += 1) {
    if (line.charCodeAt(index) !== 44) continue;
    cellCount += 1;
  }
  return cellCount;
};

type FlatMetricSchemaTransfer = Extract<ParsedMetricSchemaTransfer, { readonly type: "flat" }>;

const flattenMetricSchema = (
  fields: readonly string[],
  fieldTree: TreeNode,
  headerSha256: HeaderSha256,
): FlatMetricSchemaTransfer => {
  // Field names and paths are already ordered, and paths are effectively unique. Avoid hashing
  // every long field/path through one Map; only short node ids benefit enough from interning to
  // justify the lookup cost.
  const strings = [...fields];
  const fieldStringIndexes = fields.map((_field, index) => index);
  const nodeIdStringIndexesByValue = new Map<string, number>();
  const internNodeId = (value: string): number => {
    const existing = nodeIdStringIndexesByValue.get(value);
    if (existing !== undefined) return existing;
    const index = strings.length;
    strings.push(value);
    nodeIdStringIndexesByValue.set(value, index);
    return index;
  };

  const nodes: TreeNode[] = [];
  const parentIndexes: number[] = [];
  const pending: Array<{ readonly node: TreeNode; readonly parent: number }> = [
    { node: fieldTree, parent: -1 },
  ];
  while (pending.length > 0) {
    const entry = pending.pop();
    if (entry === undefined) break;
    const nodeIndex = nodes.length;
    nodes.push(entry.node);
    parentIndexes.push(entry.parent);
    for (let childIndex = entry.node.children.length - 1; childIndex >= 0; childIndex -= 1) {
      const child = entry.node.children[childIndex];
      if (child !== undefined) pending.push({ node: child, parent: nodeIndex });
    }
  }

  const nodeIdStringIndexes = new Uint32Array(nodes.length);
  const nodePathStringIndexes = new Uint32Array(nodes.length);
  const nodeFieldIndexes = new Int32Array(nodes.length);
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (node === undefined) {
      throw new WorkerParseFailure("worker-failed", "Metric schema tree contains a missing node");
    }
    nodeIdStringIndexes[index] = internNodeId(node.id);
    nodePathStringIndexes[index] = strings.length;
    strings.push(node.path);
    nodeFieldIndexes[index] = node.field_index;
  }

  let serializedStrings: string;
  try {
    serializedStrings = JSON.stringify(strings);
  } catch (error) {
    throw new WorkerParseFailure(
      "worker-failed",
      error instanceof Error ? error.message : "Metric schema string table could not be serialized",
    );
  }
  const finalStringBytes = new TextEncoder().encode(serializedStrings);

  const toBuffer = (value: Uint8Array | Uint32Array | Int32Array): ArrayBuffer => {
    if (!(value.buffer instanceof ArrayBuffer)) {
      throw new WorkerParseFailure("worker-failed", "Metric schema buffer is not transferable");
    }
    return value.buffer;
  };
  return {
    type: "flat",
    layout: METRIC_SCHEMA_LAYOUT,
    transferLayout: METRIC_SCHEMA_TRANSFER_LAYOUT,
    headerSha256,
    fieldCount: fields.length,
    stringBytes: toBuffer(finalStringBytes),
    fieldStringIndexes: toBuffer(new Uint32Array(fieldStringIndexes)),
    nodeIdStringIndexes: toBuffer(nodeIdStringIndexes),
    nodePathStringIndexes: toBuffer(nodePathStringIndexes),
    nodeFieldIndexes: toBuffer(nodeFieldIndexes),
    nodeParentIndexes: toBuffer(new Int32Array(parentIndexes)),
  };
};

const visitCsvDataLines = async (
  file: File,
  onLine: (line: string, isFirstDataLine: boolean) => void,
  onProgress?: (percent: number) => void,
): Promise<void> => {
  const reader = file.stream().getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let firstLineSkipped = false;
  let dataLineCount = 0;
  let loaded = 0;
  const total = file.size;

  let done = false;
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
    if (total > 0) onProgress?.((loaded / total) * 100);
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!firstLineSkipped) {
        firstLineSkipped = true;
        continue;
      }
      onLine(line, dataLineCount === 0);
      dataLineCount += 1;
    }
  }

  if (buffer.length > 0 && firstLineSkipped) {
    onLine(buffer, dataLineCount === 0);
  }
};

const scanCsvDataDimensions = async (
  file: File,
  onProgress?: (percent: number) => void,
): Promise<CsvDataDimensions> => {
  let rowCount = 0;
  let columnCount = 0;

  await visitCsvDataLines(
    file,
    (line, isFirstDataLine) => {
      if (isFirstDataLine) columnCount = countCsvCells(line);
      if (rowCount === Number.MAX_SAFE_INTEGER) {
        throw new WorkerParseFailure("worker-failed", "CSV row count exceeds the safe limit");
      }
      rowCount += 1;
    },
    onProgress,
  );

  return { rowCount, columnCount };
};

const numericValueCountFor = ({ columnCount, rowCount }: CsvDataDimensions): number => {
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
  return numericValueCount;
};

const sliceCsvDataCell = (line: string, start: number, end: number): string =>
  end - start > 2 ? line.slice(start + 1, end - 1) : "";

const copyCsvDataCell = (line: string, start: number, end: number): string => {
  // V8 can retain the complete raw row behind a stored sliced string.
  return sliceCsvDataCell(line, start, end).split("").join("");
};

const MAX_EXACT_FAST_DECIMAL_DIGITS = 15;

const parseNumericCsvDataCell = (line: string, start: number, end: number): number => {
  const valueStart = start + 1;
  const valueEnd = end - 1;
  if (valueStart >= valueEnd) return Number.NaN;

  let index = valueStart;
  let negative = false;
  const signCode = line.charCodeAt(index);
  if (signCode === 43 || signCode === 45) {
    negative = signCode === 45;
    index += 1;
  }

  let digitCount = 0;
  let fractionalDigitCount = 0;
  let mantissa = 0;
  let sawDecimalPoint = false;
  for (; index < valueEnd; index += 1) {
    const code = line.charCodeAt(index);
    if (code >= 48 && code <= 57) {
      digitCount += 1;
      if (digitCount > MAX_EXACT_FAST_DECIMAL_DIGITS) {
        return parseNumericMetricValue(sliceCsvDataCell(line, start, end));
      }
      mantissa = mantissa * 10 + code - 48;
      if (sawDecimalPoint) fractionalDigitCount += 1;
      continue;
    }
    if (code === 46 && !sawDecimalPoint) {
      sawDecimalPoint = true;
      continue;
    }

    // Preserve Number.parseFloat prefix, whitespace, exponent and Infinity semantics
    // for uncommon values while keeping normal esxtop decimals allocation-free.
    return parseNumericMetricValue(sliceCsvDataCell(line, start, end));
  }

  if (digitCount === 0) return Number.NaN;
  const magnitude = mantissa / 10 ** fractionalDigitCount;
  return negative ? -magnitude : magnitude;
};

const createTimestamps = (rowCount: number): string[] => {
  const timestamps: string[] = [];
  timestamps.length = rowCount;
  return timestamps;
};

const createBuiltStore = (
  dimensions: CsvDataDimensions,
  timestamps: string[],
  numericValues: Float64Array,
): Pick<BuiltColumnStore, "numericBuffer" | "store"> => {
  const numericBuffer = numericValues.buffer;
  if (!(numericBuffer instanceof ArrayBuffer)) {
    throw new WorkerParseFailure(
      "worker-failed",
      "Parser column store must use a transferable ArrayBuffer",
    );
  }

  return {
    numericBuffer,
    store: {
      layout: METRIC_COLUMN_STORE_LAYOUT,
      ...dimensions,
      timestamps,
      numericBuffer,
    },
  };
};

const rowsPerRowMajorBlock = (numericColumnCount: number): number =>
  Math.max(
    1,
    Math.floor(
      ROW_MAJOR_BLOCK_TARGET_BYTES /
        Float64Array.BYTES_PER_ELEMENT /
        Math.max(1, numericColumnCount),
    ),
  );

const buildColumnStore = async (
  file: File,
  onProgress?: (percent: number) => void,
): Promise<BuiltColumnStore> => {
  const parseRowsStartedAtMs = performance.now();
  const dimensions = await scanCsvDataDimensions(file, (percent) => {
    onProgress?.(percent / 2);
  });
  const parseRowsMeasure = {
    startedAtMs: parseRowsStartedAtMs,
    durationMs: performance.now() - parseRowsStartedAtMs,
  };

  const buildColumnsStartedAtMs = performance.now();
  const { columnCount, rowCount } = dimensions;
  const numericColumnCount = Math.max(0, columnCount - 1);
  const numericValueCount = numericValueCountFor(dimensions);
  const timestamps = createTimestamps(rowCount);
  const numericValues = new Float64Array(numericValueCount);
  const scratchRowCapacity = Math.min(rowCount, rowsPerRowMajorBlock(numericColumnCount));
  const scratchValues = new Float64Array(scratchRowCapacity * numericColumnCount);

  let rowIndex = 0;
  let scratchStartRow = 0;
  let scratchRowCount = 0;
  const flushScratchBlock = (): void => {
    if (scratchRowCount === 0) return;

    for (
      let numericColumnIndex = 0;
      numericColumnIndex < numericColumnCount;
      numericColumnIndex += 1
    ) {
      const targetColumnOffset = numericColumnIndex * rowCount + scratchStartRow;
      let scratchIndex = numericColumnIndex;
      for (let scratchRowIndex = 0; scratchRowIndex < scratchRowCount; scratchRowIndex += 1) {
        numericValues[targetColumnOffset + scratchRowIndex] = scratchValues[scratchIndex] as number;
        scratchIndex += numericColumnCount;
      }
    }
    scratchStartRow += scratchRowCount;
    scratchRowCount = 0;
  };

  if (rowCount > 0) {
    await visitCsvDataLines(
      file,
      (line, isFirstDataLine) => {
        if (rowIndex >= rowCount) {
          throw new WorkerParseFailure("worker-failed", "CSV row count changed during parsing");
        }
        const lineEnd = line.endsWith("\r") ? line.length - 1 : line.length;
        const timestampEnd = line.indexOf(",");
        const normalizedTimestampEnd = timestampEnd === -1 ? lineEnd : timestampEnd;
        timestamps[rowIndex] = copyCsvDataCell(line, 0, normalizedTimestampEnd);

        const scratchRowOffset = scratchRowCount * numericColumnCount;
        let cellStart = normalizedTimestampEnd + 1;
        let retainedColumnCount = 1;
        let hasExtraCells = false;
        for (let columnIndex = 1; columnIndex <= numericColumnCount; columnIndex += 1) {
          const numericColumnIndex = columnIndex - 1;
          const commaIndex = line.indexOf(",", cellStart);
          const cellEnd = commaIndex === -1 ? lineEnd : commaIndex;
          scratchValues[scratchRowOffset + numericColumnIndex] = parseNumericCsvDataCell(
            line,
            cellStart,
            cellEnd,
          );
          retainedColumnCount += 1;
          if (commaIndex !== -1 && columnIndex === numericColumnCount) {
            hasExtraCells = true;
            break;
          }
          if (commaIndex === -1) break;
          cellStart = cellEnd + 1;
        }
        if (isFirstDataLine && (hasExtraCells || retainedColumnCount !== columnCount)) {
          throw new WorkerParseFailure("worker-failed", "CSV column count changed during parsing");
        }
        for (
          let numericColumnIndex = Math.max(0, retainedColumnCount - 1);
          numericColumnIndex < numericColumnCount;
          numericColumnIndex += 1
        ) {
          scratchValues[scratchRowOffset + numericColumnIndex] = Number.NaN;
        }
        rowIndex += 1;
        scratchRowCount += 1;
        if (scratchRowCount === scratchRowCapacity) flushScratchBlock();
      },
      (percent) => {
        onProgress?.(50 + percent / 2);
      },
    );
  } else {
    onProgress?.(100);
  }
  flushScratchBlock();

  if (rowIndex !== rowCount || scratchStartRow !== rowCount) {
    throw new WorkerParseFailure("worker-failed", "CSV row count changed during parsing");
  }

  const builtStore = createBuiltStore(dimensions, timestamps, numericValues);
  const buildColumnsMeasure = {
    startedAtMs: buildColumnsStartedAtMs,
    durationMs: performance.now() - buildColumnsStartedAtMs,
  };

  return {
    ...builtStore,
    parseRowsMeasure,
    buildColumnsMeasure,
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
    const { fields, headerSha256, knownSchema } = await resolveCsvHeader(
      file,
      request.knownSchemas,
      (bytesRead) => {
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
      },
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
      const fieldTree = computeEsxtopFieldTree(fields, (percent) => {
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
              fieldTree,
            }
          : flattenMetricSchema(fields, fieldTree, headerSha256);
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

    const { buildColumnsMeasure, numericBuffer, parseRowsMeasure, store } = await buildColumnStore(
      file,
      (percent) => {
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
      },
    );
    emitCompletedMeasure("worker.parseRows", parseRowsMeasure, {
      fileName: file.name,
      fileSizeBytes: file.size,
      rowCount: store.rowCount,
      fieldCount,
    });
    emitCompletedMeasure("worker.buildColumns", buildColumnsMeasure, {
      fileName: file.name,
      fileSizeBytes: file.size,
      rowCount: store.rowCount,
      fieldCount,
    });

    const transferStartedAtMs = performance.now();
    const transferredNumericBytes = numericBuffer.byteLength;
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
      ...(numericBuffer.byteLength === 0 ? [] : [numericBuffer]),
      ...(schema.type === "flat"
        ? [
            schema.stringBytes,
            schema.fieldStringIndexes,
            schema.nodeIdStringIndexes,
            schema.nodePathStringIndexes,
            schema.nodeFieldIndexes,
            schema.nodeParentIndexes,
          ]
        : []),
    ];
    self.postMessage(response, { transfer });
  } catch (error) {
    const code = error instanceof WorkerParseFailure ? error.code : "worker-failed";
    const message = error instanceof Error ? error.message : "Parser worker failed";
    try {
      postResponse({
        type: "error",
        requestId,
        sessionId,
        error: { code, message, fileName: file.name },
      });
    } catch {
      // The Worker is closed below even if its terminal error cannot be posted.
    }
  } finally {
    self.close();
  }
};

self.onmessage = (event: MessageEvent<ParseWorkerCommand>): void => {
  const commandType = event.data.type;
  switch (commandType) {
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
