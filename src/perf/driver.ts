import type { TreeNode } from "../TreeNode";
import type { Dataset, MetricColumn } from "../models/dataset";

export type PerfMetricSelectionKind = "leaf" | "group";

export interface PerfDriverDatasetSummary {
  readonly fileName: string;
  readonly rowCount: number;
  readonly fieldCount: number;
}

export interface PerfDatasetColumnCheck {
  readonly field: string;
  readonly fieldIndex: number;
  readonly valueSha256: string;
  readonly nanCount: number;
  readonly firstValue: string;
  readonly middleValue: string;
  readonly lastValue: string;
}

export interface PerfDatasetVerification {
  readonly rowCount: number;
  readonly fieldCount: number;
  readonly columnCount: number;
  readonly allColumnLengthsMatch: boolean;
  readonly treeSha256: string;
  readonly fieldListSha256: string;
  readonly columnChecks: readonly PerfDatasetColumnCheck[];
}

export interface PerfDriverApi {
  buildIdentity(): string;
  selectMetric(kind: PerfMetricSelectionKind): boolean;
  expandMetricTree(): boolean;
  metricRowCount(): number;
  verifyDataset(fieldIndexes: readonly number[]): Promise<PerfDatasetVerification | null>;
  exportChart(): Promise<void>;
  datasets(): readonly PerfDriverDatasetSummary[];
}

declare global {
  interface Window {
    __ESXTOP_PERF_DRIVER__?: PerfDriverApi;
  }
}

const directChartLeaves = (node: TreeNode): readonly TreeNode[] =>
  node.children.filter((child) => child.children.length === 0 && child.field_index > 0);

export const findPerfMetricNode = (
  root: TreeNode,
  kind: PerfMetricSelectionKind,
): TreeNode | null => {
  if (kind === "leaf" && root.field_index > 0 && root.children.length === 0) {
    return root;
  }

  if (kind === "group" && root.field_index < 0 && directChartLeaves(root).length > 1) {
    return root;
  }

  for (const child of root.children) {
    const match = findPerfMetricNode(child, kind);
    if (match) return match;
  }

  return null;
};

const sha256Json = async (value: object): Promise<string> => {
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const canonicalMetricValue = (column: MetricColumn, rowIndex: number): string => {
  const value = column[rowIndex];
  if (typeof value === "number") return Number.isNaN(value) ? "NaN" : String(value);
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    return Number.isNaN(parsed) ? "NaN" : String(parsed);
  }
  return "NaN";
};

export const verifyParsedDataset = async (
  dataset: Dataset,
  fieldIndexes: readonly number[],
): Promise<PerfDatasetVerification> => {
  const rowCount = dataset.metricStore.rowCount;
  const columnChecks = await Promise.all(
    fieldIndexes.map(async (fieldIndex): Promise<PerfDatasetColumnCheck> => {
      const field = dataset.metricField[fieldIndex];
      const column = dataset.metricStore.columns[fieldIndex];
      if (field === undefined || column === undefined || column.length !== rowCount) {
        throw new Error(`Dataset field ${fieldIndex} is missing or has an invalid row count`);
      }
      const values = Array.from({ length: rowCount }, (_, rowIndex) =>
        canonicalMetricValue(column, rowIndex),
      );
      const firstValue = values[0];
      const middleValue = values[Math.floor(values.length / 2)];
      const lastValue = values[values.length - 1];
      if (firstValue === undefined || middleValue === undefined || lastValue === undefined) {
        throw new Error(`Dataset field ${fieldIndex} has no values`);
      }
      return {
        field,
        fieldIndex,
        valueSha256: await sha256Json(values),
        nanCount: values.filter((value) => value === "NaN").length,
        firstValue,
        middleValue,
        lastValue,
      };
    }),
  );

  return {
    rowCount,
    fieldCount: dataset.metricField.length,
    columnCount: dataset.metricStore.columns.length,
    allColumnLengthsMatch: dataset.metricStore.columns.every(
      (column) => column.length === rowCount,
    ),
    treeSha256: await sha256Json(dataset.metricFieldTree),
    fieldListSha256: await sha256Json(dataset.metricField),
    columnChecks,
  };
};
