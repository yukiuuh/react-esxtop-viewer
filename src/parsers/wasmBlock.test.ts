import { expect, test } from "vite-plus/test";
import { createWasmBlock } from "./wasmBlock";
import { encodeBlock, validateBlock } from "./columnCodec";
import { parseByteRow } from "./byteNumbers";

test.runIf(__ESXTOP_CSV_PARSER__ === "wasm")(
  "reads fallback cells from the current row after buffer reuse and growth",
  () => {
    const encoder = new TextEncoder();
    const block = createWasmBlock(256, 8, 2);
    for (let row = 0; row < 3; row++) {
      if (row === 2) block.reserveInput(2 ** 20);
      const cells = ["12.0ms", row + "秒", "0.00", "", "1e-320", "-0", "🌳", " " + (row + 5)];
      const line = encoder.encode('"時刻","' + cells.join('","') + '"\r');
      block.input.set(line, 11);
      block.input.set(encoder.encode('"other","99"'), 11 + line.length);
      const slot = row % 2;
      expect(block.parseRow(line.length, slot, 11)).toBe("時刻");
      for (const [i, raw] of cells.entries()) {
        expect(block.values[i * block.stride + slot]).toBe(Number.parseFloat(raw));
      }
    }
  },
);

test.runIf(__ESXTOP_CSV_PARSER__ === "wasm")(
  "matches parseFloat and the byte reader for signs, scales and incomplete exponents",
  () => {
    const cells = [
      "",
      "0",
      "-0",
      "+0.00",
      "0.00",
      "0.00ms",
      "0.001",
      "0.00E7",
      "000000000000001",
      "1e",
      "-7e+",
      "9E-04ms",
      "1e+9999",
      "1e-9999",
      "1e00000000000000000000000000003",
      "-4.9406564584124654e-324",
      "1.7976931348623157e+308",
      "9.99.1",
      "e3",
      " 2.5",
      "1秒",
    ];
    for (const mantissa of [
      "1",
      "-0",
      "+.125",
      "999999999999999",
      "-0.12345678901234",
      "3.141592653589793",
    ]) {
      for (const exp of [-38, -23, -22, -1, 0, 1, 21, 22, 23, 35, 36, 37, 38]) {
        cells.push(mantissa + "E" + exp);
      }
    }
    const bytes = new TextEncoder().encode('"t","' + cells.join('","') + '"\r');
    const expected = cells.map(Number.parseFloat);
    const block = createWasmBlock(bytes.length, cells.length, 1);
    block.input.set(bytes);
    block.parseRow(bytes.length, 0);
    const values = new Float64Array(cells.length);
    const active = new Uint8Array(cells.length);
    parseByteRow(bytes, values, 0, active, 1);
    expect(Array.from(block.values)).toEqual(expected);
    expect(Array.from(values)).toEqual(expected);
    expect(Array.from(block.active)).toEqual(expected.map((n) => Number(!Object.is(n, 0))));
    expect(active).toEqual(block.active);
  },
);

test.runIf(__ESXTOP_CSV_PARSER__ === "wasm")(
  "matches parseFloat when a run of fixed-width numbers changes format within a row",
  () => {
    const width = 21;
    const block = createWasmBlock(512, width, 2);
    const encoder = new TextEncoder();
    for (const prefix of ["0", "5", "29", "305", "0.00", "41.09", "123.45"]) {
      for (const count of [7, 8, 9, 15, 16, 17]) {
        const cells = [...Array<string>(count).fill(prefix), "-0.00", "12ms", "2e3", "12345.67"];
        const { written } = encoder.encodeInto('"t","' + cells.join('","') + '"', block.input);
        expect(block.parseRow(written, 0)).toBe("t");
        for (let i = 0; i < width; i++) {
          const expected = Number.parseFloat(cells[i] ?? "");
          expect(block.values[i * block.stride]).toBe(expected);
          expect(block.active[i]).toBe(Object.is(expected, 0) ? 0 : 1);
        }
      }
    }
  },
);

