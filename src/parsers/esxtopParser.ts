import { FileParser, ParsedMetricData } from "./types";
import { buildMetricColumnStoreFromColumnMajorBuffer } from "../models/dataset";
import type { MetricColumnStore } from "../models/dataset";
import type { LoadSessionId } from "../models/loadSession";
import { perfCollector, recordPerfDuration } from "../perf/collector";
import type { TreeNode } from "../TreeNode";
import {
  assertNever,
  METRIC_COLUMN_STORE_LAYOUT,
  METRIC_SCHEMA_LAYOUT,
  METRIC_SCHEMA_TRANSFER_LAYOUT,
  ParseWorkerError,
  type HeaderSha256,
  type KnownMetricSchema,
  type ParseRequestId,
  type ParsedMetricTransfer,
  type ParseWorkerRequest,
  type ParseWorkerResponse,
  type WorkerErrorData,
} from "./workerProtocol";

interface CachedMetricSchema {
  // Multiple datasets may share these values; release only drops cache ownership.
  // Consumers must treat the schema payload as immutable.
  readonly layout: typeof METRIC_SCHEMA_LAYOUT;
  readonly headerSha256: HeaderSha256;
  readonly fields: readonly string[];
  readonly fieldTree: TreeNode;
}

interface MetricSchemaSession {
  readonly sessionId: LoadSessionId;
  readonly schemas: Map<HeaderSha256, CachedMetricSchema>;
  readonly handleAbort: () => void;
}

interface ResolvedMetricSchema {
  readonly cachedSchema: CachedMetricSchema;
  readonly shouldCache: boolean;
}

const schemaSessions = new WeakMap<AbortSignal, MetricSchemaSession>();
const HEADER_SHA256_PATTERN = /^[0-9a-f]{64}$/;

const detachSchemaSession = (signal: AbortSignal, session: MetricSchemaSession): void => {
  if (schemaSessions.get(signal) !== session) return;
  schemaSessions.delete(signal);
  signal.removeEventListener("abort", session.handleAbort);
  session.schemas.clear();
};

const releaseSchemaSession = (
  sessionId: LoadSessionId,
  signal: AbortSignal,
  expectedSession?: MetricSchemaSession,
): void => {
  const session = schemaSessions.get(signal);
  if (
    session === undefined ||
    session.sessionId !== sessionId ||
    (expectedSession !== undefined && session !== expectedSession)
  ) {
    return;
  }

  detachSchemaSession(signal, session);
};

const schemaSessionForSignal = (
  sessionId: LoadSessionId,
  signal: AbortSignal,
): MetricSchemaSession | undefined => {
  const session = schemaSessions.get(signal);
  if (session === undefined) return undefined;
  if (session.sessionId === sessionId && !signal.aborted) return session;

  detachSchemaSession(signal, session);
  return undefined;
};

const releaseSchemaSessionForSignal = (
  sessionId: LoadSessionId,
  signal: AbortSignal,
): void => {
  releaseSchemaSession(sessionId, signal);
};

const createSchemaSession = (
  sessionId: LoadSessionId,
  signal: AbortSignal,
): MetricSchemaSession | undefined => {
  if (signal.aborted) return undefined;
  const existingSession = schemaSessions.get(signal);
  if (existingSession !== undefined) detachSchemaSession(signal, existingSession);

  let session: MetricSchemaSession;
  const handleAbort = (): void => releaseSchemaSession(sessionId, signal, session);
  session = {
    sessionId,
    schemas: new Map(),
    handleAbort,
  };
  schemaSessions.set(signal, session);
  signal.addEventListener("abort", handleAbort, { once: true });
  if (signal.aborted) {
    releaseSchemaSession(sessionId, signal, session);
    return undefined;
  }
  return session;
};

const knownSchemasForRequest = (
  sessionId: LoadSessionId,
  signal: AbortSignal,
): readonly KnownMetricSchema[] => {
  const session = schemaSessionForSignal(sessionId, signal);
  if (session === undefined) return [];

  return Array.from(session.schemas.values(), ({ headerSha256, fields, layout }) => ({
    layout,
    headerSha256,
    fieldCount: fields.length,
  }));
};

