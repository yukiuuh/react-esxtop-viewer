import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { auditTypeHoles, resolveTypeHoleMode, shouldFailTypeHoleAudit } from "./check-type-holes";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("type-hole audit", () => {
  test("reports type keywords, assertions, ambient shims, and suppressions", async () => {
    const rootDirectory = await mkdtemp(join(tmpdir(), "esxtop-type-holes-"));
    temporaryDirectories.push(rootDirectory);
    const sourceDirectory = join(rootDirectory, "src");
    await mkdir(sourceDirectory);
    await Promise.all([
      writeFile(
        join(sourceDirectory, "sample.ts"),
        [
          "const value: any = 1;",
          "const text = value as unknown as string;",
          "// @ts-expect-error fixture",
          "console.log(text);",
        ].join("\n"),
      ),
      writeFile(join(sourceDirectory, "shim.d.ts"), 'declare module "untyped-package";\n'),
    ]);

    const report = await auditTypeHoles({ rootDirectory, mode: "audit" });

    expect(report.findingCount).toBe(6);
    expect(report.counts).toEqual(
      expect.arrayContaining([
        { rule: "any-keyword", count: 1 },
        { rule: "unknown-keyword", count: 1 },
        { rule: "as-unknown", count: 1 },
        { rule: "double-assertion", count: 1 },
        { rule: "bare-ambient-module", count: 1 },
        { rule: "ts-expect-error", count: 1 },
      ]),
    );
    expect(shouldFailTypeHoleAudit(report)).toBe(false);
    expect(
      shouldFailTypeHoleAudit({
        ...report,
        mode: "enforce",
        findingCount: 1,
        findings: report.findings.slice(0, 1),
      }),
    ).toBe(true);
    expect(
      shouldFailTypeHoleAudit({ ...report, mode: "enforce", findingCount: 0, findings: [] }),
    ).toBe(false);
  });

  test("defaults the command-line gate to enforce mode", () => {
    expect(resolveTypeHoleMode([])).toBe("enforce");
    expect(resolveTypeHoleMode(["--mode", "enforce"])).toBe("enforce");
    expect(resolveTypeHoleMode(["--mode", "audit"])).toBe("audit");
    expect(resolveTypeHoleMode(["--mode", "audit", "--enforce"])).toBe("enforce");
    expect(() => resolveTypeHoleMode(["--mode", "unsupported"])).toThrow(
      "Unsupported type-hole mode: unsupported",
    );
  });
});
