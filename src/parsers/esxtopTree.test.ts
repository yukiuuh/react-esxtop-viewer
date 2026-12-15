import { describe, expect, test } from "vite-plus/test";
import { filterTree, findTreeNodeByPath } from "../TreeNode";
import {
  buildEsxtopTreeIndex,
  computeEsxtopFieldTree,
  materializeEsxtopTree,
  materializeFieldNames,
} from "./esxtopTree";

test("preserves paths, duplicates and first indexes when the child table grows", () => {
  const paths = Array.from({ length: 70 }, (_, i) =>
    ["host", "cpu", ...Array.from({ length: 12 }, (_, level) => i + "-" + level), "usage"].join(
      "\\",
    ),
  );
  const fields = ["Time", ...paths, ...paths.slice().reverse()];
  const index = buildEsxtopTreeIndex(fields);
  const root = materializeEsxtopTree(index, fields.length);
  const cpu = root.children[0]?.children[0];
  expect(cpu?.children).toHaveLength(paths.length);
  for (const [i, path] of paths.entries()) {
    expect(findTreeNodeByPath(root, path.split("\\").join(" > "))?.field_index).toBe(i + 1);
  }
  expect(materializeFieldNames(index.ids, index.fieldParts, fields.length)).toEqual(fields);
});

test("rejects invalid metadata before an unopened branch can be accessed", () => {
  const fields = ["Timestamp", "\\Host\\CPU\\Usage", "\\Host\\Memory\\Used"];
  const index = buildEsxtopTreeIndex(fields);
  const last = index.nodeFieldIndexes.length - 1;
  for (const [indexes, invalid] of [
    [index.nodeIdStringIndexes, index.ids.length],
    [index.nodeFieldIndexes, fields.length],
    [index.nodeParentIndexes, last],
  ] as const) {
    const saved = indexes[last] as number;
    indexes[last] = invalid;
    expect(() => materializeEsxtopTree(index, fields.length)).toThrow("invalid node metadata");
    indexes[last] = saved;
  }
});

test("searching an unopened tree reuses matching subtrees and respects the original order", () => {
  const tree = computeEsxtopFieldTree([
    "Timestamp",
    "\\Host\\CPU\\Usage",
    "\\Other\\Memory\\Usage",
    "\\Host\\Disk\\IOPS",
    "\\Host\\CPU\\Wait",
    "\\Host\\Vcpu(0:vm)\\Usage",
    "\\Host\\Memory\\Usage",
  ]);
  const usage = filterTree(tree, "usage");
  const group = filterTree(tree, "cpu");
  const originalChildren = tree.children;
  const plain = structuredClone(tree);
  expect(tree.children).toBe(originalChildren);
  expect(usage).toEqual(filterTree(plain, "usage"));
  expect(group).toEqual(filterTree(plain, "cpu"));
  expect(filterTree(tree, "uSage").children).toEqual([]);
  expect(filterTree(tree, "root")).toBe(tree);
  expect(findTreeNodeByPath(group, "Host > CPU")).toBe(tree.children[0]?.children[0]);
  expect(findTreeNodeByPath(usage, "Host > Memory > Usage")).toBe(
    findTreeNodeByPath(tree, "Host > Memory > Usage"),
  );
  expect(findTreeNodeByPath(usage, "Host > CPU > Wait")).toBeNull();
  expect(findTreeNodeByPath(group, "Host > CPU > Wait")?.field_index).toBe(4);
});

test("reconstructs exact field names independently of how the tree splits and merges paths", () => {
  const fields = [
    "時刻",
    "\\Host\\Vcpu(0:vm:1:cpu)\\% Ready",
    "\\Host\\Vcpu(0:vm:1:cpu)\\Usage(%)",
    "\\Host\\Vcpu(0:vm:1:cpu)\\% Ready",
    "\\別のホスト\\CPU\\Usage(%)",
    "\\Host\\",
    "root",
    "",
  ];
  const { ids, fieldParts } = buildEsxtopTreeIndex(fields);
  expect(fieldParts[2]).toBe(fieldParts[4]);
  expect(fieldParts[5]).toBe(fieldParts[9]);
  expect(materializeFieldNames(ids, fieldParts, fields.length)).toEqual(fields);
  expect(() => materializeFieldNames(ids, fieldParts, fields.length - 1)).toThrow("field count");
});

