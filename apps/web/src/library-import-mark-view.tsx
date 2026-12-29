import { useId, useState } from "react";
import type { LibraryImportMark } from "./library-import-mark.ts";
import type { LibraryAddress } from "./project-address.ts";
import "./library-import-mark.css";

export function LibraryImportMarkView({
  mark,
  onOpen,
}: {
  mark?: LibraryImportMark | undefined;
  onOpen?: ((address: LibraryAddress) => void) | undefined;
}) {
  const id = useId();
  const [tip, setTip] = useState(false);
  if (!mark) return null;
  const address = mark.address;
  const description =
    mark.tooltip &&
    `${mark.tooltip} Opens the original in that project’s Library${onOpen ? "." : ", in a new tab."}`;
  const events = {
    "data-f": "from-mark",
    "aria-describedby": id,
    onMouseEnter: () => setTip(true),
    onMouseLeave: () => setTip(false),
    onFocus: () => setTip(true),
    onBlur: () => setTip(false),
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === "Escape" && tip) {
        event.stopPropagation();
        setTip(false);
      }
    },
  };
  return (
    <dl className="library-import-mark" data-f="from-block">
      <dt>From</dt>
      <dd className="library-import-mark-origin">
        {address && mark.href ? (
          onOpen ? (
            <button type="button" {...events} onClick={() => onOpen(address)}>
              {mark.name}
            </button>
          ) : (
            <a {...events} href={mark.href} target="_blank" rel="noopener">
              {mark.name}
            </a>
          )
        ) : (
          <span data-f="from-mark-plain">
            {mark.name}
            {mark.unavailable && (
              <span className="library-import-mark-muted">
                {" "}
                · you no longer have access to it
              </span>
            )}
          </span>
        )}
        {address && description && (
          <span role="tooltip" hidden={!tip} id={id} data-f="mark-tip">
            {description}
          </span>
        )}
      </dd>
      <dt>Imported by</dt>
      <dd>{mark.importedBy}</dd>
      <dt>Originally</dt>
      <dd className="library-import-mark-original">{mark.originally}</dd>
    </dl>
  );
}
