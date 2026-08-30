import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { hashBuildArtifact, resolveRevision } from "./run";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const createTemporaryRoot = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), "esxtop-revision-"));
  temporaryDirectories.push(directory);
  return directory;
};

describe("performance report revision resolution", () => {
  test("prefers an explicit PERF_REVISION value", async () => {
    const rootDirectory = await createTemporaryRoot();

    await expect(resolveRevision(rootDirectory, " explicit-revision ")).resolves.toBe(
      "explicit-revision",
    );
  });

  test("reads a detached HEAD without invoking git", async () => {
    const rootDirectory = await createTemporaryRoot();
    await mkdir(join(rootDirectory, ".git"));
    await writeFile(
      join(rootDirectory, ".git", "HEAD"),
      "0123456789abcdef0123456789abcdef01234567\n",
    );

    await expect(resolveRevision(rootDirectory, "")).resolves.toBe(
      "0123456789abcdef0123456789abcdef01234567",
    );
  });

  test("resolves loose and packed symbolic refs", async () => {
    const looseRoot = await createTemporaryRoot();
    await mkdir(join(looseRoot, ".git", "refs", "heads"), { recursive: true });
    await writeFile(join(looseRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(
      join(looseRoot, ".git", "refs", "heads", "main"),
      "1111111111111111111111111111111111111111\n",
    );

    const packedRoot = await createTemporaryRoot();
    await mkdir(join(packedRoot, ".git"));
    await writeFile(join(packedRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(
      join(packedRoot, ".git", "packed-refs"),
      [
        "# pack-refs with: peeled fully-peeled sorted",
        "2222222222222222222222222222222222222222 refs/heads/main",
        "3333333333333333333333333333333333333333 refs/tags/release",
      ].join("\n"),
    );

    await expect(resolveRevision(looseRoot, "")).resolves.toBe(
      "1111111111111111111111111111111111111111",
    );
    await expect(resolveRevision(packedRoot, "")).resolves.toBe(
      "2222222222222222222222222222222222222222",
    );
  });

  test("supports a .git file and only then falls back to working-tree", async () => {
    const rootDirectory = await createTemporaryRoot();
    const metadataDirectory = join(rootDirectory, "metadata");
    await mkdir(metadataDirectory);
    await writeFile(join(rootDirectory, ".git"), "gitdir: metadata\n");
    await writeFile(join(metadataDirectory, "HEAD"), "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n");

    await expect(resolveRevision(rootDirectory, "")).resolves.toBe(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    await expect(resolveRevision(await createTemporaryRoot(), "")).resolves.toBe("working-tree");
  });
});

describe("performance build artifact identity", () => {
  test("hashes sorted relative paths and file contents deterministically", async () => {
    const rootDirectory = await createTemporaryRoot();
    await mkdir(join(rootDirectory, "assets"));
    await writeFile(join(rootDirectory, "index.html"), "index");
    await writeFile(join(rootDirectory, "assets", "app.js"), "version-one");

    const first = await hashBuildArtifact(rootDirectory);
    const second = await hashBuildArtifact(rootDirectory);
    expect(first).toMatch(/^[a-f0-9]{64}$/u);
    expect(second).toBe(first);

    await writeFile(join(rootDirectory, "assets", "app.js"), "version-two");
    await expect(hashBuildArtifact(rootDirectory)).resolves.not.toBe(first);
  });
});
