import { parseCsvHeaderLine } from "./parsers/csvFormat";
import type { HeaderReaderWorkerRequest, HeaderReaderWorkerResponse } from "./legacyWorkerProtocol";
import { assertNever } from "./parsers/workerProtocol";

const readHeader = async (request: HeaderReaderWorkerRequest): Promise<void> => {
  const { file } = request;
  const reader = file.stream().getReader();
  const decoder = new TextDecoder();
  let header = "";
  let done = false;
  let loaded = 0;
  const postResponse = (response: HeaderReaderWorkerResponse): void => {
    self.postMessage(response);
  };

  try {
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
      postResponse({ type: "progress", bytesRead: loaded });
      const textChunk = decoder.decode(value, { stream: true });
      const newlineIndex = textChunk.indexOf("\n");
      if (newlineIndex !== -1) {
        header += textChunk.slice(0, newlineIndex);
        void reader.cancel();
        break;
      }
      header += textChunk;
    }

    if (!header) {
      postResponse({ type: "error", error: { message: "Empty CSV file" } });
      self.close();
      return;
    }
    const headerFields = parseCsvHeaderLine(header);
    postResponse({ type: "done", fields: headerFields });
    self.close();
  } catch (error) {
    postResponse({
      type: "error",
      error: { message: error instanceof Error ? error.message : "CSV header read failed" },
    });
    self.close();
  }
};

self.onmessage = (event: MessageEvent<HeaderReaderWorkerRequest>): void => {
  const requestType = event.data.type;
  switch (requestType) {
    case "read":
      void readHeader(event.data);
      return;
    default:
      assertNever(requestType);
  }
};
