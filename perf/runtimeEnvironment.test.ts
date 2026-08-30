import { describe, expect, test } from "vite-plus/test";
import {
  RuntimeEnvironment,
  RuntimeEnvironmentMismatchError,
  RuntimeEnvironmentSource,
  parseOsReleasePrettyName,
  readRuntimeEnvironment,
  verifyRuntimeEnvironment,
} from "./runtimeEnvironment";

const reference: RuntimeEnvironment = {
  os: "Debian GNU/Linux 12 (bookworm)",
  cpu: "Intel(R) Xeon(R) Gold 6140 CPU @ 2.30GHz",
  logicalCpuCount: 8,
  memoryBytes: 12 * 1024 * 1024 * 1024,
  sharedMemoryBytes: 2 * 1024 * 1024 * 1024,
  nodeVersion: "v24.4.1",
};

const createSource = (memoryMax = String(reference.memoryBytes)): RuntimeEnvironmentSource => ({
  readTextFile: async (path) => {
    if (path === "/etc/os-release") {
      return 'NAME="Debian GNU/Linux"\nPRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n';
    }
    if (path === "/sys/fs/cgroup/memory.max") return memoryMax;
    throw new Error(`Unexpected path: ${path}`);
  },
  cpuModels: () => [reference.cpu, reference.cpu],
  logicalCpuCount: () => reference.logicalCpuCount,
  totalMemoryBytes: () => 32 * 1024 * 1024 * 1024,
  sharedMemoryBytes: async () => reference.sharedMemoryBytes,
  nodeVersion: () => reference.nodeVersion,
});

describe("formal performance runtime environment", () => {
  test("parses PRETTY_NAME from Debian os-release", () => {
    expect(
      parseOsReleasePrettyName(
        'NAME="Debian GNU/Linux"\nVERSION_ID="12"\nPRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n',
      ),
    ).toBe(reference.os);
  });

  test("reads CPU affinity and the cgroup v2 memory limit", async () => {
    await expect(readRuntimeEnvironment(createSource())).resolves.toEqual(reference);
  });

  test("falls back to os.totalmem when cgroup memory is unlimited", async () => {
    const environment = await readRuntimeEnvironment(createSource("max"));

    expect(environment.memoryBytes).toBe(32 * 1024 * 1024 * 1024);
  });

  test("returns the actual environment after a successful verification", async () => {
    await expect(verifyRuntimeEnvironment(reference, createSource())).resolves.toEqual(reference);
  });

  test("reports every mismatched field with expected and actual values", async () => {
    const source = createSource(String(8 * 1024 * 1024 * 1024));
    const mismatchedSource: RuntimeEnvironmentSource = {
      ...source,
      cpuModels: () => ["Different CPU"],
      logicalCpuCount: () => 4,
      sharedMemoryBytes: async () => 1024 * 1024 * 1024,
      nodeVersion: () => "v22.0.0",
    };

    let captured: Error | null = null;
    try {
      await verifyRuntimeEnvironment(reference, mismatchedSource);
    } catch (error) {
      if (error instanceof Error) captured = error;
    }

    expect(captured).toBeInstanceOf(RuntimeEnvironmentMismatchError);
    expect(captured?.message).toContain('cpu: expected "Intel(R) Xeon(R) Gold 6140');
    expect(captured?.message).toContain("logicalCpuCount: expected 8, received 4");
    expect(captured?.message).toContain("memoryBytes: expected 12884901888, received 8589934592");
    expect(captured?.message).toContain(
      "sharedMemoryBytes: expected 2147483648, received 1073741824",
    );
    expect(captured?.message).toContain('nodeVersion: expected "v24.4.1", received "v22.0.0"');
  });
});
