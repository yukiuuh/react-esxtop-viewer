import type { PerfDurationSample } from "../../perf/types";
import { FileLoadMetric, FileLoadStepMetric } from "../devPerf";
import {
  createDatasetSource,
  Dataset,
  DatasetSource,
  MetricColumnStore,
} from "../models/dataset";
import type { LoadSessionId } from "../models/loadSession";
import { esxtopParser } from "../parsers/esxtopParser";
import { FileParser, getParsedMetricRowCount, toDataset } from "../parsers/types";
import { ParseWorkerError } from "../parsers/workerProtocol";
import type { WorkerErrorData } from "../parsers/workerProtocol";
import { perfCollector, recordPerfDuration } from "../perf/collector";
import { LoadProgressEvent } from "./loadProgress";

export const MAX_CONCURRENT_WORKERS = 1;

export interface LoadFilesOptions {
  readonly sessionId: LoadSessionId;
  readonly signal: AbortSignal;
  readonly onProgress?: (event: LoadProgressEvent) => void;
  readonly onMeasure?: (sample: PerfDurationSample) => void;
  readonly parsers?: readonly FileParser[];
}

export interface FileLoadSuccess {
  readonly status: "success";
  readonly dataset: Dataset;
  readonly metric: FileLoadMetric;
}

export interface FileLoadFailure {
  readonly status: "failure";
  readonly fileName: string;
  readonly error: WorkerErrorData;
  readonly metric: FileLoadMetric;
}

export type FileLoadResult = FileLoadSuccess | FileLoadFailure;

interface FileLoadFailureAttempt extends FileLoadFailure {
  readonly originalError: Error;
}

type FileLoadAttempt = FileLoadSuccess | FileLoadFailureAttempt;

interface IndexedFileLoadAttempt {
  readonly selectionOrdinal: number;
  readonly result: FileLoadAttempt;
}

export interface LoadFilesResult {
  readonly results: FileLoadSuccess[];
  readonly datasets: Dataset[];
  readonly metrics: FileLoadMetric[];
}

export class FileLoadError extends Error {
  readonly result: FileLoadFailure;
  readonly metric: FileLoadMetric;
  readonly originalError: Error;

  constructor(result: FileLoadFailure, originalError: Error) {
    super(result.error.message);
    this.name = "FileLoadError";
    this.result = {
      status: result.status,
      fileName: result.fileName,
      error: result.error,
      metric: result.metric,
    };
    this.metric = result.metric;
    this.originalError = originalError;
  }
}

export const isFileLoadAbortError = (error: Error): boolean =>
  error instanceof FileLoadError && error.result.error.code === "aborted";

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

const toWorkerErrorData = (
  error: Error,
  fileName: string,
  signal: AbortSignal,
): WorkerErrorData => {
  if (error instanceof ParseWorkerError && error.data.code === "aborted") return error.data;
  if (signal.aborted || error.name === "AbortError") {
    return {
      code: "aborted",
      message: error.message || `Loading aborted: ${fileName}`,
      fileName,
    };
  }
  if (error instanceof ParseWorkerError) return error.data;
  return {
    code: "worker-failed",
    message: error.message,
    fileName,
  };
};

const loadFile = async (
  file: File,
  source: DatasetSource,
  parsers: readonly FileParser[],
  sessionId: LoadSessionId,
  signal: AbortSignal,
  onProgress?: (event: LoadProgressEvent) => void,
  onMeasure?: (sample: PerfDurationSample) => void,
): Promise<FileLoadAttempt> => {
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
      ...(onMeasure ? { onMeasure } : {}),
    });
    throwIfAborted(signal, file.name);
    metricFieldCount = parsed.fields.length;
    metricRowCount = getParsedMetricRowCount(parsed);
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
    const columnConversionStartedAtMs =
      parsed.storage.type === "column-store" ? undefined : performance.now();
    const dataset = toDataset(source, parser, parsed);
    if (columnConversionStartedAtMs !== undefined) {
      recordPerfDuration("main.columnConversion", columnConversionStartedAtMs, {
        sessionId,
        datasetId: source.id,
        fileName: file.name,
        fileSizeBytes: file.size,
        rowCount: dataset.metricStore.rowCount,
        fieldCount: dataset.metricField.length,
      });
    }
    throwIfAborted(signal, file.name);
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

    return { status: "success", dataset, metric };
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
    return {
      status: "failure",
      fileName: file.name,
      error: toWorkerErrorData(originalError, file.name, signal),
      metric,
      originalError,
    };
  }
};

