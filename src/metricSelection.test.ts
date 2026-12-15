import { describe, expect, test } from "vite-plus/test";
import {
  createMetricSelection,
  retainExpandedRows,
  datasetTreeRowKey,
  isSameMetricSelection,
  metricSelectionKey,
  metricSelectionKeyFromParts,
  resolveMetricSelection,
} from "./metricSelection";
import { buildMetricColumnStore } from "./models/dataset";
import type { Dataset } from "./models/dataset";
import { filterTree } from "./TreeNode";
import type { TreeNode } from "./TreeNode";

const metricNode: TreeNode = {
  id: "Usage",
  field_index: 1,
  children: [],
  path: "Host > CPU > Usage",
};

describe("metric selection identity", () => {
  test("combines the dataset ID and node path", () => {
    const first = createMetricSelection("dataset:first", metricNode);
    const second = createMetricSelection("dataset:second", metricNode);

    expect(metricSelectionKey(first)).not.toBe(metricSelectionKey(second));
    expect(isSameMetricSelection(first, second)).toBe(false);
  });

  test("does not collide when IDs and paths contain separators", () => {
    const first = { datasetId: "dataset|first", nodePath: "CPU" };
    const second = { datasetId: "dataset", nodePath: "first|CPU" };

    expect(metricSelectionKey(first)).not.toBe(metricSelectionKey(second));
    expect(metricSelectionKeyFromParts("ab", "c")).not.toBe(metricSelectionKeyFromParts("a", "bc"));
  });

  test("keeps dataset roots distinct from metric rows", () => {
    const selection = createMetricSelection("dataset:first", metricNode);

    expect(datasetTreeRowKey(selection.datasetId)).not.toBe(metricSelectionKey(selection));
  });

  test("preserves expanded rows for surviving dataset IDs, including nested paths", () => {
    const first = datasetTreeRowKey("dataset:first", "Host > CPU");
    const second = datasetTreeRowKey("dataset:second");
    const expanded = new Set([first, second]);
    expect(retainExpandedRows(expanded, new Set(["dataset:first", "dataset:second", "new"]))).toBe(
      expanded,
    );
    expect(retainExpandedRows(expanded, new Set(["dataset:first"]))).toEqual(new Set([first]));
  });

  test("resolves the requested dataset when display names and node paths are identical", () => {
    const createDataset = (id: string, fieldIndex: number): Dataset => ({
      source: {
        id,
        fileName: "same-name.csv",
        size: 1,
        lastModified: 2,
        selectionOrdinal: fieldIndex - 1,
      },
      format: "esxtop",
      metricFieldTree: {
        id: "root",
        field_index: -1,
        path: "",
        children: [{ ...metricNode, field_index: fieldIndex }],
      },
      metricField: ["Timestamp", "First", "Second"],
      metricStore: buildMetricColumnStore([["t1", 10, 20]]),
    });
    const first = createDataset("dataset:first", 1);
    const second = createDataset("dataset:second", 2);
    const secondNode = second.metricFieldTree.children[0];
    if (!secondNode) {
      throw new Error("Second dataset metric node is missing");
    }

    const resolved = resolveMetricSelection(
      [first, second],
      createMetricSelection(second.source.id, secondNode),
    );

    expect(resolved?.dataset).toBe(second);
    expect(resolved?.node.field_index).toBe(2);
    expect(resolved?.dataset.metricStore.getColumn(2)?.[0]).toBe(20);
  });

  test("resolves a filtered group selection against the canonical dataset tree", () => {
    const group: TreeNode = {
      id: "CPU",
      field_index: -1,
      path: "Host > CPU",
      children: [
        { ...metricNode },
        {
          id: "Ready",
          field_index: 2,
          children: [],
          path: "Host > CPU > Ready",
        },
      ],
    };
    const dataset: Dataset = {
      source: {
        id: "dataset:canonical",
        fileName: "sample.csv",
        size: 1,
        lastModified: 2,
        selectionOrdinal: 0,
      },
      format: "esxtop",
      metricFieldTree: {
        id: "root",
        field_index: -1,
        path: "",
        children: [
          {
            id: "Host",
            field_index: -1,
            path: "Host",
            children: [group],
          },
        ],
      },
      metricField: ["Timestamp", "Usage", "Ready"],
      metricStore: buildMetricColumnStore([["t1", 10, 20]]),
    };
    const filteredGroup = filterTree(dataset.metricFieldTree, "Usage").children[0]?.children[0];
    if (!filteredGroup) {
      throw new Error("Filtered group fixture is missing");
    }

    const resolved = resolveMetricSelection(
      [dataset],
      createMetricSelection(dataset.source.id, filteredGroup),
    );

    expect(filteredGroup.children.map(({ id }) => id)).toEqual(["Usage"]);
    expect(resolved?.node).toBe(group);
    expect(resolved?.node.children.map(({ id }) => id)).toEqual(["Usage", "Ready"]);
  });
});
