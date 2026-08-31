import { ControlStatus } from "@cds/core/forms";
import { CdsFile } from "@cds/react/file";
import { CdsControlMessage } from "@cds/react/forms";
import React, { useState } from "react";

type Props = {
  onChangeFiles?: (files: File[]) => void;
  loading?: boolean;
  status?: ControlStatus;
};
const FileLoader: React.FC<Props> = (props) => {
  const [inputFiles, setInputFiles] = useState<FileList | null>(null);
  const statusProps = props.status === undefined ? {} : { status: props.status };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files) return;
    setInputFiles(e.target.files);
    props.onChangeFiles?.(Array.from(e.target.files));
  };

  return (
    <div cds-layout="horizontal gap:md align:stretch">
      <CdsFile layout="compact" {...statusProps}>
        <label>Input File(s): </label>
        <input
          data-testid="file-input"
          type="file"
          accept=".csv"
          multiple
          onChange={handleChange}
        />
        <CdsControlMessage {...statusProps}>
          {props.status == "error"
            ? "Error"
            : props.loading
              ? "Loading..."
              : inputFiles && inputFiles.length > 0
                ? "Loaded"
                : ""}
        </CdsControlMessage>
      </CdsFile>
    </div>
  );
};
export default FileLoader;
