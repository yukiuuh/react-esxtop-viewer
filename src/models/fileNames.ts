// Reserve names at enqueue time so retries and removals never renumber surviving files.
export function createFileNamer(existing: Iterable<string> = []) {
  const names = new Set(Array.from(existing, (name) => name.toLowerCase()));
  const nextCopy = new Map<string, number>();
  return (fileName: string) => {
    const csv = /\.csv$/i.test(fileName);
    const extension = csv ? ".csv" : "";
    const stem = csv
      ? fileName
          .slice(0, -4)
          .replace(/[\\/\p{Cc}:*?"<>|]/gu, "_")
          .trim() || "capture"
      : fileName;
    let name = stem + extension;
    const key = name.toLowerCase();
    if (names.has(key)) {
      let copy = nextCopy.get(key) ?? 2;
      do {
        name = stem + " (" + copy++ + ")" + extension;
      } while (names.has(name.toLowerCase()));
      nextCopy.set(key, copy);
    }
    names.add(name.toLowerCase());
    return name;
  };
}
