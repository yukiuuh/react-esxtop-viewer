// Local browser measurements, separate from the hardware-specific R1–R8 baselines.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { open, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";
import { build, preview, type PreviewServer } from "vite";
import { REAL_FIXTURE_PATH } from "../scripts/lib/real-data-fingerprint";
import { selectCompression } from "../src/parsers/compression";
import expected from "../tests/fixtures/esxtop_sample.expected.json" with { type: "json" };
import { csvMatrix, writeMatrixCsv } from "./csvMatrix";
import { PACKED_FIXTURE_BYTES } from "./fixtureStorage";
import { intervalMs, measureCsv } from "./measureCsv";
import { calculateStatistics } from "./report";
import { readRuntimeEnvironment } from "./runtimeEnvironment";
import { withTemporaryCsvFiles } from "./scenarios";

const cases = [
  "sample",
  "pair",
  "small",
  "medium",
  "large",
  "unique",
  "dense",
  "late",
  "burst",
  ...csvMatrix.map((item) => item.name),
] as const;
type Input = (typeof cases)[number];
const matrixCase = (name: Input) => csvMatrix.find((item) => item.name === name);
const request = process.argv[2] ?? "sample";
const inputs = cases.filter(
  (name) => request === "all" || request === name || (request === "matrix" && matrixCase(name)),
);
assert(
  inputs.length && process.argv.length <= 3,
  `Expected one of: ${cases.join(", ")}, matrix, all`,
);
const repetitions = Number(process.env["CSV_RUNS"] ?? 5);
assert(Number.isSafeInteger(repetitions) && repetitions > 0);

const selected = process.env["ESXTOP_CSV_PARSER"] ?? "wasm";
assert(selected === "js" || selected === "bytes" || selected === "wasm");
const baseline = process.env["CSV_BASELINE_DIR"];
const builds = baseline
  ? ["before", selected]
  : process.env["ESXTOP_CSV_PARSER"]
    ? [selected]
    : ["js", "wasm"];

const fixture = inputs.some((name) => !matrixCase(name))
  ? await readFile(REAL_FIXTURE_PATH)
  : undefined;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
if (fixture) assert.equal(sha256(fixture), expected.fixtureSha256);

// Truncate or repeat original rows to exercise each automatic size threshold.
// In the unique control every value in a column changes with every row.
const rowCounts: Partial<Record<Input, number>> = {
  small: 4,
  medium: 160,
  large: 272,
  unique: 272,
};
const prepare = async (path: string, name: Input, rows: number) => {
  assert(fixture);
  const start = fixture.indexOf(10) + 1;
  assert(start && fixture[fixture.length - 1] === 10);
  if (rowCounts[name]) {
    const file = await open(path, "w");
    try {
      await file.writeFile(fixture.subarray(0, start));
      let position = start;
      for (let row = 0; row < rows; row++) {
        if (name === "unique") {
          await file.writeFile(`"t${row}"` + `,"${row + 1}"`.repeat(expected.fieldCount) + "\n");
        } else {
          const end = fixture.indexOf(10, position) + 1;
          assert(end > position);
          await file.writeFile(fixture.subarray(position, end));
          position = end === fixture.length ? start : end;
        }
      }
    } finally {
      await file.close();
    }
    return;
  }

  // Change only quoted zeros, keeping the header, timestamps and line lengths intact.
  const data = Buffer.from(fixture);
  let row = 0;
  for (let i = start; i < data.length; i++) {
    if (data[i] === 10) row++;
    if (name === "late" && row < rows / 2) continue;
    if (name === "burst" && row !== Math.floor(rows * 0.9)) continue;
    if (data[i] !== 44 || data[i + 1] !== 34 || data[i + 2] !== 48) continue;
    if (
      data[i + 3] === 34 ||
      (data[i + 3] === 46 && data[i + 4] === 48 && data[i + 5] === 48 && data[i + 6] === 34)
    ) {
      data[i + 2] = 49;
    }
  }
  await writeFile(path, data);
};

