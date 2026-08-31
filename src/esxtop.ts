import type { TreeNode } from "./TreeNode";
import type { FieldTreeWorkerRequest, FieldTreeWorkerResponse } from "./legacyWorkerProtocol";
import { assertNever } from "./parsers/workerProtocol";
import { computeEsxtopFieldTree } from "./parsers/esxtopTree";

export const computeEsxtopFieldTreeV2 = (
  fields: string[],
  onProgress?: (percent: number) => void,
): Promise<TreeNode> => {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./fieldTree.worker.ts", import.meta.url), {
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

    worker.onmessage = (event: MessageEvent<FieldTreeWorkerResponse>): void => {
      try {
        switch (event.data.type) {
          case "progress":
            onProgress?.(event.data.percent);
            return;
          case "done":
            terminateWorker();
            resolve(event.data.tree);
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
            : new Error("Field tree worker returned an invalid response"),
        );
      }
    };

    worker.onerror = (event: ErrorEvent): void => {
      rejectWorker(new Error(event.message || "Field tree worker failed"));
    };

    worker.onmessageerror = (): void => {
      rejectWorker(new Error("Field tree worker returned an unreadable response"));
    };

    const request: FieldTreeWorkerRequest = { type: "build", fields };
    try {
      worker.postMessage(request);
    } catch (error) {
      rejectWorker(error instanceof Error ? error : new Error("Failed to start field tree worker"));
    }
  });
};

export { computeEsxtopFieldTree };
