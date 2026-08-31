import type { WorkerPerfSample } from "../../perf/types";
import type { TreeNode } from "../TreeNode";
import type { LoadSessionId } from "../models/loadSession";
import type { LoadProgressEvent } from "../services/loadProgress";

export type ParseRequestId = string;

export type ParseWorkerRequest = {
  readonly type: "parse";
  readonly requestId: ParseRequestId;
  readonly sessionId: LoadSessionId;
  readonly file: File;
};

export interface ParsedMetricTransfer {
  readonly fields: readonly string[];
  readonly fieldTree: TreeNode;
  readonly rows: readonly (readonly string[])[];
  readonly workerPostStartedAtEpochMs: number;
}

export type WorkerErrorCode = "empty-file" | "read-failed" | "aborted" | "worker-failed";

export interface WorkerErrorData {
  readonly code: WorkerErrorCode;
  readonly message: string;
  readonly fileName: string;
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
