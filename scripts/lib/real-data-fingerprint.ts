import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { fileURLToPath } from "node:url";
import type { TreeNode } from "../../src/TreeNode";
import { parseCsvDataLine, parseCsvHeaderLine } from "../../src/parsers/csvFormat";
import { computeEsxtopFieldTree } from "../../src/parsers/esxtopTree";

const READ_CHUNK_BYTES = 16 * 1024 * 1024;
const NAN_VALUE = "NaN";

export const REAL_FIXTURE_PATH = fileURLToPath(
  new URL("../../tests/fixtures/esxtop_sample.csv", import.meta.url),
);
export const REAL_FIXTURE_EXPECTED_PATH = fileURLToPath(
  new URL("../../tests/fixtures/esxtop_sample.expected.json", import.meta.url),
);

export const REPRESENTATIVE_CATEGORIES = [
  "CPU",
  "Memory",
  "Network",
  "Physical Disk",
  "Virtual Disk",
  "Vcpu",
  "Group Cpu",
] as const;

export type RepresentativeCategory = (typeof REPRESENTATIVE_CATEGORIES)[number];

const TREE_CATEGORY_BY_REPRESENTATIVE: Record<RepresentativeCategory, string> = {
  CPU: "Physical Cpu",
  Memory: "Memory",
  Network: "Network Port",
  "Physical Disk": "Physical Disk",
  "Virtual Disk": "Virtual Disk",
  Vcpu: "Vcpu",
  "Group Cpu": "Group Cpu",
};

export interface RealDataColumnCheck {
  field: string;
  fieldIndex: number;
  valueSha256: string;
  nanCount: number;
  firstValue: string;
  middleValue: string;
  lastValue: string;
}

export interface RealDataFingerprint {
  fixtureSha256: string;
  fileSizeBytes: number;
  rowCount: number;
  fieldCount: number;
  zeroColumnCount: number;
  treeSha256: string;
  fieldListSha256: string;
  columnChecks: RealDataColumnCheck[];
}

interface FirstPassResult {
  fixtureSha256: string;
  fileSizeBytes: number;
  rowCount: number;
  fields: string[];
  zeroColumnCount: number;
  treeSha256: string;
  fieldListSha256: string;
  selectedFieldIndexes: number[];
}

type LineVisitor = (line: string, lineIndex: number) => void;

const sha256Json = (value: object): string =>
  createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

const canonicalizeMetricValue = (value: string): string => {
  const parsed = Number.parseFloat(value);
  return Number.isNaN(parsed) ? NAN_VALUE : String(parsed);
};

const visitFileLines = async (
  filePath: string,
  visitLine: LineVisitor,
  rawHash?: Hash,
): Promise<number> => {
  const decoder = new TextDecoder();
  const stream = createReadStream(filePath, { highWaterMark: READ_CHUNK_BYTES });
  let buffer = "";
  let fileSizeBytes = 0;
  let lineIndex = 0;

  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk)) {
      throw new Error(`Expected binary data while reading ${filePath}`);
    }

    fileSizeBytes += chunk.byteLength;
    rawHash?.update(chunk);

    const decoded = buffer + decoder.decode(chunk, { stream: true });
    let lineStart = 0;
    let newlineIndex = decoded.indexOf("\n", lineStart);

    while (newlineIndex >= 0) {
      visitLine(decoded.slice(lineStart, newlineIndex), lineIndex);
      lineIndex += 1;
      lineStart = newlineIndex + 1;
      newlineIndex = decoded.indexOf("\n", lineStart);
    }

    buffer = decoded.slice(lineStart);
  }

  // This intentionally mirrors the worker: it does not synthesize a row after
  // a terminal newline, but it does parse a final unterminated line.
  if (buffer.length > 0) {
    visitLine(buffer, lineIndex);
  }

  return fileSizeBytes;
};