test.runIf(__ESXTOP_CSV_PARSER__ === "wasm")(
  "preserves mixed fields when neighbouring values change width",
  () => {
    const cells = [
      "0",
      "1.00",
      "9.00",
      "123.45",
      "-987.65",
      "-000.00",
      "+011.22",
      "0.25",
      "-3",
      "2e4",
      "42ms",
      "4.00ms",
      "",
      "999.991",
      "000.00",
      "-123.45ms",
      "7",
    ];
    const width = 96;
    const block = createWasmBlock(2048, width, 1);
    const encoder = new TextEncoder();
    for (const padding of ["1", "12345.67"]) {
      for (let offset = 0; offset < cells.length; offset++) {
        const row = Array<string>(width).fill(padding);
        row.splice(offset, cells.length, ...cells);
        const { written } = encoder.encodeInto('"t","' + row.join('","') + '"', block.input);
        block.parseRow(written, 0);
        const expected = row.map((cell) => Number.parseFloat(cell));
        expect(Array.from(block.values)).toEqual(expected);
        expect(Array.from(block.active)).toEqual(expected.map((n) => (Object.is(n, 0) ? 0 : 1)));
      }
    }
  },
);

test.runIf(__ESXTOP_CSV_PARSER__ === "wasm")(
  "packs blocks identically to TypeScript including padding, signed zeros and missing values",
  () => {
    const width = 20;
    const stride = 1024;
    const block = createWasmBlock(64, width, stride);
    const special = [0, -0, Infinity, -Infinity, NaN, 123.25];
    for (const height of [2, 3, 7, 8, 9, 15, 16, 32, 65, 127, 255, 256, 257, 1024]) {
      for (const mode of ["constant", "best"] as const) {
        block.values.fill(12345);
        block.active.fill(0);
        for (let r = 0; r < height; r++) {
          const row = [
            1,
            -0,
            NaN,
            r + 1,
            r < height / 2 ? 7 : 17,
            special[r % special.length] as number,
            r % 2 ? -0 : 0,
            r % 3,
            r % 5,
            r % 9,
            r % 17,
            r % 33,
            r % 65,
            r % 129,
            Math.floor(r / 3),
            r % 255,
            r % 256,
          ];
          for (let c = 0; c < width; c++) {
            const value = row[c] ?? 0;
            block.values[c * stride + r] = value;
            if (!Object.is(value, 0)) block.active[c] = 1;
          }
        }
        const expected = encodeBlock(block.values, height, mode, block.active, stride);
        const packed = block.pack(height, mode);
        if (!packed) throw new Error("Expected a packed block");
        expect(validateBlock(packed, width)).toBeLessThan(height * width * 8);
        expect(packed.index).toEqual(expected.index);
        expect(new Uint8Array(packed.data.buffer)).toEqual(new Uint8Array(expected.data.buffer));
      }
    }
  },
);

test.runIf(__ESXTOP_CSV_PARSER__ === "wasm")(
  "keeps dense blocks intact for the general encoder and owns the transferred bytes",
  () => {
    const block = createWasmBlock(64, 4, 256);
    block.active.fill(1);
    block.values.fill(7);
    expect(block.pack(257, "best")).toBeUndefined();
    const packed = block.pack(32, "constant");
    if (!packed) throw new Error("Expected a packed block");
    block.reserveInput(1024 * 1024);
    const dense = Float64Array.from(block.values, (_, i) => i + 1);
    block.values.set(dense);
    expect(block.pack(32, "best")).toBeUndefined();
    expect(block.values).toEqual(dense);
    expect(block.packedBlocks).toBe(1);
    expect(packed.data.getFloat64(0, true)).toBe(7);
    expect(packed.index).toEqual(new Uint32Array([1, 65, 129, 193]));
  },
);

test.runIf(__ESXTOP_CSV_PARSER__ === "wasm")(
  "overwrites old padding and previous values as blocks change between sparse and dense",
  () => {
    const block = createWasmBlock(64, 3, 2);
    const encoder = new TextEncoder();
    const parse = (line: string, slot: number) => {
      const { written } = encoder.encodeInto(line, block.input);
      block.parseRow(written, slot);
    };
    const zeros = '"t","0","0","0"';
    parse('"t","0","7","0"', 0);
    parse(zeros, 1);
    block.expandColumns(4);
    parse(zeros, 2);
    parse('"t","-0","9","0"', 3);
    expect(Array.from(block.values)).toEqual([0, 0, 0, -0, 7, 0, 0, 9, 0, 0, 0, 0]);
    parse('"t","1","2","3"', 0);
    expect(Array.from(block.active)).toEqual([1, 1, 1]);
    parse(zeros, 0);
    expect([block.values[0], block.values[4], block.values[8]]).toEqual([0, 0, 0]);
    expect(Array.from(block.active)).toEqual([0, 0, 0]);
  },
);

