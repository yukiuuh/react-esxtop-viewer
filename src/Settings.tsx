import { CdsButton } from "@cds/react/button";
import { CdsControlMessage, CdsFormGroup } from "@cds/react/forms";
import { CdsModal, CdsModalActions, CdsModalContent, CdsModalHeader } from "@cds/react/modal";
import { CdsRadio, CdsRadioGroup } from "@cds/react/radio";
import { CdsSelect } from "@cds/react/select";
import { useState } from "react";
import {
  blockSizesMiB,
  csvImportOptions,
  csvParsers,
  parallelModes,
  readBlockSize,
  type CsvImportOptions,
} from "./parsers/importOptions";

const compressionModes = ["auto", "best", "off"] as const;
const labels = {
  wasm: "WebAssembly",
  js: "TypeScript",
  auto: "Auto",
  best: "On",
  on: "On",
  off: "Off",
};
const canChooseParser = __ESXTOP_CSV_PARSER__ === "wasm";
export type ImportPreferences = CsvImportOptions & {
  readonly compression: (typeof compressionModes)[number];
};

const compressionHelp = {
  auto: "Balance memory use and load time based on file size and content.",
  best: "Try to save memory on every file. Loading may take longer.",
  off: "Skip compression. Large files may use more memory.",
};
const parallelHelp = {
  auto: "Use parallel loading for large files when available.",
  on: "Use a second worker when available. This can increase peak memory.",
  off: "Use one worker to reduce peak memory.",
};

export const readImportPreferences = (): ImportPreferences => {
  try {
    const options = csvImportOptions({
      parser: localStorage.getItem("esxtop.parser"),
      compression: localStorage.getItem("esxtop.compression"),
      parallelism: localStorage.getItem("esxtop.parallelism"),
      blockSizeMiB: localStorage.getItem("esxtop.blockSizeMiB"),
    });
    const compression = compressionModes.find((mode) => mode === options.compression) ?? "auto";
    return { ...options, compression };
  } catch {
    return { ...csvImportOptions({}), compression: "auto" };
  }
};

function RadioSetting<T extends keyof typeof labels>({
  name,
  title,
  choices,
  value,
  onChange,
  help,
}: {
  name: string;
  title: string;
  choices: readonly T[];
  value: T;
  onChange: (choice: T) => void;
  help: string;
}) {
  return (
    <CdsRadioGroup>
      <label>{title}</label>
      {choices.map((choice) => (
        <CdsRadio key={choice}>
          <label htmlFor={name + "-" + choice}>{labels[choice]}</label>
          <input
            id={name + "-" + choice}
            type="radio"
            name={name}
            value={choice}
            checked={value === choice}
            onChange={() => onChange(choice)}
          />
        </CdsRadio>
      ))}
      <CdsControlMessage aria-live="polite">{help}</CdsControlMessage>
    </CdsRadioGroup>
  );
}

interface Props {
  preferences: ImportPreferences;
  onClose: () => void;
  onSave: (preferences: ImportPreferences) => void;
}

export default function Settings({ preferences, onClose, onSave }: Props) {
  const [parser, setParser] = useState(preferences.parser);
  const [compression, setCompression] = useState(preferences.compression);
  const [parallelism, setParallelism] = useState(preferences.parallelism);
  const [blockSizeMiB, setBlockSizeMiB] = useState(preferences.blockSizeMiB);
  const changed =
    parser !== preferences.parser ||
    compression !== preferences.compression ||
    parallelism !== preferences.parallelism ||
    blockSizeMiB !== preferences.blockSizeMiB;
  const save = () => {
    try {
      if (canChooseParser) localStorage.setItem("esxtop.parser", parser);
      localStorage.setItem("esxtop.compression", compression);
      localStorage.setItem("esxtop.parallelism", parallelism);
      localStorage.setItem("esxtop.blockSizeMiB", String(blockSizeMiB));
    } catch {
      // Keep the preferences in this tab if the browser blocks storage.
    }
    onSave({ parser, compression, parallelism, blockSizeMiB });
  };

  return (
    <CdsModal aria-labelledby="settings-title" onCloseChange={onClose}>
      <CdsModalHeader>
        <h2 id="settings-title" cds-text="title">
          Settings
        </h2>
      </CdsModalHeader>
      <CdsModalContent>
        <CdsFormGroup layout="horizontal-inline">
          {canChooseParser && (
            <RadioSetting
              name="parser"
              title="CSV parser"
              choices={csvParsers}
              value={parser}
              onChange={setParser}
              help={
                parser === "wasm"
                  ? "Falls back to TypeScript if WebAssembly is unavailable."
                  : "Skip WebAssembly for compatibility."
              }
            />
          )}
          <RadioSetting
            name="compression"
            title="Compression"
            choices={compressionModes}
            value={compression}
            onChange={setCompression}
            help={compressionHelp[compression]}
          />
          <RadioSetting
            name="parallelism"
            title="Parallel loading"
            choices={parallelModes}
            value={parallelism}
            onChange={setParallelism}
            help={parallelHelp[parallelism]}
          />
          <CdsSelect controlWidth="shrink">
            <label htmlFor="block-size">Block size</label>
            <select
              id="block-size"
              value={blockSizeMiB}
              onChange={(event) => setBlockSizeMiB(readBlockSize(event.currentTarget.value))}
            >
              {blockSizesMiB.map((size) => (
                <option key={size} value={size}>
                  {size === "auto" ? "Auto" : size + " MiB"}
                </option>
              ))}
            </select>
            <CdsControlMessage>
              Larger blocks can improve compression but use more memory per worker.
            </CdsControlMessage>
          </CdsSelect>
        </CdsFormGroup>
      </CdsModalContent>
      <CdsModalActions>
        <CdsButton action="outline" onClick={onClose}>
          Cancel
        </CdsButton>
        <CdsButton disabled={!changed} onClick={save} data-testid="settings-save">
          Save
        </CdsButton>
      </CdsModalActions>
    </CdsModal>
  );
}
