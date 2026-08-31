import type { TreeNode } from "./TreeNode";

export interface LegacyWorkerErrorData {
  readonly message: string;
}

export type CsvParserWorkerRequest = {
  readonly type: "parse";
  readonly file: File;
  readonly skipFirstRow: boolean | undefined;
};

export type CsvParserWorkerResponse =
  | { readonly type: "progress"; readonly percent: number }
  | { readonly type: "chunk"; readonly rows: string[][] }
  | { readonly type: "done" }
  | { readonly type: "error"; readonly error: LegacyWorkerErrorData };

export type HeaderReaderWorkerRequest = {
  readonly type: "read";
  readonly file: File;
};

export type HeaderReaderWorkerResponse =
  | { readonly type: "progress"; readonly bytesRead: number }
  | { readonly type: "done"; readonly fields: string[] }
  | { readonly type: "error"; readonly error: LegacyWorkerErrorData };

export type FieldTreeWorkerRequest = {
  readonly type: "build";
  readonly fields: string[];
};

export type FieldTreeWorkerResponse =
  | { readonly type: "progress"; readonly percent: number }
  | { readonly type: "done"; readonly tree: TreeNode }
  | { readonly type: "error"; readonly error: LegacyWorkerErrorData };
