import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  PlannedDowntimeRequestSchema,
  type PlannedDowntimeNotice,
  type PlannedDowntimeProjection,
  type PlannedDowntimeRequest,
} from "@research-video/contracts";

export function activeNotice(
  notice: PlannedDowntimeNotice | null,
  now: number,
) {
  return notice && Date.parse(notice.endsAt) > now ? notice : null;
}

/** What this person still has to see: the server remembers what they dismissed. */
export function visibleNotice(
  { notice, dismissedRevision }: PlannedDowntimeProjection,
  now: number,
) {
  const active = activeNotice(notice, now);
  return active && active.revision !== dismissedRevision ? active : null;
}

/** Account identity and server-authorized projection; never infer host authority from a project role. */
export type PlannedDowntimeSource = Readonly<{
  scopeKey: string;
  projection: PlannedDowntimeProjection;
  save(command: PlannedDowntimeRequest | null): Promise<void>;
}>;

/** Undefined means the management item must not be rendered. */
export function downtimeMenuSubtitle(
  projection: PlannedDowntimeProjection | undefined,
  now: number,
): string | undefined {
  if (!projection?.canManage) return undefined;
  if (projection.unavailable) return "Notice unavailable.";
  const notice = activeNotice(projection.notice, now);
  return notice
    ? `On now: ${notice.message}`
    : "Shown to everyone in VERA. Only you see this item.";
}

export function noticeCommand(
  message: string,
  endsAt: string,
  now: number,
): { error: string } | { command: PlannedDowntimeRequest } {
  const parsed = PlannedDowntimeRequestSchema.safeParse({
    message,
    endsAt: endsAt.trim(),
  });
  if (!message.trim())
    return { error: "Write the message people will see." } as const;
  if ([...message.trim()].length > 300)
    return { error: "Use 300 characters or fewer." } as const;
  if (!parsed.success || !(Date.parse(parsed.data.endsAt) > now))
    return {
      error: "Choose a future time with an explicit UTC offset (or Z).",
    } as const;
  return { command: parsed.data } as const;
}

function useNoticeClock(notice: PlannedDowntimeNotice | null) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let timer: number | undefined;
    const tick = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      const current = Date.now();
      setNow(current);
      const remaining = notice ? Date.parse(notice.endsAt) - current : 0;
      timer =
        remaining > 0
          ? window.setTimeout(tick, Math.min(remaining + 1, 60_000))
          : undefined;
    };
    tick();
    window.addEventListener("focus", tick);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener("focus", tick);
    };
  }, [notice?.endsAt]);
  return now;
}

function useActiveNotice(notice: PlannedDowntimeNotice | null) {
  return activeNotice(notice, useNoticeClock(notice));
}

export function useDowntimeMenuSubtitle(
  projection: PlannedDowntimeProjection | undefined,
) {
  const now = useNoticeClock(projection?.notice ?? null);
  return downtimeMenuSubtitle(projection, now);
}

export function PlannedDowntimeBanner({
  projection,
  dismiss,
}: {
  projection: PlannedDowntimeProjection;
  /** Resolves once the server has it, and the projection says so. */
  dismiss(revision: string): Promise<void>;
}) {
  const active = useActiveNotice(projection.notice);
  // Gone at once; back again if the server could not remember it.
  const [dismissing, setDismissing] = useState<string>();
  const notice = active && visibleNotice(projection, Date.now());
  if (!notice || dismissing === notice.revision) return null;
  return (
    <div className="planned-downtime-banner" role="status" data-downtime="1">
      <span>{notice.message}</span>
      <button
        type="button"
        data-downtime-dismiss="1"
        onClick={() => {
          setDismissing(notice.revision);
          dismiss(notice.revision).catch(() => setDismissing(undefined));
        }}
      >
        Dismiss
      </button>
    </div>
  );
}