test.runIf(__ESXTOP_CSV_PARSER__ === "wasm")(
  "reuses the same linear memory for input and output across blocks and JS fallback calls",
  () => {
    const block = createWasmBlock(128, 3, 2);
    const { input, values } = block;
    const memory = input.buffer;
    const encoder = new TextEncoder();
    const parse = (line: string, slot: number) => {
      const { written } = encoder.encodeInto(line, input);
      return block.parseRow(written, slot);
    };

    expect(values.buffer).toBe(memory);
    expect(block.active.buffer).toBe(memory);
    expect(parse('"first","1.23","-0","50ms"', 0)).toBe("first");
    expect(parse('"second","2e3","4","5"', 1)).toBe("second");
    expect(Array.from(values)).toEqual([1.23, 2000, -0, 4, 50, 5]);
    expect(parse('"次","7"', 0)).toBe("次");
    expect(Array.from(values)).toEqual([7, 2000, Number.NaN, 4, Number.NaN, 5]);
    expect(parse('"zero","0.00","-0","0"', 0)).toBe("zero");
    expect(Array.from(block.active)).toEqual([0, 1, 0]);
    expect(parse('"next","2","0.00","0"', 1)).toBe("next");
    expect(Array.from(block.active)).toEqual([1, 1, 0]);
    expect(parse('"short","0"', 0)).toBe("short");
    expect(Array.from(block.active)).toEqual([0, 1, 1]);
    expect(input.buffer).toBe(memory);
    expect(values.buffer).toBe(memory);
  },
);

test.runIf(__ESXTOP_CSV_PARSER__ === "wasm")(
  "matches parseFloat around the 15-digit limit without shifting subsequent cells",
  () => {
    const cells = ["0.00", "0", "-0", "-0.00", ".", "", " 2e3", "12秒", "NaN", "Infinity"];
    for (const count of [14, 15, 16, 19, 20]) {
      const digits = "9876543210".repeat(2).slice(0, count);
      for (let point = 0; point <= count; point++) {
        cells.push(`+${digits.slice(0, point)}.${digits.slice(point)}`, "-1.25");
      }
    }
    const line = new TextEncoder().encode(`"時刻","${cells.join('","')}"\r`);
    const block = createWasmBlock(line.length, cells.length, 1);
    block.input.set(line);
    expect(block.parseRow(line.length, 0)).toBe("時刻");
    expect(Array.from(block.values)).toEqual(cells.map(Number.parseFloat));
  },
);

test.runIf(__ESXTOP_CSV_PARSER__ === "wasm")(
  "keeps every column and the unparsed input when either WASM buffer grows",
  () => {
    const block = createWasmBlock(80, 3, 2);
    const bytes = new TextEncoder().encode('"t","1","0","-0"\n"u","2","0","3"\n"終","4ms","5"\r');
    block.input.set(bytes);
    const first = block.newline(0, bytes.length);
    const second = block.newline(first + 1, bytes.length);
    expect(block.parseRow(first, 0)).toBe("t");
    expect(block.parseRow(second - first - 1, 1, first + 1)).toBe("u");
    block.expandColumns(8);
    block.reserveInput(1024 * 1024 * 2);
    expect(block.input.subarray(0, bytes.length)).toEqual(bytes);
    expect(block.input.buffer).toBe(block.values.buffer);
    expect(block.active.buffer).toBe(block.values.buffer);
    expect(block.newline(second + 1, bytes.length)).toBe(bytes.length);
    expect(block.parseRow(bytes.length - second - 1, 2, second + 1)).toBe("終");
    expect(Array.from(block.values.subarray(0, 3))).toEqual([1, 2, 4]);
    expect(Array.from(block.values.subarray(8, 11))).toEqual([0, 0, 5]);
    expect(Array.from(block.values.subarray(16, 19))).toEqual([-0, 3, NaN]);
    expect(Array.from(block.active)).toEqual([1, 1, 1]);
  },
);
