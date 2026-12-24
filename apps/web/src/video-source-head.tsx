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

import { LiftedVideoSourceHead } from "./lifted/video-source-head.generated.tsx";
import {
  videoSourceHeadValues,
  type VideoSourceHeadData,
} from "./lifted/video-source-head-values.ts";

/** The design's compact frame: the window is at most 1024 CSS pixels wide. */
export function useCompact() {
  const query = "(max-width: 1024px)";
  const [compact, setCompact] = useState(
    () =>
      typeof window.matchMedia === "function" &&
      window.matchMedia(query).matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(query);
    const changed = () => setCompact(media.matches);
    media.addEventListener("change", changed);
    return () => media.removeEventListener("change", changed);
  }, []);
  return compact;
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
    ) ?? [])
      button.disabled = disabled;
    const field =
      root.current?.querySelector<HTMLTextAreaElement>('[data-f="whytext"]');
    if (field) field.readOnly = !controller.canWrite || state.busy;
  }, [controller, state]);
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
        // Saving removes the focused button, which leaves focus on the page.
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
