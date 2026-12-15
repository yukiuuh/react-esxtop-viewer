import type { Dataset, MetricColumn, MetricColumnStore } from "./models/dataset";

export const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));
export type Interval = readonly [number, number];
export type Slice = { first: number; end: number };

export interface RangeState {
  individual: ReadonlyMap<string, Interval>;
  shared: Interval | null;
}
export function updateRange(current: RangeState, key: string, range: Interval): RangeState {
  const previous = current.shared ?? current.individual.get(key);
  if (previous && previous[0] === range[0] && previous[1] === range[1]) return current;
  if (current.shared) return { ...current, shared: range };
  const individual = new Map(current.individual);
  individual.set(key, range);
  return { ...current, individual };
}

// Treat esxtop clock values as written, independent of the browser's time zone.
export const parseStamp = (stamp: string): number => {
  const parts =
    /^(\d{1,4})[/-](\d{1,2})[/-](\d{1,4})[ T](\d\d?):(\d\d):(\d\d)(?:\.(\d{1,6}))?Z?$/.exec(
      stamp.trim(),
    );
  if (!parts) return NaN;
  const iso = parts[1]?.length === 4;
  const y = Number(iso ? parts[1] : parts[3]),
    m = Number(iso ? parts[2] : parts[1]),
    d = Number(iso ? parts[3] : parts[2]);
  const h = Number(parts[4]),
    min = Number(parts[5]),
    sec = Number(parts[6]);
  const ms = Number((parts[7] ?? "").padEnd(3, "0").slice(0, 3));
  const time = Date.UTC(y, m - 1, d, h, min, sec, ms);
  const date = new Date(time);
  return date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d &&
    h <= 23 &&
    min <= 59 &&
    sec <= 59
    ? time
    : NaN;
};
export const day = (t: number) => {
  const iso = new Date(t).toISOString();
  return iso.slice(5, 7) + "/" + iso.slice(8, 10) + "/" + iso.slice(0, 4);
};
export const stamp = (t: number, withDate: boolean, fraction: boolean) =>
  (withDate ? day(t) + " " : "") + new Date(t).toISOString().slice(11, fraction ? 23 : 19);

// Adding a capture must not reparse all existing timestamps or rebuild the current plot.
const cachedClocks = new WeakMap<MetricColumnStore, number[] | null>();
function readClock(store: MetricColumnStore) {
  const cached = cachedClocks.get(store);
  if (cached !== undefined) return cached;
  const values = Array.from(store.getColumn(0) ?? [], (v) => parseStamp(String(v)));
  const clock =
    values.length && values.every((v, i) => Number.isFinite(v) && (i === 0 || v >= values[i - 1]!))
      ? values
      : null;
  cachedClocks.set(store, clock);
  return clock;
}

export function timeline(datasets: Dataset[]) {
  const clocks = new Map<Dataset, number[]>();
  const all = new Set<number>();
  let fractional = false;
  for (const dataset of datasets) {
    const values = readClock(dataset.metricStore);
    if (!values) continue;
    clocks.set(dataset, values);
    for (const v of values) {
      if (datasets.length > 1) all.add(v);
      if (v % 1000) fractional = true;
    }
  }
  const points = datasets.length > 1 ? Array.from(all).sort((a, b) => a - b) : [];
  return {
    clocks,
    points,
    fractional,
    utc: datasets.every((d) => d.metricField[0]?.includes("(UTC)")),
  };
}

// Retain ranges by file identity, including when the last two files become one.
export function retainRanges(
  saved: RangeState,
  datasets: Dataset[],
  data: ReturnType<typeof timeline>,
): RangeState {
  const ids = new Set(datasets.map((d) => d.source.id));
  const individual = new Map(Array.from(saved.individual).filter(([id]) => ids.has(id)));
  let shared = saved.shared;
  if (shared) {
    const single = datasets.length === 1 ? datasets[0] : undefined;
    const points = single ? data.clocks.get(single) : data.points;
    if (points?.length && shared[1] >= points[0]! && shared[0] <= points[points.length - 1]!) {
      const range: Interval = [
        Math.max(shared[0], points[0]!),
        Math.min(shared[1], points[points.length - 1]!),
      ];
      if (single) individual.set(single.source.id, range);
      if (range[0] !== shared[0] || range[1] !== shared[1]) shared = range;
    } else shared = null;
    if (single || data.clocks.size !== datasets.length) shared = null;
  }
  return individual.size === saved.individual.size && shared === saved.shared
    ? saved
    : { individual, shared };
}

export function position(values: readonly number[], limit: number, after = false) {
  let lo = 0,
    hi = values.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (values[mid]! < limit || (after && values[mid] === limit)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export const indices = (values: readonly number[], range: Interval): Slice => ({
  first: position(values, range[0]),
  end: position(values, range[1], true),
});

// The chart never asks Plotly to infer a timezone or parse the local CSV format.
export const plotStamp = (t: number) => new Date(t).toISOString().slice(0, 23).replace("T", " ");

export function plotTime(value: string | number) {
  if (typeof value === "number") return value;
  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const iso = text.replace(" ", "T");
    return Date.parse(iso.includes("T") && !iso.endsWith("Z") ? iso + "Z" : iso);
  }
  return Number(text);
}

export function restrict(
  store: MetricColumnStore,
  { first, end }: Slice,
  clock?: readonly number[],
): MetricColumnStore {
  if (!clock && first === 0 && end === store.rowCount) return store;
  const cache = new Map<number, MetricColumn>();
  return {
    ...store,
    get estimatedBytes() {
      return store.estimatedBytes;
    },
    rowCount: end - first,
    getColumn(i) {
      const previous = cache.get(i);
      if (previous) return previous;
      if (i === 0 && clock) {
        const dates = Array.from({ length: end - first }, (_, index) =>
          plotStamp(clock[first + index]!),
        );
        cache.set(0, dates);
        return dates;
      }
      const full = store.getColumn(i);
      if (!full) return undefined;
      const col = full instanceof Float64Array ? full.subarray(first, end) : full.slice(first, end);
      cache.set(i, col);
      return col;
    },
  };
}
