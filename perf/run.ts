import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Browser } from "@playwright/test";
import { auditTypeHoles, shouldFailTypeHoleAudit } from "../scripts/check-type-holes";
import {
  computeRealDataFingerprint,
  REAL_FIXTURE_EXPECTED_PATH,
  REAL_FIXTURE_PATH,
  type RealDataFingerprint,
} from "../scripts/lib/real-data-fingerprint";
import {
  DEFAULT_SCENARIO_RUN_COUNTS,
  PERF_SCENARIOS,
  SMOKE_SCENARIO_RUN_COUNTS,
  type PerfScenarioDefinition,
  type PerfScenarioMeasurement,
  type ScenarioMetricValue,
  type ScenarioRunResult,
} from "./scenarios";
import { ContainerMemoryPeakMonitor } from "./containerMemory";
import type { CsvHashes, Parser } from "./parserChecks";
import { calculateObservedWorkerConcurrency, createMetricSummary, writePerfReport } from "./report";
import { verifyRuntimeEnvironment } from "./runtimeEnvironment";
import {
  PERF_REPORT_SCHEMA_VERSION,
  PERF_SCENARIO_IDS,
  type PerfBudgetProfile,
  type PerfEnvironment,
  type PerfMetricKey,
  type PerfMetricUnit,
  type PerfRunReport,
  type PerfScenarioId,
  type PerfScenarioReport,
  type TypeHoleAuditReport,
} from "./types";

const DEFAULT_BASE_URL = "http://127.0.0.1:4173";
const SERVER_START_TIMEOUT_MS = 2 * 60 * 1000;
const SERVER_STOP_TIMEOUT_MS = 5_000;
const LAUNCH_ARGS = ["--enable-precise-memory-info"] as const;
const HEADLESS = true;

interface StartedServer {
  readonly process: ChildProcess;
  readonly buildArtifactSha256: string;
}

interface CliOptions {
  readonly outputPath: string;
  readonly baseURL: string;
  readonly budgetProfile: PerfBudgetProfile;
  readonly smoke: boolean;
  readonly compareParsers: boolean;
  readonly scenarioIds: readonly PerfScenarioId[];
}

interface EnvironmentTemplate extends PerfEnvironment {}

export const assertEnforcedTypeHoleAudit = (report: TypeHoleAuditReport): void => {
  if (report.mode !== "enforce") {
    throw new Error("Performance runs require type-hole enforcement");
  }
  if (shouldFailTypeHoleAudit(report)) {
    throw new Error(`Performance run blocked by ${report.findingCount} type holes`);
  }
};

const readArgument = (args: readonly string[], name: string): string | null => {
  const index = args.indexOf(name);
  return index >= 0 ? (args[index + 1] ?? null) : null;
};

const isBudgetProfile = (value: string): value is PerfBudgetProfile =>
  value === "standard" ||
  value === "cancellation" ||
  value === "queue" ||
  value === "column" ||
  value === "tree" ||
  value === "plotly" ||
  value === "all";

const isScenarioId = (value: string): value is PerfScenarioId =>
  PERF_SCENARIO_IDS.some((scenarioId) => scenarioId === value);

const parseOptions = (args: readonly string[]): CliOptions => {
  const requestedProfile = readArgument(args, "--budget-profile") ?? "standard";
  if (!isBudgetProfile(requestedProfile)) {
    throw new Error(`Unsupported budget profile: ${requestedProfile}`);
  }

  const requestedScenarios = readArgument(args, "--scenarios");
  const scenarioIds = requestedScenarios
    ? requestedScenarios.split(",").map((value) => value.trim())
    : [...PERF_SCENARIO_IDS];
  if (!scenarioIds.every(isScenarioId)) {
    throw new Error(`Unsupported scenario list: ${scenarioIds.join(",")}`);
  }

  const requestedBaseURL = process.env["PERF_BASE_URL"]?.trim();
  if (requestedBaseURL) {
    throw new Error(
      "PERF_BASE_URL is not supported: measured reports must use the locally built production artifact",
    );
  }

  return {
    outputPath: readArgument(args, "--output") ?? ".perf/after.json",
    baseURL: DEFAULT_BASE_URL,
    budgetProfile: requestedProfile,
    compareParsers: args.includes("--compare-parsers"),
    smoke: args.includes("--smoke") || process.env["PERF_SMOKE"] === "1",
    scenarioIds,
  };
};

const delay = (durationMs: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, durationMs));

