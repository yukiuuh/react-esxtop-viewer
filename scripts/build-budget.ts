import { execFileSync, spawn } from "node:child_process";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const BUILD_BUDGET_SCHEMA_VERSION = 1 as const;

export interface BuildBudgetDefinition {
  readonly command: "vp build";
  readonly mode: "production";
  readonly basePath: "";
  readonly performanceInstrumentation: false;
  readonly assetsDirectory: "dist/assets";
  readonly sizeAccounting: "uncompressed regular-file byte total";
}

export interface BuildBudgetMetrics {
  readonly "bundle.size.bytes": number;
  readonly "build.durationMs": number;
}

export interface BuildAsset {
  readonly path: string;
  readonly sizeBytes: number;
}

export interface BuildMeasurement {
  readonly schemaVersion: typeof BUILD_BUDGET_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly revision: string;
  readonly definition: BuildBudgetDefinition;
  readonly metrics: BuildBudgetMetrics;
  readonly files: readonly BuildAsset[];
}

export interface BuildBudgetBaseline extends BuildMeasurement {
  readonly kind: "baseline";
}

export interface BuildBudgetResult {
  readonly baselineRevision: string;
  readonly baselineBundleSizeBytes: number;
  readonly deltaBytes: number;
  readonly withinBaseline: boolean;
}

export interface BuildBudgetReport extends BuildMeasurement {
  readonly kind: "report";
  readonly budget: BuildBudgetResult;
}

interface BuildBudgetCliOptions {
  readonly rootDirectory: string;
  readonly baselinePath: string;
  readonly outputPath: string;
  readonly revision: string;
}

type JsonPrimitive = boolean | number | string | null;
type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
type JsonObject = { readonly [key: string]: JsonValue };
type BuildCommand = (rootDirectory: string) => Promise<void>;
type Clock = () => number;
type RevisionReader = (rootDirectory: string) => string;

export const BUILD_BUDGET_DEFINITION: BuildBudgetDefinition = {
  command: "vp build",
  mode: "production",
  basePath: "",
  performanceInstrumentation: false,
  assetsDirectory: "dist/assets",
  sizeAccounting: "uncompressed regular-file byte total",
};

const toPortablePath = (path: string): string => path.split(sep).join("/");

const isMissingPathError = (error: Error): boolean => "code" in error && error.code === "ENOENT";

export const createCanonicalBuildEnvironment = (
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv => {
  const environment: NodeJS.ProcessEnv = { ...source, BASE_PATH: "" };
  for (const name of Object.keys(environment)) {
    if (name.startsWith("VITE_ESXTOP_PERF")) delete environment[name];
  }
  // Existing process variables take precedence over Vite's dotenv files. Pin the public flag so
  // an ignored .env.production.local cannot silently turn instrumentation on for this gate.
  environment["VITE_ESXTOP_PERF"] = "0";
  environment["VITE_ESXTOP_PERF_BUILD_ID"] = "";
  return environment;
};

export const runCanonicalProductionBuild = async (rootDirectory: string): Promise<void> => {
  const build = spawn("vp", ["build"], {
    cwd: rootDirectory,
    env: createCanonicalBuildEnvironment(process.env),
    stdio: "inherit",
  });

  await new Promise<void>((resolveBuild, rejectBuild) => {
    build.once("error", rejectBuild);
    build.once("exit", (code, signal) => {
      if (code === 0) {
        resolveBuild();
        return;
      }
      rejectBuild(new Error(`Production build failed (${code ?? signal ?? "unknown"})`));
    });
  });
};

export const collectBundleAssets = async (assetsDirectory: string): Promise<readonly BuildAsset[]> => {
  let root;
  try {
    root = await lstat(assetsDirectory);
  } catch (error) {
    if (error instanceof Error && isMissingPathError(error)) {
      throw new Error(`Bundle assets directory is missing: ${assetsDirectory}`);
    }
    throw error;
  }
  if (!root.isDirectory()) {
    throw new Error(`Bundle assets path is not a directory: ${assetsDirectory}`);
  }

  const files: BuildAsset[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
        continue;
      }
      if (!entry.isFile()) {
        throw new Error(
          `Bundle assets must contain only regular files and directories: ${toPortablePath(relative(assetsDirectory, path))}`,
        );
      }
      const file = await lstat(path);
      if (!file.isFile() || !Number.isSafeInteger(file.size) || file.size < 0) {
        throw new Error(
          `Invalid regular file in bundle assets: ${toPortablePath(relative(assetsDirectory, path))}`,
        );
      }
      files.push({ path: toPortablePath(relative(assetsDirectory, path)), sizeBytes: file.size });
    }
  };

  await visit(assetsDirectory);
  if (files.length === 0) {
    throw new Error(`Bundle assets directory is empty: ${assetsDirectory}`);
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  return files;
};

export const totalBundleSize = (files: readonly BuildAsset[]): number => {
  const total = files.reduce((sum, file) => sum + file.sizeBytes, 0);
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new RangeError("Bundle byte total must be a non-negative safe integer");
  }
  return total;
};

