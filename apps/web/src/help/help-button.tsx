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

const HelpPanel = import.meta.env.VERA_HELP_ENABLED
  ? lazy(() =>
      import("./help-panel.tsx").then(({ HelpPanel }) => ({
        default: HelpPanel,
      })),
    )
  : null;

/**
 * The header's markup is generated from its approved design, which has no
 * place for the button. It goes beside the gear, or beside New project on
 * Projects. When New project is hidden, use the account menu as the anchor.
 */
const BESIDE = '[data-popwrap="settings"], [data-newp-btn]';

export function HelpButton({
  header,
  beside = BESIDE,
}: {
  header: RefObject<HTMLElement | null>;
  beside?: string;
}) {
  return helpText ? <Button header={header} beside={beside} /> : null;
}

function Button({
  header,
  beside,
}: {
  header: RefObject<HTMLElement | null>;
  beside: string;
}) {
  const { open, panelParent, buttonAnchor } = useHelp();
  const [tipDismissed, setTipDismissed] = useState(false);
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
    const anchor =
      header.current?.querySelector(beside) ??
      header.current?.querySelector('[data-popwrap="acct"]');
    if (anchor && anchor.previousSibling !== slot) anchor.before(slot);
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
              setTipDismissed(true);
              if (open) help.close();
              else help.open();
            }}
            onPointerEnter={() => setTipDismissed(false)}
            onFocus={() => setTipDismissed(false)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              if (open) {
                event.preventDefault();
                help.close();
              }
              setTipDismissed(true);
            }}
          >
            <span aria-hidden="true">?</span>
          </button>
          {!tipDismissed && (
            <span role="tooltip" className="help-tip">
              Help
            </span>
          )}
        </>,
        slot,
      )}
      {open &&
        HelpPanel &&
        createPortal(
          <Suspense fallback={null}>
            <HelpPanel />
          </Suspense>,
          panelHost,
        )}
    </>
  );
}