const runWithContainerMemoryPeak = async (
  operation: (measurement: PerfScenarioMeasurement) => Promise<ScenarioRunResult>,
): Promise<ScenarioRunResult> => {
  const monitor = await ContainerMemoryPeakMonitor.start();
  let result: ScenarioRunResult;
  let peakBytes: number;
  try {
    result = await operation({
      resetContainerMemoryPeak: () => monitor.resetPeak(),
    });
  } finally {
    peakBytes = await monitor.stop();
  }

  const metrics = result.metrics.filter((candidate) => candidate.key !== "heap.totalPeak.bytes");
  return {
    metrics: [...metrics, { key: "heap.totalPeak.bytes", unit: "bytes", value: peakBytes }],
  };
};

const UNMEASURED_SCENARIO: PerfScenarioMeasurement = {
  async resetContainerMemoryPeak() {},
};

const waitForServer = async (url: string, server: ChildProcess): Promise<void> => {
  let serverError: Error | null = null;
  const captureServerError = (error: Error): void => {
    serverError = error;
  };
  server.on("error", captureServerError);
  const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
  try {
    while (Date.now() < deadline) {
      if (serverError !== null) throw serverError;
      if (server.exitCode !== null || server.signalCode !== null) {
        throw new Error(
          `Vite server exited before becoming ready (${server.exitCode ?? server.signalCode})`,
        );
      }
      try {
        const response = await fetch(url);
        if (response.ok) return;
      } catch (error) {
        if (!(error instanceof Error)) throw error;
      }
      await delay(250);
    }
  } finally {
    server.off("error", captureServerError);
  }
  throw new Error(`Timed out waiting for Vite server at ${url}`);
};

const isMissingProcess = (error: Error): boolean => "code" in error && error.code === "ESRCH";

const isServerProcessGroupAlive = (server: ChildProcess): boolean => {
  if (server.pid === undefined) return false;

  try {
    process.kill(-server.pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && isMissingProcess(error)) return false;
    throw error;
  }
};

const signalServerProcessGroup = (server: ChildProcess, signal: NodeJS.Signals): void => {
  if (server.pid === undefined) {
    server.kill(signal);
    return;
  }

  try {
    process.kill(-server.pid, signal);
  } catch (error) {
    if (!(error instanceof Error && isMissingProcess(error))) throw error;
  }
};

const waitForServerProcessGroupExit = async (
  server: ChildProcess,
  timeoutMs: number,
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (isServerProcessGroupAlive(server) && Date.now() < deadline) {
    await delay(50);
  }
  return !isServerProcessGroupAlive(server);
};

const closeServerHandles = (server: ChildProcess): void => {
  server.stdout?.removeAllListeners("data");
  server.stderr?.removeAllListeners("data");
  server.stdout?.destroy();
  server.stderr?.destroy();
  server.unref();
};

export const hashBuildArtifact = async (rootDirectory: string): Promise<string> => {
  const hash = createHash("sha256");

  const visit = async (relativeDirectory: string): Promise<void> => {
    const directory = join(rootDirectory, relativeDirectory);
    const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      const relativePath = join(relativeDirectory, entry.name);
      if (entry.isDirectory()) {
        await visit(relativePath);
        continue;
      }
      if (!entry.isFile()) {
        throw new Error(`Unsupported entry in performance build: ${relativePath}`);
      }
      hash.update(relativePath.replace(/\\/gu, "/"), "utf8");
      hash.update("\0");
      hash.update(await readFile(join(rootDirectory, relativePath)));
      hash.update("\0");
    }
  };

  await visit("");
  return hash.digest("hex");
};

// CI runs the candidate harness and browser against two independent source trees.
const appDirectory = resolve(process.env["PERF_APP_DIR"] || ".");

