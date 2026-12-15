import { useEffect, useLayoutEffect, useState, useRef } from "react";
import type { Dataset } from "./models/dataset";
import { ClarityIcons, refreshIcon } from "@cds/core/icon";
import { CdsIcon } from "@cds/react/icon";
import { CdsInput } from "@cds/react/input";
import { CdsSelect } from "@cds/react/select";
import { CdsCheckbox } from "@cds/react/checkbox";
import { CdsControlMessage, CdsFormGroup } from "@cds/react/forms";
import { CdsButton } from "@cds/react/button";
import {
  clamp,
  indices,
  parseStamp,
  position,
  type Interval,
  updateRange,
  type RangeState,
} from "./timeSlice";
import { useRangeView, type TimeSlices, type SlicePreview } from "./hooks/useTimeSlices";
import { CdsModal, CdsModalActions, CdsModalContent, CdsModalHeader } from "@cds/react/modal";

ClarityIcons.addIcons(refreshIcon);
const integer = (value: number) => value.toLocaleString("en-US");

function readFields(
  values: [string, string] | null,
  { range, date, hasTime, bounds, format }: ReturnType<typeof useRangeView>,
  limits: Interval = bounds,
) {
  if (!values) return { range };
  const parse = (v: string) =>
    hasTime
      ? parseStamp((date && /^\d\d?:/.test(v.trim()) ? date + " " : "") + v.trim())
      : v.trim()
        ? Number(v)
        : NaN;
  const a = parse(values[0]);
  const b = parse(values[1]);
  if (!Number.isInteger(a) || !Number.isInteger(b))
    return {
      range,
      field: Number.isInteger(a) ? 1 : 0,
      error: hasTime
        ? "Use " + (date ? "" : "MM/DD/YYYY ") + "HH:MM:SS."
        : "Enter a whole row number.",
    };
  const outside = (v: number) => v < limits[0] || v > limits[1];
  if (outside(a) || outside(b))
    return {
      range,
      field: outside(a) ? 0 : 1,
      error: "Use a value between " + format(limits[0]) + " and " + format(limits[1]) + ".",
    };
  if (a > b) return { range, field: 1, error: "End must be at or after start." };
  return { range: [a, b] as Interval };
}

// Coalesce rapid pointer moves into the most recent draft for the next frame.
// The graph keeps the draft until Apply or dismissal. Only active movement fades the dialog.
function useSliderPreview(
  file: Dataset,
  range: Interval,
  invalid: boolean,
  onPreview: (value: SlicePreview) => void,
) {
  const [adjusting, setAdjusting] = useState(false);
  const [live, setLive] = useState(false);
  const frame = useRef<number | null>(null);
  const pending = useRef<SlicePreview | null>(null);
  const pointer = useRef<number | null>(null);
  const [from, to] = range;
  useLayoutEffect(() => {
    if (!live || invalid) {
      pending.current = null;
      return;
    }
    pending.current = { file, range: [from, to] };
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      if (pending.current) onPreview(pending.current);
    });
  }, [file, from, to, live, invalid, onPreview]);
  useLayoutEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    },
    [],
  );

  useEffect(() => {
    const stop = () => {
      pointer.current = null;
      setAdjusting(false);
    };
    const release = (event: PointerEvent) => {
      if (pointer.current === event.pointerId) stop();
    };
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("blur", stop);
    };
  }, []);
  const start = (id: number | null) => {
    pointer.current = id;
    setAdjusting(true);
    setLive(true);
  };
  const endKeys = () => {
    if (pointer.current === null) setAdjusting(false);
  };
  return {
    adjusting,
    begin: start,
    changed: () => setLive(true),
    endKeys,
  };
}

