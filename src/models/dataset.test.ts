import { describe, expect, test } from "vite-plus/test";
import { createDatasetSource } from "./dataset";

describe("createDatasetSource", () => {
  test("derives a stable ID from file metadata and selection ordinal", () => {
    const file = new File(["data"], "nested/name:sample.csv", {
      lastModified: 1_725_000_000_000,
      type: "text/csv",
    });

    expect(createDatasetSource(file, 3)).toEqual({
      id: "dataset:nested%2Fname%3Asample.csv:4:1725000000000:3",
      fileName: "nested/name:sample.csv",
      size: 4,
      lastModified: 1_725_000_000_000,
      selectionOrdinal: 3,
    });
    expect(createDatasetSource(file, 3).id).toBe(createDatasetSource(file, 3).id);
  });

  test("distinguishes identical file metadata by selection ordinal", () => {
    const file = new File(["same"], "same.csv", {
      lastModified: 123,
      type: "text/csv",
    });

    expect(createDatasetSource(file, 0).id).not.toBe(createDatasetSource(file, 1).id);
  });
});
