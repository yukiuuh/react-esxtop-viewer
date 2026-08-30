import { readFile, statfs } from "node:fs/promises";
import { availableParallelism, cpus, totalmem } from "node:os";
import type { PerfEnvironment } from "./types";

const OS_RELEASE_PATH = "/etc/os-release";
const CGROUP_V2_MEMORY_MAX_PATH = "/sys/fs/cgroup/memory.max";
const SHARED_MEMORY_PATH = "/dev/shm";

export type RuntimeEnvironment = Pick<
  PerfEnvironment,
  "os" | "cpu" | "logicalCpuCount" | "memoryBytes" | "sharedMemoryBytes" | "nodeVersion"
>;

export type RuntimeEnvironmentField = keyof RuntimeEnvironment;

export interface RuntimeEnvironmentMismatch {
  readonly field: RuntimeEnvironmentField;
  readonly expected: string | number;
  readonly actual: string | number;
}

export interface RuntimeEnvironmentSource {
  readTextFile(path: string): Promise<string>;
  cpuModels(): readonly string[];
  logicalCpuCount(): number;
  totalMemoryBytes(): number;
  sharedMemoryBytes(): Promise<number>;
  nodeVersion(): string;
}

const defaultSource: RuntimeEnvironmentSource = {
  readTextFile: (path) => readFile(path, "utf8"),
  cpuModels: () => cpus().map((cpu) => cpu.model),
  logicalCpuCount: () => availableParallelism(),
  totalMemoryBytes: () => totalmem(),
  sharedMemoryBytes: async () => {
    const statistics = await statfs(SHARED_MEMORY_PATH);
    return statistics.bsize * statistics.blocks;
  },
  nodeVersion: () => process.version,
};

const unquoteOsReleaseValue = (value: string): string => {
  const trimmed = value.trim();
  if (trimmed.length < 2) return trimmed;

  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first !== '"' && first !== "'") || last !== first) return trimmed;

  const inner = trimmed.slice(1, -1);
  return first === '"' ? inner.replace(/\\([\\"$`])/gu, "$1") : inner;
};

export const parseOsReleasePrettyName = (contents: string): string => {
  for (const line of contents.split(/\r?\n/gu)) {
    const separator = line.indexOf("=");
    if (separator < 0 || line.slice(0, separator).trim() !== "PRETTY_NAME") continue;

    const prettyName = unquoteOsReleaseValue(line.slice(separator + 1));
    if (prettyName.length > 0) return prettyName;
  }

  throw new Error(`${OS_RELEASE_PATH} does not define a non-empty PRETTY_NAME`);
};

const readCgroupMemoryLimit = async (source: RuntimeEnvironmentSource): Promise<number | null> => {
  const contents = await source.readTextFile(CGROUP_V2_MEMORY_MAX_PATH).catch(() => null);
  if (contents === null || contents.trim() === "max") return null;

  const memoryBytes = Number(contents.trim());
  return Number.isSafeInteger(memoryBytes) && memoryBytes > 0 ? memoryBytes : null;
};

const readCpuModel = (source: RuntimeEnvironmentSource): string => {
  const models = [
    ...new Set(
      source
        .cpuModels()
        .map((model) => model.trim())
        .filter(Boolean),
    ),
  ];
  if (models.length === 0) throw new Error("os.cpus() did not report a CPU model");
  return models.join(" / ");
};

const positiveInteger = (value: number, label: string): number => {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer, received ${value}`);
  }
  return value;
};

export const readRuntimeEnvironment = async (
  source: RuntimeEnvironmentSource = defaultSource,
): Promise<RuntimeEnvironment> => {
  const [osRelease, cgroupMemoryBytes, sharedMemoryBytes] = await Promise.all([
    source.readTextFile(OS_RELEASE_PATH),
    readCgroupMemoryLimit(source),
    source.sharedMemoryBytes(),
  ]);

  return {
    os: parseOsReleasePrettyName(osRelease),
    cpu: readCpuModel(source),
    logicalCpuCount: positiveInteger(source.logicalCpuCount(), "os.availableParallelism()"),
    memoryBytes: cgroupMemoryBytes ?? positiveInteger(source.totalMemoryBytes(), "os.totalmem()"),
    sharedMemoryBytes: positiveInteger(sharedMemoryBytes, `${SHARED_MEMORY_PATH} capacity`),
    nodeVersion: source.nodeVersion(),
  };
};

const RUNTIME_ENVIRONMENT_FIELDS: readonly RuntimeEnvironmentField[] = [
  "os",
  "cpu",
  "logicalCpuCount",
  "memoryBytes",
  "sharedMemoryBytes",
  "nodeVersion",
];

export const findRuntimeEnvironmentMismatches = (
  expected: RuntimeEnvironment,
  actual: RuntimeEnvironment,
): readonly RuntimeEnvironmentMismatch[] => {
  const mismatches: RuntimeEnvironmentMismatch[] = [];
  for (const field of RUNTIME_ENVIRONMENT_FIELDS) {
    if (expected[field] !== actual[field]) {
      mismatches.push({ field, expected: expected[field], actual: actual[field] });
    }
  }
  return mismatches;
};

const formatMismatchValue = (value: string | number): string =>
  typeof value === "string" ? JSON.stringify(value) : String(value);

export class RuntimeEnvironmentMismatchError extends Error {
  override readonly name = "RuntimeEnvironmentMismatchError";
  readonly mismatches: readonly RuntimeEnvironmentMismatch[];

  constructor(mismatches: readonly RuntimeEnvironmentMismatch[]) {
    const details = mismatches
      .map(
        ({ field, expected, actual }) =>
          `- ${field}: expected ${formatMismatchValue(expected)}, received ${formatMismatchValue(actual)}`,
      )
      .join("\n");
    super(`Runtime environment does not match the reference:\n${details}`);
    this.mismatches = [...mismatches];
  }
}

export const assertRuntimeEnvironment = (
  expected: RuntimeEnvironment,
  actual: RuntimeEnvironment,
): void => {
  const mismatches = findRuntimeEnvironmentMismatches(expected, actual);
  if (mismatches.length > 0) throw new RuntimeEnvironmentMismatchError(mismatches);
};

export const verifyRuntimeEnvironment = async (
  expected: RuntimeEnvironment,
  source: RuntimeEnvironmentSource = defaultSource,
): Promise<RuntimeEnvironment> => {
  const actual = await readRuntimeEnvironment(source);
  assertRuntimeEnvironment(expected, actual);
  return actual;
};
