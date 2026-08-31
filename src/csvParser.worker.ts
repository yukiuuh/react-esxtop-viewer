import type { CsvParserWorkerRequest, CsvParserWorkerResponse } from "./legacyWorkerProtocol";
import { assertNever } from "./parsers/workerProtocol";

const parseFile = async (request: CsvParserWorkerRequest): Promise<void> => {
  const { file, skipFirstRow } = request;
  const reader = file.stream().getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let rows: string[][] = []; // This will now be a batch
  const batchSize = 1000; // Send data in chunks of 1000 rows
  let firstLineSkipped = !skipFirstRow;
  let loaded = 0;
  const total = file.size;
  const postResponse = (response: CsvParserWorkerResponse): void => {
    self.postMessage(response);
  };

  const processLine = (line: string): void => {
    if (!firstLineSkipped) {
      firstLineSkipped = true;
      return;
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

    if (rows.length >= batchSize) {
      postResponse({ type: "chunk", rows });
      rows = []; // Reset the batch
    }
  };

  try {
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
      if (total > 0) {
        postResponse({ type: "progress", percent: (loaded / total) * 100.0 });
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line);
      }
    }

    if (buffer.length > 0) {
      processLine(buffer);
    }

    // Send any remaining rows
    if (rows.length > 0) {
      postResponse({ type: "chunk", rows });
    }

    postResponse({ type: "done" }); // Signal completion
    self.close();
  } catch (error) {
    postResponse({
      type: "error",
      error: { message: error instanceof Error ? error.message : "CSV parsing failed" },
    });
    self.close();
  }
};

self.onmessage = (event: MessageEvent<CsvParserWorkerRequest>): void => {
  const requestType = event.data.type;
  switch (requestType) {
    case "parse":
      void parseFile(event.data);
      return;
    default:
      assertNever(requestType);
  }
};
