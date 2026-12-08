/**
 * The video source view's head (RS-DF-13, #256): Back, title, length and the
 * Why added note, lifted from Capture Frame r13 (video-source-head.generated.tsx).
 */
import { useEffect, useRef, useState, type SyntheticEvent } from "react";

import { LiftedVideoSourceHead } from "./lifted/video-source-head.generated.tsx";
import {
  closedHead,
  videoSourceHeadValues,
  type VideoSourceHeadData,
} from "./lifted/video-source-head-values.ts";

/** Controls the design shows that the app cannot do yet. */
const NOT_WIRED = '[data-f="whyedit"], [data-f="whysave"]';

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

export function VideoSourceHead({
  onBack,
  ...data
}: Omit<VideoSourceHeadData, "compact"> & { onBack(): void }) {
  const compact = useCompact();
  const [state, setState] = useState(closedHead);
  const [tip, setTip] = useState<{ left: number; top: number }>();
  const root = useRef<HTMLDivElement>(null);

  // As in the design, a press outside the note or Escape closes it.
  useEffect(() => {
    if (!state.open) return;
    const outside = (event: Event) => {
      const target = event.target as Element | null;
      if (target?.closest?.('[data-f="why"], [data-f="whypop"]')) return;
      setState((current) => ({ ...current, open: false, editing: false }));
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape")
        setState((current) => ({ ...current, open: false, editing: false }));
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [state.open]);

  // "Not available yet" shows only while a control that is not wired yet is
  // hovered or focused.
  const pointTo = (event: SyntheticEvent) => {
    const control = (event.target as Element).closest?.(NOT_WIRED);
    const frame = root.current?.getBoundingClientRect();
    if (!control || !frame) return setTip(undefined);
    const box = control.getBoundingClientRect();
    setTip({ left: box.left - frame.left, top: box.bottom - frame.top + 6 });
  };

  return (
    <div
      ref={root}
      className="video-source-frame"
      onPointerOver={pointTo}
      onPointerLeave={() => setTip(undefined)}
      onFocus={pointTo}
      onBlur={() => setTip(undefined)}
    >
      <LiftedVideoSourceHead
        {...videoSourceHeadValues(
          { ...data, compact },
          state,
          setState,
          onBack,
        )}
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
