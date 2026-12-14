import { useState } from "react";
import { CdsButton } from "@cds/react/button";
import type { ExportItem } from "./csvExport";
import type { TimeSlices } from "./hooks/useTimeSlices";
import { stamp } from "./timeSlice";
import { CdsModal, CdsModalActions, CdsModalContent, CdsModalHeader } from "@cds/react/modal";

function CsvFiles({ model, close }: { model: TimeSlices; close: () => void }) {
  const [chosen, setChosen] = useState(
    () => new Set(model.active && !model.active.reason ? [model.active.id] : []),
  );
  const available = model.items.filter((item) => !item.reason);
  const selected = available.filter((item) => chosen.has(item.id));
  const all = selected.length > 0 && selected.length === available.length;
  const pending = model.busy;
  const toggle = (item: ExportItem) => {
    const next = new Set(chosen);
    if (next.has(item.id)) next.delete(item.id);
    else next.add(item.id);
    setChosen(next);
  };
  const when = (t: number | undefined) => {
    if (t === undefined) return "—";
    const [date, clock] = stamp(t, true, t % 1000 !== 0).split(" ");
    return (
      <>
        <span className="xf-date">{date}</span>
        {clock}
      </>
    );
  };
  return (
    <CdsModal
      size="default"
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
        <div className="xf-content">
          <div className="xf-summary">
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
          </div>
          <div className="xf-table">
            <table aria-label="Files in the selected range">
              <thead>
                <tr>
                  <th scope="col">
                    <label>
                      <input
                        type="checkbox"
                        aria-label="Select all available files"
                        data-testid="csv-all"
                        ref={(el) => {
                          if (el) el.indeterminate = selected.length > 0 && !all;
                        }}
                        checked={all}
                        disabled={pending || !available.length}
                        onChange={() =>
                          setChosen(all ? new Set() : new Set(available.map((item) => item.id)))
                        }
                      />
                      File
                    </label>
                  </th>
                  <th scope="col">First sample</th>
                  <th scope="col">Last sample</th>
                  <th scope="col">Rows</th>
                </tr>
              </thead>
              <tbody>
                {model.items.map((item) => (
                  <tr
                    key={item.id}
                    data-checked={chosen.has(item.id)}
                    data-disabled={!!item.reason}
                  >
                    <td>
                      <label>
                        <input
                          type="checkbox"
                          aria-label={item.name}
                          checked={chosen.has(item.id)}
                          disabled={pending || !!item.reason}
                          onChange={() => toggle(item)}
                        />
                        <span>{item.name}</span>
                      </label>
                    </td>
                    {item.reason ? (
                      <td colSpan={2}>{item.reason}</td>
                    ) : item.hasTime ? (
                      <>
                        <td>{when(item.first)}</td>
                        <td>{when(item.last)}</td>
                      </>
                    ) : (
                      <td colSpan={2}>Rows {item.range.join(" – ")}</td>
                    )}
                    <td>{item.count.toLocaleString("en-US")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="xf-note" role="status">
            {selected.length > 1
              ? selected.length + " files selected. The ZIP contains a separate CSV for each file."
              : selected.length === 1
                ? available.length > 1
                  ? "Select more files to download a ZIP."
                  : ""
                : "Select a file to download its CSV."}
          </p>
          {model.status && (
            <div role="alert" className="ts-warning">
              {model.status}
            </div>
          )}
        </div>
      </CdsModalContent>
      <CdsModalActions>
        <CdsButton action="outline" disabled={pending} onClick={close}>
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
export default function ExportCsv({ model }: { model: TimeSlices }) {
  const [dialog, setDialog] = useState(false);
  return (
    <>
      {model.status && !dialog && (
        <span className="ts-warning" role="alert">
          {model.status}
        </span>
      )}
      <CdsButton
        data-testid="export-csv"
        size="sm"
        disabled={!model.canSave}
        onClick={() => {
          if (model.multiple) setDialog(true);
          else if (model.active) void model.save([model.active]);
        }}
      >
        {model.busy ? "Preparing…" : "Export CSV"}
      </CdsButton>
      {dialog && model.multiple && <CsvFiles model={model} close={() => setDialog(false)} />}
    </>
  );
}
