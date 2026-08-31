import { describe, expect, test } from "vite-plus/test";
import { TreeNode } from "../TreeNode";
import { perfCollector } from "../perf/collector";
import { LoadProgressEvent } from "./loadProgress";
import { FileLoadError, loadFiles } from "./fileLoadService";

const createTree = (): TreeNode => ({
  id: "root",
  field_index: -1,
  path: "",
  children: [],
});

describe("loadFiles", () => {
  test("returns datasets and metrics in the same file order", async () => {
    const parser = {
      format: "esxtop" as const,
      canParse: async () => true,
      parse: async (file: File) => ({
        fields: ["Timestamp", `${file.name}-metric`],
        fieldTree: createTree(),
        rows: [["t1", "1"]],
      }),
    };

    const result = await loadFiles(
      [
        new File(["a"], "first.csv", { type: "text/csv" }),
        new File(["b"], "second.csv", { type: "text/csv" }),
      ],
      { parsers: [parser] },
    );

    expect(result.datasets.map((dataset) => dataset.source.fileName)).toEqual([
      "first.csv",
      "second.csv",
    ]);
    expect(result.datasets.map((dataset) => dataset.source.selectionOrdinal)).toEqual([0, 1]);
    expect(result.metrics.map((metric) => metric.fileName)).toEqual(["first.csv", "second.csv"]);
  });

  test("keeps same-name files as independent datasets", async () => {
    perfCollector.reset("same-name-files");
    const parser = {
      format: "esxtop" as const,
      canParse: async () => true,
      parse: async (file: File) => {
        const marker = await file.text();
        return {
          fields: ["Timestamp", `${marker}-metric`],
          fieldTree: createTree(),
          rows: [["t1", "1"]],
        };
      },
    };
    const files = [
      new File(["first"], "same-name.csv", { lastModified: 100, type: "text/csv" }),
      new File(["second"], "same-name.csv", { lastModified: 100, type: "text/csv" }),
    ];

    const result = await loadFiles(files, { parsers: [parser] });

    expect(result.datasets).toHaveLength(2);
    expect(result.datasets.map((dataset) => dataset.source.fileName)).toEqual([
      "same-name.csv",
      "same-name.csv",
    ]);
    expect(result.datasets.map((dataset) => dataset.source.id)).toEqual([
      "dataset:same-name.csv:5:100:0",
      "dataset:same-name.csv:6:100:1",
    ]);
    expect(result.datasets[0]?.metricField).toEqual(["Timestamp", "first-metric"]);
    expect(result.datasets[1]?.metricField).toEqual(["Timestamp", "second-metric"]);
    expect(
      perfCollector
        .snapshot()
        .durations.filter(({ phase }) => phase === "main.commitDataset")
        .map(({ datasetId }) => datasetId),
    ).toEqual(result.datasets.map(({ source }) => source.id));
  });

  test("keeps selection order when parsers finish out of order", async () => {
    let finishFirstFile: (() => void) | undefined;
    const firstFileGate = new Promise<void>((resolve) => {
      finishFirstFile = resolve;
    });
    const parser = {
      format: "esxtop" as const,
      canParse: async () => true,
      parse: async (file: File) => {
        if (file.name === "first.csv") {
          await firstFileGate;
        } else {
          finishFirstFile?.();
        }
        return {
          fields: ["Timestamp", `${file.name}-metric`],
          fieldTree: createTree(),
          rows: [["t1", "1"]],
        };
      },
    };

    const result = await loadFiles(
      [
        new File(["first"], "first.csv", { type: "text/csv" }),
        new File(["second"], "second.csv", { type: "text/csv" }),
      ],
      { parsers: [parser] },
    );

    expect(result.datasets.map(({ source }) => [source.fileName, source.selectionOrdinal])).toEqual(
      [
        ["first.csv", 0],
        ["second.csv", 1],
      ],
    );
  });

  test("emits detecting and parse progress events", async () => {
    const progressStages: string[] = [];
    const parser = {
      format: "esxtop" as const,
      canParse: async () => true,
      parse: async (file: File, onProgress?: (event: LoadProgressEvent) => void) => {
        onProgress?.({
          fileName: file.name,
          stage: "read-header",
          message: "reading",
        });

        return {
          fields: ["Timestamp", "CPU"],
          fieldTree: createTree(),
          rows: [["t1", "1"]],
        };
      },
    };

    const result = await loadFiles([new File(["a"], "sample.csv", { type: "text/csv" })], {
      parsers: [parser],
      onProgress(event) {
        progressStages.push(event.stage);
      },
    });

    expect(progressStages).toEqual(["detect", "read-header"]);
    expect(result.metrics[0]?.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "resolve parser",
          progressEvents: 1,
        }),
        expect.objectContaining({
          label: "parse dataset",
          progressEvents: 1,
        }),
      ]),
    );
  });

  test("wraps parser failures with their typed load metric", async () => {
    const parser = {
      format: "esxtop" as const,
      canParse: () => true,
      parse: () => Promise.reject(new Error("broken CSV")),
    };

    try {
      await loadFiles([new File(["bad"], "broken.csv", { type: "text/csv" })], {
        parsers: [parser],
      });
      throw new Error("Expected loadFiles to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(FileLoadError);
      if (!(error instanceof FileLoadError)) {
        throw error;
      }

      expect(error.message).toBe("broken CSV");
      expect(error.originalError.message).toBe("broken CSV");
      expect(error.metric).toMatchObject({
        fileName: "broken.csv",
        fileSize: 3,
        status: "error",
        errorMessage: "broken CSV",
      });
    }
  });
});