describe("computeEsxtopFieldTree", () => {
  test("builds nested nodes for esxtop fields", () => {
    const tree = computeEsxtopFieldTree([
      "Timestamp",
      "\\Host\\CPU\\Usage(%)",
      "\\Host\\CPU\\Ready(%)",
    ]);

    expect(tree).toStrictEqual({
      id: "root",
      field_index: -1,
      children: [
        {
          id: "Host",
          field_index: -1,
          children: [
            {
              id: "CPU",
              field_index: -1,
              children: [
                {
                  id: "Usage",
                  field_index: -1,
                  children: [
                    {
                      id: "%",
                      field_index: 1,
                      children: [],
                      path: "Host > CPU > Usage > %",
                    },
                  ],
                  path: "Host > CPU > Usage",
                },
                {
                  id: "Ready",
                  field_index: -1,
                  children: [
                    {
                      id: "%",
                      field_index: 2,
                      children: [],
                      path: "Host > CPU > Ready > %",
                    },
                  ],
                  path: "Host > CPU > Ready",
                },
              ],
              path: "Host > CPU",
            },
          ],
          path: "Host",
        },
      ],
      path: "",
    });
  });

  test("splits virtual disk and vcpu nodes using esxtop rules", () => {
    const tree = computeEsxtopFieldTree([
      "Timestamp",
      "\\Group\\Vcpu\\0:vmname:1:cpu\\Costop(%)",
      "\\Group\\Virtual Disk\\naa.1:READ/s",
    ]);

    const group = tree.children[0];
    expect(group?.id).toBe("Group");

    const vcpu = group?.children.find((node) => node.id === "Vcpu");
    expect(vcpu?.children[0]?.id).toBe("0:vmname");
    expect(vcpu?.children[0]?.children[0]?.id).toBe("1:cpu");

    const virtualDisk = group?.children.find((node) => node.id === "Virtual Disk");
    expect(virtualDisk?.children[0]?.id).toBe("naa.1");
    expect(virtualDisk?.children[0]?.children[0]?.id).toBe("READ/s");
  });

  test("keeps the correct category for adjacent, nonadjacent and short prefixes", () => {
    const tree = computeEsxtopFieldTree([
      "Timestamp",
      "\\Host\\Vcpu(0:vm:1:cpu)\\% Run",
      "\\Host\\Vcpu(0:vm:1:cpu)\\Time(%)",
      "\\Host\\Network Port(Port:A:B)\\Link Speed (Mb/s)",
      "\\Host\\Vcpu(0:vm:1:cpu)\\% Ready",
      "\\Host\\Vcpu(0:vm:1:cpu)\\% Run",
      "\\Host\\Memory Overcommit (1 Min)",
      "\\Host\\Vcpu(0:vm)",
    ]);
    const host = tree.children[0];
    const cpu = host?.children[0]?.children[0]?.children[0];
    expect(cpu?.children.map((n) => [n.path, n.field_index])).toEqual([
      ["Host > Vcpu > 0:vm > 1:cpu > % Run", 1],
      ["Host > Vcpu > 0:vm > 1:cpu > Time", -1],
      ["Host > Vcpu > 0:vm > 1:cpu > % Ready", 4],
    ]);
    expect(cpu?.children[1]?.children[0]?.field_index).toBe(2);
    expect(host?.children[1]?.children[0]?.children[0]?.children[0]?.path).toBe(
      "Host > Network Port > Port > A:B > Link Speed (Mb/s)",
    );
    expect(host?.children[2]?.path).toBe("Host > Memory Overcommit (1 Min)");
    expect(host?.children[0]?.children[1]?.children[0]?.path).toBe("Host > Vcpu >  > 0:vm");
  });

  test("bounds progress notifications while still reporting completion", () => {
    const progress: number[] = [];
    const fields = Array.from({ length: 22345 }, (_, i) => `Host\\CPU\\${i % 8}`);
    computeEsxtopFieldTree(fields, (percent) => progress.push(percent));
    expect(progress.length).toBeLessThanOrEqual(101);
    expect(progress.at(-1)).toBe(100);
  });

  test("preserves first-seen order and field indexes for shared and duplicate paths", () => {
    const tree = computeEsxtopFieldTree([
      "Timestamp",
      "\\Host\\First",
      "\\Host\\First\\Child",
      "\\Host\\Second\\Child",
      "\\Host\\Second",
      "\\Host\\First",
      "\\Host\\Third",
    ]);

    const host = tree.children[0];
    expect(host?.children.map((node) => node.id)).toEqual(["First", "Second", "Third"]);

    const first = host?.children[0];
    expect(first).toMatchObject({ field_index: 1 });
    expect(first?.children[0]).toMatchObject({
      id: "Child",
      field_index: 2,
      path: "Host > First > Child",
    });

    const second = host?.children[1];
    expect(second).toMatchObject({ field_index: -1 });
    expect(second?.children[0]).toMatchObject({
      id: "Child",
      field_index: 3,
      path: "Host > Second > Child",
    });
  });
});
