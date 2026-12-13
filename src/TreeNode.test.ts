import { describe, expect, test } from "vite-plus/test";
import {
  TreeNode,
  chartableChildNodes,
  filterTree,
  findTreeNodeByPath,
  isChartableNode,
} from "./TreeNode";

const tree: TreeNode = {
  id: "root",
  field_index: -1,
  path: "",
  children: [
    {
      id: "CPU",
      field_index: -1,
      path: "CPU",
      children: [
        {
          id: "Usage",
          field_index: 1,
          path: "CPU > Usage",
          children: [],
        },
      ],
    },
    {
      id: "Memory",
      field_index: -1,
      path: "Memory",
      children: [
        {
          id: "Consumed",
          field_index: 2,
          path: "Memory > Consumed",
          children: [],
        },
      ],
    },
  ],
};

describe("filterTree", () => {
  test("returns original tree for short filters", () => {
    expect(filterTree(tree, "c")).toBe(tree);
    expect(filterTree(tree, "cp")).toBe(tree);
  });

  test("keeps matching branches for lowercase case-insensitive search", () => {
    const filtered = filterTree(tree, "consumed");

    expect(filtered.children.map((node) => node.id)).toEqual(["Memory"]);
    expect(filtered.children[0]?.children[0]?.id).toBe("Consumed");
  });

  test("uses case-sensitive search when filter has uppercase letters", () => {
    const filtered = filterTree(tree, "uSage");

    expect(filtered.children).toHaveLength(0);
  });

  test("reuses matching subtrees without changing the source or a previous search", () => {
    const group = filterTree(tree, "cpu");
    const leaf = filterTree(tree, "Consumed");
    expect(group.children).toHaveLength(1);
    expect(group.children[0]).toBe(tree.children[0]);
    expect(leaf.children[0]?.children[0]).toBe(tree.children[1]?.children[0]);
    expect(filterTree(tree, "root")).toBe(tree);
    expect(tree.children).toHaveLength(2);
  });

  test("keeps the root but skips unnamed branches even when their children match", () => {
    const unnamed = { ...tree, id: "" };
    expect(filterTree({ ...tree, children: [unnamed] }, "usage")).toEqual({
      ...tree,
      children: [],
    });
  });
});

describe("tree selection helpers", () => {
  test("finds a node by its stable path", () => {
    expect(findTreeNodeByPath(tree, "Memory > Consumed")?.field_index).toBe(2);
    expect(findTreeNodeByPath(tree, "Memory > Missing")).toBeNull();
  });

  test("does not confuse sibling paths with a shared prefix", () => {
    const cpu = tree.children[0];
    if (!cpu) {
      throw new Error("CPU fixture node is missing");
    }
    const cpuGroup: TreeNode = {
      id: "CPU Group",
      field_index: 3,
      path: "CPU Group",
      children: [],
    };
    const rootWithSharedPrefix = {
      ...tree,
      children: [cpu, cpuGroup],
    };

    expect(findTreeNodeByPath(rootWithSharedPrefix, "CPU Group")).toBe(cpuGroup);
  });

  test("treats a positive-index leaf as chartable", () => {
    const leaf = tree.children[0]?.children[0];

    expect(leaf && isChartableNode(leaf)).toBe(true);
  });

  test("treats a positive-index branch as its own chartable metric", () => {
    expect(
      isChartableNode({
        id: "Metric",
        field_index: 3,
        path: "Host > Metric",
        children: [
          {
            id: "Nested",
            field_index: -1,
            path: "Host > Metric > Nested",
            children: [],
          },
        ],
      }),
    ).toBe(true);
  });

  test("treats a group with direct chartable leaves as chartable", () => {
    const cpu = tree.children[0];

    expect(cpu && isChartableNode(cpu)).toBe(true);
    expect(cpu && chartableChildNodes(cpu).map((node) => node.id)).toEqual(["Usage"]);
  });

  test("rejects containers without direct chartable leaves", () => {
    expect(isChartableNode(tree)).toBe(false);
    expect(
      isChartableNode({
        id: "Timestamp",
        field_index: 0,
        path: "Timestamp",
        children: [],
      }),
    ).toBe(false);
    expect(
      isChartableNode({
        id: "Empty",
        field_index: -1,
        path: "Empty",
        children: [],
      }),
    ).toBe(false);
  });
});
