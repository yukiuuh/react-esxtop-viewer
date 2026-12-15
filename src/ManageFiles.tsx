import HelpSignpost from "./HelpSignpost";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { CdsModal, CdsModalHeader, CdsModalContent, CdsModalActions } from "@cds/react/modal";
import { CdsCheckbox } from "@cds/react/checkbox";
import { CdsButton } from "@cds/react/button";
import { CdsButtonAction } from "@cds/react/button-action";
import { CdsButtonSort } from "@cds/react/button-sort";
import { CdsGridCell, CdsGridColumn, CdsGridRow } from "@cds/react/grid";
import FileGrid, { FileSearch } from "./FileGrid";
import { CdsSelect } from "@cds/react/select";
import { CdsIcon } from "@cds/react/icon";
import { CdsProgressCircle } from "@cds/react/progress-circle";
import {
  ClarityIcons,
  checkCircleIcon,
  exclamationCircleIcon,
  trashIcon,
  folderIcon,
  plusIcon,
  clockIcon,
  refreshIcon,
  infoCircleIcon,
  angleIcon,
  searchIcon,
} from "@cds/core/icon";
import type { AnalysisFiles, AnalysisFile } from "./services/AnalysisFiles";
import { stamp } from "./timeSlice";
import { formatBytes } from "./devPerf";

ClarityIcons.addIcons(
  checkCircleIcon,
  exclamationCircleIcon,
  trashIcon,
  folderIcon,
  plusIcon,
  clockIcon,
  refreshIcon,
  infoCircleIcon,
  angleIcon,
  searchIcon,
);

