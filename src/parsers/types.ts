import type { TreeNode } from "../TreeNode";
import { buildMetricColumnStore } from "../models/dataset";
import type { Dataset, DatasetFormat, DatasetSource, MetricRow } from "../models/dataset";
import type { LoadProgressEvent } from "../services/loadProgress";

export interface ParsedMetricData {
  readonly fields: readonly string[];
  readonly fieldTree: TreeNode;
  readonly rows: readonly MetricRow[];
}

export interface FileParser {
  readonly format: DatasetFormat;
  canParse(file: File): boolean | Promise<boolean>;
  parse(file: File, onProgress?: (event: LoadProgressEvent) => void): Promise<ParsedMetricData>;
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
