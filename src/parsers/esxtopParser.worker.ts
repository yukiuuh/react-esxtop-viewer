import { parseCsvDataLine, parseCsvHeaderLine } from "./csvFormat";
import { computeEsxtopFieldTree } from "./esxtopTree";
import type { WorkerPerfSample } from "../../perf/types";
import {
  assertNever,
  type ParseWorkerRequest,
  type ParseWorkerResponse,
  type WorkerErrorCode,
} from "./workerProtocol";

type WorkerMeasureData = Omit<WorkerPerfSample, "sessionId">;
type ProgressResponse = Extract<ParseWorkerResponse, { readonly type: "progress" }>;

class WorkerParseFailure extends Error {
  readonly code: WorkerErrorCode;

  constructor(code: WorkerErrorCode, message: string) {
    super(message);
    this.name = "WorkerParseFailure";
    this.code = code;
  }
}

const readChunk = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<ReadableStreamReadResult<Uint8Array>> => {
  try {
    return await reader.read();
  } catch (error) {
    throw new WorkerParseFailure(
      "read-failed",
      error instanceof Error ? error.message : "Failed to read CSV file",
    );
  }
};

const readCsvHeader = async (
  file: File,
  onRead?: (bytesRead: number) => void,
): Promise<string[]> => {
  const reader = file.stream().getReader();
  const decoder = new TextDecoder();
  let header = "";
  let done = false;
  let loaded = 0;

  while (!done) {
    const readResult = await readChunk(reader);
    if (readResult.done) {
      done = true;
      continue;
    }

    const value = readResult.value;
    if (value === undefined) {
      throw new WorkerParseFailure("read-failed", "CSV stream returned no data");
    }
    loaded += value.length;
    onRead?.(loaded);

    const chunk = decoder.decode(value, { stream: true });
    const newlineIndex = chunk.indexOf("\n");

    if (newlineIndex !== -1) {
      header += chunk.slice(0, newlineIndex);
      void reader.cancel();
      break;
    }

    header += chunk;
  }

  if (!header) {
    throw new WorkerParseFailure("empty-file", "Empty CSV file");
  }

  return parseCsvHeaderLine(header);
};

const parseCsvRows = async (
  file: File,
  onProgress?: (percent: number) => void,
): Promise<string[][]> => {
  const reader = file.stream().getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const rows: string[][] = [];
  let firstLineSkipped = false;
  let loaded = 0;
  const total = file.size;

  let done = false;
  while (!done) {
    const readResult = await readChunk(reader);
    if (readResult.done) {
      done = true;
      continue;
    }

    const value = readResult.value;
    if (value === undefined) {
      throw new WorkerParseFailure("read-failed", "CSV stream returned no data");
    }
    loaded += value.length;
    if (total > 0) {
      onProgress?.((loaded / total) * 100.0);
    }
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!firstLineSkipped) {
        firstLineSkipped = true;
        continue;
      }

      rows.push(parseCsvDataLine(line));
    }
  }

  if (buffer.length > 0 && firstLineSkipped) {
    rows.push(parseCsvDataLine(buffer));
  }

  return rows;
};

const parseFile = async (request: ParseWorkerRequest): Promise<void> => {
  const { file, requestId, sessionId } = request;
  const postResponse = (response: ParseWorkerResponse): void => {
    self.postMessage(response);
  };
  const emitProgress = (event: ProgressResponse): void => {
    postResponse(event);
  };
  const emitMeasure = (
    phase: WorkerMeasureData["phase"],
    startedAtMs: number,
    details: Omit<WorkerMeasureData, "durationMs" | "phase" | "startedAtMs"> = {},
  ): void => {
    const sample: WorkerPerfSample = {
      ...details,
      phase,
      startedAtMs,
      durationMs: performance.now() - startedAtMs,
      sessionId,
    };
    postResponse({ type: "measure", requestId, sessionId, sample });
  };

  try {
    emitProgress({
      type: "progress",
      requestId,
      sessionId,
      event: {
        fileName: file.name,
        stage: "read-header",
        message: `Loading header from ${file.name}`,
        bytesRead: 0,
        totalBytes: file.size,
      },
    });
    const headerStartedAtMs = performance.now();
    const fields = await readCsvHeader(file, (bytesRead) => {
      emitProgress({
        type: "progress",
        requestId,
        sessionId,
        event: {
          fileName: file.name,
          stage: "read-header",
          message: `Loading header from ${file.name}`,
          bytesRead,
          totalBytes: file.size,
        },
      });
    });
    emitMeasure("worker.readHeader", headerStartedAtMs, {
      fileName: file.name,
      fileSizeBytes: file.size,
      fieldCount: fields.length,
    });

    emitProgress({
      type: "progress",
      requestId,
      sessionId,
      event: {
        fileName: file.name,
        stage: "build-tree",
        message: `Computing field tree from ${file.name}`,
        percent: 0,
      },
    });
    const treeStartedAtMs = performance.now();
    const fieldTree = computeEsxtopFieldTree(fields, (percent) => {
      emitProgress({
        type: "progress",
        requestId,
        sessionId,
        event: {
          fileName: file.name,
          stage: "build-tree",
          message: `Computing field tree from ${file.name}`,
          percent,
        },
      });
    });
    emitMeasure("worker.buildTree", treeStartedAtMs, {
      fileName: file.name,
      fileSizeBytes: file.size,
      fieldCount: fields.length,
    });

    emitProgress({
      type: "progress",
      requestId,
      sessionId,
      event: {
        fileName: file.name,
        stage: "trim-header",
        message: `Preparing data parse from ${file.name}`,
      },
    });
    emitProgress({
      type: "progress",
      requestId,
      sessionId,
      event: {
        fileName: file.name,
        stage: "parse-data",
        message: `Parsing data from ${file.name}`,
        percent: 0,
      },
    });
    const rowsStartedAtMs = performance.now();
    const rows = await parseCsvRows(file, (percent) => {
      emitProgress({
        type: "progress",
        requestId,
        sessionId,
        event: {
          fileName: file.name,
          stage: "parse-data",
          message: `Parsing data from ${file.name}`,
          percent,
        },
      });
    });
    emitMeasure("worker.parseRows", rowsStartedAtMs, {
      fileName: file.name,
      fileSizeBytes: file.size,
      rowCount: rows.length,
      fieldCount: fields.length,
    });

    const transferStartedAtMs = performance.now();
    const result = { fields, fieldTree, rows };
    emitMeasure("worker.prepareTransfer", transferStartedAtMs, {
      fileName: file.name,
      fileSizeBytes: file.size,
      rowCount: rows.length,
      fieldCount: fields.length,
      transferBytes: 0,
    });
    const workerPostStartedAtEpochMs = performance.timeOrigin + performance.now();
    postResponse({
      type: "done",
      requestId,
      sessionId,
      result: { ...result, workerPostStartedAtEpochMs },
    });
    self.close();
  } catch (error) {
    const code = error instanceof WorkerParseFailure ? error.code : "worker-failed";
    const message = error instanceof Error ? error.message : "Parser worker failed";
    postResponse({
      type: "error",
      requestId,
      sessionId,
      error: { code, message, fileName: file.name },
    });
    self.close();
  }
};

self.onmessage = (event: MessageEvent<ParseWorkerRequest>): void => {
  const requestType = event.data.type;
  switch (requestType) {
    case "parse":
      void parseFile(event.data);
      return;
    default:
      assertNever(requestType);
  }
};