let parseRequestOrdinal = 0;

const nextParseRequestId = (): ParseRequestId => {
  parseRequestOrdinal += 1;
  return `parse-${parseRequestOrdinal}`;
};

const abortedWorkerError = (fileName: string): WorkerErrorData => ({
  code: "aborted",
  message: `Parsing aborted: ${fileName}`,
  fileName,
});

type WorkerRuntimeValue = bigint | boolean | number | object | string | null | undefined;

interface RuntimeTreeNodeShape {
  readonly id: string;
  readonly path: string;
  readonly field_index: number;
  readonly children: WorkerRuntimeValue[];
}

interface RuntimeMetricSchemaShape {
  readonly type: WorkerRuntimeValue;
  readonly layout: WorkerRuntimeValue;
  readonly headerSha256: WorkerRuntimeValue;
}

interface RuntimeFullMetricSchemaShape extends RuntimeMetricSchemaShape {
  readonly fields: WorkerRuntimeValue;
  readonly fieldTree: WorkerRuntimeValue;
}

interface RuntimeReferencedMetricSchemaShape extends RuntimeMetricSchemaShape {
  readonly fieldCount: WorkerRuntimeValue;
}

interface RuntimeFlatMetricSchemaShape extends RuntimeMetricSchemaShape {
  readonly transferLayout: WorkerRuntimeValue;
  readonly fieldCount: WorkerRuntimeValue;
  readonly stringBytes: WorkerRuntimeValue;
  readonly fieldStringIndexes: WorkerRuntimeValue;
  readonly nodeIdStringIndexes: WorkerRuntimeValue;
  readonly nodePathStringIndexes: WorkerRuntimeValue;
  readonly nodeFieldIndexes: WorkerRuntimeValue;
  readonly nodeParentIndexes: WorkerRuntimeValue;
}

const isStringArray = (value: WorkerRuntimeValue): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const hasTreeNodeShape = (node: object): node is RuntimeTreeNodeShape =>
  "id" in node &&
  typeof node.id === "string" &&
  "path" in node &&
  typeof node.path === "string" &&
  "field_index" in node &&
  typeof node.field_index === "number" &&
  Number.isSafeInteger(node.field_index) &&
  "children" in node &&
  Array.isArray(node.children);

const hasMetricSchemaShape = (value: object): value is RuntimeMetricSchemaShape =>
  "type" in value && "layout" in value && "headerSha256" in value;

const hasFullMetricSchemaShape = (
  value: RuntimeMetricSchemaShape,
): value is RuntimeFullMetricSchemaShape => "fields" in value && "fieldTree" in value;

const hasReferencedMetricSchemaShape = (
  value: RuntimeMetricSchemaShape,
): value is RuntimeReferencedMetricSchemaShape => "fieldCount" in value;

const hasFlatMetricSchemaShape = (
  value: RuntimeMetricSchemaShape,
): value is RuntimeFlatMetricSchemaShape =>
  "transferLayout" in value &&
  "fieldCount" in value &&
  "stringBytes" in value &&
  "fieldStringIndexes" in value &&
  "nodeIdStringIndexes" in value &&
  "nodePathStringIndexes" in value &&
  "nodeFieldIndexes" in value &&
  "nodeParentIndexes" in value;

const isArrayBuffer = (value: WorkerRuntimeValue): value is ArrayBuffer =>
  value instanceof ArrayBuffer;

const isTreeNode = (root: WorkerRuntimeValue): root is TreeNode => {
  if (typeof root !== "object" || root === null || Array.isArray(root)) return false;

  const pending: object[] = [root];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node || visited.has(node)) return false;
    visited.add(node);

    if (!hasTreeNodeShape(node)) return false;

    for (const child of node.children) {
      if (typeof child !== "object" || child === null || Array.isArray(child)) return false;
      pending.push(child);
    }
  }

  return true;
};