const processFileQueue = async (
  files: readonly File[],
  parsers: readonly FileParser[],
  sessionId: LoadSessionId,
  signal: AbortSignal,
  abortQueue: () => void,
  onProgress?: (event: LoadProgressEvent) => void,
  onMeasure?: (sample: PerfDurationSample) => void,
): Promise<IndexedFileLoadAttempt[]> => {
  const completedResults: IndexedFileLoadAttempt[] = [];
  let nextSelectionOrdinal = 0;
  let firstFailure: FileLoadFailureAttempt | null = null;

  const takeNextFile = (): { readonly file: File; readonly selectionOrdinal: number } | null => {
    if (firstFailure !== null) return null;
    const selectionOrdinal = nextSelectionOrdinal;
    const file = files[selectionOrdinal];
    if (file === undefined) return null;
    nextSelectionOrdinal += 1;
    return { file, selectionOrdinal };
  };

  const consumeQueue = async (): Promise<void> => {
    while (true) {
      const queuedFile = takeNextFile();
      if (queuedFile === null) return;

      const result = await loadFile(
        queuedFile.file,
        createDatasetSource(queuedFile.file, queuedFile.selectionOrdinal),
        parsers,
        sessionId,
        signal,
        onProgress,
        onMeasure,
      );
      completedResults.push({
        selectionOrdinal: queuedFile.selectionOrdinal,
        result,
      });
      if (result.status === "failure") {
        if (firstFailure === null) {
          firstFailure = result;
          abortQueue();
        }
        return;
      }
    }
  };

  const consumerCount = Math.min(MAX_CONCURRENT_WORKERS, files.length);
  await Promise.all(Array.from({ length: consumerCount }, () => consumeQueue()));

  return completedResults.sort((left, right) => left.selectionOrdinal - right.selectionOrdinal);
};

const releaseParserSessions = async (
  parsers: readonly FileParser[],
  sessionId: LoadSessionId,
  signal: AbortSignal,
): Promise<void> => {
  for (const parser of parsers) {
    try {
      await parser.releaseSession?.({ sessionId, signal });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown parser cleanup error";
      perfCollector.recordError(`Failed to release ${parser.format} parser session: ${message}`);
    }
  }
};

export const loadFiles = async (
  files: readonly File[],
  options: LoadFilesOptions,
): Promise<LoadFilesResult> => {
  const selectedFiles = [...files];
  const parsers = options.parsers ?? availableParsers;
  const batchController = new AbortController();
  const abortBatch = (): void => batchController.abort();
  options.signal.addEventListener("abort", abortBatch, { once: true });
  if (options.signal.aborted) abortBatch();

  try {
    const indexedResults = await processFileQueue(
      selectedFiles,
      parsers,
      options.sessionId,
      batchController.signal,
      abortBatch,
      options.onProgress,
      options.onMeasure,
    );
    const results: FileLoadSuccess[] = [];
    const datasets: Dataset[] = [];
    const metrics: FileLoadMetric[] = [];

    for (const { result } of indexedResults) {
      metrics.push(result.metric);
      if (result.status === "failure") {
        abortBatch();
        throw new FileLoadError(result, result.originalError);
      }
      results.push(result);
      datasets.push(result.dataset);
    }

    return {
      results,
      datasets,
      metrics,
    };
  } catch (error) {
    abortBatch();
    throw error;
  } finally {
    try {
      await releaseParserSessions(parsers, options.sessionId, batchController.signal);
    } finally {
      options.signal.removeEventListener("abort", abortBatch);
    }
  }
};

export const getDatasetMetricFields = (dataset: Dataset | undefined): readonly string[] =>
  dataset?.metricField || [];

export const getDatasetMetricStore = (
  dataset: Dataset | undefined,
): MetricColumnStore | undefined => dataset?.metricStore;
