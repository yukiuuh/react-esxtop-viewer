import { deepStrictEqual, ok } from "node:assert/strict";
import { unzipSync } from "fflate";

export function checkCsvZip(bytes: Buffer, expected: Record<string, Buffer>) {
  // Collect names before extraction so duplicate entries cannot silently overwrite each other.
  const names: string[] = [];
  const files = unzipSync(bytes, {
    filter: ({ name }) => {
      names.push(name);
      return true;
    },
  });
  deepStrictEqual(names.sort(), Object.keys(expected).sort());
  for (const [name, original] of Object.entries(expected)) {
    const data = files[name];
    ok(data && original.equals(data), "Unexpected CSV bytes for " + name);
  }
}