const areStringArraysEqual = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);

const areTreesEqual = (leftRoot: TreeNode, rightRoot: TreeNode): boolean => {
  const pending: Array<{ readonly left: TreeNode; readonly right: TreeNode }> = [
    { left: leftRoot, right: rightRoot },
  ];
  while (pending.length > 0) {
    const pair = pending.pop();
    if (pair === undefined) return false;
    const { left, right } = pair;
    if (
      left.id !== right.id ||
      left.path !== right.path ||
      left.field_index !== right.field_index ||
      left.children.length !== right.children.length
    ) {
      return false;
    }

    for (let index = 0; index < left.children.length; index += 1) {
      const leftChild = left.children[index];
      const rightChild = right.children[index];
      if (leftChild === undefined || rightChild === undefined) return false;
      pending.push({ left: leftChild, right: rightChild });
    }
  }

  return true;
};

const isHeaderSha256 = (value: WorkerRuntimeValue): value is HeaderSha256 =>
  typeof value === "string" && HEADER_SHA256_PATTERN.test(value);

const hasOnlyProperties = (value: object, allowedProperties: readonly string[]): boolean =>
  Object.keys(value).every((property) => allowedProperties.includes(property));

const decodeFlatMetricSchema = (
  value: RuntimeFlatMetricSchemaShape,
  signal: AbortSignal,
): Pick<CachedMetricSchema, "fields" | "fieldTree"> => {
  if (
    value.transferLayout !== METRIC_SCHEMA_TRANSFER_LAYOUT ||
    typeof value.fieldCount !== "number" ||
    !Number.isSafeInteger(value.fieldCount) ||
    value.fieldCount < 0 ||
    !isArrayBuffer(value.stringBytes) ||
    !isArrayBuffer(value.fieldStringIndexes) ||
    !isArrayBuffer(value.nodeIdStringIndexes) ||
    !isArrayBuffer(value.nodePathStringIndexes) ||
    !isArrayBuffer(value.nodeFieldIndexes) ||
    !isArrayBuffer(value.nodeParentIndexes)
  ) {
    throw new Error("Parser worker returned a malformed flat schema");
  }

  if (
    value.fieldStringIndexes.byteLength % Uint32Array.BYTES_PER_ELEMENT !== 0 ||
    value.fieldStringIndexes.byteLength / Uint32Array.BYTES_PER_ELEMENT !== value.fieldCount ||
    value.nodeIdStringIndexes.byteLength % Uint32Array.BYTES_PER_ELEMENT !== 0 ||
    value.nodePathStringIndexes.byteLength !== value.nodeIdStringIndexes.byteLength ||
    value.nodeFieldIndexes.byteLength % Int32Array.BYTES_PER_ELEMENT !== 0 ||
    value.nodeParentIndexes.byteLength !== value.nodeFieldIndexes.byteLength
  ) {
    throw new Error("Parser worker returned a malformed flat schema");
  }

  const stringBytes = new Uint8Array(value.stringBytes);
  const fieldStringIndexes = new Uint32Array(value.fieldStringIndexes);
  const nodeIdStringIndexes = new Uint32Array(value.nodeIdStringIndexes);
  const nodePathStringIndexes = new Uint32Array(value.nodePathStringIndexes);
  const nodeFieldIndexes = new Int32Array(value.nodeFieldIndexes);
  const nodeParentIndexes = new Int32Array(value.nodeParentIndexes);
  let decodedStrings: string[];
  try {
    const decoded = JSON.parse(new TextDecoder().decode(stringBytes)) as WorkerRuntimeValue;
    if (!isStringArray(decoded)) throw new Error("Metric schema string table is not an array");
    decodedStrings = decoded;
  } catch (error) {
    throw new Error(
      error instanceof Error
        ? `Parser worker returned a malformed flat schema string table: ${error.message}`
        : "Parser worker returned a malformed flat schema string table",
    );
  }

  const stringCount = decodedStrings.length;
  const resolveStringIndex = (stringIndex: number): string => {
    if (stringIndex >= stringCount) {
      throw new Error("Parser worker returned a flat schema string reference out of range");
    }
    const value = decodedStrings[stringIndex];
    if (value === undefined) {
      throw new Error("Parser worker returned a flat schema string reference out of range");
    }
    return value;
  };

  const fields = Array.from(fieldStringIndexes, (stringIndex) => resolveStringIndex(stringIndex));
  const nodeCount = nodeFieldIndexes.length;
  if (nodeCount === 0 || nodeParentIndexes[0] !== -1) {
    throw new Error("Parser worker returned a flat schema without a valid root");
  }
  const nodes: TreeNode[] = [];
  nodes.length = nodeCount;
  for (let index = 0; index < nodeCount; index += 1) {
    if (signal.aborted) throw new Error("Parser schema decoding was aborted");
    const idIndex = nodeIdStringIndexes[index];
    const pathIndex = nodePathStringIndexes[index];
    const fieldIndex = nodeFieldIndexes[index];
    const parentIndex = nodeParentIndexes[index];
    if (
      idIndex === undefined ||
      pathIndex === undefined ||
      fieldIndex === undefined ||
      parentIndex === undefined ||
      !Number.isSafeInteger(fieldIndex) ||
      (fieldIndex !== -1 && (fieldIndex < 0 || fieldIndex >= value.fieldCount)) ||
      (index === 0 ? parentIndex !== -1 : parentIndex < 0 || parentIndex >= index)
    ) {
      throw new Error("Parser worker returned a flat schema with invalid node metadata");
    }
    nodes[index] = {
      id: resolveStringIndex(idIndex),
      field_index: fieldIndex,
      children: [],
      path: resolveStringIndex(pathIndex),
    };
  }
  for (let index = 1; index < nodeCount; index += 1) {
    const node = nodes[index];
    const parentIndex = nodeParentIndexes[index];
    const parent = parentIndex === undefined ? undefined : nodes[parentIndex];
    if (node === undefined || parent === undefined) {
      throw new Error("Parser worker returned a flat schema with a broken parent link");
    }
    parent.children.push(node);
  }
  const fieldTree = nodes[0];
  if (fieldTree === undefined) throw new Error("Parser worker returned no flat schema root");
  return { fields, fieldTree };
};

