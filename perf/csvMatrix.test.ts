import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "vite-plus/test";
import { parseCsvHeaderLine, parseCsvDataLine } from "../src/parsers/csvFormat";
import { csvMatrix, writeMatrixCsv } from "./csvMatrix";
import { withTemporaryCsvFiles } from "./scenarios";

test("keeps the nine fixed-width cases and the variable-width control at the same raw size", () => {
  expect(new Set(csvMatrix.map((input) => input.name)).size).toBe(10);
  expect(
    csvMatrix.filter((input) => input.profile === "variable").map((input) => input.name),
  ).toEqual(["wide-variable"]);
  for (const { rows, columns } of csvMatrix) {
    expect(rows * columns * 8).toBe(256 * 1024 * 1024);
    expect(columns % 32).toBe(0);
  }
});

test("generated controls preserve spelling length and match an independent CSV read", async () => {
  await withTemporaryCsvFiles(undefined, 1, async ([path]) => {
    if (!path) throw new Error("Missing temporary file");
    const lengths = new Set<number>();
    const rows = 65;
    const columns = 64;
    for (const profile of ["mixed", "changing", "repeated", "variable"] as const) {
      const hashes = await writeMatrixCsv(path, { rows, columns, profile });
      const csv = await readFile(path, "utf8");
      if (profile !== "variable") lengths.add(csv.length);
      expect(createHash("sha256").update(csv).digest("hex")).toBe(hashes.inputSha256);
      const [header, ...lines] = csv.trimEnd().split("\n");
      const fields = parseCsvHeaderLine(header ?? "");
      expect(new Set(fields).size).toBe(columns + 1);
      expect(lines.length).toBe(rows);
      const data = lines.map(parseCsvDataLine);
      if (profile === "variable") {
        const cells = data.flatMap((row) => row.slice(1));
        expect(cells.some((cell) => cell.startsWith("-"))).toBe(true);
        expect(cells.some((cell) => Number.isInteger(Number(cell)))).toBe(true);
        expect(new Set(lines.map((line) => line.length)).size).toBeGreaterThan(1);
      }
      const hash = createHash("sha256");
      const counts = [];
      for (let c = 1; c <= columns; c++) {
        const values = Float64Array.from(data, (row) => Number(row[c]));
        hash.update(values);
        counts.push(new Set(values).size);
        expect(values.includes(0)).toBe(profile === "mixed" && (c - 1) % 8 === 4);
      }
      expect(hash.digest("hex")).toBe(hashes.numeric);
      expect(counts.filter((n) => n === rows).length).toBe(
        profile === "changing" || profile === "variable"
          ? columns
          : profile === "mixed"
            ? columns / 2
            : 0,
      );
      if (profile === "repeated") expect(counts.slice(0, 4)).toEqual([1, 1, 4, 3]);
    }
    expect(lengths.size).toBe(1);
  });
});
