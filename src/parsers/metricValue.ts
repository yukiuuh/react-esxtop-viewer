import { readCsvCell } from "./csvFormat";

export const parseNumericMetricValue = (value: string): number => Number.parseFloat(value);

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const maxWindowBytes = 4096;

// Created on the first parseFloat fallback in a row. Callers supply complete
// cells (including quotes), in byte order, from the same input view.
export class MetricTextReader {
  private readonly rowEnd: number;
  private text = "";
  private start = 0;
  private limit = 0;
  private usedBytes = 0;
  private byteCursor = 0;
  private textCursor = 0;

  constructor(
    private readonly bytes: Uint8Array,
    end = bytes.length,
  ) {
    this.rowEnd = end - Number(bytes[end - 1] === 13);
  }

  read(start: number, end: number): number {
    if (end > this.limit) {
      // Start with one cell. Grow only when the previous window was useful.
      // Charging read-ahead to consumed cells bounds total decoded bytes
      // to at most 9x the fallback input, even across very wide sparse rows.
      const budget = Math.min(maxWindowBytes, this.usedBytes * 8);
      const nearby = start - this.limit <= budget;
      this.start = start;
      this.limit = nearby ? Math.min(this.rowEnd, Math.max(end, start + budget)) : end;
      this.text = decoder.decode(this.bytes.subarray(start, this.limit));
      this.usedBytes = 0;
      this.byteCursor = start;
      this.textCursor = 0;
    }
    this.usedBytes += end - start;
    if (this.text.length === this.limit - this.start) {
      return parseNumericMetricValue(readCsvCell(this.text, start - this.start, end - this.start));
    }

    // UTF-8 byte offsets can diverge from JS string offsets. Commas are
    // unambiguous in the esxtop dialect. Skip intervening cells only once.
    for (let i = this.byteCursor; i < start; i++) {
      if (this.bytes[i] === 44) this.textCursor = this.text.indexOf(",", this.textCursor) + 1;
    }
    const comma = this.text.indexOf(",", this.textCursor);
    const stop = comma < 0 ? this.text.length : comma;
    const raw = readCsvCell(this.text, this.textCursor, stop);
    this.byteCursor = end + 1;
    this.textCursor = stop + 1;
    return parseNumericMetricValue(raw);
  }
}