export const readRealDataFields = async (filePath = REAL_FIXTURE_PATH): Promise<string[]> => {
  const decoder = new TextDecoder();
  const stream = createReadStream(filePath, { highWaterMark: READ_CHUNK_BYTES });
  let header = "";

  try {
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk)) {
        throw new Error(`Expected binary data while reading ${filePath}`);
      }

      const decoded = decoder.decode(chunk, { stream: true });
      const newlineIndex = decoded.indexOf("\n");

      if (newlineIndex >= 0) {
        header += decoded.slice(0, newlineIndex);
        return parseCsvHeaderLine(header);
      }

      header += decoded;
    }
  } finally {
    stream.destroy();
  }

  return parseCsvHeaderLine(header);
};

const collectLeafFieldIndexes = (node: TreeNode, indexes: number[]): void => {
  if (node.children.length === 0) {
    if (node.field_index > 0) {
      indexes.push(node.field_index);
    }
    return;
  }

  for (const child of node.children) {
    collectLeafFieldIndexes(child, indexes);
  }
};

const categoryLeafFieldIndexes = (fieldTree: TreeNode, treeCategory: string): number[] => {
  const indexes: number[] = [];

  for (const hostNode of fieldTree.children) {
    for (const categoryNode of hostNode.children) {
      if (categoryNode.id === treeCategory) {
        collectLeafFieldIndexes(categoryNode, indexes);
      }
    }
  }

  return indexes.sort((left, right) => left - right);
};

const selectRepresentativeFieldIndexes = (
  fields: string[],
  fieldTree: TreeNode,
  fieldHasNumericValue: Uint8Array,
): number[] =>
  REPRESENTATIVE_CATEGORIES.map((category) => {
    const treeCategory = TREE_CATEGORY_BY_REPRESENTATIVE[category];
    const candidates = categoryLeafFieldIndexes(fieldTree, treeCategory);
    const selected = candidates.find((fieldIndex) => fieldHasNumericValue[fieldIndex] === 1);

    if (selected === undefined || fields[selected] === undefined) {
      throw new Error(
        `No numeric leaf field found for representative category ${category} (${treeCategory})`,
      );
    }

    return selected;
  });

const runFirstPass = async (filePath: string): Promise<FirstPassResult> => {
  const fixtureHash = createHash("sha256");
  let fields: string[] | undefined;
  let fieldTree: TreeNode | undefined;
  let fieldHasNumericValue: Uint8Array | undefined;
  let needsStorage: Uint8Array | undefined;
  let rowCount = 0;
  let parsedRowWidth: number | undefined;

  const fileSizeBytes = await visitFileLines(
    filePath,
    (line, lineIndex) => {
      if (lineIndex === 0) {
        fields = parseCsvHeaderLine(line);
        fieldTree = computeEsxtopFieldTree(fields);
        fieldHasNumericValue = new Uint8Array(fields.length);
        needsStorage = new Uint8Array(fields.length);
        return;
      }

      if (!fields || !fieldHasNumericValue || !needsStorage) {
        throw new Error(`CSV header was not parsed before data row ${lineIndex}`);
      }

      const row = parseCsvDataLine(line);
      if (parsedRowWidth === undefined) {
        parsedRowWidth = row.length;
      } else if (row.length !== parsedRowWidth) {
        throw new Error(
          `Inconsistent parsed column count at data row ${rowCount}: expected ${parsedRowWidth}, received ${row.length}`,
        );
      }

      // Preserve the pre-baseline parser contract: esxtop rows end in a comma,
      // and the parser retains that terminal empty value as one extra column.
      if (row.length !== fields.length + 1 || row[row.length - 1] !== "") {
        throw new Error(
          `Data row ${rowCount} does not match the historical parsed width: ${row.length} !== ${fields.length + 1}`,
        );
      }

      for (let fieldIndex = 1; fieldIndex < fields.length; fieldIndex += 1) {
        if (fieldHasNumericValue[fieldIndex] && needsStorage[fieldIndex]) continue;
        const value = Number.parseFloat(row[fieldIndex] ?? "");
        if (!Number.isNaN(value)) fieldHasNumericValue[fieldIndex] = 1;
        if (!Object.is(value, 0)) needsStorage[fieldIndex] = 1;
      }

      rowCount += 1;
    },
    fixtureHash,
  );

  if (!fields || !fieldTree || !fieldHasNumericValue || !needsStorage) {
    throw new Error(`Empty CSV file: ${filePath}`);
  }

  if (rowCount === 0) {
    throw new Error(`CSV fixture has no data rows: ${filePath}`);
  }

  const selectedFieldIndexes = selectRepresentativeFieldIndexes(
    fields,
    fieldTree,
    fieldHasNumericValue,
  );

  return {
    fixtureSha256: fixtureHash.digest("hex"),
    fileSizeBytes,
    rowCount,
    fields,
    // Skip the timestamp. The trailing empty data column always stores NaN.
    zeroColumnCount: needsStorage.subarray(1).reduce((n, used) => n + 1 - used, 0),
    treeSha256: sha256Json(fieldTree),
    fieldListSha256: sha256Json(fields),
    selectedFieldIndexes,
  };
};

