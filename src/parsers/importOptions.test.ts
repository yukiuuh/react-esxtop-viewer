import { expect, test } from "vite-plus/test";
import { csvImportOptions } from "./importOptions";

test("defaults each CSV preference independently", () => {
  expect(csvImportOptions({})).toEqual({
    parser: "wasm",
    compression: "auto",
    parallelism: "auto",
    blockSizeMiB: "auto",
  });
  expect(
    csvImportOptions({ parser: "js", compression: "best", parallelism: "off", blockSizeMiB: "64" }),
  ).toEqual({ parser: "js", compression: "best", parallelism: "off", blockSizeMiB: 64 });
  for (const blockSizeMiB of ["", "16MB", 0, -1, 4096, NaN, Infinity, "constructor"]) {
    expect(csvImportOptions({ compression: "off", parallelism: "on", blockSizeMiB })).toEqual({
      parser: "wasm",
      compression: "off",
      parallelism: "on",
      blockSizeMiB: "auto",
    });
  }
  expect(
    csvImportOptions({
      parser: "invalid",
      parallelism: "yes",
      compression: "true",
      blockSizeMiB: 8,
    }),
  ).toEqual({
    parser: "wasm",
    compression: "auto",
    parallelism: "auto",
    blockSizeMiB: 8,
  });
});