const resolveTransferredMetricSchema = (
  value: WorkerRuntimeValue,
  sessionId: LoadSessionId,
  signal: AbortSignal,
  requestedSchemas: readonly KnownMetricSchema[],
): ResolvedMetricSchema => {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !hasMetricSchemaShape(value) ||
    value.layout !== METRIC_SCHEMA_LAYOUT ||
    !isHeaderSha256(value.headerSha256)
  ) {
    throw new Error("Parser worker returned a malformed schema");
  }

  const headerSha256 = value.headerSha256;
  switch (value.type) {
    case "flat": {
      if (
        !hasOnlyProperties(value, [
          "type",
          "layout",
          "transferLayout",
          "headerSha256",
          "fieldCount",
          "stringBytes",
          "fieldStringIndexes",
          "nodeIdStringIndexes",
          "nodePathStringIndexes",
          "nodeFieldIndexes",
          "nodeParentIndexes",
        ]) ||
        !hasFlatMetricSchemaShape(value)
      ) {
        throw new Error("Parser worker returned a malformed flat schema");
      }
      const decoded = decodeFlatMetricSchema(value, signal);
      if (decoded.fields.length !== value.fieldCount) {
        throw new Error("Parser worker returned a flat schema with an invalid field count");
      }
      const cachedSchema: CachedMetricSchema = {
        layout: METRIC_SCHEMA_LAYOUT,
        headerSha256,
        ...decoded,
      };
      const existingSchema = schemaSessionForSignal(sessionId, signal)?.schemas.get(headerSha256);
      if (existingSchema === undefined) return { cachedSchema, shouldCache: true };
      if (
        !areStringArraysEqual(existingSchema.fields, cachedSchema.fields) ||
        !areTreesEqual(existingSchema.fieldTree, cachedSchema.fieldTree)
      ) {
        throw new Error("Parser worker returned conflicting schemas for one header digest");
      }
      return { cachedSchema: existingSchema, shouldCache: false };
    }
    case "full": {
      if (
        !hasOnlyProperties(value, ["type", "layout", "headerSha256", "fields", "fieldTree"]) ||
        !hasFullMetricSchemaShape(value) ||
        !isStringArray(value.fields) ||
        !isTreeNode(value.fieldTree)
      ) {
        throw new Error("Parser worker returned a malformed schema");
      }

      const cachedSchema: CachedMetricSchema = {
        layout: METRIC_SCHEMA_LAYOUT,
        headerSha256,
        fields: value.fields,
        fieldTree: value.fieldTree,
      };
      const existingSchema = schemaSessionForSignal(sessionId, signal)?.schemas.get(headerSha256);
      if (existingSchema === undefined) {
        return { cachedSchema, shouldCache: true };
      }
      if (
        !areStringArraysEqual(existingSchema.fields, cachedSchema.fields) ||
        !areTreesEqual(existingSchema.fieldTree, cachedSchema.fieldTree)
      ) {
        throw new Error("Parser worker returned conflicting schemas for one header digest");
      }
      return { cachedSchema: existingSchema, shouldCache: false };
    }
    case "reference": {
      if (
        !hasOnlyProperties(value, ["type", "layout", "headerSha256", "fieldCount"]) ||
        !hasReferencedMetricSchemaShape(value) ||
        typeof value.fieldCount !== "number" ||
        !Number.isSafeInteger(value.fieldCount) ||
        value.fieldCount < 0
      ) {
        throw new Error("Parser worker returned a malformed schema reference");
      }
      const requestedSchema = requestedSchemas.find(
        (schema) =>
          schema.layout === METRIC_SCHEMA_LAYOUT && schema.headerSha256 === headerSha256,
      );
      const cachedSchema = schemaSessionForSignal(sessionId, signal)?.schemas.get(headerSha256);
      if (
        requestedSchema === undefined ||
        requestedSchema.fieldCount !== value.fieldCount ||
        cachedSchema === undefined ||
        cachedSchema.fields.length !== value.fieldCount
      ) {
        throw new Error("Parser worker returned an unavailable schema reference");
      }
      return { cachedSchema, shouldCache: false };
    }
    default:
      throw new Error("Parser worker returned an unknown schema variant");
  }
};