const fingerprintSelectedColumns = async (
  filePath: string,
  fields: string[],
  selectedFieldIndexes: number[],
  expectedRowCount: number,
): Promise<RealDataColumnCheck[]> => {
  const valuesByField = selectedFieldIndexes.map((): string[] => []);

  await visitFileLines(filePath, (line, lineIndex) => {
    if (lineIndex === 0) {
      return;
    }

    const row = parseCsvDataLine(line);
    selectedFieldIndexes.forEach((fieldIndex, selectedIndex) => {
      valuesByField[selectedIndex]?.push(canonicalizeMetricValue(row[fieldIndex] ?? ""));
    });
  });

  return selectedFieldIndexes.map((fieldIndex, selectedIndex) => {
    const values = valuesByField[selectedIndex] ?? [];
    if (values.length !== expectedRowCount) {
      throw new Error(
        `Representative field ${fieldIndex} has ${values.length} values; expected ${expectedRowCount}`,
      );
    }

    const firstValue = values[0];
    const middleValue = values[Math.floor(values.length / 2)];
    const lastValue = values[values.length - 1];
    const field = fields[fieldIndex];

    if (
      firstValue === undefined ||
      middleValue === undefined ||
      lastValue === undefined ||
      field === undefined
    ) {
      throw new Error(`Representative field ${fieldIndex} is incomplete`);
    }

    return {
      field,
      fieldIndex,
      valueSha256: sha256Json(values),
      nanCount: values.filter((value) => value === NAN_VALUE).length,
      firstValue,
      middleValue,
      lastValue,
    };
  });
};

/**
 * Computes a complete, memory-bounded fingerprint in two streaming passes.
 *
 * Representative fields are selected deterministically. For each requested
 * category, candidates are the parser tree's real leaf nodes in ascending field
 * index order; the first candidate with at least one non-NaN parsed numeric
 * value in the complete fixture wins. Hashes use compact JSON encoded as UTF-8.
 */
export const computeRealDataFingerprint = async (
  filePath = REAL_FIXTURE_PATH,
): Promise<RealDataFingerprint> => {
  const firstPass = await runFirstPass(filePath);
  const columnChecks = await fingerprintSelectedColumns(
    filePath,
    firstPass.fields,
    firstPass.selectedFieldIndexes,
    firstPass.rowCount,
  );

  return {
    fixtureSha256: firstPass.fixtureSha256,
    fileSizeBytes: firstPass.fileSizeBytes,
    rowCount: firstPass.rowCount,
    fieldCount: firstPass.fields.length,
    zeroColumnCount: firstPass.zeroColumnCount,
    treeSha256: firstPass.treeSha256,
    fieldListSha256: firstPass.fieldListSha256,
    columnChecks,
  };
};
