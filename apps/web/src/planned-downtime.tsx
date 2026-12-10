import { useEffect, useRef, useState } from "react";
import {
  PlannedDowntimeRequestSchema,
  type PlannedDowntimeNotice,
  type PlannedDowntimeProjection,
  type PlannedDowntimeRequest,
} from "@research-video/contracts";

export const dismissalKey = (userId: string, revision: string) =>
  `vera:planned-downtime:${userId}:${revision}`;

export function activeNotice(
  notice: PlannedDowntimeNotice | null,
  now: number,
) {
  return notice && Date.parse(notice.endsAt) > now ? notice : null;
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

function useActiveNotice(notice: PlannedDowntimeNotice | null) {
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
  return activeNotice(notice, now);
}

export function PlannedDowntimeBanner({
  userId,
  projection,
}: {
  userId: string;
  projection: PlannedDowntimeProjection;
}) {
  const notice = useActiveNotice(projection.notice);
  const key = notice ? dismissalKey(userId, notice.revision) : undefined;
  const [dismissed, setDismissed] = useState<string>();
  let stored = false;
  try {
    stored = Boolean(key && sessionStorage.getItem(key) === "1");
  } catch {
    /* in-memory fallback */
  }
  if (!notice || !key || dismissed === key || stored) return null;
  return (
    <div className="planned-downtime-banner" role="status" data-downtime="1">
      <span>{notice.message}</span>
      <button
        type="button"
        data-downtime-dismiss="1"
        onClick={() => {
          setDismissed(key);
          try {
            sessionStorage.setItem(key, "1");
          } catch {
            /* in-memory fallback */
          }
        }}
      >
        Dismiss
      </button>
    </div>
  );
}

export function PlannedDowntimeAccount({
  projection,
  save,
  openRequest,
}: {
  projection: PlannedDowntimeProjection;
  save(command: PlannedDowntimeRequest | null): Promise<void>;
  /**
   * Set when the VERA header's account menu holds the item (RS-DF-10, #253):
   * no Account button or menu here, and each increase opens the dialog.
   * Closing returns focus to the header's account button.
   */
  openRequest?: number;
}) {
  const notice = useActiveNotice(projection.notice);
  const trigger = useRef<HTMLButtonElement>(null);
  const modal = useRef<HTMLDialogElement>(null);
  const messageInput = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState(false);
  const [opened, setOpened] = useState(false);
  const [message, setMessage] = useState("");
  const [until, setUntil] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const opensFrom = useRef(openRequest);
  useEffect(() => {
    if (openRequest === undefined || openRequest === opensFrom.current) return;
    opensFrom.current = openRequest;
    if (projection.canManage) open();
    // open() reads only the notice, which the dialog then owns.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest]);
  useEffect(() => {
    const dialog = modal.current;
    if (opened && dialog && !dialog.open) {
      dialog.showModal();
      messageInput.current?.focus();
    }
  }, [opened]);
  if (!projection.canManage) return null;
  function close() {
    modal.current?.close();
    setOpened(false);
    (
      trigger.current ?? document.querySelector<HTMLElement>("[data-acct-btn]")
    )?.focus();
  }
  function open() {
    setMenu(false);
    setMessage(notice?.message ?? "");
    setUntil(notice?.endsAt ?? "");
    setError("");
    setOpened(true);
  }
  async function submit(command: PlannedDowntimeRequest | null) {
    setBusy(true);
    setError("");
    try {
      await save(command);
      close();
    } catch {
      setError("Unable to update planned downtime. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="planned-downtime-account">
      {openRequest === undefined && (
        <button
          type="button"
          ref={trigger}
          aria-expanded={menu}
          aria-label="Account options"
          onClick={() => setMenu(!menu)}
        >
          Account ▾
        </button>
      )}
      {openRequest === undefined && menu && (
        <div
          className="planned-downtime-menu"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setMenu(false);
              trigger.current?.focus();
            }
          }}
        >
          <button type="button" onClick={open}>
            <strong>Planned downtime notice…</strong>
            <span>
              {projection.unavailable
                ? "Notice unavailable."
                : notice
                  ? `On now: ${notice.message}`
                  : "Shown to everyone in VERA. Only you see this item."}
            </span>
          </button>
        </div>
      )}
      {opened && (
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
                Shown to everyone in VERA, under the header, until the time you
                set.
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
      )}
    </div>
  );
}
