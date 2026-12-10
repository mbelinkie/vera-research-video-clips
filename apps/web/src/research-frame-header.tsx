/**
 * The VERA header in Research (RS-DF-10, #253): row 1 (VERA, title, the
 * Research | Authoring switch, role, sync, presence, gear, View settings,
 * account) and row 2 (Sources | Library), lifted from TL1104 VERA shell r2
 * (vera-header.generated.tsx), with the account menu (dark) in its slot.
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";

import type {
  PlannedDowntimeProjection,
  ProjectRole,
} from "@research-video/contracts";

import { LiftedVeraAccountMenu } from "./lifted/vera-account-menu.generated.tsx";
import { LiftedVeraHeader } from "./lifted/vera-header.generated.tsx";
import {
  veraHeaderValues,
  type ResearchTabKey,
  type VeraHeaderUi,
} from "./lifted/vera-header-values.ts";
import { activeNotice } from "./planned-downtime.tsx";
import { useCompact } from "./video-source-head.tsx";

/** The design's FOC: what Tab moves between inside a popover. */
const FOCUSABLE =
  'button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex="0"]';

/**
 * Renders the header above the app's page, outside its padded shell, without
 * moving the page itself: a host placed before the app root.
 */
export function AboveApp({ children }: { children: ReactNode }) {
  const [host] = useState(() => {
    const element = document.createElement("div");
    element.className = "research-frame-host";
    return element;
  });
  useLayoutEffect(() => {
    const root = document.getElementById("root");
    root?.parentElement?.insertBefore(host, root);
    return () => host.remove();
  }, [host]);
  return createPortal(children, host);
}

/** Controls the design shows that the app cannot do yet. */
const NOT_WIRED = "[data-vera-home], [data-gear], [data-vs-btn]";

export type ResearchFrameHeaderProps = Readonly<{
  projectName: string;
  role: ProjectRole;
  account: { name: string; handle?: string | undefined };
  /** Set for a member who can manage the planned downtime notice. */
  downtime?:
    { projection: PlannedDowntimeProjection; open(): void } | undefined;
  tab: ResearchTabKey;
  counts: Partial<Record<ResearchTabKey, number>>;
  sync: "synced" | "failed";
  signOutBusy?: boolean;
  onTab(tab: ResearchTabKey): void;
  onSyncRetry(): void;
  onSignOut(): void;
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
    // The design focuses the menu's first item as it opens.
    root.current
      ?.querySelector<HTMLElement>('[data-pop="acct"] [role="menuitem"]')
      ?.focus();
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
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

  // The design's trap for the account menu: Tab stays inside it, and the
  // arrow keys move between its items.
  const acctKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const menu = event.currentTarget;
    const active = document.activeElement;
    if (event.key === "Tab") {
      const all = [...menu.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const first = all[0];
      const last = all[all.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && (active === first || !menu.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (active === last || !menu.contains(active))
      ) {
        event.preventDefault();
        first.focus();
      }
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const items = [
        ...menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ];
      if (!items.length) return;
      event.preventDefault();
      const at = items.indexOf(active as HTMLElement);
      const step = event.key === "ArrowDown" ? 1 : items.length - 1;
      items[(at + step) % items.length]?.focus();
    }
  };
  const downtime = props.downtime;
  const onNow = activeNotice(downtime?.projection.notice ?? null, Date.now());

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
              isAdmin={Boolean(downtime)}
              dtMenuSub={
                downtime?.projection.unavailable
                  ? "Notice unavailable."
                  : onNow
                    ? "On now: " + onNow.message
                    : "Shown to everyone in VERA. Only you see this item."
              }
              openDowntime={() => {
                setUi({ open: null });
                downtime?.open();
              }}
              acctKey={acctKey}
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
