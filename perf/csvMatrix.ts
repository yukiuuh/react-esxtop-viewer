import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { computeEsxtopFieldTree } from "../src/parsers/esxtopTree";

// Hold the number of values and the Auto tier fixed. Each simulated VM
// exposes the same 32 counters, in the same order, as its neighbours.
const shapes = [
  { shape: "wide", rows: 256, columns: 131_072 },
  { shape: "tall", rows: 65_536, columns: 512 },
  { shape: "both", rows: 1_024, columns: 32_768 },
] as const;
const profiles = ["repeated", "mixed", "changing"] as const;
type Profile = (typeof profiles)[number] | "variable";
export const csvMatrix = [
  ...shapes.flatMap((shape) =>
    profiles.map((profile) => ({ ...shape, profile, name: `${shape.shape}-${profile}` as const })),
  ),
  { ...shapes[0], profile: "variable", name: "wide-variable" },
] as const;

// An odd step modulo 2^16 visits every value once in the longest capture.
const cellId = (profile: Profile, row: number, column: number) => {
  if (profile === "variable")
    return 1 + ((row * (40_503 + 2 * (column >>> 5)) + column * 25_173 + 42) & 0xffff);
  let step = row;
  if (profile === "repeated" || (profile === "mixed" && column % 8 >= 4)) {
    switch (column % 4) {
      case 0:
        if (profile === "mixed") return 0;
        step = 0;
        break;
      case 1:
        step = 0;
        break;
      case 2:
        step = row % 4;
        break;
      case 3:
        step = Math.floor(row / 32);
        break;
    }
  }
  return 10_000 + ((step * (40_503 + 2 * (column >>> 16)) + column * 25_173 + 42) & 0xffff);
};

// Keep large integers disjoint from the signed decimals. Vary the cell
// widths without introducing repeated values or missing columns.
const numericValue = (profile: Profile, id: number) => {
  if (profile !== "variable") return id / 100;
  if (id % 5 === 0) return 1_000 + id;
  return (id % 7 === 0 ? -id : id) / 100;
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export const writeMatrixCsv = async (
  path: string,
  { rows, columns, profile }: { rows: number; columns: number; profile: Profile },
) => {
  const fields = ["(PDH-CSV 4.0) (UTC)(0)"];
  for (let c = 0; c < columns; c++) {
    const vm = Math.floor(c / 32);
    fields.push(`\\\\bench\\Group Cpu(${vm}:vm-${vm})\\Counter ${c % 32}`);
  }
  const header = '"' + fields.join('","') + '"';
  const timestamps = Array.from({ length: rows }, (_, r) =>
    new Date(Date.UTC(2025, 0, 1) + 2000 * r).toISOString(),
  );
  const input = createHash("sha256");
  const file = await open(path, "w");
  try {
    const spellings = Array.from({ length: 10_000 + 65_536 }, (_, id) => {
      const value = numericValue(profile, id);
      const text = profile === "variable" ? String(value) : value.toFixed(2).padStart(6, "0");
      return ',"' + text + '"';
    });
    const values: string[] = [];
    const write = async (text: string) => {
      input.update(text);
      await file.writeFile(text);
    };
    await write(header + "\n");
    let batch = "";
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < columns; c++) values[c] = spellings[cellId(profile, r, c)] as string;
      batch += '"' + timestamps[r] + '"' + values.join("") + "\n";
      if (batch.length >= 1024 * 1024 || r === rows - 1) {
        await write(batch);
        batch = "";
      }
    }
  } finally {
    await file.close();
  }

  // Compute the reference in column order without parsing the generated
  // CSV or retaining a second dataset in memory.
  const numeric = createHash("sha256");
  const column = new Float64Array(rows);
  for (let c = 0; c < columns; c++) {
    for (let r = 0; r < rows; r++) column[r] = numericValue(profile, cellId(profile, r, c));
    numeric.update(column);
  }
  return {
    inputSha256: input.digest("hex"),
    fields: sha256(JSON.stringify(fields)),
    tree: sha256(JSON.stringify(computeEsxtopFieldTree(fields))),
    numeric: numeric.digest("hex"),
    timestamps: sha256(JSON.stringify(timestamps)),
    header: sha256(header),
  };
};