type Confirm = { kind: "clear" } | { kind: "remove"; rows: AnalysisFile[]; hidden: number };
type ToggleRow = (id: string) => void;
type Column = "name" | "size" | "start" | "end" | "status";
type Sort = { column: Column; order: "ascending" | "descending" } | null;
type StatusFilter = AnalysisFile["phase"] | "all";
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const columns: { id: Column; label: string; width: string }[] = [
  { id: "name", label: "File", width: "minmax(0, 1fr)" },
  { id: "size", label: "Size", width: "104" },
  { id: "start", label: "Start", width: "192" },
  { id: "end", label: "End", width: "192" },
  { id: "status", label: "Status", width: "188" },
];
const priorities = { failed: 0, loading: 1, queued: 2, loaded: 3 };
const noTime = { start: NaN, end: NaN };
const capture = (row: AnalysisFile) => row.capture ?? noTime;
function compare(a: AnalysisFile, b: AnalysisFile, { column, order }: NonNullable<Sort>) {
  const dir = order === "ascending" ? 1 : -1;
  if (column === "name") return dir * collator.compare(a.displayName, b.displayName);
  if (column === "size") return dir * (a.file.size - b.file.size);
  if (column === "status")
    return (
      dir *
      (priorities[a.phase] - priorities[b.phase] ||
        (a.phase === "failed" ? collator.compare(a.status, b.status) : 0))
    );
  const x = capture(a)[column],
    y = capture(b)[column];
  if (!Number.isFinite(x) || !Number.isFinite(y))
    return Number(!Number.isFinite(x)) - Number(!Number.isFinite(y));
  return dir * (x - y);
}
function timestamp(t: number) {
  return Number.isFinite(t) ? stamp(t, true, t % 1000 !== 0) : "—";
}
function Status({ row }: { row: AnalysisFile }) {
  return (
    <div
      cds-layout="horizontal gap:xs wrap:none align:vertical-center"
      title={row.message ?? row.status}
    >
      {row.phase === "loading" ? (
        <CdsProgressCircle
          size="16"
          status="info"
          {...(row.progress === undefined ? {} : { value: row.progress })}
        />
      ) : (
        <CdsIcon
          aria-hidden="true"
          size="16"
          shape={
            row.phase === "queued"
              ? "clock"
              : row.phase === "failed"
                ? "exclamation-circle"
                : "check-circle"
          }
          status={
            row.phase === "loaded" ? "success" : row.phase === "failed" ? "danger" : "neutral"
          }
        />
      )}
      <span cds-text="truncate">{row.status}</span>
      {row.phase === "failed" && row.message && (
        <HelpSignpost label={"Error details for " + row.displayName} text={row.message} />
      )}
    </div>
  );
}
function Action({ shape, label, onClick }: { shape: string; label: string; onClick: () => void }) {
  return <CdsButtonAction shape={shape} title={label} aria-label={label} onClick={onClick} />;
}
function FileCheck({
  label,
  checked,
  partial = false,
  disabled = false,
  toggle,
}: {
  label: string;
  checked: boolean;
  partial?: boolean;
  disabled?: boolean;
  toggle: () => void;
}) {
  return (
    <CdsCheckbox controlWidth="shrink" title={label}>
      <input
        type="checkbox"
        aria-label={label}
        checked={checked}
        disabled={disabled}
        ref={(el) => {
          if (el) el.indeterminate = partial;
        }}
        onChange={toggle}
      />
    </CdsCheckbox>
  );
}
function Confirmation({
  state,
  count,
  hidden,
  back,
  accept,
}: {
  state: Confirm;
  count: number;
  hidden: number;
  back: () => void;
  accept: () => void;
}) {
  const clearing = state.kind === "clear";
  const n = clearing ? count : state.rows.length;
  const pending =
    !clearing && state.rows.some((r) => r.phase === "loading" || r.phase === "queued");
  const outside = clearing ? hidden : state.hidden;
  return (
    <CdsModal aria-labelledby="confirm-title" onCloseChange={back} data-testid="confirm-files">
      <CdsModalHeader>
        <h2 cds-text="title" id="confirm-title">
          {clearing
            ? "Clear all files?"
            : n === 1
              ? "Remove this file from the analysis?"
              : "Remove " + n + " files from the analysis?"}
        </h2>
      </CdsModalHeader>
      <CdsModalContent>
        <div cds-layout="vertical gap:md align:stretch">
          {clearing ? (
            <p cds-text="body">
              This will remove {count === 1 ? "the file" : "all " + count + " files"} from the
              analysis{hidden > 0 ? ", including " + hidden + " hidden by the current filters" : ""}
              .
            </p>
          ) : (
            <>
              {outside > 0 && (
                <div cds-layout="horizontal align:vertical-center gap:xs" cds-text="body">
                  <CdsIcon shape="info-circle" status="info" size="16" aria-hidden="true" />
                  {outside === 1 ? "1 selected file is" : outside + " selected files are"} hidden by
                  the current filters.
                </div>
              )}
              <ul className="list compact">
                {state.rows.slice(0, 5).map((row) => (
                  <li key={row.id} style={{ overflowWrap: "anywhere" }}>
                    {row.displayName}
                  </li>
                ))}
                {n > 5 && <li>and {n - 5} more</li>}
              </ul>
            </>
          )}
          <p cds-text="body">
            {clearing
              ? "Pending imports will stop and time slices will reset. "
              : pending
                ? n === 1
                  ? "Importing this file will stop. "
                  : "Pending imports for these files will stop. "
                : ""}
            The original {n === 1 ? "file stays" : "files stay"} on disk.
          </p>
        </div>
      </CdsModalContent>
      <CdsModalActions>
        <CdsButton action="outline" onClick={back}>
          Cancel
        </CdsButton>
        <CdsButton data-testid="confirm-file-action" status="danger" onClick={accept}>
          {clearing ? "Clear all" : "Remove"}
        </CdsButton>
      </CdsModalActions>
    </CdsModal>
  );
}
const FileRow = memo(function FileRow({
  manager,
  row,
  selected,
  toggle,
}: {
  manager: AnalysisFiles;
  row: AnalysisFile;
  selected: boolean;
  toggle: ToggleRow;
}) {
  const { start, end } = capture(row);
  return (
    <CdsGridRow
      data-phase={row.phase}
      data-name={row.displayName}
      selected={selected}
      aria-selected={selected}
    >
      <CdsGridCell>
        <FileCheck
          label={"Select " + row.displayName}
          checked={selected}
          toggle={() => toggle(row.id)}
        />
      </CdsGridCell>
      <CdsGridCell>
        <span cds-text="truncate" title={row.displayName}>
          {row.displayName}
        </span>
      </CdsGridCell>
      <CdsGridCell>
        <span title={row.file.size.toLocaleString("en-US") + " bytes"}>
          {formatBytes(row.file.size)}
        </span>
      </CdsGridCell>
      <CdsGridCell>{timestamp(start)}</CdsGridCell>
      <CdsGridCell>{timestamp(end)}</CdsGridCell>
      <CdsGridCell>
        <Status row={row} />
        {row.retryable && (
          <Action
            shape="refresh"
            label={"Retry " + row.displayName}
            onClick={() => manager.retry(row.id)}
          />
        )}
      </CdsGridCell>
    </CdsGridRow>
  );
});
export default function ManageFiles({ manager }: { manager: AnalysisFiles }) {
  const list = useSyncExternalStore(manager.subscribe, manager.rows);
  const [opened, setOpened] = useState(false);
  const showFirstFailure = useRef(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const deselect = () => setSelected(new Set());
  const toggle = useCallback<ToggleRow>((id) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [sort, setSort] = useState<Sort>(null);
  const input = useRef<HTMLInputElement>(null);
  const pos = useRef(0);
  const stats = { loaded: 0, queued: 0, failed: 0, loading: 0 };
  for (const file of list) stats[file.phase]++;
  const loading = list.find((f) => f.phase === "loading");
  useEffect(() => {
    if (!showFirstFailure.current) return;
    if (stats.failed) setOpened(true);
    if (stats.failed || (!stats.loading && !stats.queued)) showFirstFailure.current = false;
  }, [stats.failed, stats.loading, stats.queued]);

  const manage = () => {
    if (!list.length) {
      input.current?.click();
      return;
    }
    showFirstFailure.current = false;
    setOpened(true);
  };
  const utc = opened && stats.loaded > 0 && list.every((row) => !row.capture || row.capture.utc);
  const visible = useMemo(() => {
    const text = query.toLocaleLowerCase().trim();
    if (!opened) return [];
    const match = list.filter(
      (row) =>
        (filter === "all" || row.phase === filter) &&
        (!text || row.displayName.toLocaleLowerCase().includes(text)),
    );
    if (sort) match.sort((a, b) => compare(a, b, sort));
    return match;
  }, [list, filter, query, sort, opened]);
  const matching = visible.reduce((n, row) => n + Number(selected.has(row.id)), 0);
  const allMatching = visible.length > 0 && matching === visible.length;
  const hiddenSelected = selected.size - matching;
  const filtered = !!query.trim() || filter !== "all";
  const toggleMatches = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const row of visible) {
        if (allMatching) next.delete(row.id);
        else next.add(row.id);
      }
      return next;
    });
  };
  const confirmRemoval = () => {
    const rows = list.filter((row) => selected.has(row.id));
    if (rows.length) setConfirm({ kind: "remove", rows, hidden: hiddenSelected });
  };
  const sortBy = (column: Column) => {
    setSort((old) =>
      old?.column !== column
        ? { column, order: "ascending" }
        : old.order === "ascending"
          ? { column, order: "descending" }
          : null,
    );
  };
  const resetFilters = () => {
    setQuery("");
    setFilter("all");
  };
  const clearView = () => {
    resetFilters();
    setSort(null);
    pos.current = 0;
  };
  const close = () => {
    setOpened(false);
    requestAnimationFrame(() => document.getElementById("files-action")?.focus());
  };
  const onSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.currentTarget.files ?? []);
    e.currentTarget.value = "";
    if (!files.length) return;
    resetFilters();
    showFirstFailure.current = !opened && !list.length;
    manager.add(files);
  };
  const commit = () => {
    if (confirm?.kind === "clear") {
      manager.clear();
      clearView();
    }
    if (confirm?.kind === "remove") {
      manager.remove(new Set(confirm.rows.map((r) => r.id)));
      if (confirm.rows.length === list.length) clearView();
    }
    deselect();
    setConfirm(null);
  };
  return (
    <>
      <input
        hidden
        multiple
        ref={input}
        data-testid="file-input"
        type="file"
        accept=".csv"
        onChange={onSelected}
      />
      <CdsButton
        id="files-action"
        data-testid="files-action"
        size="sm"
        action="outline"
        aria-haspopup="dialog"
        onClick={manage}
      >
        <CdsIcon shape="folder" aria-hidden="true" />
        Manage files
      </CdsButton>
      <div
        cds-layout="horizontal gap:md wrap:none align:vertical-center"
        cds-text="secondary"
        role="status"
        data-testid="file-status"
      >
        {stats.loaded > 0 && (
          <span cds-layout="horizontal gap:xs align:vertical-center">
            <CdsIcon size="16" shape="check-circle" status="success" aria-hidden="true" />
            {stats.loaded} loaded
          </span>
        )}
        {loading && (
          <span cds-layout="horizontal gap:xs align:vertical-center">
            <CdsProgressCircle size="16" status="info" />
            {loading.status}
            {stats.queued > 0 && " · " + stats.queued + " queued"}
          </span>
        )}
        {stats.failed > 0 && (
          <span cds-layout="horizontal gap:xs align:vertical-center">
            <CdsIcon size="16" shape="exclamation-circle" status="danger" aria-hidden="true" />
            {stats.failed} failed
          </span>
        )}
      </div>
      {opened &&
        createPortal(
          confirm ? (
            <Confirmation
              state={confirm}
              count={list.length}
              hidden={list.length - visible.length}
              back={() => setConfirm(null)}
              accept={commit}
            />
          ) : (
            <CdsModal
              size="xl"
              aria-labelledby="manage-title"
              data-testid="manage-files"
              onCloseChange={close}
            >
              <CdsModalHeader>
                <h2 cds-text="title" id="manage-title">
                  Manage files
                </h2>
              </CdsModalHeader>
              <CdsModalContent>
                <div cds-layout="vertical gap:md align:stretch">
                  <div cds-layout="horizontal gap:lg align:vertical-center wrap:none">
                    <CdsButton size="sm" onClick={() => input.current?.click()}>
                      <CdsIcon shape="plus" aria-hidden="true" />
                      Add files
                    </CdsButton>
                    {list.length > 0 && (
                      <>
                        <CdsButton
                          data-testid="remove-selected"
                          action="outline"
                          status="danger"
                          size="sm"
                          disabled={selected.size === 0}
                          onClick={confirmRemoval}
                        >
                          <CdsIcon shape="trash" aria-hidden="true" />
                          Remove selected
                        </CdsButton>
                        <FileSearch query={query} onChange={setQuery} />
                        <CdsSelect controlWidth="shrink">
                          <select
                            aria-label="Filter by status"
                            value={filter}
                            onChange={(e) => setFilter(e.currentTarget.value as StatusFilter)}
                          >
                            <option value="all">All statuses</option>
                            <option value="loaded">Loaded ({stats.loaded})</option>
                            <option value="loading">Loading ({stats.loading})</option>
                            <option value="queued">Queued ({stats.queued})</option>
                            <option value="failed">Failed ({stats.failed})</option>
                          </select>
                        </CdsSelect>
                      </>
                    )}
                    <CdsButton
                      data-testid="clear-files"
                      size="sm"
                      action="flat"
                      status="danger"
                      cds-layout="align:right"
                      onClick={() => setConfirm({ kind: "clear" })}
                      disabled={!list.length}
                    >
                      Clear all
                    </CdsButton>
                  </div>
                  {list.length > 0 ? (
                    <FileGrid
                      label="Files in this analysis"
                      items={visible}
                      total={list.length}
                      position={pos}
                      scrollKey={JSON.stringify([filter, query, sort])}
                      columns={
                        <>
                          <CdsGridColumn type="action">
                            <FileCheck
                              label={filtered ? "Select all matching files" : "Select all files"}
                              checked={allMatching}
                              partial={matching > 0 && !allMatching}
                              disabled={!visible.length}
                              toggle={toggleMatches}
                            />
                          </CdsGridColumn>
                          {columns.map(({ id, label, width }) => {
                            const text =
                              label + ((id === "start" || id === "end") && utc ? " (UTC)" : "");
                            const order = sort?.column === id ? sort.order : "none";
                            return (
                              <CdsGridColumn
                                key={id}
                                width={width}
                                aria-sort={order}
                                onClick={() => sortBy(id)}
                              >
                                {text}
                                <CdsButtonSort
                                  aria-label={"Sort by " + label}
                                  sort={order}
                                  title={
                                    order === "descending"
                                      ? "Restore addition order"
                                      : "Sort by " +
                                        label.toLowerCase() +
                                        (order === "ascending" ? " descending" : " ascending")
                                  }
                                />
                              </CdsGridColumn>
                            );
                          })}
                        </>
                      }
                    >
                      {(row) => (
                        <FileRow
                          key={row.id}
                          manager={manager}
                          row={row}
                          selected={selected.has(row.id)}
                          toggle={toggle}
                        />
                      )}
                    </FileGrid>
                  ) : (
                    <div cds-layout="vertical gap:md align:center p:xl">
                      <CdsIcon shape="folder" size="48" aria-hidden="true" />
                      <p cds-text="section">No files open</p>
                      <p cds-text="body">Add one or more esxtop CSV files to start an analysis.</p>
                    </div>
                  )}
                </div>
              </CdsModalContent>
              <CdsModalActions cds-layout="horizontal gap:md align:vertical-center">
                {list.length > 0 && (
                  <span cds-text="secondary" data-testid="total">
                    {filtered ? visible.length + " of " : ""}
                    {list.length} {list.length === 1 ? "file" : "files"}
                    {!filtered && selected.size === 0 && (
                      <>
                        {" · " + stats.loaded + " loaded"}
                        {loading ? " · 1 loading" : ""}
                        {stats.queued > 0 ? " · " + stats.queued + " queued" : ""}
                        {stats.failed > 0 ? " · " + stats.failed + " failed" : ""}
                      </>
                    )}
                    {selected.size > 0 && (
                      <>
                        {" · "}
                        <span data-testid="selected-count" aria-live="polite">
                          {selected.size} selected
                          {hiddenSelected > 0 ? " (" + hiddenSelected + " hidden by filters)" : ""}
                        </span>
                      </>
                    )}
                  </span>
                )}
                {selected.size > 0 && (
                  <>
                    <CdsButton action="flat" size="sm" onClick={deselect}>
                      Deselect all
                    </CdsButton>
                  </>
                )}
                {filtered && (
                  <CdsButton action="flat" size="sm" onClick={resetFilters}>
                    Clear filters
                  </CdsButton>
                )}
                {loading && selected.size === 0 && (
                  <span cds-text="secondary" cds-layout="horizontal gap:xs align:vertical-center">
                    <CdsIcon shape="info-circle" size="16" status="info" aria-hidden="true" />
                    Files keep loading after you close this dialog.
                  </span>
                )}
                <CdsButton cds-layout="align:right" action="outline" onClick={close}>
                  Close
                </CdsButton>
              </CdsModalActions>
            </CdsModal>
          ),
          document.body,
        )}
    </>
  );
}
