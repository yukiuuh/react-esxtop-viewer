import { expect, test, vi } from "vite-plus/test";
import { parseByteRow } from "./byteNumbers";

const encoder = new TextEncoder();

test("reads exact exponent scales without decoding numbers, and batches nearby fallbacks", () => {
  const parse = (cells: string[]) => {
    const line = encoder.encode('"時刻","' + cells.join('","') + '"');
    const values = new Float64Array(cells.length);
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    try {
      parseByteRow(line, values, 0, new Uint8Array(cells.length), 1);
      const calls = decode.mock.calls.length;
      expect(Array.from(values)).toEqual(cells.map(Number.parseFloat));
      return calls;
    } finally {
      decode.mockRestore();
    }
  };
  // The timestamp always needs one decode.
  expect(
    parse(["0", "-0e-22", "+.25E+2", "1.e22", "999999999999999e-22", ".123456789012345e37"]),
  ).toBe(1);
  const unusual = ["12ms", "1e", "1e-23", "1E+23", "1.234567890123456789", " -0", "NaN"];
  expect(parse(Array.from({ length: 40 }, () => unusual).flat())).toBeLessThan(8);
});

test("reads bare decimals directly and keeps fallbacks aligned in a mixed row", () => {
  const values = new Float64Array(7);
  const active = new Uint8Array(values.length);
  const line = encoder.encode('t,0,2,-0,+.12e2,"5",1.5,77\r');
  const decode = vi.spyOn(TextDecoder.prototype, "decode");
  try {
    expect(parseByteRow(line, values, 0, active, 1)).toBe("t");
    expect(decode).toHaveBeenCalledTimes(1);
  } finally {
    decode.mockRestore();
  }
  expect(Array.from(values)).toEqual([0, 2, -0, 12, 5, 1.5, 77]);
  expect(Array.from(active)).toEqual([0, 1, 1, 1, 1, 1, 1]);
  const mixed = encoder.encode('日時,8秒,"5ms",4.2秒,1x,9e-40,"7",12345678901234567890');
  expect(parseByteRow(mixed, values, 0, active, 1)).toBe("日時");
  expect(Array.from(values)).toEqual([8, 5, 4.2, 1, 9e-40, 7, Number("12345678901234567890")]);
});

test("keeps byte and text positions aligned across UTF-8, long cells and partial windows", () => {
  const cells = [
    "1e+",
    "2.5秒",
    "0",
    "0.00",
    "",
    "-Infinity",
    "🌳",
    " 9e3",
    ...Array.from({ length: 900 }, (_, i) => [i + "µs", "-0", "4", "3.5", ""][i % 5] ?? ""),
    "7" + "界".repeat(2100),
    "3.14e-320",
    "+1E000000000000003",
    "0.00",
    "2秒",
    " 1.5",
  ];
  const bytes = encoder.encode('pad"日時","' + cells.join('","') + '"\r\n"next","5"');
  const line = bytes.subarray(3, bytes.indexOf(10));
  const values = new Float64Array(cells.length);
  const active = new Uint8Array(cells.length);
  expect(parseByteRow(line, values, 0, active, 1)).toBe("日時");
  const expected = cells.map(Number.parseFloat);
  expect(Array.from(values)).toEqual(expected);
  expect(Array.from(active)).toEqual(expected.map((x) => Number(!Object.is(x, 0))));
});

test("isolated fallbacks in wide rows decode only their own fields", () => {
  const cells = Array<string>(2000).fill("1");
  for (const column of [1, 301, 721, 1200]) cells[column] = "2ms";
  const line = encoder.encode('"t","' + cells.join('","') + '"');
  const decode = vi.spyOn(TextDecoder.prototype, "decode");
  try {
    const values = new Float64Array(cells.length);
    parseByteRow(line, values, 0, new Uint8Array(cells.length), 1);
    const lengths = decode.mock.calls.map(([input]) => input?.byteLength);
    expect(lengths).toEqual([5, 5, 5, 5, 3]);
    expect(Array.from(values)).toEqual(cells.map(Number.parseFloat));
  } finally {
    decode.mockRestore();
  }
});

test("checks the complete quoted cell even in an unaligned view near the row end", () => {
  const cells = [
    "9",
    "08",
    "007",
    "0.01",
    "09.99",
    "903.14",
    "1.2x",
    "3.4:",
    "3./5",
    "2:4",
    "20.01ms",
    "1e4",
    "0.001",
    "0.00ms",
    "0.00e12",
    "-0.00",
    "0.00",
    "0",
    "4.00",
  ];
  for (const suffix of ["", "\r", ',"extra"']) {
    const bytes = encoder.encode('pad"t","' + cells.join('","') + '"' + suffix + '\n"1","80"');
    const line = bytes.subarray(3, bytes.indexOf(10));
    const values = new Float64Array(cells.length);
    expect(parseByteRow(line, values, 0, new Uint8Array(cells.length), 1)).toBe("t");
    expect(Array.from(values)).toEqual(cells.map(Number.parseFloat));
  }
});

test("decodes decimals and falls back to parseFloat without losing field boundaries", () => {
  const cells = [
    "0",
    "00",
    "001",
    "999",
    "1000",
    "0.00",
    "09.01",
    "123.45",
    "999.99",
    "1000.00",
    "-0",
    "-0.00",
    "+0",
    "123.4",
    "2.",
    ".125",
    ".",
    "",
    " ",
    " 2e3",
    "-.2E-3",
    "12秒",
    "50ms",
    "NaN",
    "Infinity",
    "1.2.3",
    "1.2345",
    "7",
  ];
  for (const count of [14, 15, 16, 19, 20]) {
    const digits = "9876543210".repeat(2).slice(0, count);
    for (let point = 0; point <= count; point++) {
      cells.push("+" + digits.slice(0, point) + "." + digits.slice(point), "-1.25");
    }
  }
  const line = encoder.encode('"時刻","' + cells.join('","') + '"\r');
  const values = new Float64Array(cells.length);
  const active = new Uint8Array(cells.length);
  expect(parseByteRow(line, values, 0, active, 1)).toBe("時刻");
  const expected = cells.map(Number.parseFloat);
  expect(Array.from(values)).toEqual(expected);
  expect(Array.from(active)).toEqual(expected.map((value) => Number(!Object.is(value, 0))));
});

test("writes ragged rows in column order and resets activity only at a block boundary", () => {
  const values = new Float64Array(8).fill(42);
  const active = new Uint8Array(4).fill(1);
  const parse = (line: string, slot: number) =>
    parseByteRow(encoder.encode(line), values, slot, active, 2);
  expect(parse('"first","0","-0","0","4","extra"', 0)).toBe("first");
  expect(Array.from(active)).toEqual([0, 1, 0, 1]);
  expect(parse('"次","1.23","0","0"', 1)).toBe("次");
  expect(Array.from(values)).toEqual([0, 1.23, -0, 0, 0, 0, 4, NaN]);
  expect(Array.from(active)).toEqual([1, 1, 0, 1]);
  expect(parse('"next","0",,"0",', 0)).toBe("next");
  expect(Array.from(active)).toEqual([0, 1, 0, 1]);
  expect(parse('"last"\r', 1)).toBe("last");
  expect(Array.from(values)).toEqual([0, NaN, NaN, NaN, 0, NaN, NaN, NaN]);
});
