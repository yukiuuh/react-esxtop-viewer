import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  BUILD_BUDGET_DEFINITION,
  BUILD_BUDGET_SCHEMA_VERSION,
  collectBundleAssets,
  createBuildBudgetReport,
  createCanonicalBuildEnvironment,
  measureProductionBuild,
  parseBuildBudgetCliOptions,
  parseBuildBudgetBaseline,
  resolveBuildRevision,
  totalBundleSize,
  writeBuildBudgetReport,
  type BuildBudgetBaseline,
  type BuildMeasurement,
} from "./build-budget";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

const temporaryDirectory = async (): Promise<string> => {
  const path = await mkdtemp(join(tmpdir(), "esxtop-build-budget-"));
  temporaryDirectories.push(path);
  return path;
};

const measurement = (bytes: number, durationMs = 12.5): BuildMeasurement => ({
  schemaVersion: BUILD_BUDGET_SCHEMA_VERSION,
  generatedAt: "2026-09-02T00:00:00.000Z",
  revision: "current",
  definition: BUILD_BUDGET_DEFINITION,
  metrics: { "bundle.size.bytes": bytes, "build.durationMs": durationMs },
  files: [{ path: "index.js", sizeBytes: bytes }],
});

const baseline = (bytes: number): BuildBudgetBaseline => ({
  ...measurement(bytes),
  kind: "baseline",
  revision: "c9",
});

describe("build bundle accounting", () => {
  test("sums uncompressed regular files recursively under dist/assets", async () => {
    const root = await temporaryDirectory();
    const assets = join(root, "dist", "assets");
    await mkdir(join(assets, "nested"), { recursive: true });
    await Promise.all([
      writeFile(join(assets, "app.js"), "123"),
      writeFile(join(assets, "nested", "style.css"), "12345"),
      writeFile(join(root, "dist", "index.html"), "not counted"),
    ]);

    const files = await collectBundleAssets(assets);

    expect(files).toEqual([
      { path: "app.js", sizeBytes: 3 },
      { path: "nested/style.css", sizeBytes: 5 },
    ]);
    expect(totalBundleSize(files)).toBe(8);
  });

  test("records the baseline delta without enforcing a size threshold", () => {
    expect(createBuildBudgetReport(measurement(100), baseline(100)).budget).toMatchObject({
      baselineBundleSizeBytes: 100,
      deltaBytes: 0,
      withinBaseline: true,
    });
    expect(createBuildBudgetReport(measurement(101), baseline(100)).budget).toMatchObject({
      baselineBundleSizeBytes: 100,
      deltaBytes: 1,
      withinBaseline: false,
    });
  });

  test("rejects missing, empty, and non-regular asset trees", async () => {
    const root = await temporaryDirectory();
    const missing = join(root, "missing");
    await expect(collectBundleAssets(missing)).rejects.toThrow("is missing");

    const empty = join(root, "empty");
    await mkdir(empty);
    await expect(collectBundleAssets(empty)).rejects.toThrow("is empty");

    const irregular = join(root, "irregular");
    await mkdir(irregular);
    await symlink("missing-target", join(irregular, "asset-link"));
    await expect(collectBundleAssets(irregular)).rejects.toThrow("only regular files");
  });
});

