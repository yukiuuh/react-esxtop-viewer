import { describe, expect, test } from "vite-plus/test";
import { computeEsxtopFieldTree } from "./esxtopTree";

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