export default function TimeSliceDialog({
  model,
  close,
  onFile,
  initialFile,
  onPreview,
}: {
  model: TimeSlices;
  close: () => void;
  onFile: (id: string) => void;
  initialFile: Dataset;
  onPreview: (value: SlicePreview) => void;
}) {
  const [fileId, setFileId] = useState(initialFile.source.id);
  const file = model.datasets.find((d) => d.source.id === fileId) ?? initialFile;
  const [draft, setDraft] = useState(model.windows);
  const [text, setText] = useState<[string, string] | null>(null);
  const [showError, setShowError] = useState(false);
  const inputs = useRef<Array<HTMLInputElement | null>>([]);
  const track = useRef<HTMLDivElement>(null);
  const view = useRangeView(model.data, file, draft);
  const { points, times, key, bounds, format, hasTime, date, zone, quantum, rows } = view;
  const { range, field: invalidField, error } = readFields(text, view);
  const live = useSliderPreview(file, range, !!error, onPreview);
  const slice = indices(times, range);
  const count = slice.end - slice.first;
  const span = bounds[1] - bounds[0];
  const start = range[0] - bounds[0],
    end = range[1] - bounds[0];
  const [lo, hi] = span ? [start / span, end / span] : [0, 1];
  const dragging = useRef<{ index: number; from: number; to: number } | null>(null);
  const stage = (next: RangeState) => {
    setDraft(next);
    setText(null);
    setShowError(false);
  };
  const byTime = (a: number, b: number) => stage(updateRange(draft, key, [a, b]));
  const move = (a: number, b: number) => byTime(bounds[0] + a, bounds[0] + b);
  const stepPoint = (i: 0 | 1, delta: 1 | -1) => {
    if (!points.length) return;
    const next = position(points, range[i], delta > 0) + (delta < 0 ? -1 : 0);
    const t = points[clamp(next, 0, points.length - 1)]!;
    if (i) byTime(range[0], Math.max(range[0], t));
    else byTime(Math.min(t, range[1]), range[1]);
  };
  const valid = () => {
    if (invalidField === undefined) return true;
    setShowError(true);
    inputs.current[invalidField]?.focus();
    return false;
  };
  const pending = text && !error ? updateRange(draft, key, range) : draft;
  const changeSharing = (checked: boolean) => {
    if (!checked) {
      stage({ ...draft, shared: null });
      return;
    }
    // A typed endpoint may belong to a different capture. Keep the individual
    // window intact when the edit only fits the combined timeline.
    const all = model.data.points;
    const shared = readFields(text, view, [all[0]!, all[all.length - 1]!]);
    if (shared.error) {
      valid();
      return;
    }
    stage({ ...pending, shared: shared.range });
  };
  const apply = () => {
    if (!valid()) return;
    model.apply(pending);
    if (file !== initialFile) onFile(key);
    close();
  };
  const field = (i: 0 | 1, label: string) => (
    <CdsInput status={showError && invalidField === i ? "error" : "neutral"}>
      <label htmlFor={"ts" + i}>
        {label}
        {!hasTime ? " row" : zone && " (" + zone + ")"}
      </label>
      <input
        type="text"
        name={label.toLowerCase()}
        id={"ts" + i}
        required
        autoComplete="off"
        spellCheck={false}
        ref={(el) => {
          inputs.current[i] = el;
        }}
        data-testid={i ? "end-time" : "start-time"}
        aria-invalid={showError && invalidField === i}
        value={text?.[i] ?? format(range[i])}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => {
          const values: [string, string] = text ? [...text] : [format(range[0]), format(range[1])];
          values[i] = event.target.value;
          setText(values);
          setShowError(false);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (!error && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
            event.preventDefault();
            stepPoint(i, event.key === "ArrowUp" ? 1 : -1);
          }
        }}
      />
      {date && <CdsControlMessage>{date}</CdsControlMessage>}
      {showError && invalidField === i && error && (
        <CdsControlMessage status="error" role="alert">
          {error}
        </CdsControlMessage>
      )}
    </CdsInput>
  );
  function at(clientX: number) {
    const rect = track.current!.getBoundingClientRect();
    return clamp(
      Math.round((((clientX - rect.left) / rect.width) * span) / quantum) * quantum,
      0,
      span,
    );
  }
  return (
    <CdsModal
      size="default"
      aria-labelledby="slice-title"
      className="ts-dialog"
      data-adjusting={live.adjusting ? "true" : "false"}
      data-testid="slice-dialog"
      onCloseChange={close}
    >
      <CdsModalHeader>
        <h2 id="slice-title" cds-text="title">
          Time Slice
        </h2>
      </CdsModalHeader>
      <CdsModalContent>
        <div cds-layout="vertical gap:lg align:stretch">
          {model.multiple && (
            <div
              className="ts-options"
              cds-layout="horizontal gap:lg align:vertical-center wrap:none"
            >
              <CdsSelect cds-layout="flex:fill" layout="vertical">
                <label>File</label>
                <select
                  data-testid="slice-file"
                  aria-label="Active file"
                  value={key}
                  onChange={(e) => {
                    const next = model.datasets.find((d) => d.source.id === e.currentTarget.value);
                    if (next && valid()) {
                      stage(pending);
                      setFileId(next.source.id);
                    }
                  }}
                >
                  {model.items.map((item) => (
                    <option value={item.id} key={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </CdsSelect>
              <CdsCheckbox controlWidth="shrink">
                <label>Use shared range</label>
                <input
                  type="checkbox"
                  data-testid="share-time"
                  checked={!!draft.shared}
                  disabled={!model.canShare}
                  onChange={(e) => changeSharing(e.currentTarget.checked)}
                />
                {!model.canShare && (
                  <CdsControlMessage>Some files have unusable timestamps.</CdsControlMessage>
                )}
              </CdsCheckbox>
            </div>
          )}
          <form
            className="ts-entry"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              apply();
            }}
            aria-label="Time range"
          >
            <CdsFormGroup layout="vertical-inline" controlWidth="stretch">
              {field(0, "From")}
              {field(1, "To")}
            </CdsFormGroup>
            <button type="submit" hidden tabIndex={-1} />
          </form>
          <div className="ts-slide">
            <div aria-hidden="true" className="ts-live-info">
              <span>{format(range[0])}</span>
              <strong>
                {count ? integer(count) + (count === 1 ? " row" : " rows") : "No samples"}
              </strong>
              <span>{format(range[1])}</span>
            </div>
            <div
              className="ts-rail"
              ref={track}
              onPointerDownCapture={(e) => {
                if (e.button === 0 && e.isPrimary && span > 0) live.begin(e.pointerId);
              }}
              onKeyDownCapture={(e) => {
                if (/^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/.test(e.key))
                  live.begin(null);
              }}
              onKeyUp={live.endKeys}
              onBlur={live.endKeys}
            >
              <div
                className="ts-selected"
                style={{ left: lo * 100 + "%", right: (1 - hi) * 100 + "%" }}
              />
              <div
                className="ts-drag"
                onPointerDown={(e) => {
                  if (e.button !== 0 || !e.isPrimary || span < 1) return;
                  const index = at(e.clientX);
                  if (index < start || index > end) {
                    if (index < start) move(index, end);
                    else move(start, index);
                    return;
                  }
                  dragging.current = { index, from: start, to: end };
                  e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  const drag = dragging.current;
                  if (!drag || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
                  const delta = clamp(at(e.clientX) - drag.index, -drag.from, span - drag.to);
                  move(drag.from + delta, drag.to + delta);
                }}
                onPointerUp={() => (dragging.current = null)}
                onLostPointerCapture={() => (dragging.current = null)}
              />
              {([start, end] as const).map((v, i) => (
                <input
                  type="range"
                  key={i}
                  aria-label={i ? "End of range" : "Start of range"}
                  aria-valuetext={
                    hasTime
                      ? [date, format(range[i]!), zone].filter(Boolean).join(" ")
                      : "Row " + format(range[i]!)
                  }
                  className={i ? "ts-right" : "ts-left"}
                  disabled={span <= 0}
                  min={0}
                  max={Math.max(1, span)}
                  step={quantum}
                  value={v}
                  onKeyDown={(event) => {
                    const k = event.key;
                    if (
                      k !== "ArrowRight" &&
                      k !== "ArrowUp" &&
                      k !== "ArrowLeft" &&
                      k !== "ArrowDown"
                    )
                      return;
                    event.preventDefault();
                    stepPoint(i === 0 ? 0 : 1, k === "ArrowRight" || k === "ArrowUp" ? 1 : -1);
                  }}
                  onChange={(e) => {
                    live.changed();
                    const next = e.target.valueAsNumber;
                    if (i) move(start, Math.max(start, next));
                    else move(Math.min(end, next), end);
                  }}
                />
              ))}
            </div>
            <div className="ts-extent">
              <span>{format(bounds[0])}</span>
              <span>{format(bounds[1])}</span>
            </div>
          </div>

          <div
            className="ts-summary"
            cds-layout="horizontal align:vertical-center align:horizontal-between gap:md"
          >
            <div className="ts-count" cds-text="secondary" role="status">
              {error ? (
                "—"
              ) : (
                <>
                  <b>{integer(count)}</b> of {integer(rows)} rows
                </>
              )}
            </div>
            <CdsButton
              cds-layout="align:right"
              action="flat"
              size="sm"
              onClick={() => stage(updateRange(draft, key, bounds))}
            >
              <CdsIcon shape="refresh" size="sm" aria-hidden="true" /> Reset
            </CdsButton>
          </div>
        </div>
      </CdsModalContent>
      <CdsModalActions>
        <CdsButton action="outline" data-testid="slice-cancel" onClick={close}>
          Cancel
        </CdsButton>
        <CdsButton data-testid="slice-apply" onClick={apply}>
          Apply
        </CdsButton>
      </CdsModalActions>
    </CdsModal>
  );
}
