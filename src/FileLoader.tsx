import { ControlStatus } from "@cds/core/forms";
import { CdsFile } from "@cds/react/file";
import { CdsControlMessage } from "@cds/react/forms";
import React, { useLayoutEffect, useRef, useState } from "react";

type Props = {
  onChangeFiles?: (files: File[]) => void;
  loading?: boolean;
  status?: ControlStatus;
};
const FileLoader: React.FC<Props> = (props) => {
  const [count, setCount] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const statusProps = props.status === undefined ? {} : { status: props.status };
  const onChangeFiles = props.onChangeFiles;
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    const choose = (event: Event) => {
      if (!el.files) return;
      // Own the caption on native selections before Clarity replaces it with the file name.
      if (event.isTrusted && el.files.length) event.stopImmediatePropagation();
      setCount(el.files.length);
      onChangeFiles?.(Array.from(el.files));
    };
    el.addEventListener("change", choose, true);
    return () => el.removeEventListener("change", choose, true);
  }, [onChangeFiles]);

  return (
    <div cds-layout="horizontal gap:md align:stretch">
      <CdsFile
        layout="compact"
        buttonLabel={count ? count + (count === 1 ? " File" : " Files") : "Browse"}
        {...statusProps}
      >
        <label>Input File(s): </label>
        <input data-testid="file-input" type="file" accept=".csv" multiple ref={input} />
        <CdsControlMessage {...statusProps}>
          {props.status == "error"
            ? "Error"
            : props.loading
              ? "Loading..."
              : count > 0
                ? "Loaded"
                : ""}
        </CdsControlMessage>
      </CdsFile>
    </div>
  );
};
export default FileLoader;