type Measurement = Awaited<ReturnType<typeof measureCsv>>;
type Variant = { build: string; mode: "off" | "auto" | "best" };
const variantsFor = (name: Input): Variant[] => {
  const auto = builds.map((build): Variant => ({ build, mode: "auto" }));
  if (matrixCase(name)) {
    const off = baseline ? builds : [selected];
    return [...auto, ...off.map((build): Variant => ({ build, mode: "off" }))];
  }
  if (baseline) return auto;
  if (name === "sample")
    return [...auto, { build: selected, mode: "off" }, { build: selected, mode: "best" }];
  if (rowCounts[name])
    return [
      { build: selected, mode: "off" },
      { build: selected, mode: "auto" },
    ];
  return auto;
};

const environment = await readRuntimeEnvironment();
const servers = new Map<string, PreviewServer>();
process.env["VITE_ESXTOP_PERF"] = "1";
process.env["BASE_PATH"] = "";
const browser = await chromium.launch({ headless: true, args: ["--enable-precise-memory-info"] });
const compare = async (name: Input, paths: readonly string[]) => {
  const matrix = matrixCase(name);
  const rows = matrix?.rows ?? rowCounts[name] ?? expected.rowCount;
  const columns = matrix?.columns ?? expected.fieldCount;
  const dense = rows * columns * 8;
  const modified = name !== "sample" && name !== "pair";
  const path = paths[0];
  assert(path);
  const reference = matrix && (await writeMatrixCsv(path, matrix));
  if (modified && !matrix) await prepare(path, name, rows);
  const inputSha256 =
    reference?.inputSha256 ?? (modified ? sha256(await readFile(path)) : expected.fixtureSha256);
  const fileBytes = (await stat(path)).size;
  const variants = variantsFor(name).map(({ build, mode }) => ({
    build,
    mode,
    schemaBytes: 0,
    samples: [] as Measurement["sample"][],
  }));
  let hashes: NonNullable<Measurement["verification"]>["hashes"] | undefined;
  for (let round = 0; round <= repetitions; round++) {
    // Rotate the order to balance drift. Only warm-ups materialize every column.
    const shift = round % variants.length;
    for (const variant of [...variants.slice(shift), ...variants.slice(0, shift)]) {
      const { build, mode, samples } = variant;
      const url = servers.get(build)?.resolvedUrls?.local[0];
      assert(url);
      const parser = build === "before" ? selected : build;
      const { sample, strategy, verification } = await measureCsv(
        browser,
        url,
        parser,
        [...paths],
        round === 0,
        mode,
      );
      assert(sample.transferBytes <= dense * paths.length);
      if (build !== "before") assert.equal(strategy, selectCompression(mode, dense));
      if (mode === "off") {
        assert.equal(sample.transferBytes, dense * paths.length);
      } else if (build !== "before") {
        if (
          matrix?.profile === "changing" ||
          matrix?.profile === "variable" ||
          ["dense", "burst", "late", "unique", "small"].includes(name)
        ) {
          assert.equal(sample.transferBytes, dense * paths.length);
        } else if (!modified && mode === "auto") {
          assert.equal(sample.transferBytes, PACKED_FIXTURE_BYTES * paths.length);
        } else if (matrix) {
          assert(sample.transferBytes < dense, `Expected savings for ${name}`);
        }
      }
      if (verification) {
        variant.schemaBytes = verification.schemaBytes;
        const actual = verification.hashes;
        assert.equal(actual.fields, reference?.fields ?? expected.fieldListSha256);
        assert.equal(actual.tree, reference?.tree ?? expected.treeSha256);
        assert.equal(actual.results.length, paths.length);
        for (const [index, file] of actual.results.entries()) {
          assert.equal(file.rowCount, rows);
          assert.equal(file.columnCount, columns + 1);
          assert.equal(file.schema, index === 0 ? "flat" : "reference");
          if (reference) {
            assert.equal(file.numeric, reference.numeric);
            assert.equal(file.timestamps, reference.timestamps);
            assert.equal(file.header, reference.header);
          }
          assert.equal(file.numeric, actual.results[0]?.numeric);
          assert.equal(file.timestamps, actual.results[0]?.timestamps);
        }
        hashes ??= actual;
        assert.deepEqual(actual, hashes);
      } else {
        samples.push(sample);
      }
    }
    console.log(name, round ? `${round}/${repetitions}` : "verified");
  }
  assert(hashes);
  for (const { build, mode, samples } of variants) {
    const { median } = calculateStatistics(samples.map((sample) => sample.loadMs));
    const bytes = calculateStatistics(samples.map((sample) => sample.transferBytes)).median;
    console.log(name, build, mode, median.toFixed(1), "ms", (bytes / 2 ** 20).toFixed(2), "MiB");
  }
  return { name, rows, columns, fileBytes, files: paths.length, inputSha256, hashes, variants };
};

