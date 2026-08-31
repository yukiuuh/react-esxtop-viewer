import type { TreeNode } from "./TreeNode";
import type {
  CsvParserWorkerRequest,
  CsvParserWorkerResponse,
  HeaderReaderWorkerRequest,
  HeaderReaderWorkerResponse,
} from "./legacyWorkerProtocol";
import { assertNever } from "./parsers/workerProtocol";
import { parseCsvHeaderLine } from "./parsers/csvFormat";

export const removeFirstLineFromCSV = (
  inputFile: File,
  onProgress?: (percent: number) => void,
): Promise<File> => {
  let firstLineSkipped = false;
  let buffer = "";
  let loaded = 0;
  const total = inputFile.size;

  const transformStream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loaded += chunk.length;
      if (onProgress && total > 0) {
        onProgress((loaded / total) * 100.0);
      }
      const decoder = new TextDecoder();
      const chunkText = decoder.decode(chunk, { stream: true });
      buffer += chunkText;

      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!firstLineSkipped) {
          firstLineSkipped = true;
          continue;
        }
        controller.enqueue(new TextEncoder().encode(line + "\n"));
      }
    },

    flush(controller) {
      if (buffer.length > 0 && firstLineSkipped) {
        controller.enqueue(new TextEncoder().encode(buffer));
      }
    },
  });

  const processedStream = inputFile.stream().pipeThrough(transformStream);

  return new Response(processedStream).blob().then((blob) => {
    const originalName = inputFile.name;
    const nameWithoutExtension = originalName.replace(/\.[^/.]+$/, "");
    const extension = originalName.split(".").pop() ?? "";
    const newFileName = `${nameWithoutExtension}_processed.${extension}`;

    return new File([blob], newFileName, {
      type: inputFile.type || "text/csv",
      lastModified: Date.now(),
    });
  });
};

export const readCsvHeader = async (
  file: File,
  onRead?: (bytesRead: number) => void,
): Promise<string[]> => {
  const reader = file.stream().getReader();
  const decoder = new TextDecoder();
  let header = "";
  let done = false;
  let loaded = 0;

  while (!done) {
    const readResult = await reader.read();
    if (readResult.done) {
      done = true;
      continue;
    }

    const value = readResult.value;
    if (value === undefined) {
      throw new Error("CSV stream returned no data");
    }
    loaded += value.length;
    if (onRead) onRead(loaded);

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
    throw new Error("Empty CSV file");
  }

  return parseCsvHeaderLine(header);
};

export const parseCSVv2 = async (
  file: File,
  skipFirstRow?: boolean,
  onProgress?: (percent: number) => void,
): Promise<{ data: string[][] }> => {
  const reader = file.stream().getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const rows: string[][] = [];
  let firstLineSkipped = !skipFirstRow;
  let loaded = 0;
  const total = file.size;

  let done = false;
  while (!done) {
    const readResult = await reader.read();
    if (readResult.done) {
      done = true;
      continue;
    }
    const value = readResult.value;
    if (value === undefined) {
      throw new Error("CSV stream returned no data");
    }
    loaded += value.length;
    if (onProgress && total > 0) {
      onProgress((loaded / total) * 100.0);
    }
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!firstLineSkipped) {
        firstLineSkipped = true;
        continue;
      }
      rows.push(
        line
          .replace(/\r$/, "")
          .split(",")
          .map((str) => {
            let unquoted;
            try {
              unquoted = str.slice(1, -1);
            } catch {
              console.error(`failed to unquote ${str} in ${line}`);
              unquoted = "";
            }
            return unquoted;
          }),
      );
    }
  }
  if (buffer.length > 0 && firstLineSkipped) {
    rows.push(buffer.replace(/\r$/, "").split(","));
  }
  return { data: rows };
};

