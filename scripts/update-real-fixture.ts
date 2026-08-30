import { writeFile } from "node:fs/promises";
import {
  computeRealDataFingerprint,
  REAL_FIXTURE_EXPECTED_PATH,
  REAL_FIXTURE_PATH,
  REPRESENTATIVE_CATEGORIES,
} from "./lib/real-data-fingerprint";

const fingerprint = await computeRealDataFingerprint(REAL_FIXTURE_PATH);
await writeFile(REAL_FIXTURE_EXPECTED_PATH, `${JSON.stringify(fingerprint, null, 2)}\n`, "utf8");

console.log(`Updated ${REAL_FIXTURE_EXPECTED_PATH}`);
console.log(`Fixture SHA-256: ${fingerprint.fixtureSha256}`);
console.log(
  `Rows: ${fingerprint.rowCount}; fields: ${fingerprint.fieldCount}; bytes: ${fingerprint.fileSizeBytes}`,
);
fingerprint.columnChecks.forEach((check, index) => {
  console.log(`${REPRESENTATIVE_CATEGORIES[index]}: [${check.fieldIndex}] ${check.field}`);
});