const cacheResolvedMetricSchema = (
  sessionId: LoadSessionId,
  signal: AbortSignal,
  resolvedSchema: ResolvedMetricSchema,
): void => {
  if (!resolvedSchema.shouldCache) return;
  const session =
    schemaSessionForSignal(sessionId, signal) ?? createSchemaSession(sessionId, signal);
  if (session === undefined) {
    throw new Error("Parser schema session ended before the result was committed");
  }
  session.schemas.set(resolvedSchema.cachedSchema.headerSha256, resolvedSchema.cachedSchema);
};

const buildTransferredMetricColumnStore = (result: ParsedMetricTransfer): MetricColumnStore => {
  const store = result.store;
  if (
    typeof store !== "object" ||
    store === null ||
    !Number.isSafeInteger(result.transferredNumericBytes) ||
    result.transferredNumericBytes < 0 ||
    !Number.isFinite(result.workerPostStartedAtEpochMs)
  ) {
    throw new Error("Parser worker returned a malformed result");
  }

  const transferredStore = result.store;
  const timestamps = transferredStore.timestamps;
  const numericBuffer = transferredStore.numericBuffer;
  if (
    transferredStore.layout !== METRIC_COLUMN_STORE_LAYOUT ||
    !Number.isSafeInteger(transferredStore.rowCount) ||
    transferredStore.rowCount < 0 ||
    !Number.isSafeInteger(transferredStore.columnCount) ||
    transferredStore.columnCount < 0 ||
    !isStringArray(timestamps) ||
    !(numericBuffer instanceof ArrayBuffer)
  ) {
    throw new Error("Parser worker returned a malformed result");
  }

  const { columnCount, rowCount } = transferredStore;
  if (
    (rowCount === 0 && columnCount !== 0) ||
    (rowCount > 0 && columnCount === 0) ||
    timestamps.length !== rowCount
  ) {
    throw new Error("Parser worker returned a malformed result");
  }
  const numericColumnCount = Math.max(0, columnCount - 1);
  if (rowCount > Math.floor(Number.MAX_SAFE_INTEGER / Math.max(1, numericColumnCount))) {
    throw new Error("Parser worker returned a malformed result");
  }
  const numericCellCount = rowCount * numericColumnCount;
  if (numericCellCount > Math.floor(Number.MAX_SAFE_INTEGER / Float64Array.BYTES_PER_ELEMENT)) {
    throw new Error("Parser worker returned a malformed result");
  }
  const expectedNumericBytes = numericCellCount * Float64Array.BYTES_PER_ELEMENT;
  if (
    numericBuffer.byteLength !== expectedNumericBytes ||
    result.transferredNumericBytes !== expectedNumericBytes
  ) {
    throw new Error("Parser worker returned a malformed result");
  }

  return buildMetricColumnStoreFromColumnMajorBuffer(
    timestamps,
    numericBuffer,
    rowCount,
    columnCount,
  );
};

