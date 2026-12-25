import { dialogTabStops } from "./dialog-focus.ts";
/**
 * The video source view's head (RS-DF-13, #256): Back, title, length and the
 * Why added note, lifted from Capture Frame r13 (video-source-head.generated.tsx).
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { SourceReasonHead } from "./source-reason.ts";

import { useWorkMedia } from "./help/work-width.ts";
import { LiftedVideoSourceHead } from "./lifted/video-source-head.generated.tsx";
import {
  videoSourceHeadValues,
  type VideoSourceHeadData,
} from "./lifted/video-source-head-values.ts";

/** The design's compact frame: the window is at most 1024 CSS pixels wide. */
export function useCompact() {
  return useWorkMedia("(max-width: 1024px)", false);
}

/** Keep the lifted controls unchanged, but guard their native disabled state. */
export function useWhyControls(head: SourceReasonHead) {
  const root = useRef<HTMLDivElement>(null);
  const { controller, state } = head;
  useLayoutEffect(() => {
    const disabled =
      !controller.canWrite ||
      state.busy ||
      !state.confirmed ||
      state.needsReload;
    for (const button of root.current?.querySelectorAll<HTMLButtonElement>(
      '[data-f="whyedit"], [data-f="whysave"]',
    ) ?? []) {
      button.disabled = disabled;
      if (disabled)
        button.setAttribute(
          "aria-description",
          !controller.canWrite
            ? "Only project members with write access can edit the Why note."
            : state.busy
              ? "Wait for the Why note to finish loading or saving."
              : "Reload the shared Why note before editing.",
        );
      else button.removeAttribute("aria-description");
    }
    const field =
      root.current?.querySelector<HTMLTextAreaElement>('[data-f="whytext"]');
    if (field) field.readOnly = !controller.canWrite || state.busy;
  }, [controller, state]);
  const previous = useRef({ open: false, editing: false });
  useLayoutEffect(() => {
    const was = previous.current;
    previous.current = { open: state.open, editing: state.editing };
    const frame = root.current;
    if (!frame) return;
    if (state.open && was.editing !== state.editing) {
      // Editing starts in the text box; after Save the button is gone, so go to
      // Edit. Opening a note to read it leaves focus on Why added, as the locked
      // design does, and Tab goes into the note next (#914).
      const dialog = frame.querySelector<HTMLElement>('[data-f="whypop"]');
      const active = frame.ownerDocument.activeElement;
      // A note that finishes loading must not pull focus from elsewhere.
      const here =
        !active ||
        active === frame.ownerDocument.body ||
        dialog?.contains(active) ||
        active.matches('[data-f="why"]');
      if (dialog && here) {
        const next = state.editing
          ? dialog.querySelector<HTMLElement>('[data-f="whytext"]')
          : dialogTabStops(dialog)[0];
        if (!next) dialog.tabIndex = -1;
        (next ?? dialog).focus();
      }
    } else if (was.open && !state.open) {
      const active = frame.ownerDocument.activeElement;
      // Explicit close returns to the opener. Don't steal focus from a
      // different control that the person intentionally moved to.
      if (
        !active ||
        active === frame.ownerDocument.body ||
        frame.contains(active)
      )
        frame.querySelector<HTMLElement>('[data-f="why"]')?.focus();
    }
  }, [state.open, state.editing]);

  useEffect(() => {
    if (!state.open) return;
    const outside = (event: Event) => {
      const target = event.target as Element | null;
      if (
        target?.closest?.(
          '[data-f="why"], [data-f="whypop"], [data-why-status]',
        )
      )
        return;
      if (!state.editing) controller.cancel();
    };
    const escape = (event: KeyboardEvent) => {
      const target = event.target as Element | null;
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        target &&
        // An asynchronous update can remove the currently focused control.
        (target === document.body ||
          (root.current?.contains(target) &&
            target.closest?.(
              '[data-f="why"], [data-f="whypop"], [data-why-status]',
            )))
      ) {
        event.preventDefault();
        controller.escape();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [controller, state.open, state.editing]);
  return root;
}

/**
 * What happened to the note, or why it is read-only. `within` holds a note
 * that opens over what follows it: the status is then shown inside the note,
 * because below the head the note would cover it (#794).
 */
export function WhyStatus({
  head,
  within,
}: {
  head: SourceReasonHead;
  within?: RefObject<HTMLElement | null>;
}) {
  const { controller, state } = head;
  const [note, setNote] = useState<Element | null>(null);
  useLayoutEffect(() => {
    setNote(within?.current?.querySelector('[data-f="whypop"]') ?? null);
  }, [within, state.open]);
  if (
    !state.open ||
    (!state.busy && !state.error && !state.needsReload && controller.canWrite)
  )
    return null;
  const status = (
    <div data-why-status="" className="research-add-actions">
      {state.busy && <p role="status">Loading or saving Why note…</p>}
      {state.error && <p role="alert">{state.error}</p>}
      {state.needsReload && (
        <button
          type="button"
          disabled={state.busy}
          onClick={() => void controller.load()}
        >
          Reload shared note
        </button>
      )}
      {state.editing && state.confirmed?.reason && state.error && (
        <p>Current shared note: {state.confirmed.reason.text}</p>
      )}
      {!controller.canWrite && (
        <p>Only project members with write access can edit the Why note.</p>
      )}
    </div>
  );
  return note ? createPortal(status, note) : status;
}

export function VideoSourceHead({
  onBack,
  head,
  ...data
}: Omit<VideoSourceHeadData, "compact" | "reason"> & {
  onBack(): void;
  head: SourceReasonHead;
}) {
  const compact = useCompact();
  const root = useWhyControls(head);
  const { controller, state } = head;
  return (
    <div ref={root} className="video-source-frame">
      <LiftedVideoSourceHead
        {...videoSourceHeadValues(
          {
            ...data,
            compact,
            reason: state.confirmed?.reason,
            canEdit: controller.canWrite && !!state.confirmed,
            busy: state.busy,
            needsReload: state.needsReload,
            readOnly: !controller.canWrite,
          },
          state,
          () => {},
          onBack,
          controller,
        )}
      />
      <WhyStatus head={head} within={root} />
    </div>
  );
}
