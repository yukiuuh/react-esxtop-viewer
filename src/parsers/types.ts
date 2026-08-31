import type { TreeNode } from "../TreeNode";
import { buildMetricColumnStore } from "../models/dataset";
import type { Dataset, DatasetFormat, DatasetSource, MetricRow } from "../models/dataset";
import type { LoadSessionId } from "../models/loadSession";
import type { LoadProgressEvent } from "../services/loadProgress";

export interface ParsedMetricData {
  readonly fields: readonly string[];
  readonly fieldTree: TreeNode;
  readonly rows: readonly MetricRow[];
}

export interface ParseFileOptions {
  readonly sessionId: LoadSessionId;
  readonly signal: AbortSignal;
  readonly onProgress?: (event: LoadProgressEvent) => void;
}

export interface FileParser {
  readonly format: DatasetFormat;
  canParse(file: File): boolean | Promise<boolean>;
  parse(file: File, options: ParseFileOptions): Promise<ParsedMetricData>;
}

export const toDataset = (
  source: DatasetSource,
  parser: FileParser,
  parsed: ParsedMetricData,
): Dataset => ({
  source,
  format: parser.format,
  metricField: parsed.fields,
  metricFieldTree: parsed.fieldTree,
  metricStore: buildMetricColumnStore(parsed.rows),
});
