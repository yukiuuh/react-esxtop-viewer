import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Browser, Page } from "@playwright/test";
import type { CompressionMode } from "../src/parsers/compression";
import type { ParsedMetricTransfer, ParseWorkerResponse } from "../src/parsers/workerProtocol";
import type { PerfPhase } from "./types";

export const intervalMs = 25;

declare global {
  interface Window {
    csvTransfers: ParsedMetricTransfer[];
  }
}

// Capture and hash only on unmeasured warm-ups. Compare the entire logical
// payload including missing values, signed zero, and the trailing empty field.
export const captureTransfers = async (page: Page) => {
  await page.addInitScript(() => {
    window.csvTransfers = [];
    window.Worker = class extends Worker {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        super(...args);
        this.addEventListener("message", ({ data }: MessageEvent<ParseWorkerResponse>) => {
          if (data.type === "done") window.csvTransfers.push(data.result);
        });
      }
    };
  });
};

export const fingerprints = async (page: Page) =>
  page.evaluate(async () => {
    const results = [];
    let schemaBytes = 0;
    for (const { store, schema, transferredNumericBytes } of window.csvTransfers) {
      for (const value of Object.values(schema)) {
        if (value instanceof ArrayBuffer) schemaBytes += value.byteLength;
      }
      const stored =
        "blocks" in store
          ? store.blocks.reduce(
              (sum, block) => sum + block.data.byteLength + block.index.byteLength,
              0,
            )
          : store.numericBuffer.byteLength + (store.columnSlots?.byteLength ?? 0);
      if (stored !== transferredNumericBytes) throw new Error("Unexpected numeric transfer size");

      // Read through the viewer to exercise the same lazy decoding as the chart.
      const columns = new Float64Array(store.rowCount * (store.columnCount - 1));
      for (let c = 1; c < store.columnCount; c++) {
        const column = window.__ESXTOP_PERF_DRIVER__?.numericColumn(results.length, c);
        if (!column || column.length !== store.rowCount) throw new Error("Missing metric column");
        columns.set(column, (c - 1) * store.rowCount);
      }
      const hashes: string[] = [];
      for (const data of [
        columns.buffer,
        new TextEncoder().encode(JSON.stringify(store.timestamps)),
      ]) {
        const digest = await crypto.subtle.digest("SHA-256", data);
        hashes.push(
          Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
        );
      }
      results.push({
        numeric: hashes[0],
        timestamps: hashes[1],
        rowCount: store.rowCount,
        columnCount: store.columnCount,
        schema: schema.type,
        header: schema.headerSha256,
      });
    }
    const verification = await window.__ESXTOP_PERF_DRIVER__?.verifyDataset([]);
    return {
      schemaBytes,
      hashes: { results, tree: verification?.treeSha256, fields: verification?.fieldListSha256 },
    };
  });