export const esxtopParser: FileParser = {
  format: "esxtop",

  canParse(file) {
    return file.name.toLowerCase().endsWith(".csv");
  },

  async parse(file, options): Promise<ParsedMetricData> {
    const { onMeasure, onProgress, sessionId, signal } = options;
    if (signal.aborted) {
      releaseSchemaSessionForSignal(sessionId, signal);
      throw new ParseWorkerError(abortedWorkerError(file.name));
    }

    const requestId = nextParseRequestId();
    const knownSchemas = knownSchemasForRequest(sessionId, signal);
    return new Promise((resolve, reject) => {
      let worker: Worker;
      try {
        worker = new Worker(new URL("./esxtopParser.worker.ts", import.meta.url), {
          type: "module",
        });
      } catch (error) {
        const workerError: WorkerErrorData = {
          code: "worker-failed",
          message: error instanceof Error ? error.message : "Failed to create parser worker",
          fileName: file.name,
        };
        releaseSchemaSessionForSignal(sessionId, signal);
        perfCollector.recordError(workerError.message);
        reject(new ParseWorkerError(workerError));
        return;
      }
      let workerIsActive = true;
      perfCollector.workerStarted(sessionId);
      let settled = false;

      const removeListeners = (): void => {
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        signal.removeEventListener("abort", handleAbort);
      };

      const terminateWorker = (): void => {
        if (!workerIsActive) return;
        workerIsActive = false;
        worker.terminate();
        perfCollector.workerStopped(sessionId);
      };

      const rejectWithWorkerError = (error: WorkerErrorData): void => {
        if (settled) return;
        settled = true;
        removeListeners();
        terminateWorker();
        releaseSchemaSessionForSignal(sessionId, signal);
        if (error.code !== "aborted") {
          perfCollector.recordError(error.message);
        }
        reject(new ParseWorkerError(error));
      };

      const resolveWithWorkerResult = (result: ParsedMetricData): void => {
        if (settled) return;
        settled = true;
        removeListeners();
        terminateWorker();
        resolve(result);
      };

      function handleAbort(): void {
        rejectWithWorkerError(abortedWorkerError(file.name));
      }

      worker.onmessage = (event: MessageEvent<ParseWorkerResponse>): void => {
        if (settled) return;
        try {
          const response = event.data;
          if (response.requestId !== requestId || response.sessionId !== sessionId) {
            rejectWithWorkerError({
              code: "worker-failed",
              message: "Parser worker returned a response for a different request",
              fileName: file.name,
            });
            return;
          }

          switch (response.type) {
            case "progress":
              onProgress?.(response.event);
              return;
            case "measure":
              if (response.sample.sessionId !== sessionId) {
                throw new Error("Parser worker returned a measure for a different session");
              }
              const sample = {
                ...response.sample,
                sessionId,
                fileName: file.name,
                fileSizeBytes: file.size,
              };
              perfCollector.recordDuration(sample);
              onMeasure?.(sample);
              return;
            case "done": {
              const result = response.result;
              if (typeof result !== "object" || result === null) {
                throw new Error("Parser worker returned a malformed result");
              }
              const metricStore = buildTransferredMetricColumnStore(result);
              const resolvedSchema = resolveTransferredMetricSchema(
                result.schema,
                sessionId,
                signal,
                knownSchemas,
              );
              cacheResolvedMetricSchema(sessionId, signal, resolvedSchema);
              const { fieldTree, fields } = resolvedSchema.cachedSchema;
              const receiveStartedAtMs = Math.max(
                0,
                result.workerPostStartedAtEpochMs - performance.timeOrigin,
              );
              const sessionTransferBytes =
                perfCollector.snapshot().diagnostics.transferBytes + result.transferredNumericBytes;
              perfCollector.checkpoint({
                checkpoint: "worker.parseComplete",
                sessionId,
                transferBytes: sessionTransferBytes,
              });
              recordPerfDuration("main.receiveWorkerResult", receiveStartedAtMs, {
                sessionId,
                fileName: file.name,
                fileSizeBytes: file.size,
                rowCount: metricStore.rowCount,
                fieldCount: fields.length,
                transferBytes: result.transferredNumericBytes,
              });
              perfCollector.checkpoint({
                checkpoint: "main.workerResultReceived",
                sessionId,
              });
              resolveWithWorkerResult({
                fields,
                fieldTree,
                storage: {
                  type: "column-store",
                  metricStore,
                  transferredNumericBytes: result.transferredNumericBytes,
                },
              });
              return;
            }
            case "error": {
              const error = response.error;
              if (
                typeof error !== "object" ||
                error === null ||
                !["empty-file", "read-failed", "aborted", "worker-failed"].includes(error.code) ||
                typeof error.message !== "string" ||
                typeof error.fileName !== "string" ||
                error.fileName !== file.name
              ) {
                throw new Error("Parser worker returned a malformed error");
              }
              rejectWithWorkerError(error);
              return;
            }
            default:
              assertNever(response);
          }
        } catch (error) {
          rejectWithWorkerError(
            signal.aborted
              ? abortedWorkerError(file.name)
              : {
                  code: "worker-failed",
                  message:
                    error instanceof Error
                      ? error.message
                      : "Parser worker returned an invalid response",
                  fileName: file.name,
                },
          );
        }
      };

      worker.onerror = (event: ErrorEvent): void => {
        rejectWithWorkerError({
          code: "worker-failed",
          message: event.message || "Parser worker failed",
          fileName: file.name,
        });
      };

      worker.onmessageerror = (): void => {
        rejectWithWorkerError({
          code: "worker-failed",
          message: "Parser worker returned an unreadable response",
          fileName: file.name,
        });
      };

      signal.addEventListener("abort", handleAbort, { once: true });
      if (signal.aborted) {
        handleAbort();
        return;
      }

      const request: ParseWorkerRequest = {
        type: "parse",
        requestId,
        sessionId,
        file,
        knownSchemas,
      };
      try {
        worker.postMessage(request);
      } catch (error) {
        rejectWithWorkerError({
          code: "worker-failed",
          message: error instanceof Error ? error.message : "Failed to start parser worker",
          fileName: file.name,
        });
      }
    });
  },

  releaseSession({ sessionId, signal }): void {
    releaseSchemaSessionForSignal(sessionId, signal);
  },
};