try {
  const required = new Set(inputs.flatMap(variantsFor).map((v) => v.build));
  for (const parser of required) {
    const outDir = parser === "before" && baseline ? baseline : `.perf/parser-${parser}`;
    if (parser !== "before") {
      assert(
        !baseline || resolve(outDir) !== resolve(baseline),
        "Keep the baseline in a separate directory",
      );
      process.env["ESXTOP_CSV_PARSER"] = parser;
      await build({ build: { outDir }, logLevel: "error" });
    }
    servers.set(
      parser,
      await preview({
        build: { outDir },
        preview: { host: "127.0.0.1", port: 0 },
        logLevel: "error",
      }),
    );
  }

  const results = [];
  for (const name of inputs) {
    results.push(
      name === "sample"
        ? await compare(name, [REAL_FIXTURE_PATH])
        : await withTemporaryCsvFiles(
            name === "pair" ? REAL_FIXTURE_PATH : undefined,
            name === "pair" ? 2 : 1,
            (paths) => compare(name, paths),
          ),
    );
  }

  const summary = results.flatMap(({ name, rows, columns, fileBytes, files, variants }) =>
    variants.map(({ build, mode, samples }) => {
      assert.equal(samples.length, repetitions);
      const stats = (key: keyof Measurement["sample"]) =>
        calculateStatistics(samples.map((s) => s[key]));
      const load = stats("loadMs");
      const transferred = stats("transferBytes").median;
      const mib = (bytes: number) => (bytes / (1024 * 1024)).toFixed(2);
      return {
        Input: name,
        Rows: rows,
        Columns: columns,
        Files: files,
        "CSV MiB": mib(fileBytes * files),
        Parser: build,
        Compression: mode === "best" ? "on" : mode,
        "Load ms": load.median.toFixed(1),
        "MAD ms": load.mad.toFixed(1),
        "Peak MiB": mib(stats("rendererPeakBytes").median),
        "Numeric MiB": mib(transferred),
        "Saved %": (100 * (1 - transferred / (rows * columns * 8 * files))).toFixed(1),
        "Body ms": stats("bodyMs").median.toFixed(1),
        "Body streams": stats("parallelism").median,
        "Read ms": stats("readMs").median.toFixed(1),
        "Parse ms": stats("numericMs").median.toFixed(1),
        "Output ms": stats("outputMs").median.toFixed(1),
        "Tree ms": stats("treeMs").median.toFixed(1),
        "Receive ms": stats("receiveMs").median.toFixed(1),
      };
    }),
  );
  const output = `.perf/csv-${request}`;
  const chromiumVersion = browser.version();
  const report = {
    environment,
    chromium: chromiumVersion,
    fixtureSha256: fixture && expected.fixtureSha256,
    selected,
    repetitions,
    intervalMs,
    summary,
    results,
  };
  const headings = Object.keys(summary[0] ?? {});
  const markdown = [
    "# CSV import",
    "",
    `Chromium ${chromiumVersion} · ${environment.cpu} · ${environment.logicalCpuCount} CPUs · Node ${environment.nodeVersion}`,
    "",
    `Medians of ${repetitions} loads after one warm-up. MAD is the median absolute deviation of load time.`,
    `Peak samples renderer RssAnon every ${intervalMs} ms. Numeric includes the transferred values and index.`,
    "Body ms is elapsed time. Read, Parse and Output sum work across streams and can overlap with the header and tree.",
    "Saved % compares transferred bytes with raw Float64 columns. The column count excludes timestamps.",
    "Warm-ups verify the header, tree and agreement on every value and timestamp. Matrix cases also check generated reference values.",
    "",
    headings.join(" | "),
    headings.map(() => "---").join(" | "),
    ...summary.map((row) => Object.values(row).join(" | ")),
    "",
  ].join("\n");
  await writeFile(`${output}.json`, JSON.stringify(report, null, 2) + "\n");
  await writeFile(`${output}.md`, markdown);
  console.table(summary);
  console.log(`${output}.md, ${output}.json`);
} finally {
  await browser.close();
  await Promise.all([...servers.values()].map((s) => s.close()));
}
