import { FileLoadMetric, FileLoadStepMetric } from "../devPerf";
import { createDatasetSource, Dataset, DatasetSource, MetricColumnStore } from "../models/dataset";
import type { LoadSessionId } from "../models/loadSession";
import { esxtopParser, isCsvFile } from "../parsers/esxtopParser";
import {
  FileParser,
  getParsedMetricRowCount,
  type ParseFileOptions,
  toDataset,
} from "../parsers/types";
import { ParseWorkerError } from "../parsers/workerProtocol";
import type { WorkerErrorData } from "../parsers/workerProtocol";
import { perfCollector, recordPerfDuration } from "../perf/collector";
import { LoadProgressEvent } from "./loadProgress";

export interface LoadFilesOptions extends ParseFileOptions {
  readonly parsers?: readonly FileParser[];
  // A queued file can be removed while the preceding file is being parsed.
  readonly onStart?: (index: number) => DatasetSource | undefined;
}

export interface FileLoadSuccess {
  readonly status: "success";
  readonly dataset: Dataset;
  readonly metric: FileLoadMetric;
}

export interface FileLoadFailure {
  readonly status: "failure";
  readonly fileName: string;
  readonly selectionOrdinal: number;
  readonly progress: LoadProgressEvent;
  readonly originalError: Error;
  readonly error: WorkerErrorData;
  readonly metric: FileLoadMetric;
}

export type FileLoadResult = FileLoadSuccess | FileLoadFailure;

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
  throw new ParseWorkerError({
    code: "unsupported-file",
    message: "No parser supports this file type",
    fileName: file.name,
  });
};

const createParseProgressTracker = (
  fileName: string,
  signal: AbortSignal,
  onProgress?: (event: LoadProgressEvent) => void,
) => {
  let progressEvents = 0;
  const detecting: LoadProgressEvent = {
    fileName,
    stage: "detect",
    message: `Detecting parser for ${fileName}`,
  };
  let latest = detecting;
  const emit = (event: LoadProgressEvent) => {
    if (signal.aborted) return;
    latest = event;
    progressEvents += 1;
    onProgress?.(event);
  };
  return {
    emit,
    getProgressEventCount: () => progressEvents,
    getLastProgress: () => latest,
    emitDetectingParser: () => emit(detecting),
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
  options: ParseFileOptions,
): Promise<FileLoadResult> => {
  const { sessionId, signal, onProgress } = options;
  const fileStart = performance.now();
  const steps: FileLoadStepMetric[] = [];
  let metricFieldCount = 0;
  let metricRowCount = 0;
  const progressTracker = createParseProgressTracker(file.name, signal, onProgress);

  try {
    throwIfAborted(signal, file.name);
    const parserStart = performance.now();
    progressTracker.emitDetectingParser();
    if (parsers === availableParsers && file.size === 0 && isCsvFile(file)) {
      progressTracker.emit({
        stage: "detect",
        fileName: file.name,
        message: "Empty CSV file",
        bytesRead: 0,
      });
      throw new ParseWorkerError({
        code: "empty-file",
        message: "Empty CSV file",
        fileName: file.name,
      });
    }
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
      ...options,
      onProgress: (event) => progressTracker.emit(event),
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
      selectionOrdinal: source.selectionOrdinal,
      progress: progressTracker.getLastProgress(),
      error: toWorkerErrorData(originalError, file.name, signal),
      metric,
      originalError,
    };
  }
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

// Parse serially, sharing the header cache for the session. Hand each result to
// the caller immediately so removing it can release its buffers mid-batch.
export async function* loadFiles(
  files: readonly File[],
  { parsers = availableParsers, onStart, ...options }: LoadFilesOptions,
): AsyncGenerator<FileLoadResult> {
  try {
    for (const [index, file] of files.entries()) {
      if (options.signal.aborted) break;
      const source = onStart ? onStart(index) : createDatasetSource(file, index);
      if (!source) continue;
      const result = await loadFile(file, source, parsers, options);
      if (options.signal.aborted) break;
      yield result;
    }
  } finally {
    await releaseParserSessions(parsers, options.sessionId, options.signal);
  }
}

export const getDatasetMetricFields = (dataset: Dataset | undefined): readonly string[] =>
  dataset?.metricField || [];

export const getDatasetMetricStore = (
  dataset: Dataset | undefined,
): MetricColumnStore | undefined => dataset?.metricStore;