/** Mounted only while the account-scoped editor is open. */
export function PlannedDowntimeDialog({
  projection,
  save,
  onClose,
}: {
  projection: PlannedDowntimeProjection;
  save(command: PlannedDowntimeRequest | null): Promise<void>;
  onClose(): void;
}) {
  const notice = useActiveNotice(projection.notice);
  const modal = useRef<HTMLDialogElement>(null);
  const messageInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(false);
  const pending = useRef(false);
  const [message, setMessage] = useState(
    () => activeNotice(projection.notice, Date.now())?.message ?? "",
  );
  const [until, setUntil] = useState(
    () => activeNotice(projection.notice, Date.now())?.endsAt ?? "",
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    const dialog = modal.current;
    mounted.current = true;
    if (dialog && !dialog.open) {
      dialog.showModal();
      messageInput.current?.focus();
    }
    return () => {
      mounted.current = false;
      dialog?.close();
    };
  }, []);
  function close() {
    if (!mounted.current) return;
    modal.current?.close();
    onClose();
  }
  async function submit(command: PlannedDowntimeRequest | null) {
    if (!projection.canManage || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await save(command);
      close();
    } catch {
      if (mounted.current)
        setError("Unable to update planned downtime. Try again.");
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <dialog
      ref={modal}
      className="planned-downtime-dialog"
      aria-labelledby="dt-h"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const result = noticeCommand(message, until, Date.now());
          if ("error" in result) {
            setError(result.error);
            return;
          }
          void submit(result.command);
        }}
      >
        <div>
          <h2 id="dt-h">Planned downtime notice</h2>
          <p>
            Shown to everyone in VERA, under the header, until the time you set.
          </p>
        </div>
        <label>
          Message
          <input
            ref={messageInput}
            type="text"
            value={message}
            disabled={busy}
            onChange={(event) => setMessage(event.target.value)}
            aria-invalid={Boolean(error && !message.trim())}
            aria-describedby={error ? "dt-err" : undefined}
          />
        </label>
        {error && (
          <span id="dt-err" role="alert">
            {error}
          </span>
        )}
        <label>
          Show until
          <input
            type="text"
            value={until}
            disabled={busy}
            onChange={(event) => setUntil(event.target.value)}
            placeholder="2026-12-10T16:00:00-05:00"
            aria-describedby="dt-time-help"
          />
          <span id="dt-time-help">
            Use ISO date and time with an explicit offset, or UTC (Z).
          </span>
          {notice && (
            <span>
              Current end:{" "}
              {new Date(notice.endsAt).toLocaleString(undefined, {
                timeZoneName: "short",
              })}
            </span>
          )}
        </label>
        <div className="planned-downtime-actions">
          {notice && (
            <button
              type="button"
              className="dt-remove"
              disabled={busy}
              onClick={() => void submit(null)}
            >
              Remove notice
            </button>
          )}
          <span />
          <button type="button" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button type="submit" className="dt-save" disabled={busy}>
            Show notice
          </button>
        </div>
      </form>
    </dialog>
  );
}

/** Transitional adapter: the next phase moves the hosted callers into the header. */
export function PlannedDowntimeAccount({
  projection,
  save,
}: {
  projection: PlannedDowntimeProjection;
  save(command: PlannedDowntimeRequest | null): Promise<void>;
}) {
  const subtitle = useDowntimeMenuSubtitle(projection);
  const trigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  const [opened, setOpened] = useState(false);
  useLayoutEffect(() => {
    if (!projection.canManage) {
      setMenu(false);
      setOpened(false);
    }
  }, [projection.canManage]);
  if (subtitle === undefined) return null;
  return (
    <div className="planned-downtime-account">
      <button
        type="button"
        ref={trigger}
        aria-expanded={menu}
        aria-label="Account options"
        onClick={() => setMenu(!menu)}
      >
        Account ▾
      </button>
      {menu && (
        <div
          className="planned-downtime-menu"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setMenu(false);
              trigger.current?.focus();
            }
          }}
        >
          <button
            type="button"
            onClick={() => {
              setMenu(false);
              setOpened(true);
            }}
          >
            <strong>Planned downtime notice…</strong>
            <span>{subtitle}</span>
          </button>
        </div>
      )}
      {opened && projection.canManage && (
        <PlannedDowntimeDialog
          projection={projection}
          save={save}
          onClose={() => {
            setOpened(false);
            trigger.current?.focus();
          }}
        />
      )}
    </div>
  );
}
