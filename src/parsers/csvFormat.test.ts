import { describe, expect, test } from "vite-plus/test";
import { parseCsvDataLine, parseCsvHeaderLine } from "./csvFormat";

describe("parseCsvHeaderLine", () => {
  test("parses an esxtop header fixture", () => {
    const header =
      '"Timestamp","\\Host\\CPU\\Usage(%)","\\Host\\CPU\\Ready(%)","\\Host\\Memory Overcommit\\Consumed(MB)"';
    expect(parseCsvHeaderLine(header)).toEqual([
      "Timestamp",
      "\\Host\\CPU\\Usage(%)",
      "\\Host\\CPU\\Ready(%)",
      "\\Host\\Memory Overcommit\\Consumed(MB)",
    ]);
  });

  test("decodes URI-encoded header fields", () => {
    expect(parseCsvHeaderLine('"Cpu%20Ready","Memory%20Consumed"')).toEqual([
      "Cpu Ready",
      "Memory Consumed",
    ]);
  });

  test("leaves an entire field intact if any percent escape is invalid", () => {
    expect(
      parseCsvHeaderLine('"Cpu%20Name % Ready","%E3%81","%","%2G","%2F","%E6%99%82%E5%88%BB"'),
    ).toEqual(["Cpu%20Name % Ready", "%E3%81", "%", "%2G", "%2F", "時刻"]);
  });

  test("compacts empty cells without shifting the next decoded field", () => {
    expect(parseCsvHeaderLine('  "Time" ,,"","A%00B",unquoted,"C"extra,"D  ')).toEqual([
      "Time",
      "A\0B",
      "unquoted",
      "C",
      "D",
    ]);
  });

  test("preserves quoted names and the first closing quote without URI escapes", () => {
    expect(parseCsvHeaderLine('"時刻","% Ready","A""B","", unquoted,"C"\r')).toEqual([
      "時刻",
      "% Ready",
      "A",
      "unquoted",
      "C",
    ]);
  });

  test("accepts bare and quoted names in one header, including URI escapes and CRLF", () => {
    expect(parseCsvHeaderLine('Time,Rate%20in,"Rate out",% Ready\r')).toEqual([
      "Time",
      "Rate in",
      "Rate out",
      "% Ready",
    ]);
  });

  test("throws on empty header input", () => {
    expect(() => parseCsvHeaderLine("")).toThrow("Empty CSV file");
  });
});

describe("parseCsvDataLine", () => {
  test("unwraps only paired quotes and keeps single digits and empty cells", () => {
    expect(parseCsvDataLine('2025-01-01 00:00,0,-0,"3.2",,4.25\r')).toEqual([
      "2025-01-01 00:00",
      "0",
      "-0",
      "3.2",
      "",
      "4.25",
    ]);
  });

  test("preserves the parser's trailing empty column", () => {
    expect(parseCsvDataLine('"03/16/2026 05:24:56","1.00","NaN",')).toEqual([
      "03/16/2026 05:24:56",
      "1.00",
      "NaN",
      "",
    ]);
  });
});
