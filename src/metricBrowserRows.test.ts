import { describe, expect, test } from "vite-plus/test";
import { buildMetricBrowserRows } from "./metricBrowserRows";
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
    expect(new Set(roots.map((row) => row.id)).size).toBe(2);
    expect(metrics.map((row) => row.node.path)).toEqual([
      "Host > CPU > Usage",
      "Host > CPU > Usage",
    ]);
    expect(new Set(metrics.map((row) => row.id)).size).toBe(2);
    expect(metrics.every((row) => row.isSelectable)).toBe(true);
  });
});
