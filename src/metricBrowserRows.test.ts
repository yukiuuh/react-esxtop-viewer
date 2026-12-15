import { describe, expect, test } from "vite-plus/test";
import { buildMetricBrowserRows, collectExpandedMetricRowIds } from "./metricBrowserRows";
import { buildMetricColumnStore } from "./models/dataset";
import type { Dataset, DatasetId } from "./models/dataset";
import { datasetTreeRowKey } from "./metricSelection";

const createDataset = (id: DatasetId): Dataset => ({
  source: {
    id,
    fileName: "same-name.csv",
    size: 10,
    lastModified: 20,
    selectionOrdinal: id === "dataset:first" ? 0 : 1,
  },
  format: "esxtop",
  metricFieldTree: {
    id: "root",
    field_index: -1,
    path: "",
    children: [
      {
        id: "Usage",
        field_index: 1,
        path: "Host > CPU > Usage",
        children: [],
      },
    ],
  },
  metricField: ["Timestamp", "Host > CPU > Usage"],
  metricStore: buildMetricColumnStore([["t1", 1]]),
});

describe("metric browser rows", () => {
  test("tracks expansion only for branches and keeps their leaves selectable", () => {
    const dataset = createDataset("dataset:first");
    const { id } = dataset.source;
    const branch = {
      id: "CPU",
      path: "Host > CPU",
      field_index: -1,
      children: dataset.metricFieldTree.children,
    };
    const tree = { ...dataset.metricFieldTree, children: [branch] };
    const expanded = new Set([datasetTreeRowKey(id)]);
    collectExpandedMetricRowIds(tree.children, id, expanded);
    expect(expanded.size).toBe(2);

    const rows = buildMetricBrowserRows([{ ...dataset, metricFieldTree: tree }], expanded);
    expect(rows.map((row) => row.isExpanded)).toEqual([true, true, false]);
    expect(rows[2]?.isSelectable).toBe(true);
  });

  test("keeps same-name datasets and their metric rows independent", () => {
    const first = createDataset("dataset:first");
    const second = createDataset("dataset:second");
    const expandedNodes = new Set([
      datasetTreeRowKey(first.source.id),
      datasetTreeRowKey(second.source.id),
    ]);

    const rows = buildMetricBrowserRows([first, second], expandedNodes);
    const roots = rows.filter((row) => row.depth === 0);
    const metrics = rows.filter((row) => row.depth === 1);

    expect(roots.map((row) => row.node.id)).toEqual(["same-name.csv", "same-name.csv"]);
    expect(rows.map(({ position, siblings }) => [position, siblings])).toEqual([
      [1, 2],
      [1, 1],
      [2, 2],
      [1, 1],
    ]);
    expect(new Set(roots.map((row) => row.id)).size).toBe(2);
    expect(metrics.map((row) => row.node.path)).toEqual([
      "Host > CPU > Usage",
      "Host > CPU > Usage",
    ]);
    expect(new Set(metrics.map((row) => row.id)).size).toBe(2);
    expect(metrics.every((row) => row.isSelectable)).toBe(true);
  });
});