// Renderer anonymous resident memory includes the worker and Wasm pages.
// The container's file cache and the Vite build processes are excluded.
const monitorRenderers = async (browser: Browser) => {
  const cdp = await browser.newBrowserCDPSession();
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  await cdp.detach();
  const pids = processInfo.filter((p) => p.type === "renderer").map((p) => p.id);
  assert(pids.length > 0);
  let peak = 0;
  const sample = () => {
    let bytes = 0;
    for (const pid of pids) {
      try {
        const status = readFileSync(`/proc/${pid}/status`, "utf8");
        bytes += Number(/^RssAnon:\s+(\d+)/m.exec(status)?.[1]) * 1024;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
    peak = Math.max(peak, bytes);
  };
  sample();
  assert(peak > 0, "Expected Linux /proc renderer RssAnon");
  const timer = setInterval(sample, intervalMs);
  return () => {
    clearInterval(timer);
    sample();
    assert(Number.isFinite(peak), "Missing Linux /proc renderer RssAnon");
    return peak;
  };
};

export const measureCsv = async (
  browser: Browser,
  url: string,
  parser: string,
  paths: string[],
  warm: boolean,
  compression?: CompressionMode,
) => {
  const page = await browser.newPage();
  try {
    if (warm) await captureTransfers(page);
    if (compression) {
      await page.addInitScript(
        (value) => localStorage.setItem("esxtop.compression", value),
        compression,
      );
    }
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.__ESXTOP_PERF_DRIVER__));
    await page.evaluate(() => window.__ESXTOP_PERF__?.reset("csv"));
    const stop = await monitorRenderers(browser);
    let rendererPeakBytes: number;
    try {
      await page.getByTestId("file-input").setInputFiles(paths);
      await page.waitForFunction(
        (count) => {
          const diagnostics = window.__ESXTOP_PERF__?.snapshot().diagnostics;
          return (
            diagnostics &&
            (diagnostics.errors.length > 0 ||
              (diagnostics.activeWorkerCount === 0 &&
                window.__ESXTOP_PERF_DRIVER__?.datasets().length === count))
          );
        },
        paths.length,
        { timeout: 120_000 },
      );
    } catch (error) {
      const state = await page
        .evaluate(() => {
          const snapshot = window.__ESXTOP_PERF__?.snapshot();
          return {
            phases: snapshot?.durations.map((d) => d.phase),
            diagnostics: snapshot?.diagnostics,
            progress: document.querySelector('[data-testid="file-status"]')?.textContent,
          };
        })
        .catch(() => null);
      console.error("CSV load failed", parser, state);
      throw error;
    } finally {
      rendererPeakBytes = stop();
    }
    const snapshot = await page.evaluate(() => window.__ESXTOP_PERF__?.snapshot());
    assert(snapshot);
    assert.deepEqual(snapshot.diagnostics.errors, []);
    const { durations, diagnostics } = snapshot;
    const duration = (phase: PerfPhase) =>
      durations.filter((d) => d.phase === phase).reduce((sum, d) => sum + d.durationMs, 0);
    const stats = durations.flatMap((d) => (d.csv ? [d.csv] : []));
    assert.equal(stats.length, paths.length);
    assert(
      stats.every((s) => s.parser === parser),
      `Expected ${parser}, got ${stats.map((s) => s.parser).join(", ")}`,
    );
    assert(stats.every((s) => s.compression === stats[0]?.compression));
    assert(stats.every((s) => (parser === "wasm" ? s.wasmBytes > 0 : s.wasmBytes === 0)));
    assert.deepEqual(
      durations.filter((d) => d.phase === "worker.prepareTransfer").map((d) => d.transferBytes),
      paths.map(() => diagnostics.transferBytes / paths.length),
    );
    assert.equal(durations.filter((d) => d.phase === "worker.buildTree").length, 1);
    const scanMs = duration("worker.parseRows");
    const columnsMs = duration("worker.buildColumns");
    const loadMs = duration("load.session");
    assert(loadMs > 0 && scanMs >= 0 && columnsMs > 0);
    return {
      strategy: stats[0]?.compression,
      verification: warm ? await fingerprints(page) : null,
      sample: {
        loadMs,
        scanMs,
        columnsMs,
        bodyMs: scanMs + columnsMs,
        parallelism: Math.max(...stats.map((s) => s.parallelism ?? 1)),
        headerMs: duration("worker.readHeader"),
        treeMs: duration("worker.buildTree"),
        schemaMs: duration("worker.prepareSchemaTransfer"),
        receiveMs: duration("main.receiveWorkerResult"),
        longestLoadTaskMs: Math.max(
          0,
          ...snapshot.longTasks.filter((t) => t.scope === "load").map((t) => t.durationMs),
        ),
        inputMs: stats.reduce((sum, s) => sum + s.inputMs, 0),
        readMs: stats.reduce((sum, s) => sum + (s.readMs ?? 0), 0),
        newlineMs: stats.reduce((sum, s) => sum + (s.newlineMs ?? 0), 0),
        numericMs: stats.reduce((sum, s) => sum + (s.numericMs ?? 0), 0),
        outputMs: stats.reduce((sum, s) => sum + (s.outputMs ?? s.transposeMs ?? 0), 0),
        inputBytes: stats.reduce((sum, s) => sum + s.inputBytes, 0),
        scratchBytes: Math.max(...stats.map((s) => s.scratchBytes)),
        wasmBytes: Math.max(...stats.map((s) => s.wasmBytes)),
        wasmPackedBlocks: stats.reduce((sum, s) => sum + (s.wasmPackedBlocks ?? 0), 0),
        // Earlier Workers wrote every slot in the transferred buffer.
        outputWriteBytes: stats.every((s) => s.outputWriteBytes !== undefined)
          ? stats.reduce((sum, s) => sum + (s.outputWriteBytes ?? 0), 0)
          : diagnostics.transferBytes,
        transferBytes: diagnostics.transferBytes,
        storeBytes: diagnostics.metricStoreEstimatedBytes,
        columnIndexBytes: stats.reduce((sum, s) => sum + (s.columnIndexBytes ?? 0), 0),
        rendererPeakBytes,
        mainHeapBytes: Math.max(...snapshot.heaps.map((h) => h.usedJSHeapSize)),
      },
    };
  } finally {
    await page.close();
  }
};
