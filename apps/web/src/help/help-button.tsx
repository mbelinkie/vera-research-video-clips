/** The ? in the header, and what loads the panel when it is pressed (#840). */
import {
  lazy,
  Suspense,
  useLayoutEffect,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import { help, helpText, useHelp } from "./help-state.ts";
import "./help-entry.css";

const HelpPanel = lazy(() =>
  import("./help-panel.tsx").then(({ HelpPanel }) => ({ default: HelpPanel })),
);

/**
 * The header's markup is generated from its approved design, which has no
 * place for the button. It goes in beside the gear, or New project on
 * Projects. The bug button, once Research has one, goes between them.
 */
const BESIDE = '[data-popwrap="settings"], [data-newp-btn]';

export function HelpButton({
  header,
}: {
  header: RefObject<HTMLElement | null>;
}) {
  return helpText ? <Button header={header} /> : null;
}

function Button({ header }: { header: RefObject<HTMLElement | null> }) {
  const { open, panelParent, buttonAnchor } = useHelp();
  const [tip, setTip] = useState(false);
  const [slot] = useState(() => {
    const span = document.createElement("span");
    span.className = "help-slot";
    return span;
  });
  // Keep the panel mounted when a dialog opens or closes so it keeps the
  // current article, search and scroll position.
  const [panelHost] = useState(() => {
    const host = document.createElement("div");
    host.dataset.helpHost = "";
    return host;
  });
  useLayoutEffect(() => {
    (panelParent ?? document.body).append(panelHost);
  }, [panelParent, panelHost]);
  useLayoutEffect(() => {
    if (buttonAnchor) {
      if (buttonAnchor.nextSibling !== slot) buttonAnchor.after(slot);
      return;
    }
    const beside = header.current?.querySelector(BESIDE);
    if (beside && beside.previousSibling !== slot) beside.before(slot);
  });
  useLayoutEffect(
    () => () => {
      slot.remove();
      panelHost.remove();
      if (help.now().open) help.dismiss();
    },
    [slot, panelHost],
  );
  return (
    <>
      {createPortal(
        <>
          <button
            type="button"
            data-help-btn="1"
            className={open ? "help-button is-on" : "help-button"}
            aria-label="Help"
            aria-expanded={open}
            aria-controls="vera-help"
            onClick={() => {
              setTip(false);
              if (open) help.close();
              else help.open();
            }}
            onPointerEnter={() => setTip(true)}
            onPointerLeave={() => setTip(false)}
            onFocus={(event) =>
              setTip(event.currentTarget.matches(":focus-visible"))
            }
            onBlur={() => setTip(false)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              if (open) {
                event.preventDefault();
                help.close();
              }
              setTip(false);
            }}
          >
            <span aria-hidden="true">?</span>
          </button>
          {tip && (
            <span role="tooltip" className="help-tip">
              Help
            </span>
          )}
        </>,
        slot,
      )}
      {open &&
        createPortal(
          <Suspense fallback={null}>
            <HelpPanel />
          </Suspense>,
          panelHost,
        )}
    </>
  );
}
