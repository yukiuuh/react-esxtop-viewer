const compressionModes = ["auto", "off", "zero", "constant", "dictionary", "runs", "best"] as const;
export type CompressionMode = (typeof compressionModes)[number];
export type BlockCompression = Exclude<CompressionMode, "auto" | "off" | "zero">;
export const compressionMode = (value: string | null | undefined): CompressionMode =>
  compressionModes.find((mode) => mode === value) ?? "auto";

const MiB = 1024 * 1024;
export const ZERO_MIN_BYTES = 8 * MiB;
export const CONSTANT_MIN_BYTES = 128 * MiB;
export const BEST_MIN_BYTES = 256 * MiB;

// Cost and savings scale with the parsed doubles. Header bytes and numeric
// spelling can distort the size of the CSV on disk.
export const selectCompression = (
  requested: CompressionMode,
  numericBytes: number,
): Exclude<CompressionMode, "auto"> => {
  if (numericBytes === 0) return "off";
  if (requested !== "auto") return requested;
  if (numericBytes < ZERO_MIN_BYTES) return "off";
  if (numericBytes < CONSTANT_MIN_BYTES) return "zero";
  if (numericBytes < BEST_MIN_BYTES) return "constant";
  return "best";
};
