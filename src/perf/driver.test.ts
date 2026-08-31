import { describe, expect, test } from "vite-plus/test";
import type { TreeNode } from "../TreeNode";
import { findPerfMetricNode } from "./driver";

const leaf = (id: string, fieldIndex: number, parentPath: string): TreeNode => ({
  id,
  field_index: fieldIndex,
  path: `${parentPath} > ${id}`,
  children: [],
});

describe("findPerfMetricNode", () => {
  const singleSeriesGroup: TreeNode = {
    id: "Single",
    field_index: -1,
    path: "Host > Single",
    children: [leaf("Usage", 1, "Host > Single")],
  };
  const multiSeriesGroup: TreeNode = {
    id: "Multi",
    field_index: -1,
    path: "Host > Multi",
    children: [leaf("Usage", 2, "Host > Multi"), leaf("Ready", 3, "Host > Multi")],
  };
  const root: TreeNode = {
    id: "root",
    field_index: -1,
    path: "",
    children: [singleSeriesGroup, multiSeriesGroup],
  };

  test("finds chartable leaves through the shared predicate", () => {
    expect(findPerfMetricNode(root, "leaf")?.path).toBe("Host > Single > Usage");
  });

  test("keeps the group scenario on a multi-series chartable node", () => {
    expect(findPerfMetricNode(root, "group")).toBe(multiSeriesGroup);
  });

  test("does not classify a chartable metric branch as the leaf scenario", () => {
    const nestedLeaf = leaf("Nested", 5, "Host > Branch");
    const metricBranch: TreeNode = {
      id: "Branch",
      field_index: 4,
      path: "Host > Branch",
      children: [nestedLeaf],
    };

    expect(findPerfMetricNode(metricBranch, "leaf")).toBe(nestedLeaf);
  });
});
