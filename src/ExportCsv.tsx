import HelpSignpost from "./HelpSignpost";
import { CdsAlert } from "@cds/react/alert";
import { memo, useCallback, useId, useMemo, useState } from "react";
import { CdsButton } from "@cds/react/button";
import { CdsButtonSort } from "@cds/react/button-sort";
import { CdsCheckbox } from "@cds/react/checkbox";
import { CdsGridCell, CdsGridColumn, CdsGridRow } from "@cds/react/grid";
import { CdsModal, CdsModalActions, CdsModalContent, CdsModalHeader } from "@cds/react/modal";
import type { ExportItem } from "./csvExport";
import FileGrid, { FileSearch } from "./FileGrid";
import type { TimeSlices } from "./hooks/useTimeSlices";
import { stamp } from "./timeSlice";

const columns = [
  { key: "name", label: "File", width: "minmax(160px, 1fr)" },
  { key: "first", label: "First sample", width: "208" },
  { key: "last", label: "Last sample", width: "208" },
  { key: "count", label: "Rows", width: "128" },
] as const;
type Column = (typeof columns)[number]["key"];
type Sort = { key: Column; order: "ascending" | "descending" };

const fileNames = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

function compareFiles(a: ExportItem, b: ExportItem, { key, order }: Sort) {
  const direction = order === "ascending" ? 1 : -1;
  if (key === "name") return direction * fileNames.compare(a.name, b.name);
  const left = a[key],
    right = b[key];
  // Keep captures with no timestamps last in either direction.
  if (left === undefined || right === undefined)
    return Number(left === undefined) - Number(right === undefined);
  return direction * (left - right);
}

const when = (t: number | undefined) => (t === undefined ? "—" : stamp(t, true, t % 1000 !== 0));

interface CsvFileRowProps {
  item: ExportItem;
  selected: boolean;
  disabled: boolean;
  onChange: (files: ExportItem[], selected: boolean) => void;
}

const CsvFileRow = memo(function CsvFileRow({
  item,
  selected,
  disabled,
  onChange,
}: CsvFileRowProps) {
  const id = useId();
  return (
    <CdsGridRow selected={selected} aria-selected={selected} aria-disabled={!!item.reason}>
      <CdsGridCell>
        <CdsCheckbox controlWidth="shrink">
          <input
            id={id}
            type="checkbox"
            aria-label={item.name}
            checked={selected}
            disabled={disabled || !!item.reason}
            onChange={() => onChange([item], !selected)}
          />
        </CdsCheckbox>
      </CdsGridCell>
      <CdsGridCell>
        <label htmlFor={id} title={item.name} cds-text="truncate">
          {item.name}
        </label>
      </CdsGridCell>
      <CdsGridCell>
        {item.reason || (item.hasTime ? when(item.first) : "Rows " + item.range.join(" – "))}
      </CdsGridCell>
      <CdsGridCell>{item.reason ? "—" : when(item.last)}</CdsGridCell>
      <CdsGridCell>{item.count.toLocaleString("en-US")}</CdsGridCell>
    </CdsGridRow>
  );
});

