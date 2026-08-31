import { computeEsxtopFieldTree } from "./parsers/esxtopTree";
import type { FieldTreeWorkerRequest, FieldTreeWorkerResponse } from "./legacyWorkerProtocol";
import { assertNever } from "./parsers/workerProtocol";

self.onmessage = (event: MessageEvent<FieldTreeWorkerRequest>): void => {
  const postResponse = (response: FieldTreeWorkerResponse): void => {
    self.postMessage(response);
  };

  const requestType = event.data.type;
  switch (requestType) {
    case "build":
      try {
        const root = computeEsxtopFieldTree(event.data.fields, (percent) => {
          postResponse({ type: "progress", percent });
        });

        postResponse({ type: "done", tree: root });
        self.close();
      } catch (error) {
        postResponse({
          type: "error",
          error: {
            message: error instanceof Error ? error.message : "Field tree construction failed",
          },
        });
        self.close();
      }
      return;
    default:
      assertNever(requestType);
  }
};