const assertDuration = (durationMs: number): number => {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    throw new RangeError("Build duration must be a finite non-negative number");
  }
  return durationMs;
};

export const measureProductionBuild = async (
  rootDirectory: string,
  revision: string,
  runBuild: BuildCommand = runCanonicalProductionBuild,
  clock: Clock = () => performance.now(),
): Promise<BuildMeasurement> => {
  const start = clock();
  await runBuild(rootDirectory);
  const durationMs = assertDuration(clock() - start);
  const files = await collectBundleAssets(join(rootDirectory, BUILD_BUDGET_DEFINITION.assetsDirectory));

  return {
    schemaVersion: BUILD_BUDGET_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    revision,
    definition: BUILD_BUDGET_DEFINITION,
    metrics: {
      "bundle.size.bytes": totalBundleSize(files),
      "build.durationMs": durationMs,
    },
    files,
  };
};

const isJsonObject = (value: JsonValue): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFiniteNonNegative = (value: JsonValue | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const isBuildBudgetDefinition = (value: JsonValue | undefined): boolean =>
  value !== undefined &&
  isJsonObject(value) &&
  value["command"] === BUILD_BUDGET_DEFINITION.command &&
  value["mode"] === BUILD_BUDGET_DEFINITION.mode &&
  value["basePath"] === BUILD_BUDGET_DEFINITION.basePath &&
  value["performanceInstrumentation"] === BUILD_BUDGET_DEFINITION.performanceInstrumentation &&
  value["assetsDirectory"] === BUILD_BUDGET_DEFINITION.assetsDirectory &&
  value["sizeAccounting"] === BUILD_BUDGET_DEFINITION.sizeAccounting;

const isBuildAsset = (value: JsonValue): boolean =>
  isJsonObject(value) &&
  typeof value["path"] === "string" &&
  isFiniteNonNegative(value["sizeBytes"]) &&
  Number.isSafeInteger(value["sizeBytes"]);

const isBuildBudgetBaselineValue = (
  value: JsonValue,
): value is JsonValue & BuildBudgetBaseline => {
  if (!isJsonObject(value)) return false;
  const metrics = value["metrics"];
  const files = value["files"];
  return (
    value["schemaVersion"] === BUILD_BUDGET_SCHEMA_VERSION &&
    value["kind"] === "baseline" &&
    typeof value["generatedAt"] === "string" &&
    !Number.isNaN(Date.parse(value["generatedAt"])) &&
    typeof value["revision"] === "string" &&
    value["revision"].length > 0 &&
    isBuildBudgetDefinition(value["definition"]) &&
    metrics !== undefined &&
    isJsonObject(metrics) &&
    isFiniteNonNegative(metrics["bundle.size.bytes"]) &&
    Number.isSafeInteger(metrics["bundle.size.bytes"]) &&
    isFiniteNonNegative(metrics["build.durationMs"]) &&
    Array.isArray(files) &&
    files.length > 0 &&
    files.every(isBuildAsset)
  );
};

export const parseBuildBudgetBaseline = (
  contents: string,
  sourceName = "build budget baseline",
): BuildBudgetBaseline => {
  const value = JSON.parse(contents) as JsonValue;
  if (!isBuildBudgetBaselineValue(value)) {
    throw new TypeError(
      `${sourceName} does not match build budget baseline schema version ${BUILD_BUDGET_SCHEMA_VERSION}`,
    );
  }
  if (totalBundleSize(value.files) !== value.metrics["bundle.size.bytes"]) {
    throw new Error(`${sourceName} file sizes do not match bundle.size.bytes`);
  }
  return value;
};

export const createBuildBudgetReport = (
  measurement: BuildMeasurement,
  baseline: BuildBudgetBaseline,
): BuildBudgetReport => {
  const currentBytes = measurement.metrics["bundle.size.bytes"];
  const maximumBytes = baseline.metrics["bundle.size.bytes"];
  return {
    ...measurement,
    kind: "report",
    budget: {
      baselineRevision: baseline.revision,
      baselineBundleSizeBytes: maximumBytes,
      deltaBytes: currentBytes - maximumBytes,
      withinBaseline: currentBytes <= maximumBytes,
    },
  };
};

const formatDuration = (durationMs: number): string => `${durationMs.toFixed(2)} ms`;

export const formatBuildBudgetMarkdown = (report: BuildBudgetReport): string =>
  [
    "# esxtop build budget report",
    "",
    `- Generated: ${report.generatedAt}`,
    `- Revision: \`${report.revision}\``,
    `- Canonical build: \`${report.definition.command}\`, production, \`BASE_PATH=${report.definition.basePath}\`, performance instrumentation disabled`,
    `- Build duration: ${formatDuration(report.metrics["build.durationMs"])}`,
    "- Result: RECORDED (bundle size is observational; it is not a pass/fail gate)",
    "",
    "| Status | Metric | Baseline revision | Baseline bytes | Current bytes | Delta bytes |",
    "|---|---|---|---:|---:|---:|",
    `| RECORDED | bundle.size.bytes | \`${report.budget.baselineRevision}\` | ${report.budget.baselineBundleSizeBytes} | ${report.metrics["bundle.size.bytes"]} | ${report.budget.deltaBytes} |`,
    "",
    "The bundle metric is the uncompressed byte total of regular files under `dist/assets/**`; the previous baseline and delta are recorded for visibility, with no size threshold enforced. Build duration is reported but is not budgeted.",
    "",
  ].join("\n");

const markdownPathFor = (jsonPath: string): string => {
  const extension = extname(jsonPath);
  return extension.length === 0 ? `${jsonPath}.md` : `${jsonPath.slice(0, -extension.length)}.md`;
};

export const writeBuildBudgetReport = async (
  report: BuildBudgetReport,
  jsonPath: string,
): Promise<void> => {
  const markdownPath = markdownPathFor(jsonPath);
  await Promise.all([
    mkdir(dirname(jsonPath), { recursive: true }),
    mkdir(dirname(markdownPath), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8"),
    writeFile(markdownPath, formatBuildBudgetMarkdown(report), "utf8"),
  ]);
};

const BUILD_BUDGET_CLI_ARGUMENTS = ["--root", "--baseline", "--output", "--revision"] as const;

const parseCliArguments = (args: readonly string[]): ReadonlyMap<string, string> => {
  const supportedArguments = new Set<string>(BUILD_BUDGET_CLI_ARGUMENTS);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    if (name === undefined || !supportedArguments.has(name)) {
      throw new Error(`Unknown build budget argument: ${name ?? "<missing>"}`);
    }
    if (values.has(name)) throw new Error(`Duplicate build budget argument: ${name}`);

    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for build budget argument: ${name}`);
    }
    values.set(name, value);
  }
  return values;
};

const readGitRevision: RevisionReader = (rootDirectory) =>
  execFileSync("git", ["rev-parse", "HEAD"], { cwd: rootDirectory, encoding: "utf8" }).trim();

export const resolveBuildRevision = (
  rootDirectory: string,
  explicitRevision: string | null,
  environment: NodeJS.ProcessEnv = process.env,
  revisionReader: RevisionReader = readGitRevision,
): string => {
  const requestedRevision = explicitRevision?.trim();
  if (requestedRevision !== undefined && requestedRevision.length > 0) return requestedRevision;
  if (explicitRevision !== null) throw new Error("--revision must not be empty");

  const ciRevision = environment["GITHUB_SHA"]?.trim();
  if (ciRevision !== undefined && ciRevision.length > 0) return ciRevision;

  try {
    const gitRevision = revisionReader(rootDirectory).trim();
    if (gitRevision.length > 0) return gitRevision;
  } catch {
    // The Docker development image intentionally has no Git client. Revision is report metadata;
    // CI still supplies the exact GITHUB_SHA (and can override it with --revision).
  }
  return "working-tree";
};

export const parseBuildBudgetCliOptions = (
  args: readonly string[],
  rootDirectory = process.cwd(),
): BuildBudgetCliOptions => {
  const argumentsByName = parseCliArguments(args);
  const root = resolve(argumentsByName.get("--root") ?? rootDirectory);
  const baseline = argumentsByName.get("--baseline");
  if (baseline === undefined) {
    throw new Error(
      "Usage: build:budget --baseline <baseline.json> [--output <report.json>] [--revision <revision>]",
    );
  }
  return {
    rootDirectory: root,
    baselinePath: resolve(root, baseline),
    outputPath: resolve(root, argumentsByName.get("--output") ?? ".perf/build-budget.json"),
    revision: resolveBuildRevision(root, argumentsByName.get("--revision") ?? null),
  };
};

export const runBuildBudget = async (options: BuildBudgetCliOptions): Promise<BuildBudgetReport> => {
  const baseline = parseBuildBudgetBaseline(
    await readFile(options.baselinePath, "utf8"),
    options.baselinePath,
  );
  const measurement = await measureProductionBuild(options.rootDirectory, options.revision);
  const report = createBuildBudgetReport(measurement, baseline);
  await writeBuildBudgetReport(report, options.outputPath);
  return report;
};

const runCli = async (): Promise<void> => {
  const options = parseBuildBudgetCliOptions(process.argv.slice(2));
  const report = await runBuildBudget(options);
  console.log(
    `RECORDED: bundle.size.bytes ${report.metrics["bundle.size.bytes"]} (baseline ${report.budget.baselineBundleSizeBytes}, delta ${report.budget.deltaBytes >= 0 ? "+" : ""}${report.budget.deltaBytes}); build.durationMs ${report.metrics["build.durationMs"].toFixed(2)} (${relative(options.rootDirectory, options.outputPath)})`,
  );
};

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : "Build budget failed");
    process.exitCode = 1;
  });
}
