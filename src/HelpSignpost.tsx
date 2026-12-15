import { createPortal } from "react-dom";
import { useState } from "react";
import { CdsButtonAction } from "@cds/react/button-action";
import { CdsSignpost } from "@cds/react/signpost";

export default function HelpSignpost({ label, text }: { label: string; text: string }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <CdsButtonAction
        shape="info-circle"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        onClick={(event) => setAnchor(event.currentTarget)}
      />
      {/* Grid cells and modals contain layout. Anchor the popup in viewport coordinates. */}
      {anchor &&
        createPortal(
          <CdsSignpost
            aria-label={label}
            anchor={anchor}
            trigger={anchor}
            orientation="left top"
            anchorAlign="mid"
            pointerAlign="end"
            onCloseChange={() => setAnchor(null)}
          >
            <span cds-text="body">{text}</span>
          </CdsSignpost>,
          document.body,
        )}
    </>
  );
}
