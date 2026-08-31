import { FileLoadMetric, FileLoadStepMetric } from "../devPerf";
import { createDatasetSource, Dataset, DatasetSource, MetricColumn } from "../models/dataset";
import type { LoadSessionId } from "../models/loadSession";
import { esxtopParser } from "../parsers/esxtopParser";
import { FileParser, toDataset } from "../parsers/types";
import { ParseWorkerError } from "../parsers/workerProtocol";
import { recordPerfDuration } from "../perf/collector";
import { LoadProgressEvent } from "./loadProgress";

export interface LoadFilesOptions {
  readonly sessionId: LoadSessionId;
  readonly signal: AbortSignal;
  readonly onProgress?: (event: LoadProgressEvent) => void;
  readonly parsers?: readonly FileParser[];
}

type LoadFilesResult = {
  datasets: Dataset[];
  metrics: FileLoadMetric[];
};

export class FileLoadError extends Error {
  readonly metric: FileLoadMetric;
  readonly originalError: Error;

  constructor(originalError: Error, metric: FileLoadMetric) {
    super(originalError.message);
    this.name = "FileLoadError";
    this.metric = metric;
    this.originalError = originalError;
  }
}

export const isFileLoadAbortError = (error: Error): boolean =>
  error instanceof FileLoadError &&
  error.originalError instanceof ParseWorkerError &&
  error.originalError.data.code === "aborted";

const availableParsers: readonly FileParser[] = [esxtopParser];

const throwIfAborted = (signal: AbortSignal, fileName: string): void => {
  if (!signal.aborted) return;

  throw new ParseWorkerError({
    code: "aborted",
    message: `Loading aborted: ${fileName}`,
    fileName,
  });
};

const resolveParser = async (
  file: File,
  parsers: readonly FileParser[],
  signal: AbortSignal,
): Promise<FileParser> => {
  for (const parser of parsers) {
    throwIfAborted(signal, file.name);
    if (await parser.canParse(file)) {
      throwIfAborted(signal, file.name);
      return parser;
    }
  }

  throwIfAborted(signal, file.name);
  throw new Error(`No parser available for file: ${file.name}`);
};

const createParseProgressTracker = (
  fileName: string,
  signal: AbortSignal,
  onProgress?: (event: LoadProgressEvent) => void,
) => {
  let progressEvents = 0;

  return {
    emit(event: LoadProgressEvent) {
      if (signal.aborted) return;
      progressEvents += 1;
      onProgress?.(event);
    },
    getProgressEventCount() {
      return progressEvents;
    },
    emitDetectingParser() {
      if (signal.aborted) return;
      progressEvents += 1;
      onProgress?.({
        fileName,
        stage: "detect",
        message: `Detecting parser for ${fileName}`,
      });
    },
  };
};

const loadFile = async (
  file: File,
  source: DatasetSource,
  parsers: readonly FileParser[],
  sessionId: LoadSessionId,
  signal: AbortSignal,
  onProgress?: (event: LoadProgressEvent) => void,
): Promise<{ dataset: Dataset; metric: FileLoadMetric }> => {
  const fileStart = performance.now();
  const steps: FileLoadStepMetric[] = [];
  let metricFieldCount = 0;
  let metricRowCount = 0;
  const progressTracker = createParseProgressTracker(file.name, signal, onProgress);

  try {
    throwIfAborted(signal, file.name);
    const parserStart = performance.now();
    progressTracker.emitDetectingParser();
    const parser = await resolveParser(file, parsers, signal);
    recordPerfDuration("load.resolveParser", parserStart, {
      sessionId,
      fileName: file.name,
      fileSizeBytes: file.size,
    });
    steps.push({
      label: "resolve parser",
      durationMs: performance.now() - parserStart,
      progressEvents: 1,
      extra: { format: parser.format },
    });

    const parseStart = performance.now();
    const parsed = await parser.parse(file, {
      sessionId,
      signal,
      onProgress: (event) => progressTracker.emit(event),
    });
    throwIfAborted(signal, file.name);
    metricFieldCount = parsed.fields.length;
    metricRowCount = parsed.rows.length;
    steps.push({
      label: "parse dataset",
      durationMs: performance.now() - parseStart,
      progressEvents: progressTracker.getProgressEventCount() - 1,
      extra: {
        fields: metricFieldCount,
        rows: metricRowCount,
      },
    });

    const commitStartedAtMs = performance.now();
    const dataset = toDataset(source, parser, parsed);
    recordPerfDuration("main.commitDataset", commitStartedAtMs, {
      sessionId,
      datasetId: source.id,
      fileName: file.name,
      fileSizeBytes: file.size,
      rowCount: dataset.metricStore.rowCount,
      fieldCount: dataset.metricField.length,
    });
    const metric: FileLoadMetric = {
      fileName: file.name,
      fileSize: file.size,
      totalDurationMs: performance.now() - fileStart,
      steps,
      metricFieldCount,
      metricRowCount,
      metricStoreBytes: dataset.metricStore.estimatedBytes,
      metricNumericColumnCount: dataset.metricStore.numericColumnCount,
      status: "success",
    };

    return { dataset, metric };
  } catch (error) {
    const originalError = error instanceof Error ? error : new Error("Unknown error");
    const metric: FileLoadMetric = {
      fileName: file.name,
      fileSize: file.size,
      totalDurationMs: performance.now() - fileStart,
      steps,
      metricFieldCount,
      metricRowCount,
      status: "error",
      errorMessage: originalError.message,
    };
    throw new FileLoadError(originalError, metric);
  }
};

export const loadFiles = async (
  files: File[],
  options: LoadFilesOptions,
): Promise<LoadFilesResult> => {
  const parsers = options.parsers ?? availableParsers;
  const batchController = new AbortController();
  const abortBatch = (): void => batchController.abort();
  options.signal.addEventListener("abort", abortBatch, { once: true });
  if (options.signal.aborted) abortBatch();

  try {
    const results = await Promise.all(
      files.map((file, selectionOrdinal) =>
        loadFile(
          file,
          createDatasetSource(file, selectionOrdinal),
          parsers,
          options.sessionId,
          batchController.signal,
          options.onProgress,
        ),
      ),
    );

    return {
      datasets: results.map((result) => result.dataset),
      metrics: results.map((result) => result.metric),
    };
  } catch (error) {
    abortBatch();
    throw error;
  } finally {
    options.signal.removeEventListener("abort", abortBatch);
  }
};

export const getDatasetMetricFields = (dataset: Dataset | undefined): readonly string[] =>
  dataset?.metricField || [];

export const getDatasetMetricColumns = (dataset: Dataset | undefined): readonly MetricColumn[] =>
  dataset?.metricStore.columns || [];
