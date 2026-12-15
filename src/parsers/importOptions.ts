import { compressionMode, type CompressionMode } from "./compression";

export const csvParsers = ["wasm", "js"] as const;
export const parallelModes = ["auto", "on", "off"] as const;
export const blockSizesMiB = ["auto", 8, 16, 32, 64, 128] as const;

export interface CsvImportOptions {
  readonly parser: (typeof csvParsers)[number];
  readonly compression: CompressionMode;
  readonly parallelism: (typeof parallelModes)[number];
  readonly blockSizeMiB: (typeof blockSizesMiB)[number];
}

export const readBlockSize = (value: number | string | null | undefined) =>
  blockSizesMiB.find((size) => String(size) === String(value)) ?? "auto";

// Only send these values to workers. Reject obsolete settings and arbitrary
// allocation sizes from browser storage independently.
export const csvImportOptions = (options: {
  parser?: string | null;
  compression?: string | null;
  parallelism?: string | null;
  blockSizeMiB?: number | string | null;
}): CsvImportOptions => ({
  parser: options.parser === "js" ? "js" : "wasm",
  compression: compressionMode(options.compression),
  parallelism: parallelModes.find((mode) => mode === options.parallelism) ?? "auto",
  blockSizeMiB: readBlockSize(options.blockSizeMiB),
});
