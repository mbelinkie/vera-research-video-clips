/**
 * What the gear opens (#253). The panel is large and seldom used, so its code
 * loads when it is first opened. Its styles stay in the page's one stylesheet:
 * a small file of its own costs more than it saves.
 */
import { useEffect, useRef, useState, type ComponentType } from "react";
import type { ProjectSettingsSource } from "./research-project-settings.tsx";
import { css } from "./lifted/lift-runtime.generated.tsx";
import "./lifted/vera-project-members.generated.css";
import "./research-settings-r7.css";
import "./project-countdown-card.css";
import "./archived-projects.css";
import "./project-release.css";

export const SETTINGS_DRAFT = "header:settings";

type Props = ProjectSettingsSource & { onClose(): void };
let loaded: ComponentType<Props> | undefined;

export function ProjectSettings(props: Props) {
  const [Panel, setPanel] = useState(() => loaded);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (loaded) return;
    let current = true;
    void import("./research-project-settings.tsx").then(
      ({ ResearchProjectSettings }) => {
        loaded = ResearchProjectSettings;
        if (current) setPanel(() => loaded);
      },
      () => current && setFailed(true),
    );
    return () => {
      current = false;
    };
  }, []);
  if (Panel) return <Panel {...props} />;
  return failed ? <SettingsDidNotLoad onClose={props.onClose} /> : null;
}

/** VERA stopped, or was updated since this page opened. */
export function SettingsDidNotLoad({ onClose }: { onClose(): void }) {
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => close.current?.focus(), []);
  return (
    <div className="ps-scrim">
      <div
        className="ps-dialog"
        style={css(
          "width:min(460px,100%);height:auto;max-height:100%;overflow:auto;grid-template-rows:none;gap:12px;padding:14px 16px 16px",
        )}
        role="alertdialog"
        aria-modal="true"
        aria-label="Project settings"
        aria-describedby="settings-did-not-load"
        onKeyDown={(event) => {
          if (event.key === "Tab") event.preventDefault();
          if (event.key !== "Escape") return;
          event.stopPropagation();
          onClose();
        }}
      >
        <p
          id="settings-did-not-load"
          style={css(
            "margin:0;font:400 13px/1.5 Inter,sans-serif;color:#d9dce2",
          )}
        >
          Project settings didn’t load. Reload the page, then open them again.
        </p>
        <div style={css("display:flex;justify-content:flex-end;gap:8px")}>
          <button
            ref={close}
            type="button"
            className="ps-btn"
            style={css("height:34px;padding:0 14px;font-size:12.5px")}
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
