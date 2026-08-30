import { describe, expect, test, vi } from "vite-plus/test";
import { exportChartImage, type ChartImageExportOperations } from "./chartExport";

const createOperations = (): ChartImageExportOperations => ({
  render: vi.fn(async () => "data:image/png;base64,AA=="),
  loadBlob: vi.fn(async () => new Blob(["png"])),
  persist: vi.fn(async () => undefined),
});

describe("chart image export", () => {
  test("renders, reads, and persists the image in order", async () => {
    const calls: string[] = [];
    const operations: ChartImageExportOperations = {
      render: async () => {
        calls.push("render");
        return "data:image/png;base64,AA==";
      },
      loadBlob: async () => {
        calls.push("load");
        return new Blob(["png"]);
      },
      persist: async () => {
        calls.push("persist");
      },
    };

    await exportChartImage(operations);

    expect(calls).toEqual(["render", "load", "persist"]);
  });

  test.each(["render", "loadBlob", "persist"] as const)(
    "propagates a rejected %s operation",
    async (operationName) => {
      const operations = createOperations();
      operations[operationName] = vi.fn(async () => {
        throw new Error(`${operationName} failed`);
      });

      await expect(exportChartImage(operations)).rejects.toThrow(`${operationName} failed`);
    },
  );
});
