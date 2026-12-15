import assert from "node:assert/strict";
import type { Page } from "@playwright/test";
import { captureTransfers, fingerprints } from "./measureCsv";
import type { PerfCollectorSnapshot } from "./types";

export type Parser = "js" | "wasm" | "bytes";
export type CsvHashes = Awaited<ReturnType<typeof fingerprints>>["hashes"];

export interface ParserCheck {
  parser: Parser;
  verify?: (hashes: CsvHashes) => void;
}

export async function prepareParser(page: Page, check: ParserCheck) {
  if (check.parser === "js") {
    await page.addInitScript(() => localStorage.setItem("esxtop.parser", "js"));
  }
  if (check.parser === "bytes") {
    // Keep parsing in the worker covered by the test policy, not a nested worker.
    await page.addInitScript(() => localStorage.setItem("esxtop.parallelism", "off"));
    await page.context().route("**/esxtopParser.worker-*.js", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: { ...response.headers(), "content-security-policy": "script-src 'self'" },
      });
    });
  }
  if (check.verify) await captureTransfers(page);
}

export function numericTime(snapshot: PerfCollectorSnapshot, parser: Parser, files: number) {
  const stats = snapshot.durations.flatMap((d) => (d.csv ? [d.csv] : []));
  assert.equal(stats.length, files, "Expected CSV statistics for each file");
  let total = 0;
  for (const stat of stats) {
    assert.equal(stat.parser, parser, `Expected parser=${parser}, observed ${stat.parser}`);
    assert(
      parser === "wasm" ? stat.wasmBytes > 0 : stat.wasmBytes === 0,
      "Unexpected WASM allocation",
    );
    assert(
      stat.numericMs !== undefined && Number.isFinite(stat.numericMs),
      "Missing numeric parse time",
    );
    total += stat.numericMs;
  }
  return total;
}

export async function verifyHashes(page: Page, files: number, verify: (hashes: CsvHashes) => void) {
  const { hashes } = await fingerprints(page);
  assert.equal(hashes.results.length, files);
  assert(hashes.fields && hashes.tree, "Missing field or tree hash");
  for (const file of hashes.results) {
    assert(file.numeric && file.timestamps && file.header, "Missing CSV hashes");
  }
  verify(hashes);
}
