import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { readContainerMemoryBytes } from "./containerMemory";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

const memoryFile = async (value: string): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), "esxtop-memory-test-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "memory.current");
  await writeFile(path, value, "utf8");
  return path;
};

describe("readContainerMemoryBytes", () => {
  test("reads an unsigned cgroup byte count", async () => {
    await expect(readContainerMemoryBytes(await memoryFile("123456\n"))).resolves.toBe(123456);
  });

  test("rejects malformed and unsafe values", async () => {
    await expect(readContainerMemoryBytes(await memoryFile("max\n"))).rejects.toThrow(
      "Invalid cgroup memory.current value",
    );
    await expect(readContainerMemoryBytes(await memoryFile("9007199254740992\n"))).rejects.toThrow(
      "outside the safe integer range",
    );
  });
});