const buildPerformanceApp = async (buildId: string): Promise<string> => {
  const build = spawn("corepack", ["yarn", "build"], {
    cwd: appDirectory,
    env: {
      ...process.env,
      VITE_ESXTOP_PERF: "1",
      VITE_ESXTOP_PERF_BUILD_ID: buildId,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  build.stdout?.on("data", (chunk: Buffer) => process.stdout.write(`[build] ${chunk.toString()}`));
  build.stderr?.on("data", (chunk: Buffer) => process.stderr.write(`[build] ${chunk.toString()}`));

  await new Promise<void>((resolveBuild, rejectBuild) => {
    build.once("error", rejectBuild);
    build.once("exit", (code, signal) => {
      if (code === 0) {
        resolveBuild();
        return;
      }
      rejectBuild(
        new Error(`Performance production build failed (${code ?? signal ?? "unknown"})`),
      );
    });
  });
  return hashBuildArtifact(join(appDirectory, "dist"));
};

const stopServer = async (server: ChildProcess | null): Promise<void> => {
  if (!server) return;

  try {
    if (!isServerProcessGroupAlive(server)) return;

    signalServerProcessGroup(server, "SIGTERM");
    if (await waitForServerProcessGroupExit(server, SERVER_STOP_TIMEOUT_MS)) return;

    signalServerProcessGroup(server, "SIGKILL");
    if (!(await waitForServerProcessGroupExit(server, SERVER_STOP_TIMEOUT_MS))) {
      throw new Error(`Vite process group ${server.pid ?? "unknown"} did not exit after SIGKILL`);
    }
  } finally {
    closeServerHandles(server);
  }
};

const startServer = async (baseURL: string, buildId: string): Promise<StartedServer> => {
  const buildArtifactSha256 = await buildPerformanceApp(buildId);
  const url = new URL(baseURL);
  const server = spawn(
    "corepack",
    ["yarn", "preview", "--host", "0.0.0.0", "--port", url.port || "4173", "--strictPort"],
    {
      cwd: appDirectory,
      detached: true,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  server.stdout?.on("data", (chunk: Buffer) =>
    process.stdout.write(`[preview] ${chunk.toString()}`),
  );
  server.stderr?.on("data", (chunk: Buffer) =>
    process.stderr.write(`[preview] ${chunk.toString()}`),
  );
  try {
    await waitForServer(baseURL, server);
    return { process: server, buildArtifactSha256 };
  } catch (error) {
    await stopServer(server);
    throw error;
  }
};

const verifyServedBuildIdentity = async (
  browser: Browser,
  baseURL: string,
  expectedBuildId: string,
): Promise<void> => {
  const page = await browser.newPage();
  try {
    await page.goto(baseURL, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.__ESXTOP_PERF_DRIVER__));
    const actualBuildId = await page.evaluate(
      () => window.__ESXTOP_PERF_DRIVER__?.buildIdentity() ?? null,
    );
    if (actualBuildId !== expectedBuildId) {
      throw new Error(
        `Served build identity mismatch: expected ${expectedBuildId}, received ${actualBuildId ?? "missing"}`,
      );
    }
  } finally {
    await page.close();
  }
};

const scenarioById = (id: PerfScenarioId): PerfScenarioDefinition => {
  const scenario = PERF_SCENARIOS.find((candidate) => candidate.id === id);
  if (!scenario) throw new Error(`Missing scenario implementation: ${id}`);
  return scenario;
};

const metricIdentity = (value: ScenarioMetricValue): string => `${value.key}:${value.unit}`;

const buildScenarioReport = (
  definition: PerfScenarioDefinition,
  warmupRuns: number,
  results: readonly ScenarioRunResult[],
): PerfScenarioReport => {
  if (results.length === 0) {
    throw new Error(`Scenario ${definition.id} has no measured runs`);
  }

  const identities = new Map<string, { key: PerfMetricKey; unit: PerfMetricUnit }>();
  for (const result of results) {
    for (const value of result.metrics) {
      identities.set(metricIdentity(value), { key: value.key, unit: value.unit });
    }
  }

  const metrics = [...identities.values()]
    .sort((left, right) => left.key.localeCompare(right.key))
    .map(({ key, unit }) => {
      const samples = results.map((result) => {
        const value = result.metrics.find((candidate) => candidate.key === key);
        if (!value) throw new Error(`Scenario ${definition.id} omitted metric ${key}`);
        return value.value;
      });
      return createMetricSummary(key, unit, samples);
    });

  return {
    id: definition.id,
    name: definition.name,
    warmupRuns,
    measuredRuns: results.length,
    metrics,
  };
};

interface Variant {
  parser?: Parser;
  results: ScenarioRunResult[];
  failed?: boolean;
}

const executeScenario = async (
  definition: PerfScenarioDefinition,
  browser: Browser,
  baseURL: string,
  measuredRuns: number,
  compareParsers: boolean,
  onFailure: (label: string, error: Error) => void,
) => {
  const variants: Variant[] = compareParsers
    ? [
        { parser: "wasm", results: [] },
        { parser: "js", results: [] },
      ]
    : [{ results: [] }];
  let reference: CsvHashes | undefined;
  const verify = (hashes: CsvHashes) => {
    reference ??= hashes;
    assert.deepEqual(hashes, reference);
  };
  // Rotate the order so neither parser always runs first. Only warm-ups hash the payload.
  for (let round = 0; round <= measuredRuns; round++) {
    const order = round % 2 ? [...variants].reverse() : [...variants];
    if (!round && compareParsers && definition.id === "R1")
      order.push({ parser: "bytes", results: [] });
    for (const variant of order) {
      if (variant.failed) continue;
      const { parser } = variant;
      const label = definition.id + (parser ? " " + parser : "");
      const run = (measurement: PerfScenarioMeasurement) =>
        definition.run(
          browser,
          baseURL,
          REAL_FIXTURE_PATH,
          parser
            ? { ...measurement, parserCheck: { parser, ...(round ? {} : { verify }) } }
            : measurement,
        );
      try {
        console.log(
          `[perf] ${label} ${round ? "measured " + round + "/" + measuredRuns : "warm-up"}`,
        );
        if (round) variant.results.push(await runWithContainerMemoryPeak(run));
        else await run(UNMEASURED_SCENARIO);
      } catch (error) {
        variant.failed = true;
        onFailure(label, error instanceof Error ? error : new Error(String(error)));
      }
    }
  }
  return variants.filter((v) => !v.failed);
};

const readJson = async <Value>(path: string): Promise<Value> =>
  JSON.parse(await readFile(path, "utf8")) as Value;

const readOptionalTextFile = async (path: string): Promise<string | null> =>
  readFile(path, "utf8").catch(() => null);

const readGitMetadata = async (
  rootDirectory: string,
): Promise<{ readonly directory: string; readonly head: string } | null> => {
  const dotGitPath = join(rootDirectory, ".git");
  const directHead = await readOptionalTextFile(join(dotGitPath, "HEAD"));
  if (directHead !== null) return { directory: dotGitPath, head: directHead };

  const dotGitFile = await readOptionalTextFile(dotGitPath);
  if (dotGitFile === null) return null;
  const match = /^gitdir:\s*(.+)$/imu.exec(dotGitFile.trim());
  const configuredDirectory = match?.[1]?.trim();
  if (!configuredDirectory) return null;
  const directory = isAbsolute(configuredDirectory)
    ? configuredDirectory
    : resolve(dirname(dotGitPath), configuredDirectory);
  const head = await readOptionalTextFile(join(directory, "HEAD"));
  return head === null ? null : { directory, head };
};

const revisionFromPackedRefs = (contents: string, refName: string): string | null => {
  for (const rawLine of contents.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith("^")) continue;
    const separator = line.indexOf(" ");
    if (separator < 1 || line.slice(separator + 1).trim() !== refName) continue;
    const revision = line.slice(0, separator).trim();
    if (revision.length > 0) return revision;
  }
  return null;
};

export const resolveRevision = async (
  rootDirectory = process.cwd(),
  explicitRevision = process.env["PERF_REVISION"],
): Promise<string> => {
  const requestedRevision = explicitRevision?.trim();
  if (requestedRevision) return requestedRevision;

  const metadata = await readGitMetadata(rootDirectory);
  if (metadata === null) return "working-tree";
  const head = metadata.head.trim();
  if (!head.startsWith("ref:")) return head || "working-tree";

  const refName = head.slice("ref:".length).trim();
  if (refName.length === 0) return "working-tree";
  const looseRevision = (await readOptionalTextFile(join(metadata.directory, refName)))?.trim();
  if (looseRevision) return looseRevision;
  const packedRefs = await readOptionalTextFile(join(metadata.directory, "packed-refs"));
  return packedRefs === null
    ? "working-tree"
    : (revisionFromPackedRefs(packedRefs, refName) ?? "working-tree");
};

const main = async (): Promise<void> => {
  const options = parseOptions(process.argv.slice(2));
  const typeHoleAudit = await auditTypeHoles({ rootDirectory: appDirectory, mode: "enforce" });
  assertEnforcedTypeHoleAudit(typeHoleAudit);
  const expected = await readJson<RealDataFingerprint>(REAL_FIXTURE_EXPECTED_PATH);
  const actualFingerprint = await computeRealDataFingerprint();
  if (JSON.stringify(actualFingerprint) !== JSON.stringify(expected)) {
    throw new Error("Real-data fixture does not match " + REAL_FIXTURE_EXPECTED_PATH);
  }
  const environmentTemplate = await readJson<EnvironmentTemplate>("perf/environment.json");
  await verifyRuntimeEnvironment(environmentTemplate);
  if (environmentTemplate.nodeVersion !== process.version) {
    throw new Error(
      `Reference Node.js mismatch: expected ${environmentTemplate.nodeVersion}, received ${process.version}`,
    );
  }

  if (
    environmentTemplate.headless !== HEADLESS ||
    JSON.stringify(environmentTemplate.launchArgs) !== JSON.stringify(LAUNCH_ARGS)
  ) {
    throw new Error("Reference browser launch configuration does not match the performance runner");
  }
  const explicitRevision = process.env["PERF_REVISION"]?.trim();
  if (environmentTemplate.profile === "reference-chromium" && !explicitRevision) {
    throw new Error("Reference performance runs require an explicit PERF_REVISION");
  }
  if (
    appDirectory !== process.cwd() &&
    (!explicitRevision || environmentTemplate.profile === "reference-chromium")
  ) {
    throw new Error(
      "External application trees require a monitoring profile and explicit PERF_REVISION",
    );
  }
  const resolvedRevision = await resolveRevision(appDirectory, explicitRevision);

  const buildId = randomUUID();
  const server = await startServer(options.baseURL, buildId);
  let browser: Browser | null = null;
  try {
    const launchOptions = { headless: HEADLESS, args: [...LAUNCH_ARGS] };
    browser = await chromium.launch(launchOptions);
    await verifyServedBuildIdentity(browser, options.baseURL, buildId);
    const browserVersion = browser.version();
    const expectedChromiumVersion =
      environmentTemplate.chromiumVersion.match(/\d+\.\d+\.\d+\.\d+/u)?.[0];
    if (expectedChromiumVersion && !browserVersion.includes(expectedChromiumVersion)) {
      throw new Error(
        `Reference Chromium mismatch: expected ${environmentTemplate.chromiumVersion}, received ${browserVersion}`,
      );
    }

    const runCounts = options.smoke ? SMOKE_SCENARIO_RUN_COUNTS : DEFAULT_SCENARIO_RUN_COUNTS;
    const warmupRuns = 1;
    const scenarios: PerfScenarioReport[] = [];
    const failed: string[] = [];
    const typescript: PerfScenarioReport[] = [];
    // The current build must expose both parsers. An external base may only ship TypeScript.
    const dual =
      options.compareParsers &&
      (appDirectory === process.cwd() || (await readdir(appDirectory)).includes("wasm-csv"));
    const onFailure = (label: string, error: Error) => {
      if (environmentTemplate.profile === "reference-chromium") throw error;
      failed.push(label);
      console.error(`[perf] ${label} failed`, error);
    };
    for (const scenarioId of options.scenarioIds) {
      const definition = scenarioById(scenarioId);
      const load = scenarioId === "R1" || scenarioId === "R2";
      const variants = await executeScenario(
        definition,
        browser,
        options.baseURL,
        runCounts[scenarioId],
        dual && load,
        onFailure,
      );
      for (const { parser, results } of variants) {
        const suffix = parser ?? (load && options.compareParsers ? "TS only" : "");
        const label = suffix ? definition.name + " (" + suffix + ")" : definition.name;
        try {
          const report = buildScenarioReport({ ...definition, name: label }, warmupRuns, results);
          if (parser === "js") typescript.push({ ...report, parser });
          else if (parser === "wasm") scenarios.push({ ...report, parser });
          else scenarios.push(report);
        } catch (error) {
          onFailure(
            scenarioId + " " + suffix,
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
    }

    const report: PerfRunReport = {
      schemaVersion: PERF_REPORT_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      commit: resolvedRevision,
      fixture: {
        sha256: actualFingerprint.fixtureSha256,
        fileSizeBytes: actualFingerprint.fileSizeBytes,
        rowCount: actualFingerprint.rowCount,
        fieldCount: actualFingerprint.fieldCount,
      },
      environment: {
        ...environmentTemplate,
        chromiumVersion: browserVersion,
        headless: launchOptions.headless,
        launchArgs: launchOptions.args,
      },
      provenance: {
        baseURL: options.baseURL,
        buildId,
        buildArtifactSha256: server.buildArtifactSha256,
        revisionSource: explicitRevision
          ? "explicit"
          : resolvedRevision === "working-tree"
            ? "unresolved"
            : "repository",
      },
      configuration: {
        columnStorage: "packed-v1",
        warmupRuns,
        scenarioRunCounts: runCounts,
        observedWorkerConcurrency: calculateObservedWorkerConcurrency([
          ...scenarios,
          ...typescript,
        ]),
        budgetProfile: options.budgetProfile,
      },
      scenarios,
      ...(options.compareParsers
        ? { parserComparison: { defaultParser: dual ? "wasm" : "ts-only", typescript } }
        : {}),
      typeHoleAudit,
    };

    await writePerfReport(report, options.outputPath);
    console.log(`[perf] wrote ${options.outputPath}`);
    if (failed.length) throw new Error("Failed scenarios: " + failed.join(", "));
  } finally {
    await browser?.close();
    await stopServer(server.process);
  }
};

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  main().catch((error) => {
    console.error(
      error instanceof Error ? (error.stack ?? error.message) : "Performance run failed",
    );
    process.exitCode = 1;
  });
}
