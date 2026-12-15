import type { PerfDurationSample } from "../../perf/types";
import { describe, expect, test, vi } from "vite-plus/test";
import { buildMetricColumnStoreFromColumnMajorBuffer } from "../models/dataset";
import { TreeNode } from "../TreeNode";
import type { FileParser } from "../parsers/types";
import { ParseWorkerError } from "../parsers/workerProtocol";
import { perfCollector } from "../perf/collector";
import { LoadProgressEvent } from "./loadProgress";
import { formatLoadFailure } from "./loadFailure";
import { loadFiles, type LoadFilesOptions, type FileLoadResult } from "./fileLoadService";

const collect = async (files: File[], options: LoadFilesOptions) => {
  const results: FileLoadResult[] = [];
  for await (const result of loadFiles(files, options)) results.push(result);
  return results;
};

const successful = async (files: File[], options: LoadFilesOptions) => {
  const results = await collect(files, options);
  const datasets = results.map((result) => {
    if (result.status === "failure") throw result.originalError;
    return result.dataset;
  });
  return { results, datasets, metrics: results.map((r) => r.metric) };
};

const createTree = (): TreeNode => ({
  id: "root",
  field_index: -1,
  path: "",
  children: [],
});

const createLoadOptions = (
  sessionId = "file-load-test",
): Pick<LoadFilesOptions, "sessionId" | "signal"> => ({
  sessionId,
  signal: new AbortController().signal,
});