describe("canonical production measurement", () => {
  test("forces the empty base path and removes performance instrumentation variables", () => {
    const environment = createCanonicalBuildEnvironment({
      BASE_PATH: "/pages/",
      VITE_ESXTOP_PERF: "1",
      VITE_ESXTOP_PERF_BUILD_ID: "test",
      KEEP_ME: "yes",
    });

    expect(environment["BASE_PATH"]).toBe("");
    expect(environment["VITE_ESXTOP_PERF"]).toBe("0");
    expect(environment["VITE_ESXTOP_PERF_BUILD_ID"]).toBe("");
    expect(environment["KEEP_ME"]).toBe("yes");
  });

  test("resolves report revisions without requiring Git in the Docker image", () => {
    const unavailableGit = (): string => {
      throw new Error("git is unavailable");
    };

    expect(resolveBuildRevision("/workspace", " explicit ", {}, unavailableGit)).toBe("explicit");
    expect(
      resolveBuildRevision("/workspace", null, { GITHUB_SHA: " ci-sha " }, unavailableGit),
    ).toBe("ci-sha");
    expect(resolveBuildRevision("/workspace", null, {}, unavailableGit)).toBe("working-tree");
    expect(() => resolveBuildRevision("/workspace", "  ", {}, unavailableGit)).toThrow(
      "must not be empty",
    );
  });

  test("propagates build failures before inspecting a stale or missing output tree", async () => {
    const root = await temporaryDirectory();

    await expect(
      measureProductionBuild(root, "revision", async () => {
        throw new Error("build exploded");
      }),
    ).rejects.toThrow("build exploded");
  });

  test("reports a finite non-negative build duration", async () => {
    const root = await temporaryDirectory();
    const assets = join(root, "dist", "assets");
    await mkdir(assets, { recursive: true });
    await writeFile(join(assets, "app.js"), "1234");
    const times = [10, 42.5];
    const clock = (): number => times.shift() ?? Number.NaN;

    const result = await measureProductionBuild(root, "revision", async () => undefined, clock);

    expect(result.metrics).toEqual({
      "bundle.size.bytes": 4,
      "build.durationMs": 32.5,
    });
    expect(Number.isFinite(result.metrics["build.durationMs"])).toBe(true);
    expect(result.metrics["build.durationMs"]).toBeGreaterThanOrEqual(0);
  });

  test("rejects invalid clock results", async () => {
    const root = await temporaryDirectory();
    const times = [10, Number.NaN];
    const clock = (): number => times.shift() ?? Number.NaN;

    await expect(
      measureProductionBuild(root, "revision", async () => undefined, clock),
    ).rejects.toThrow("finite non-negative");
  });
});

describe("build budget artifacts", () => {
  test("parses only complete, unique CLI option pairs", () => {
    expect(
      parseBuildBudgetCliOptions(
        ["--baseline", "perf/base.json", "--output", "out/report.json", "--revision", "sha"],
        "/workspace",
      ),
    ).toEqual({
      rootDirectory: "/workspace",
      baselinePath: "/workspace/perf/base.json",
      outputPath: "/workspace/out/report.json",
      revision: "sha",
    });
    expect(() => parseBuildBudgetCliOptions(["--unknown", "value"], "/workspace")).toThrow(
      "Unknown",
    );
    expect(() =>
      parseBuildBudgetCliOptions(
        ["--baseline", "first.json", "--baseline", "second.json"],
        "/workspace",
      ),
    ).toThrow("Duplicate");
    expect(() =>
      parseBuildBudgetCliOptions(["--baseline", "--output", "report.json"], "/workspace"),
    ).toThrow("Missing value");
  });

  test("validates baseline structure and its file-size total", () => {
    const serialized = JSON.stringify(baseline(100));
    expect(parseBuildBudgetBaseline(serialized)).toEqual(baseline(100));

    const inconsistent = { ...baseline(100), metrics: measurement(99).metrics };
    expect(() => parseBuildBudgetBaseline(JSON.stringify(inconsistent))).toThrow(
      "file sizes do not match",
    );
    expect(() => parseBuildBudgetBaseline("{}")).toThrow("does not match");
  });

  test("writes paired JSON and Markdown reports", async () => {
    const root = await temporaryDirectory();
    const output = join(root, "nested", "build.json");
    const report = createBuildBudgetReport(measurement(100, 45.25), baseline(100));

    await writeBuildBudgetReport(report, output);

    expect(JSON.parse(await readFile(output, "utf8"))).toEqual(report);
    const markdown = await readFile(join(root, "nested", "build.md"), "utf8");
    expect(markdown).toContain("Result: RECORDED");
    expect(markdown).toContain("bundle.size.bytes");
    expect(markdown).toContain("Build duration: 45.25 ms");
    expect(markdown).toContain("no size threshold enforced");
  });
});