function CsvFiles({ model, close }: { model: TimeSlices; close: () => void }) {
  const [chosen, setChosen] = useState(() => new Set(model.defaults.map((item) => item.id)));
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort | null>(null);
  const pending = model.busy;
  const filter = query.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!filter && !sort) return model.items;
    const files = model.items.filter((item) => item.name.toLowerCase().includes(filter));
    if (sort) files.sort((a, b) => compareFiles(a, b, sort));
    return files;
  }, [model.items, filter, sort]);

  // Filtering and sorting change the view only. Save in the original file order.
  const available = model.items.filter((item) => !item.reason);
  const selected = available.filter((item) => chosen.has(item.id));
  const selectable = matches === model.items ? available : matches.filter((item) => !item.reason);
  const checked = filter
    ? selectable.reduce((n, item) => n + Number(chosen.has(item.id)), 0)
    : selected.length;
  const all = checked > 0 && checked === selectable.length;
  const hidden = selected.length - checked;
  const updateSelection = useCallback((items: ExportItem[], check: boolean) => {
    setChosen((previous) => {
      const next = new Set(previous);
      for (const item of items) {
        if (check) next.add(item.id);
        else next.delete(item.id);
      }
      return next;
    });
  }, []);
  const sortBy = (key: Column) => {
    if (pending) return;
    if (sort?.key !== key) setSort({ key, order: "ascending" });
    else if (sort.order === "ascending") setSort({ key, order: "descending" });
    else setSort(null);
  };

  return (
    <CdsModal
      size="xl"
      aria-labelledby="csv-title"
      data-testid="csv-dialog"
      onCloseChange={() => {
        if (!pending) close();
      }}
    >
      <CdsModalHeader>
        <h2 id="csv-title" cds-text="title">
          Export CSV
        </h2>
      </CdsModalHeader>
      <CdsModalContent>
        <div cds-layout="vertical gap:md align:stretch">
          <div cds-layout="horizontal gap:lg align:vertical-center">
            <FileSearch query={query} onChange={setQuery} disabled={pending} />
            <span cds-text="secondary">
              {filter && matches.length + " of "}
              {model.items.length} files
            </span>
            {filter && (
              <CdsButton action="flat" size="sm" disabled={pending} onClick={() => setQuery("")}>
                Clear filters
              </CdsButton>
            )}
            <span cds-layout="align:right" cds-text="body">
              {model.shared ? (
                <>
                  Shared range · {model.date && model.date + " "}
                  {model.format(model.range[0])} – {model.format(model.range[1])} {model.zone}
                </>
              ) : (
                <>
                  Each file uses its own time range.
                  {model.zone && " Times shown in " + model.zone + "."}
                </>
              )}
            </span>
          </div>
          <FileGrid
            label="Files in the selected range"
            items={matches}
            scrollKey={JSON.stringify([filter, sort])}
            total={model.items.length}
            columns={
              <>
                <CdsGridColumn type="action">
                  <CdsCheckbox controlWidth="shrink">
                    <input
                      type="checkbox"
                      aria-label={
                        filter
                          ? "Select all matching available files"
                          : "Select all available files"
                      }
                      data-testid="csv-all"
                      ref={(el) => {
                        if (el) el.indeterminate = checked > 0 && !all;
                      }}
                      checked={all}
                      disabled={pending || !selectable.length}
                      onChange={() => updateSelection(selectable, !all)}
                    />
                  </CdsCheckbox>
                </CdsGridColumn>
                {columns.map(({ key, label, width }) => {
                  const order = sort?.key === key ? sort.order : "none";
                  return (
                    <CdsGridColumn
                      key={key}
                      width={width}
                      aria-sort={order}
                      onClick={() => sortBy(key)}
                    >
                      {label}
                      <CdsButtonSort
                        disabled={pending}
                        aria-label={"Sort by " + label}
                        sort={order}
                      />
                    </CdsGridColumn>
                  );
                })}
              </>
            }
          >
            {(item) => (
              <CsvFileRow
                key={item.id}
                item={item}
                selected={!item.reason && chosen.has(item.id)}
                disabled={pending}
                onChange={updateSelection}
              />
            )}
          </FileGrid>
          {model.status && (
            <CdsAlert role="alert" status="danger">
              {model.status}
            </CdsAlert>
          )}
        </div>
      </CdsModalContent>
      <CdsModalActions cds-layout="horizontal gap:md align:vertical-center">
        <div cds-layout="vertical" cds-text="secondary" role="status">
          {selected.length > 1
            ? selected.length + " files selected. The ZIP contains a separate CSV for each file."
            : selected.length === 1
              ? available.length > 1
                ? "Select more files to download a ZIP."
                : "1 file selected."
              : "Select a file to download its CSV."}
          {hidden > 0 && (
            <span>
              {hidden} selected {hidden === 1 ? "file is" : "files are"} hidden by filters.
            </span>
          )}
        </div>
        {selected.length > 0 && (
          <CdsButton
            action="flat"
            size="sm"
            disabled={pending}
            onClick={() => setChosen(new Set())}
          >
            Deselect all
          </CdsButton>
        )}
        <CdsButton cds-layout="align:right" action="outline" disabled={pending} onClick={close}>
          Cancel
        </CdsButton>
        <CdsButton
          disabled={pending || !selected.length}
          data-testid="csv-confirm"
          onClick={() => {
            void model.save(selected).then((ok) => {
              if (ok) close();
            });
          }}
        >
          {pending ? "Preparing…" : selected.length > 1 ? "Download ZIP" : "Download CSV"}
        </CdsButton>
      </CdsModalActions>
    </CdsModal>
  );
}

function exportHint(model: TimeSlices) {
  if (!model.items.length) return "Load a CSV file to get started.";
  if (model.busy) return "Preparing the export.";
  if (!model.canSave && model.items.some((item) => item.rows > 0 && item.count === 0))
    return "No samples in the selected range.";
  if (!model.canSave) return "Apply a time slice or zoom in on the chart to export CSV.";
  if (model.shared) return "Export CSV using the shared time range.";
  if (model.multiple) return "Export CSV using each file’s selected range.";
  return "Export CSV using the selected range.";
}

export default function ExportCsv({ model }: { model: TimeSlices }) {
  const [dialog, setDialog] = useState(false);
  const hintId = useId();
  const hint = exportHint(model);
  return (
    <>
      {model.status && !dialog && (
        <CdsAlert role="alert" status="danger">
          {model.status}
        </CdsAlert>
      )}
      <div cds-layout="horizontal gap:xs align:right align:vertical-center wrap:none">
        <CdsButton
          data-testid="export-csv"
          aria-describedby={hintId}
          action="outline"
          size="sm"
          disabled={!model.canSave}
          onClick={() => {
            if (!model.canSave) return;
            if (model.multiple) setDialog(true);
            else if (model.active) void model.save([model.active]);
          }}
        >
          {model.busy ? "Preparing…" : "Export CSV"}
        </CdsButton>
        <span hidden id={hintId}>
          {hint}
        </span>
        <HelpSignpost label="About CSV export" text={hint} />
      </div>
      {dialog && model.multiple && <CsvFiles model={model} close={() => setDialog(false)} />}
    </>
  );
}