describe("loadFiles", () => {
  test("returns datasets and metrics in the same file order", async () => {
    const parser = {
      format: "esxtop" as const,
      canParse: async () => true,
      parse: async (file: File) => ({
        fields: ["Timestamp", `${file.name}-metric`],
        fieldTree: createTree(),
        storage: { type: "rows" as const, rows: [["t1", "1"]] },
      }),
    };

    const result = await successful(
      [
        new File(["a"], "first.csv", { type: "text/csv" }),
        new File(["b"], "second.csv", { type: "text/csv" }),
      ],
      { ...createLoadOptions(), parsers: [parser] },
    );

    expect(result.datasets.map((dataset) => dataset.source.fileName)).toEqual([
      "first.csv",
      "second.csv",
    ]);
    expect(result.datasets.map((dataset) => dataset.source.selectionOrdinal)).toEqual([0, 1]);
    expect(result.metrics.map((metric) => metric.fileName)).toEqual(["first.csv", "second.csv"]);
    expect(result.results.map(({ status }) => status)).toEqual(["success", "success"]);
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
          storage: { type: "rows" as const, rows: [["t1", "1"]] },
        };
      },
    };
    const files = [
      new File(["first"], "same-name.csv", { lastModified: 100, type: "text/csv" }),
      new File(["second"], "same-name.csv", { lastModified: 100, type: "text/csv" }),
    ];

    const result = await successful(files, {
      ...createLoadOptions("same-name-files"),
      parsers: [parser],
    });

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
        .map(({ datasetId, sessionId }) => ({ datasetId, sessionId })),
    ).toEqual(
      result.datasets.map(({ source }) => ({
        datasetId: source.id,
        sessionId: "same-name-files",
      })),
    );
    expect(
      perfCollector
        .snapshot()
        .durations.filter(({ phase }) => phase === "main.columnConversion")
        .map(({ datasetId, sessionId }) => ({ datasetId, sessionId })),
    ).toEqual(
      result.datasets.map(({ source }) => ({
        datasetId: source.id,
        sessionId: "same-name-files",
      })),
    );
  });

  test("records column conversion for row fallback but not final column stores", async () => {
    perfCollector.reset("column-conversion-storage");
    const parser: FileParser = {
      format: "esxtop",
      canParse: async () => true,
      parse: async (file: File) => {
        if (file.name === "fallback.csv") {
          return {
            fields: ["Timestamp", "CPU"],
            fieldTree: createTree(),
            storage: {
              type: "rows",
              rows: [
                ["t1", 1],
                ["t2", 2],
              ],
            },
          };
        }

        const numericSlab = new Float64Array([3, 4]);
        return {
          fields: ["Timestamp", "CPU"],
          fieldTree: createTree(),
          storage: {
            type: "column-store",
            metricStore: buildMetricColumnStoreFromColumnMajorBuffer(
              ["t1", "t2"],
              numericSlab.buffer,
              2,
              2,
            ),
            transferredNumericBytes: numericSlab.byteLength,
          },
        };
      },
    };

    const result = await successful(
      [
        new File(["fallback"], "fallback.csv", { type: "text/csv" }),
        new File(["final"], "final.csv", { type: "text/csv" }),
      ],
      {
        ...createLoadOptions("column-conversion-storage"),
        parsers: [parser],
      },
    );
    const snapshot = perfCollector.snapshot();

    expect(
      snapshot.durations
        .filter(({ phase }) => phase === "main.columnConversion")
        .map(({ datasetId }) => datasetId),
    ).toEqual([result.datasets[0]?.source.id]);
    expect(
      snapshot.durations
        .filter(({ phase }) => phase === "main.commitDataset")
        .map(({ datasetId }) => datasetId),
    ).toEqual(result.datasets.map(({ source }) => source.id));
  });

  test("runs one parser at a time and preserves selection order", async () => {
    let signalFirstFileStarted: (() => void) | undefined;
    const firstFileStarted = new Promise<void>((resolve) => {
      signalFirstFileStarted = resolve;
    });
    let finishFirstFile: (() => void) | undefined;
    const firstFileGate = new Promise<void>((resolve) => {
      finishFirstFile = resolve;
    });
    const startedFiles: string[] = [];
    let activeParsers = 0;
    let maximumActiveParsers = 0;
    const parser = {
      format: "esxtop" as const,
      canParse: async () => true,
      parse: async (file: File) => {
        startedFiles.push(file.name);
        activeParsers += 1;
        maximumActiveParsers = Math.max(maximumActiveParsers, activeParsers);
        if (file.name === "first.csv") {
          signalFirstFileStarted?.();
          await firstFileGate;
        }
        activeParsers -= 1;
        return {
          fields: ["Timestamp", `${file.name}-metric`],
          fieldTree: createTree(),
          storage: { type: "rows" as const, rows: [["t1", "1"]] },
        };
      },
    };

    const files = [
      new File(["first"], "first.csv", { type: "text/csv" }),
      new File(["second"], "second.csv", { type: "text/csv" }),
    ];
    const loadPromise = successful(files, { ...createLoadOptions(), parsers: [parser] });
    await firstFileStarted;

    expect(startedFiles).toEqual(["first.csv"]);
    expect(maximumActiveParsers).toBe(1);

    finishFirstFile?.();
    const result = await loadPromise;

    expect(result.datasets.map(({ source }) => [source.fileName, source.selectionOrdinal])).toEqual(
      [
        ["first.csv", 0],
        ["second.csv", 1],
      ],
    );
    expect(startedFiles).toEqual(["first.csv", "second.csv"]);
    expect(maximumActiveParsers).toBe(1);
  });

  test("emits detecting and parse progress events", async () => {
    const progressStages: string[] = [];
    const parser = {
      format: "esxtop" as const,
      canParse: async () => true,
      parse: async (
        file: File,
        { onProgress }: { onProgress?: (event: LoadProgressEvent) => void },
      ) => {
        onProgress?.({
          fileName: file.name,
          stage: "read-header",
          message: "reading",
        });

        return {
          fields: ["Timestamp", "CPU"],
          fieldTree: createTree(),
          storage: { type: "rows" as const, rows: [["t1", "1"]] },
        };
      },
    };

    const result = await successful([new File(["a"], "sample.csv", { type: "text/csv" })], {
      ...createLoadOptions(),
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

  test("forwards typed parser measurements", async () => {
    const onMeasure = vi.fn<(sample: PerfDurationSample) => void>();
    const parser = {
      format: "esxtop" as const,
      canParse: async () => true,
      parse: async (
        _file: File,
        { onMeasure: emitMeasure }: { onMeasure?: (sample: PerfDurationSample) => void },
      ) => {
        emitMeasure?.({
          phase: "worker.parseRows",
          startedAtMs: 10,
          durationMs: 20,
          sessionId: "file-load-test",
        });
        return {
          fields: ["Timestamp", "CPU"],
          fieldTree: createTree(),
          storage: { type: "rows" as const, rows: [["t1", "1"]] },
        };
      },
    };

    await successful([new File(["a"], "sample.csv", { type: "text/csv" })], {
      ...createLoadOptions(),
      parsers: [parser],
      onMeasure,
    });

    expect(onMeasure).toHaveBeenCalledWith({
      phase: "worker.parseRows",
      startedAtMs: 10,
      durationMs: 20,
      sessionId: "file-load-test",
    });
  });

  test("wraps parser failures with their typed load metric", async () => {
    const parserError = new Error("broken CSV");
    const releaseSession = vi.fn<(options: { sessionId: string; signal: AbortSignal }) => void>();
    const parser = {
      format: "esxtop" as const,
      canParse: () => true,
      parse: () => Promise.reject(parserError),
      releaseSession,
    };

    const [failure] = await collect([new File(["bad"], "broken.csv")], {
      ...createLoadOptions(),
      parsers: [parser],
    });
    expect(failure).toMatchObject({
      status: "failure",
      fileName: "broken.csv",
      selectionOrdinal: 0,
      progress: { stage: "detect" },
      error: { code: "worker-failed", message: "broken CSV", fileName: "broken.csv" },
      metric: { fileName: "broken.csv", fileSize: 3, status: "error", errorMessage: "broken CSV" },
      originalError: parserError,
    });
    expect(releaseSession).toHaveBeenCalledTimes(1);
  });

  test("rejects empty and unsupported files individually before creating a worker", async () => {
    const results = await collect(
      [new File([], "empty.csv"), new File(["text"], "notes.txt")],
      createLoadOptions(),
    );
    expect(results).toMatchObject([
      {
        status: "failure",
        error: { code: "empty-file" },
        progress: { stage: "detect", bytesRead: 0 },
      },
      { status: "failure", error: { code: "unsupported-file" }, progress: { stage: "detect" } },
    ]);
  });

  test("identifies the failing file and last progress even for duplicate names", async () => {
    const parser: FileParser = {
      format: "esxtop",
      canParse: () => true,
      async parse(file, options) {
        if (file.size === 1) {
          return { fields: [], fieldTree: createTree(), storage: { type: "rows", rows: [] } };
        }
        options.onProgress?.({
          fileName: file.name,
          message: "Reading",
          stage: "parse-data",
          percent: 50,
        });
        throw new ParseWorkerError({
          fileName: file.name,
          code: "read-failed",
          message: "Stream closed",
        });
      },
    };
    const files = [new File(["a"], "same.csv"), new File(["ab"], "same.csv")];
    const [, failure] = await collect(files, { ...createLoadOptions(), parsers: [parser] });
    if (failure?.status !== "failure") throw new Error("Expected a read failure");
    expect(failure).toMatchObject({
      selectionOrdinal: 1,
      progress: { stage: "parse-data", percent: 50 },
      error: { code: "read-failed", message: "Stream closed" },
      metric: { fileSize: 2 },
    });
    expect(formatLoadFailure(failure, files.length)).toBe(
      "Cannot read “same.csv” (file 2 of 2). Check file access and try again.",
    );
  });

  test("isolates asynchronous parser cleanup failures from the primary load error", async () => {
    perfCollector.reset("cleanup-failure-test");
    const controller = new AbortController();
    const primaryError = new Error("broken CSV");
    const firstRelease = vi.fn(async () => {
      throw new Error("cleanup failed");
    });
    const secondRelease = vi.fn(async () => {});
    const failingParser = {
      format: "esxtop" as const,
      canParse: () => true,
      parse: () => Promise.reject(primaryError),
      releaseSession: firstRelease,
    };
    const fallbackParser = {
      format: "esxtop" as const,
      canParse: () => false,
      parse: () => Promise.reject(new Error("must not parse")),
      releaseSession: secondRelease,
    };

    const loadPromise = collect([new File(["bad"], "broken.csv")], {
      sessionId: "cleanup-failure-test",
      signal: controller.signal,
      parsers: [failingParser, fallbackParser],
    });

    await expect(loadPromise).resolves.toMatchObject([
      { status: "failure", originalError: primaryError },
    ]);
    expect(firstRelease).toHaveBeenCalledTimes(1);
    expect(secondRelease).toHaveBeenCalledTimes(1);
    expect(perfCollector.snapshot().diagnostics.errors).toContain(
      "Failed to release esxtop parser session: cleanup failed",
    );
  });

  test("passes the explicit session and AbortSignal to the parser", async () => {
    const controller = new AbortController();
    const releaseSession = vi.fn<(options: { sessionId: string; signal: AbortSignal }) => void>();
    const parse = vi.fn(
      async (
        _file: File,
        options: {
          sessionId: string;
          signal: AbortSignal;
        },
      ) => {
        expect(options.sessionId).toBe("explicit-session");
        expect(options.signal.aborted).toBe(false);
        return {
          fields: ["Timestamp", "CPU"],
          fieldTree: createTree(),
          storage: { type: "rows" as const, rows: [["t1", "1"]] },
        };
      },
    );
    const parser = {
      format: "esxtop" as const,
      canParse: () => true,
      parse,
      releaseSession,
    };

    await successful([new File(["a"], "sample.csv", { type: "text/csv" })], {
      sessionId: "explicit-session",
      signal: controller.signal,
      parsers: [parser],
    });

    expect(parse).toHaveBeenCalledTimes(1);
    const releaseOptions = releaseSession.mock.calls[0]?.[0];
    expect(releaseOptions?.sessionId).toBe("explicit-session");
    expect(releaseOptions?.signal).toBeInstanceOf(AbortSignal);
  });

  test("continues with the next file after a parser failure", async () => {
    const parsedFiles: string[] = [];
    const parser = {
      format: "esxtop" as const,
      canParse: () => true,
      async parse(file: File) {
        parsedFiles.push(file.name);
        if (file.name === "broken.csv") {
          throw new Error("broken CSV");
        }
        return {
          fields: ["Timestamp", "CPU"],
          fieldTree: createTree(),
          storage: { type: "rows" as const, rows: [["t1", "1"]] },
        };
      },
    };

    const loadPromise = collect(
      [
        new File(["bad"], "broken.csv", { type: "text/csv" }),
        new File(["large"], "still-running.csv", { type: "text/csv" }),
      ],
      { ...createLoadOptions(), parsers: [parser] },
    );

    await expect(loadPromise).resolves.toMatchObject([
      { status: "failure", error: { message: "broken CSV" } },
      { status: "success", dataset: { source: { fileName: "still-running.csv" } } },
    ]);
    expect(parsedFiles).toEqual(["broken.csv", "still-running.csv"]);
  });

  test("aborts active work without starting the next queued file", async () => {
    const controller = new AbortController();
    let signalFirstFileStarted: (() => void) | undefined;
    const firstFileStarted = new Promise<void>((resolve) => {
      signalFirstFileStarted = resolve;
    });
    const parsedFiles: string[] = [];
    const releaseSession = vi.fn();
    const parser = {
      format: "esxtop" as const,
      canParse: () => true,
      async parse(file: File, { signal }: { signal: AbortSignal }) {
        parsedFiles.push(file.name);
        if (file.name !== "first.csv") {
          return {
            fields: ["Timestamp", "CPU"],
            fieldTree: createTree(),
            storage: { type: "rows" as const, rows: [["t1", "1"]] },
          };
        }

        signalFirstFileStarted?.();
        return new Promise<never>((_resolve, reject) => {
          const rejectAsAborted = (): void => {
            const abortError = new Error(`Parsing aborted: ${file.name}`);
            abortError.name = "AbortError";
            reject(abortError);
          };
          signal.addEventListener("abort", rejectAsAborted, { once: true });
          if (signal.aborted) rejectAsAborted();
        });
      },
      releaseSession,
    };
    const loadPromise = collect(
      [
        new File(["first"], "first.csv", { type: "text/csv" }),
        new File(["second"], "second.csv", { type: "text/csv" }),
      ],
      {
        sessionId: "queue-abort-test",
        signal: controller.signal,
        parsers: [parser],
      },
    );

    await firstFileStarted;
    controller.abort();

    await expect(loadPromise).resolves.toEqual([]);
    expect(parsedFiles).toEqual(["first.csv"]);
    expect(releaseSession).toHaveBeenCalledTimes(1);
  });

  test("skips a pre-aborted load without invoking a parser", async () => {
    const controller = new AbortController();
    const parse = vi.fn(async () => ({
      fields: ["Timestamp", "CPU"],
      fieldTree: createTree(),
      storage: { type: "rows" as const, rows: [["t1", "1"]] },
    }));
    const parser = {
      format: "esxtop" as const,
      canParse: vi.fn(() => true),
      parse,
    };
    controller.abort();

    const loadPromise = collect([new File(["a"], "sample.csv", { type: "text/csv" })], {
      sessionId: "aborted-session",
      signal: controller.signal,
      parsers: [parser],
    });

    await expect(loadPromise).resolves.toEqual([]);
    expect(parser.canParse).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
  });
});
