import type { FileLoadFailure } from "./fileLoadService";

export const formatLoadFailure = (failure: FileLoadFailure, fileCount: number): string => {
  const position = fileCount > 1 ? ` (file ${failure.selectionOrdinal + 1} of ${fileCount})` : "";
  // Keep the cause and file number visible even for long capture names.
  const name = Array.from(failure.fileName);
  const label =
    name.length > 40
      ? `${name.slice(0, 20).join("")}…${name.slice(-16).join("")}`
      : failure.fileName;
  const file = `“${label}”${position}`;
  switch (failure.error.code) {
    case "empty-file":
      return `${file} is empty (0 bytes).`;
    case "invalid-header":
      return `${file} has no column names. Check the CSV header.`;
    case "unsupported-file":
      return `Unsupported file type for ${file}. Select an esxtop CSV file.`;
    case "read-failed":
      return `Cannot read ${file}. Check file access and try again.`;
    case "timeout":
      return `Parsing ${file} timed out. Try a smaller capture.`;
    case "aborted":
      return `Import of ${file} was interrupted.`;
    case "worker-failed":
      return `Failed to parse ${file}. See console for details.`;
  }
};
