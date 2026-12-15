import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCsvZip } from "../scripts/lib/check-csv-zip";
import { beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { buildMetricColumnStore, createDatasetSource, type Dataset } from "./models/dataset";
import { parseStamp, timeline, type Interval } from "./timeSlice";
import { csvSlice, downloadSelection, exportItems, exportName } from "./csvExport";

const desktop = vi.hoisted(() => ({
  save: vi.fn<() => Promise<string | null>>(),
  open: vi.fn(),
  close: vi.fn(),
  write: vi.fn<(bytes: Uint8Array) => Promise<number>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: desktop.save }));
vi.mock("@tauri-apps/plugin-fs", () => ({ open: desktop.open }));

const capture = (file: File, index: number, times: string[]): Dataset => ({
  source: createDatasetSource(file, index),
  format: "esxtop",
  metricField: ["(PDH-CSV 4.0) (UTC)(0)", "Usage"],
  metricFieldTree: { id: "", path: "", field_index: -1, children: [] },
  metricStore: buildMetricColumnStore(times.map((time, i) => [time, i])),
});
const A = [
  "03/16/2026 23:59:50",
  "03/16/2026 23:59:55",
  "03/17/2026 00:00:00",
  "03/17/2026 00:00:05",
];
const B = ["03/16/2026 23:59:56", "03/17/2026 00:00:06", "03/17/2026 00:00:16"];
const inputs = [A, B].map(
  (times) =>
    new File(["Timestamp,Usage\r\n", ...times.map((t, i) => t + "," + i + "\r\n")], "capture.csv"),
);
const datasets = [capture(inputs[0]!, 0, A), capture(inputs[1]!, 1, B)];
const time = timeline(datasets);
const shared: Interval = [parseStamp("03/16/2026 23:59:54"), parseStamp("03/17/2026 00:00:07")];
const items = exportItems(datasets, inputs, time.clocks, new Map(), shared);

describe("original CSV bytes", () => {
  test("keeps a wide BOM header, mixed cells, line endings and a missing final LF", async () => {
    const header = '\uFEFF"Timestamp",' + "x".repeat(1024 * 1024) + ",\r\n";
    const line = 't,"待機",1e-3,-0.000,,\r\n';
    const last = 'last,"",9007199254740993';
    const file = new File([header, "skip,42\r\n", line, last], "wide.csv");
    const part = await csvSlice(file, { first: 1, end: 3 }, 3);
    expect(
      Buffer.compare(Buffer.from(await part.arrayBuffer()), Buffer.from(header + line + last)),
    ).toBe(0);
    expect(await (await csvSlice(file, { first: 1, end: 2 }, 3)).text()).toBe(
      header.slice(1) + line,
    );
    expect(await (await csvSlice(file, { first: 0, end: 3 }, 3)).arrayBuffer()).toEqual(
      await file.arrayBuffer(),
    );
    await expect(csvSlice(file, { first: 1, end: 1 }, 3)).rejects.toThrow("range");
    await expect(csvSlice(file, { first: 1, end: 2 }, 4)).rejects.toThrow("Row count");
  });
  test("matches an inclusive row filter across seeded time ranges", async () => {
    const origin = Date.UTC(2026, 2, 16, 23, 59, 30);
    const times = Array.from({ length: 100 }, (_, i) => origin + Math.floor(i / 2) * 1500);
    const stamps = times.map((t) => new Date(t).toISOString());
    const header = "Timestamp,Usage\r\n";
    const lines = stamps.map(
      (stamp, i) => stamp + "," + i + (i === 99 ? "" : i % 2 ? "\n" : "\r\n"),
    );
    const file = new File([header, ...lines], "times.csv");
    const data = [capture(file, 0, stamps)];
    const { clocks } = timeline(data);
    let seed = 234;
    const boundary = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return origin + ((seed % 111) - 5) * 750;
    };
    for (let i = 0; i < 1000; i++) {
      const a = boundary();
      const b = boundary();
      const range: Interval = [Math.min(a, b), Math.max(a, b)];
      const expected = lines.filter((_, j) => times[j]! >= range[0] && times[j]! <= range[1]);
      const item = exportItems(data, [file], clocks, new Map(), range)[0]!;
      expect(item.count, range.join("..")).toBe(expected.length);
      if (!expected.length) {
        expect(item.reason).toBe("No samples in range");
        continue;
      }
      const bytes = await csvSlice(file, item.slice, item.rows);
      expect(await bytes.text(), range.join("..")).toBe(header + expected.join(""));
    }
  });
  test("same-name captures with staggered times use the same interval and their own rows", () => {
    expect(time.points).toHaveLength(7);
    expect(items.map((i) => [i.name, i.slice, i.count])).toEqual([
      ["capture.csv", { first: 1, end: 4 }, 3],
      ["capture (2).csv", { first: 0, end: 2 }, 2],
    ]);
    expect(items[1]?.first).toBe(parseStamp(B[0]!));
    expect(items[1]?.last).toBe(parseStamp(B[1]!));
    expect(exportName(items, true)).toBe("esxtop_03162026-235954_03172026-000007.zip");
    expect(exportName(items.slice(1), true)).toBe(
      "capture (2)_03162026-235954_03172026-000007.csv",
    );
    expect(exportName(items, false)).toBe("esxtop_files.zip");
  });
  test("allocates unique export names across case variants and existing numbered files", () => {
    const files = [
      "Host.csv",
      "host (2).csv",
      "HOST.CSV",
      "HOST (4).csv",
      "Host.csv",
      "host (2).csv",
    ].map((name) => new File(["time\n"], name));
    const data = files.map((file, i) => capture(file, i, A));
    const names = exportItems(data, files, timeline(data).clocks, new Map(), null).map(
      (item) => item.name,
    );
    expect(names).toEqual([
      "Host.csv",
      "host (2).csv",
      "HOST (3).csv",
      "HOST (4).csv",
      "Host (5).csv",
      "host (2) (2).csv",
    ]);
  });
  test("disjoint ranges stay independent and empty captures cannot be exported", () => {
    const ranges = new Map<string, Interval>([
      [datasets[0]!.source.id, [parseStamp(A[0]!), parseStamp(A[1]!)]],
    ]);
    const perFile = exportItems(datasets, inputs, time.clocks, ranges, null);
    expect(perFile.map((item) => item.count)).toEqual([2, 3]);
    const linked = exportItems(datasets, inputs, time.clocks, ranges, perFile[0]!.range);
    expect(linked[1]?.reason).toBe("No samples in range");
    expect(() => exportName(linked, true)).toThrow("samples");
  });
  test("out-of-order or invalid times fall back to one-based row selection", () => {
    for (const times of [
      [B[2]!, B[1]!],
      ["now", "later"],
    ]) {
      const source = capture(inputs[1]!, 1, times);
      const clocks = timeline([source]).clocks;
      expect(clocks.size).toBe(0);
      const result = exportItems(
        [source],
        inputs,
        clocks,
        new Map([[source.source.id, [2, 2]]]),
        null,
      );
      expect(result[0]?.slice).toEqual({ first: 1, end: 2 });
      expect(result[0]?.file).toBe(inputs[1]);
    }
  });
});

