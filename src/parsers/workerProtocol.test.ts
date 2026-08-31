import { describe, expect, test } from "vite-plus/test";
import { ParseWorkerError, type WorkerErrorData } from "./workerProtocol";

describe("ParseWorkerError", () => {
  test("preserves structured worker failure details", () => {
    const data: WorkerErrorData = {
      code: "read-failed",
      message: "stream closed",
      fileName: "sample.csv",
    };

    const error = new ParseWorkerError(data);

    expect(error.name).toBe("ParseWorkerError");
    expect(error.message).toBe("stream closed");
    expect(error.data).toBe(data);
  });
});
