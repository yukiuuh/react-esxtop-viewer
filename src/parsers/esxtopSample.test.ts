import { createHash } from "node:crypto";
import { beforeAll, describe, expect, test } from "vite-plus/test";
import { readRealDataFields } from "../../scripts/lib/real-data-fingerprint";
import expectedFingerprint from "../../tests/fixtures/esxtop_sample.expected.json";
import { computeEsxtopFieldTree } from "./esxtopTree";

describe("esxtop sample fixture", () => {
  let fields: string[];
  beforeAll(async () => {
    fields = await readRealDataFields();
  });

  test("is anonymized and still parseable", () => {
    const serialized = fields.join(",");

    expect(fields[1]).toContain("\\esxtop-host.local\\");
    expect(serialized).not.toMatch(/\\[^\\]+\.lab\\/);
    expect(serialized).not.toMatch(/\b[A-Za-z][A-Za-z0-9_-]*\.\d{4,}\b/);
  });

  test("still exercises group and vcpu field splitting", () => {
    const tree = computeEsxtopFieldTree(fields);
    const rootNames = tree.children.map((node) => node.id);

    expect(createHash("sha256").update(JSON.stringify(tree), "utf8").digest("hex")).toBe(
      expectedFingerprint.treeSha256,
    );

    expect(rootNames).toContain("esxtop-host.local");

    const host = tree.children.find((node) => node.id === "esxtop-host.local");
    const groupCpu = host?.children.find((node) => node.id === "Group Cpu");
    const vcpu = host?.children.find((node) => node.id === "Vcpu");

    expect(groupCpu?.children.some((node) => node.id.includes("entity"))).toBe(true);
    expect(vcpu?.children.some((node) => node.id.includes("entity"))).toBe(true);
  });
});