describe("desktop CSV and ZIP saving", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    desktop.save.mockResolvedValue("chosen.csv");
    desktop.open.mockResolvedValue({ write: desktop.write, close: desktop.close });
  });
  test("cancelling native save writes nothing", async () => {
    desktop.save.mockResolvedValueOnce(null);
    expect(await downloadSelection(items, true)).toBe(false);
    expect(desktop.open).not.toHaveBeenCalled();
  });
  test("reads a same-name source before opening the destination for overwrite", async () => {
    desktop.save.mockResolvedValueOnce("C:\\captures\\CAPTURE.csv");
    const data = new File(["original"], "capture.csv");
    const full = { ...items[0]!, file: data, slice: { first: 0, end: 4 } };
    const source = new Blob();
    vi.spyOn(data, "slice").mockReturnValue(source);
    vi.spyOn(source, "stream").mockImplementation(
      () =>
        new ReadableStream({
          pull(controller) {
            expect(desktop.open).not.toHaveBeenCalled();
            controller.enqueue(new TextEncoder().encode("original"));
            controller.close();
          },
        }),
    );
    desktop.write.mockImplementation(async (bytes) => bytes.length);
    await downloadSelection([full], false);
    expect(desktop.write).toHaveBeenCalledWith(new TextEncoder().encode("original"));
    expect(desktop.close).toHaveBeenCalledTimes(1);
  });
  test("saves complete CSV and ZIP files through short writes to disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "esxtop-export-"));
    try {
      const csv = join(dir, "chosen.csv");
      const zip = join(dir, "chosen.zip");
      await writeFile(csv, Buffer.alloc(1024));
      desktop.save.mockResolvedValueOnce(csv).mockResolvedValueOnce(zip);
      const openOutput = async (path: string, options: { truncate: boolean }) => {
        const handle = await open(path, options.truncate ? "w" : "r+");
        return {
          write: async (bytes: Uint8Array) =>
            (await handle.write(bytes.subarray(0, 7))).bytesWritten,
          close: async () => {
            await handle.close();
            desktop.close();
          },
        };
      };
      desktop.open.mockImplementationOnce(openOutput).mockImplementationOnce(openOutput);
      await downloadSelection(items.slice(1), true);
      expect(desktop.open).toHaveBeenCalledWith(csv, { write: true, create: true, truncate: true });
      const expected = Buffer.from("Timestamp,Usage\r\n" + B[0] + ",0\r\n" + B[1] + ",1\r\n");
      expect(await readFile(csv)).toEqual(expected);
      await downloadSelection(items, true);
      checkCsvZip(await readFile(zip), {
        "capture.csv": Buffer.from(
          "Timestamp,Usage\r\n" +
            A.slice(1)
              .map((t, i) => t + "," + (i + 1) + "\r\n")
              .join(""),
        ),
        "capture (2).csv": expected,
      });
      expect(desktop.close).toHaveBeenCalledTimes(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("closes the output on a failed write", async () => {
    desktop.write.mockRejectedValueOnce(new Error("Disk full"));
    await expect(downloadSelection(items.slice(0, 1), false)).rejects.toThrow("Disk full");
    expect(desktop.close).toHaveBeenCalledTimes(1);
  });
});