export const parseCSVv3 = async (
  file: File,
  skipFirstRow?: boolean,
  onProgress?: (percent: number) => void,
): Promise<{ data: string[][] }> => {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./csvParser.worker.ts", import.meta.url), {
      type: "module",
    });

    const allRows: string[][] = [];
    let workerIsActive = true;

    const terminateWorker = (): void => {
      if (!workerIsActive) return;
      workerIsActive = false;
      worker.terminate();
    };

    const rejectWorker = (error: Error): void => {
      terminateWorker();
      reject(error);
    };

    worker.onmessage = (event: MessageEvent<CsvParserWorkerResponse>): void => {
      try {
        switch (event.data.type) {
          case "progress":
            onProgress?.(event.data.percent);
            return;
          case "chunk":
            allRows.push(...event.data.rows);
            return;
          case "done":
            terminateWorker();
            resolve({ data: allRows });
            return;
          case "error":
            rejectWorker(new Error(event.data.error.message));
            return;
          default:
            assertNever(event.data);
        }
      } catch (error) {
        rejectWorker(
          error instanceof Error
            ? error
            : new Error("CSV parser worker returned an invalid response"),
        );
      }
    };

    worker.onerror = (event: ErrorEvent): void => {
      rejectWorker(new Error(event.message || "CSV parser worker failed"));
    };

    worker.onmessageerror = (): void => {
      rejectWorker(new Error("CSV parser worker returned an unreadable response"));
    };

    const request: CsvParserWorkerRequest = { type: "parse", file, skipFirstRow };
    try {
      worker.postMessage(request);
    } catch (error) {
      rejectWorker(error instanceof Error ? error : new Error("Failed to start CSV parser worker"));
    }
  });
};

const analysisFields = (fields: string[]) => {
  const ignoreFieldNum = 1;

  const root: TreeNode = {
    id: "root",
    field_index: -1,
    children: [],
    path: "",
  };
  fields.forEach((field, field_index) => {
    if (field_index < ignoreFieldNum) return;
    const segments = field.split("\\").filter((segment) => segment.length > 0);
    let currentNode = root;
    segments.forEach((segment, segment_index) => {
      let childNode = currentNode.children?.find((node) => node.id === segment);

      if (!childNode) {
        childNode = {
          id: segment,
          field_index: segment_index + 1 == segments.length ? field_index : -1,
          children: [],
          path: "",
        };
        currentNode.children = currentNode.children || [];
        currentNode.children.push(childNode);
      }

      currentNode = childNode;
    });
  });
  return root;
};

export { analysisFields };

export const readCsvHeaderV2 = async (
  file: File,
  onRead?: (bytesRead: number) => void,
): Promise<string[]> => {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./headerReader.worker.ts", import.meta.url), {
      type: "module",
    });
    let workerIsActive = true;

    const terminateWorker = (): void => {
      if (!workerIsActive) return;
      workerIsActive = false;
      worker.terminate();
    };

    const rejectWorker = (error: Error): void => {
      terminateWorker();
      reject(error);
    };

    worker.onmessage = (event: MessageEvent<HeaderReaderWorkerResponse>): void => {
      try {
        switch (event.data.type) {
          case "progress":
            onRead?.(event.data.bytesRead);
            return;
          case "done":
            terminateWorker();
            resolve(event.data.fields);
            return;
          case "error":
            rejectWorker(new Error(event.data.error.message));
            return;
          default:
            assertNever(event.data);
        }
      } catch (error) {
        rejectWorker(
          error instanceof Error
            ? error
            : new Error("CSV header reader worker returned an invalid response"),
        );
      }
    };

    worker.onerror = (event: ErrorEvent): void => {
      rejectWorker(new Error(event.message || "CSV header reader worker failed"));
    };

    worker.onmessageerror = (): void => {
      rejectWorker(new Error("CSV header reader worker returned an unreadable response"));
    };

    const request: HeaderReaderWorkerRequest = { type: "read", file };
    try {
      worker.postMessage(request);
    } catch (error) {
      rejectWorker(
        error instanceof Error ? error : new Error("Failed to start CSV header reader worker"),
      );
    }
  });
};
