import type { BlockCompression } from "./compression";
import type { CsvImportOptions } from "./importOptions";
import type { EncodedBlock } from "./columnCodec";
import type { WorkerPerfSample } from "../../perf/types";
import type { TreeNode } from "../TreeNode";
import type { LoadSessionId } from "../models/loadSession";
import type { LoadProgressEvent } from "../services/loadProgress";

export type ParseRequestId = string;
export type HeaderSha256 = string;

export const METRIC_COLUMN_STORE_LAYOUT = "float64-column-major-v1" as const;
export const BLOCK_COLUMN_STORE_LAYOUT = "metric-blocks-v1" as const;
export const PACKED_COLUMN_STORE_LAYOUT = "float64-column-major-packed-v1" as const;
// Bump this whenever header decoding or field-tree semantics change. A cached
// schema is reusable only within the exact layout contract.
export const METRIC_SCHEMA_LAYOUT = "esxtop-field-tree-v1" as const;
export const METRIC_SCHEMA_TRANSFER_LAYOUT = "esxtop-field-tree-flat-v4" as const;

export interface KnownMetricSchema {
  readonly layout: typeof METRIC_SCHEMA_LAYOUT;
  readonly headerSha256: HeaderSha256;
  readonly fieldCount: number;
}

export type ParseWorkerRequest = {
  readonly type: "parse";
  readonly requestId: ParseRequestId;
  readonly sessionId: LoadSessionId;
  readonly file: File;
  readonly options: CsvImportOptions;
  readonly knownSchemas: readonly KnownMetricSchema[];
};

export type ParseWorkerCommand = ParseWorkerRequest;

export type TransferredMetricColumnStore = {
  readonly rowCount: number;
  readonly columnCount: number;
  readonly timestamps: string[];
} & (
  | {
      readonly layout: typeof METRIC_COLUMN_STORE_LAYOUT;
      readonly numericBuffer: ArrayBuffer;
      readonly columnSlots?: never;
    }
  | {
      readonly layout: typeof PACKED_COLUMN_STORE_LAYOUT;
      readonly numericBuffer: ArrayBuffer;
      readonly columnSlots: ArrayBuffer;
    }
  | {
      readonly layout: typeof BLOCK_COLUMN_STORE_LAYOUT;
      readonly compression: BlockCompression | "off";
      readonly numericBuffer?: never;
      readonly columnSlots?: never;
      readonly blocks: readonly EncodedBlock[];
    }
);

export type ParsedMetricSchemaTransfer =
  | {
      readonly type: "full";
      readonly layout: typeof METRIC_SCHEMA_LAYOUT;
      readonly headerSha256: HeaderSha256;
      readonly fields: readonly string[];
      readonly fieldTree: TreeNode;
    }
  | {
      readonly type: "reference";
      readonly layout: typeof METRIC_SCHEMA_LAYOUT;
      readonly headerSha256: HeaderSha256;
      readonly fieldCount: number;
    }
  | {
      readonly type: "flat";
      readonly layout: typeof METRIC_SCHEMA_LAYOUT;
      readonly transferLayout: typeof METRIC_SCHEMA_TRANSFER_LAYOUT;
      readonly headerSha256: HeaderSha256;
      readonly fieldCount: number;
      readonly stringBytes: ArrayBuffer;
      readonly fieldParts: ArrayBuffer;
      readonly nodeIdStringIndexes: ArrayBuffer;
      readonly nodeFieldIndexes: ArrayBuffer;
      readonly nodeParentIndexes: ArrayBuffer;
    };

export interface ParsedMetricTransfer {
  readonly schema: ParsedMetricSchemaTransfer;
  readonly store: TransferredMetricColumnStore;
  readonly transferredNumericBytes: number;
  readonly workerPostStartedAtEpochMs: number;
}

export const workerErrorCodes = [
  "empty-file",
  "invalid-header",
  "unsupported-file",
  "read-failed",
  "timeout",
  "aborted",
  "worker-failed",
] as const;
export type WorkerErrorCode = (typeof workerErrorCodes)[number];

export interface WorkerErrorData {
  readonly code: WorkerErrorCode;
  readonly message: string;
  readonly fileName: string;
  readonly workerStack?: string;
}

export type ParseWorkerResponse =
  | {
      readonly type: "progress";
      readonly requestId: ParseRequestId;
      readonly sessionId: LoadSessionId;
      readonly event: LoadProgressEvent;
    }
  | {
      readonly type: "measure";
      readonly requestId: ParseRequestId;
      readonly sessionId: LoadSessionId;
      readonly sample: WorkerPerfSample;
    }
  | {
      readonly type: "done";
      readonly requestId: ParseRequestId;
      readonly sessionId: LoadSessionId;
      readonly result: ParsedMetricTransfer;
    }
  | {
      readonly type: "error";
      readonly requestId: ParseRequestId;
      readonly sessionId: LoadSessionId;
      readonly error: WorkerErrorData;
    };

export class ParseWorkerError extends Error {
  readonly data: WorkerErrorData;

  constructor(data: WorkerErrorData) {
    super(data.message);
    this.name = "ParseWorkerError";
    this.data = data;
  }
}

export const assertNever = (value: never): never => {
  throw new Error(`Unexpected Worker protocol variant: ${String(value)}`);
};
