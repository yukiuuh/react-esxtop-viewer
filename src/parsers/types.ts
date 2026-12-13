import type { CsvImportOptions } from "./importOptions";
import type { PerfDurationSample } from "../../perf/types";
import type { TreeNode } from "../TreeNode";
import { buildMetricColumnStore } from "../models/dataset";
import type {
  Dataset,
  DatasetFormat,
  DatasetSource,
  MetricColumnStore,
  MetricRow,
} from "../models/dataset";
import type { LoadSessionId } from "../models/loadSession";
import type { LoadProgressEvent } from "../services/loadProgress";

export type ParsedMetricStorage =
  | {
      readonly type: "rows";
      readonly rows: MetricRow[];
    }
  | {
      readonly type: "column-store";
      readonly metricStore: MetricColumnStore;
      readonly transferredNumericBytes: number;
    };

export interface ParsedMetricData {
  readonly fields: readonly string[];
  readonly fieldTree: TreeNode;
  readonly storage: ParsedMetricStorage;
}

export const getParsedMetricRowCount = (parsed: ParsedMetricData): number => {
  switch (parsed.storage.type) {
    case "rows":
      return parsed.storage.rows.length;
    case "column-store":
      return parsed.storage.metricStore.rowCount;
  }
};

export interface ParseFileOptions extends Partial<CsvImportOptions> {
  readonly sessionId: LoadSessionId;
  readonly signal: AbortSignal;
  readonly onProgress?: (event: LoadProgressEvent) => void;
  readonly onMeasure?: (sample: PerfDurationSample) => void;
}

export interface FileParser {
  readonly format: DatasetFormat;
  canParse(file: File): boolean | Promise<boolean>;
  parse(file: File, options: ParseFileOptions): Promise<ParsedMetricData>;
  releaseSession?(options: Pick<ParseFileOptions, "sessionId" | "signal">): void | Promise<void>;
}

export const toDataset = (
  source: DatasetSource,
  parser: FileParser,
  parsed: ParsedMetricData,
): Dataset => {
  const { storage } = parsed;
  try {
    const metricStore = (() => {
      switch (storage.type) {
        case "rows":
          return buildMetricColumnStore(storage.rows);
        case "column-store":
          return storage.metricStore;
      }
    })();

    return {
      source,
      format: parser.format,
      metricField: parsed.fields,
      metricFieldTree: parsed.fieldTree,
      metricStore,
    };
  } finally {
    switch (storage.type) {
      case "rows":
        storage.rows.length = 0;
        break;
      case "column-store":
        break;
    }
  }
};
