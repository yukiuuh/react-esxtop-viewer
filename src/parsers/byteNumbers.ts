import { readCsvCell } from "./csvFormat";
import { MetricTextReader } from "./metricValue";

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
// As in the Rust reader, both operands are exactly representable up to
// 15 mantissa digits and 10^22. Only the final multiply or divide rounds.
const maxDigits = 15;
const maxPower = 22;
const powers = Array.from({ length: maxPower + 1 }, (_, digits) => Number("1e" + digits));

// Accumulate digits while finding the end of each cell, without guessing
// its width or number of decimal places.
export const parseByteRow = (
  line: Uint8Array,
  values: Float64Array,
  slot: number,
  active: Uint8Array,
  stride: number,
): string => {
  if (slot === 0) active.fill(0);
  const view = new DataView(line.buffer, line.byteOffset, line.byteLength);
  const end = line.length - (line[line.length - 1] === 13 ? 1 : 0);
  const comma = line.indexOf(44);
  const timestampEnd = comma === -1 ? end : comma;
  let start = timestampEnd + 1;
  let fallback: MetricTextReader | undefined;
  for (let c = 0; c < active.length; c++) {
    // Match the entire quoted "0", or "0.00", including the delimiter.
    // A short tail goes through the same decimal reader as any other value.
    if (line[start + 1] === 48 && start + 7 <= end) {
      const word = view.getUint32(start, true);
      if (word === 0x2c223022) {
        values[slot + c * stride] = 0;
        start += 4;
        continue;
      }
      if (word === 0x302e3022 && view.getUint32(start + 3, true) === 0x2c223030) {
        values[slot + c * stride] = 0;
        start += 7;
        continue;
      }
    }
    const quoted = line[start] === 34;
    const numberStart = quoted ? start + 1 : start;
    const sign = line[numberStart];
    const first = numberStart + (sign === 45 || sign === 43 ? 1 : 0);
    let i = first;
    let value = 0;
    while (i < end) {
      const d = (line[i] as number) - 48;
      if (d < 0 || d > 9) break;
      value = value * 10 + d;
      i++;
    }
    let count = i - first;
    let scale = 0;
    if (line[i] === 46) {
      i++;
      const point = i;
      while (i < end) {
        const d = (line[i] as number) - 48;
        if (d < 0 || d > 9) break;
        value = value * 10 + d;
        i++;
      }
      scale = i - point;
      count += scale;
    }
    if (line[i] === 69 || line[i] === 101) {
      let j = i + 1;
      const expSign = line[j];
      if (expSign === 43 || expSign === 45) j++;
      const digits = j;
      let exponent = 0;
      // At most maxDigits fractional places can offset a positive exponent.
      while (j < end && exponent <= maxPower + maxDigits) {
        const d = (line[j] as number) - 48;
        if (d < 0 || d > 9) break;
        exponent = exponent * 10 + d;
        j++;
      }
      scale += expSign === 45 ? exponent : -exponent;
      if (j > digits && Math.abs(scale) <= maxPower) i = j;
    }
    const delimiter = quoted ? i + 1 : i;
    if (
      count > 0 &&
      count <= maxDigits &&
      (!quoted || line[i] === 34) &&
      (line[delimiter] === 44 || delimiter === end)
    ) {
      value = scale < 0 ? value * (powers[-scale] as number) : value / (powers[scale] as number);
      if (sign === 45) value = -value;
      values[slot + c * stride] = value;
      if (!Object.is(value, 0)) active[c] = 1;
      start = delimiter + 1;
      continue;
    }
    // Preserve parseFloat's handling of longer mantissas and numeric prefixes.
    let next = i;
    while (next < end && line[next] !== 44) next++;
    const empty = next === start || (quoted && next === start + 2 && line[start + 1] === 34);
    const parsed = empty ? Number.NaN : (fallback ??= new MetricTextReader(line)).read(start, next);
    start = next + 1;
    if (!Object.is(parsed, 0)) active[c] = 1;
    values[slot + c * stride] = parsed;
  }
  return readCsvCell(decoder.decode(line.subarray(0, timestampEnd)));
};
