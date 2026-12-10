/**
 * The VERA header in Research (RS-DF-10, #253): row 1 (VERA, title, the
 * Research | Authoring switch, role, sync, presence, gear, View settings,
 * account) and row 2 (Sources | Library), lifted from TL1104 VERA shell r2
 * (vera-header.generated.tsx), with the account menu (dark) in its slot.
 */
import { useEffect, useRef, useState, type SyntheticEvent } from "react";

import type { ProjectRole } from "@research-video/contracts";

import { LiftedVeraAccountMenu } from "./lifted/vera-account-menu.generated.tsx";
import { LiftedVeraHeader } from "./lifted/vera-header.generated.tsx";
import {
  veraHeaderValues,
  type ResearchTabKey,
  type VeraHeaderUi,
} from "./lifted/vera-header-values.ts";
import { useCompact } from "./video-source-head.tsx";

/** Controls the design shows that the app cannot do yet. */
const NOT_WIRED = "[data-vera-home], [data-gear], [data-vs-btn]";

export type ResearchFrameHeaderProps = Readonly<{
  projectName: string;
  role: ProjectRole;
  account: { name: string; handle?: string | undefined };
  tab: ResearchTabKey;
  counts: Partial<Record<ResearchTabKey, number>>;
  sync: "synced" | "failed";
  signOutBusy?: boolean;
  onTab(tab: ResearchTabKey): void;
  onSyncRetry(): void;
  onSignOut(): void;
  /**
   * The header outside a project ("Projects" and New project, no row 2), as
   * the design shows it to someone who is not a member of the project.
   */
  home?: { onNew(): void } | undefined;
}>;

export function ResearchFrameHeader(props: ResearchFrameHeaderProps) {
  const compact = useCompact();
  const root = useRef<HTMLDivElement>(null);
  const [ui, setUiState] = useState<VeraHeaderUi>({
    open: null,
    naTip: false,
    gearTip: false,
  });
  const [tip, setTip] = useState<{ left: number; top: number }>();
  const setUi = (next: Partial<VeraHeaderUi>) =>
    setUiState((current) => ({ ...current, ...next }));

  // The account menu closes on Escape (focus returns to its button) and on a
  // press outside it.
  useEffect(() => {
    if (ui.open === null) return;
    const outside = (event: PointerEvent) => {
      const wrap = root.current?.querySelector('[data-popwrap="acct"]');
      if (wrap && !wrap.contains(event.target as Node))
        setUiState((current) => ({ ...current, open: null }));
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setUiState((current) => ({ ...current, open: null }));
      root.current?.querySelector<HTMLElement>("[data-acct-btn]")?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [ui.open]);

  // Opening the account menu focuses its first item, as the design's toggle
  // does.
  useEffect(() => {
    if (ui.open !== "acct") return;
    root.current
      ?.querySelector<HTMLElement>('[data-pop="acct"] [role="menuitem"]')
      ?.focus();
  }, [ui.open]);

  // "Not available yet" shows only while a control that is not wired yet is
  // hovered or focused.
  const pointTo = (event: SyntheticEvent) => {
    const control = (event.target as Element).closest?.(NOT_WIRED);
    const frame = root.current?.getBoundingClientRect();
    if (!control || !frame) return setTip(undefined);
    const box = control.getBoundingClientRect();
    setTip({ left: box.left - frame.left, top: box.bottom - frame.top + 6 });
  };

  const values = veraHeaderValues({
    ...props,
    wide: !compact,
    ui,
    onUi: setUi,
  });
  return (
    <div
      ref={root}
      className="research-frame-header"
      onPointerOver={pointTo}
      onPointerLeave={() => setTip(undefined)}
      onFocus={pointTo}
      onBlur={() => setTip(undefined)}
    >
      <LiftedVeraHeader
        {...values}
        // Project settings is not wired yet: its control shows "Not available
        // yet" on hover and focus instead of the design's own tooltip.
        gearTip={false}
        settingsPanel={null}
        viewSettingsPanel={null}
        accountMenu={
          ui.open === "acct" ? (
            <LiftedVeraAccountMenu
              who={values.who}
              email={
                props.account.handle
                  ? `@${props.account.handle}`
                  : props.account.name
              }
              isAdmin={false}
              dtMenuSub=""
              openDowntime={undefined}
              acctKey={undefined}
              signOut={() => {
                if (props.signOutBusy) return;
                setUi({ open: null });
                props.onSignOut();
              }}
            />
          ) : null
        }
      />
      {tip && (
        <span
          role="tooltip"
          className="not-available-tip"
          style={{ left: tip.left, top: tip.top }}
        >
          Not available yet
        </span>
      )}
    </div>
  );
}
