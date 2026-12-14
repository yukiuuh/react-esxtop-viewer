import { makeZip } from "client-zip";
import { isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { open } from "@tauri-apps/plugin-fs";
import { indices, stamp, type Interval, type Slice } from "./timeSlice";
import type { Dataset } from "./models/dataset";

// Match the existing parser's LF-delimited records. Keep all original bytes,
// including the header, whitespace, missing values, quotes and CRLF.
const offsetsByFile = new WeakMap<File, Promise<number[]>>();
async function scanLines(file: File) {
  const offsets = [0];
  // Chunk boundaries can occur anywhere, including in a multi-megabyte header or a CRLF.
  const chunkSize = 1024 * 1024;
  for (let base = 0; base < file.size; base += chunkSize) {
    const bytes = new Uint8Array(await file.slice(base, base + chunkSize).arrayBuffer());
    for (let p = bytes.indexOf(10); p >= 0; p = bytes.indexOf(10, p + 1)) {
      offsets.push(base + p + 1);
    }
  }
  if (offsets.at(-1) !== file.size) offsets.push(file.size);
  return offsets;
}

export async function csvSlice(file: File, slice: Slice, rows: number) {
  if (
    !Number.isSafeInteger(slice.first) ||
    !Number.isSafeInteger(slice.end) ||
    slice.first < 0 ||
    slice.end <= slice.first ||
    slice.end > rows
  )
    throw new Error("Choose a range with data.");
  if (slice.first === 0 && slice.end === rows) return file.slice(0, file.size, "text/csv");
  let scan = offsetsByFile.get(file);
  if (!scan) {
    scan = scanLines(file);
    offsetsByFile.set(file, scan);
    void scan.catch(() => offsetsByFile.delete(file));
  }
  const offsets = await scan;
  if (offsets.length !== rows + 2)
    throw new Error("Row count changed. Reload the CSV and try again.");
  return new Blob(
    [file.slice(0, offsets[1]), file.slice(offsets[slice.first + 1], offsets[slice.end + 1])],
    { type: "text/csv" },
  );
}

export type ExportItem = {
  id: string;
  name: string;
  file: File | undefined;
  rows: number;
  slice: Slice;
  count: number;
  first: number | undefined;
  last: number | undefined;
  reason: string;
  range: Interval;
  hasTime: boolean;
};

export function exportItems(
  datasets: readonly Dataset[],
  input: readonly File[],
  clocks: ReadonlyMap<Dataset, readonly number[]>,
  individual: ReadonlyMap<string, Interval>,
  shared: Interval | null,
): ExportItem[] {
  const names = new Set<string>();
  const nextCopy = new Map<string, number>();
  return datasets.map((dataset) => {
    const { id, fileName, selectionOrdinal } = dataset.source;
    const safe =
      fileName
        .replace(/[\\/\p{Cc}:*?"<>|]/gu, "_")
        .replace(/\.csv$/i, "")
        .trim() || "capture";
    const key = safe.toLowerCase();
    let name = safe + ".csv";
    if (names.has(name.toLowerCase())) {
      // Resume after the last duplicate, skipping any suffix already in an input name.
      let copy = nextCopy.get(key) ?? 2;
      do {
        name = safe + " (" + copy++ + ").csv";
      } while (names.has(name.toLowerCase()));
      nextCopy.set(key, copy);
    }
    names.add(name.toLowerCase());
    const file = input[selectionOrdinal];
    const times = clocks.get(dataset);
    const rows = dataset.metricStore.rowCount;
    const range: Interval = shared ??
      individual.get(id) ?? [times?.[0] ?? 1, times?.[rows - 1] ?? rows];
    const slice = times
      ? indices(times, range)
      : shared
        ? { first: 0, end: 0 }
        : { first: range[0] - 1, end: range[1] };
    const count = slice.end - slice.first;
    const reason = !file
      ? "File unavailable"
      : !times && shared
        ? "Check timestamps"
        : !count
          ? "No samples in range"
          : "";
    return {
      id,
      name,
      file,
      rows,
      slice,
      count,
      range,
      hasTime: !!times,
      first: count ? times?.[slice.first] : undefined,
      last: count ? times?.[slice.end - 1] : undefined,
      reason,
    };
  });
}

function fileRange(item: ExportItem) {
  const fraction = item.range.some((t) => t % 1000 !== 0);
  return item.hasTime
    ? item.range
        .map((t) => stamp(t, true, fraction).replace(/[/:]/g, "").replace(" ", "-"))
        .join("_")
    : "rows-" + item.range.join("-");
}

export function exportName(items: readonly ExportItem[], shared: boolean) {
  const first = items[0];
  if (!first || items.some((item) => item.reason || !item.file)) {
    throw new Error("Select files with samples in range.");
  }
  if (items.length === 1) return first.name.slice(0, -4) + "_" + fileRange(first) + ".csv";
  return shared ? "esxtop_" + fileRange(first) + ".zip" : "esxtop_files.zip";
}

async function exportEntries(items: readonly ExportItem[]) {
  const entries: { name: string; input: Blob }[] = [];
  for (const item of items) {
    if (!item.file) throw new Error("Reload the input files to export.");
    entries.push({ name: item.name, input: await csvSlice(item.file, item.slice, item.rows) });
  }
  return entries;
}

// Use the existing Tauri save scope. Write bounded chunks and truncate an existing destination.
async function writeStream(path: string, stream: ReadableStream<Uint8Array>) {
  const file = await open(path, { create: true, write: true, truncate: true });
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let offset = 0;
      while (offset < value.length) {
        const written = await file.write(value.subarray(offset));
        if (!written) throw new Error("Could not finish writing the export.");
        offset += written;
      }
    }
  } finally {
    reader.releaseLock();
    await file.close();
  }
}

export async function downloadSelection(items: readonly ExportItem[], shared: boolean) {
  const name = exportName(items, shared);
  const desktop = isTauri();
  const zip = items.length > 1;
  const path = desktop
    ? await save({
        defaultPath: name,
        filters: [
          zip ? { name: "ZIP", extensions: ["zip"] } : { name: "CSV", extensions: ["csv"] },
        ],
      })
    : null;
  if (desktop && !path) return false;
  const entries = await exportEntries(items);
  const single = entries.length === 1 ? entries[0]?.input : undefined;
  if (path) {
    const stream = single ? single.stream() : makeZip(entries);
    // A file input exposes only the basename. If the user chooses the source as
    // the destination, finish reading its file-backed slices before truncation.
    const destination = path.split(/[\\/]/).pop()?.toLowerCase();
    const mayOverwrite = items.some((item) => item.file?.name.toLowerCase() === destination);
    const output = mayOverwrite ? (await new Response(stream).blob()).stream() : stream;
    await writeStream(path, output);
  } else {
    const result =
      single ??
      (await new Response(makeZip(entries), {
        headers: { "Content-Type": "application/zip" },
      }).blob());
    const link = document.createElement("a");
    link.download = name;
    link.href = URL.createObjectURL(result);
    document.body.append(link);
    try {
      link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    }
  }
  return true;
}
