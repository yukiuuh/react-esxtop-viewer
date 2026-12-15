import { useMemo, useState, useEffect, useCallback } from "react";
import type { Dataset } from "../models/dataset";
import {
  day,
  stamp,
  indices,
  restrict,
  timeline,
  clamp,
  type Interval,
  updateRange,
  retainRanges,
  type RangeState,
} from "../timeSlice";
import { downloadSelection, exportItems, type ExportItem } from "../csvExport";

export interface SlicePreview {
  file: Dataset;
  range: Interval;
}

// Read the same timeline for the chart and the dialog. Only the dialog owns pending edits.
export function useRangeView(
  data: ReturnType<typeof timeline>,
  source: Dataset | undefined,
  windows: RangeState,
) {
  const clock = source ? data.clocks.get(source) : undefined;
  const rows = source?.metricStore.rowCount ?? 0;
  const times = useMemo(
    () => clock ?? Array.from({ length: rows }, (_, i) => i + 1),
    [clock, rows],
  );
  const points = windows.shared ? data.points : times;
  const bounds = useMemo<Interval>(
    () => [points[0] ?? 0, points[points.length - 1] ?? 0],
    [points],
  );
  const key = source?.source.id ?? "";
  const range = windows.shared ?? windows.individual.get(key) ?? bounds;
  const date = clock && day(bounds[0]) === day(bounds[1]) ? day(bounds[0]) : "";
  const fractional = data.fractional || range.some((t) => t % 1000 !== 0);
  const format = (t: number) => (clock ? stamp(t, !date, fractional) : String(t));
  return {
    times,
    points,
    bounds,
    key,
    range,
    clock,
    rows,
    date,
    format,
    quantum: clock && !fractional ? 1000 : 1,
    hasTime: !!clock,
    zone: clock && data.utc ? "UTC" : "",
  };
}

export function useTimeSlices(datasets: Dataset[], target: Dataset | undefined, input: File[]) {
  const data = useMemo(() => timeline(datasets), [datasets]);
  const source = target ?? datasets.find((d) => data.clocks.has(d)) ?? datasets[0];
  const [saved, setSaved] = useState<RangeState>(() => ({ individual: new Map(), shared: null }));
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const windows = useMemo(() => retainRanges(saved, datasets, data), [saved, datasets, data]);
  useEffect(() => {
    if (windows !== saved) setSaved(windows);
  }, [windows, saved]);
  const canShare = datasets.length > 1 && data.clocks.size === datasets.length;
  const view = useRangeView(data, source, windows);
  const { times, points, clock, bounds, key, range, quantum } = view;
  const shared = !!windows.shared;
  const sliced = shared || range[0] !== bounds[0] || range[1] !== bounds[1];
  const items = useMemo(
    () => exportItems(datasets, input, data.clocks, windows.individual, windows.shared),
    [datasets, input, data, windows],
  );
  const active = items.find((item) => item.id === key);
  // A single pair of row offsets drives both the chart and the original CSV byte slices.
  const first = active?.slice.first ?? 0;
  const end = active?.slice.end ?? 0;
  const store = useMemo(
    () => (source ? restrict(source.metricStore, { first, end }, clock) : undefined),
    [source, first, end, clock],
  );
  const apply = useCallback((next: RangeState) => {
    setSaved(next);
    setStatus("");
  }, []);
  const select = useCallback(
    (value: Interval) => apply(updateRange(windows, key, value)),
    [windows, key, apply],
  );
  const byTime = useCallback(
    (a: number, b: number) => {
      if (!points.length) return;
      const start = clamp(a, bounds[0], bounds[1]);
      const end = clamp(b, start, bounds[1]);
      select([start, end]);
    },
    [points, bounds, select],
  );
  const reset = useCallback(() => select(bounds), [select, bounds]);
  const zoom = useCallback(
    (lo: number, hi: number) => {
      if (!times.length || !Number.isFinite(lo) || !Number.isFinite(hi)) return;
      const left = Math.min(lo, hi),
        right = Math.max(lo, hi);
      if (clock) {
        const unit = right - left < 2 * quantum ? 1 : quantum;
        const a = Math.ceil(left / unit) * unit,
          b = Math.floor(right / unit) * unit;
        byTime(a, Math.max(a, b));
      } else {
        // A file without usable timestamps falls back to row numbers locally.
        const start = first + 1 + Math.ceil(left);
        byTime(start, Math.max(start, first + 1 + Math.floor(right)));
      }
    },
    [times, first, byTime, quantum, clock],
  );
  useEffect(() => {
    setStatus("");
  }, [source, points]);
  // Export covers all loaded files, even when the active chart is at full range.
  const defaults = useMemo(
    () => items.filter((item) => !item.reason && (shared || item.count < item.rows)),
    [items, shared],
  );
  const canSave =
    !busy && defaults.length > 0 && (!shared || items.some((item) => item.count < item.rows));
  const save = async (files: ExportItem[]) => {
    if (!files.length || !canSave) return false;
    setBusy(true);
    setStatus("");
    try {
      return await downloadSelection(files, shared);
    } catch (e) {
      setStatus(e instanceof Error ? e.message : "Could not save the CSV. Please try again.");
      return false;
    } finally {
      setBusy(false);
    }
  };
  return {
    ...view,
    windows,
    data,
    datasets,
    apply,
    sliced,
    shared,
    canShare,
    items,
    active,
    reset,
    zoom,
    store,
    restoreIndividual: () => apply({ ...windows, shared: null }),
    count: end - first,
    source,
    busy,
    save,
    status,
    canSave,
    defaults,
    multiple: datasets.length > 1,
  };
}
export type TimeSlices = ReturnType<typeof useTimeSlices>;

// Draw only the requested metric columns. Reuse their views as the axis moves between samples.
export function usePlotPreview(model: TimeSlices, preview: SlicePreview | null) {
  const file = preview?.file;
  const clock = file && model.data.clocks.get(file);
  const from = preview?.range[0],
    to = preview?.range[1];
  const range = useMemo<Interval | undefined>(
    () => (from !== undefined && to !== undefined ? [from, to] : undefined),
    [from, to],
  );
  const slice = range && (clock ? indices(clock, range) : { first: range[0] - 1, end: range[1] });
  const first = slice?.first,
    end = slice?.end;
  const previewStore = useMemo(() => {
    if (!file || first === undefined || end === undefined) return undefined;
    return restrict(file.metricStore, { first, end }, clock);
  }, [file, first, end, clock]);
  if (
    file &&
    range &&
    previewStore &&
    (file !== model.source || range[0] !== model.range[0] || range[1] !== model.range[1])
  ) {
    return { file, store: previewStore, axis: clock ? range : undefined, previewing: true };
  }
  return {
    file: model.source,
    store: model.store,
    axis: model.hasTime ? model.range : undefined,
    previewing: false,
  };
}
