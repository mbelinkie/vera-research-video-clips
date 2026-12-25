import { useEffect, useRef, useState, type PointerEvent } from "react";
import {
  reviewBox,
  reviewNativePoint,
  type ReviewBox,
  type ReviewDecisions,
  type ReviewDraft,
} from "./page-review-decisions.ts";
import { validReviewBox, type OwnPageReview } from "./page-workspace-data.ts";

export function useBoxDrawing(
  capture: { width: number; height: number },
  enabled: boolean,
  scope: string,
  onDraw: (box: ReviewBox | undefined) => void,
) {
  const drag = useRef<
    | { pointer: number; scope: string; start: { x: number; y: number } }
    | undefined
  >(undefined);
  const [preview, setPreview] = useState<ReviewBox>();
  useEffect(() => {
    drag.current = undefined;
    setPreview(undefined);
    const cancelDrag = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !drag.current) return;
      drag.current = undefined;
      setPreview(undefined);
    };
    document.addEventListener("keydown", cancelDrag, true);
    return () => document.removeEventListener("keydown", cancelDrag, true);
  }, [scope, enabled]);

  function point(event: PointerEvent<HTMLDivElement>) {
    return reviewNativePoint(
      { x: event.clientX, y: event.clientY },
      event.currentTarget.getBoundingClientRect(),
      capture,
    );
  }
  function finish(event: PointerEvent<HTMLDivElement>, cancelled = false) {
    const started = drag.current;
    if (!started || started.pointer !== event.pointerId) return;
    drag.current = undefined;
    setPreview(undefined);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    if (cancelled || !enabled || scope !== started.scope) return;
    const end = point(event);
    onDraw(end && reviewBox(started.start, end, capture));
  }
  return {
    preview,
    handlers: {
      onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
        if (!enabled || !event.isPrimary || event.button !== 0) return;
        const start = point(event);
        if (!start) return;
        event.preventDefault();
        event.currentTarget
          .closest<HTMLElement>('[data-f="page"]')
          ?.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          pointer: event.pointerId,
          scope,
          start,
        };
        setPreview(undefined);
      },
      onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
        const started = drag.current;
        if (!enabled || !started || started.pointer !== event.pointerId) return;
        const end = point(event);
        setPreview(end && reviewBox(started.start, end, capture));
      },
      onPointerUp: (event: PointerEvent<HTMLDivElement>) => finish(event),
      onPointerCancel: (event: PointerEvent<HTMLDivElement>) =>
        finish(event, true),
      onLostPointerCapture: (event: PointerEvent<HTMLDivElement>) =>
        finish(event, true),
    },
  };
}

export function ReviewRaster({
  own,
  url,
  decisions,
  draft,
  enabled,
  onDraw,
}: {
  own: OwnPageReview;
  url: string;
  decisions: ReviewDecisions;
  draft?: ReviewDraft | undefined;
  enabled: boolean;
  onDraw(regionId: string, box: ReviewBox | undefined): void;
}) {
  const capture = own.review.capture;
  const drawing = enabled && !!draft;
  const { preview, handlers } = useBoxDrawing(
    capture,
    drawing,
    url + ":" + (draft?.regionId ?? ""),
    (box) => {
      if (draft) onDraw(draft.regionId, box);
    },
  );
  const draftBox = preview ?? draft?.box;
  return (
    <div
      data-review-raster
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        cursor: drawing ? "crosshair" : "default",
        touchAction: drawing ? "none" : "auto",
      }}
      {...handlers}
    >
      <img
        src={url}
        alt="Replacement page picture"
        draggable={false}
        style={{
          width: "100%",
          height: "100%",
          display: "block",
          userSelect: "none",
        }}
      />
      <svg
        aria-hidden="true"
        viewBox={`0 0 ${capture.width} ${capture.height}`}
        preserveAspectRatio="none"
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          pointerEvents: "none",
        }}
      >
        {[...decisions.values()].flatMap((decision) =>
          decision.decision === "redraw" &&
          decision.regionId !== draft?.regionId
            ? [
                <rect
                  key={decision.regionId}
                  data-review-confirmed={decision.regionId}
                  {...decision.box}
                  fill="none"
                  stroke="#4a6fa5"
                  strokeWidth={2}
                  vectorEffect="non-scaling-stroke"
                />,
              ]
            : [],
        )}
        {draftBox && (
          <rect
            data-review-draft
            {...draftBox}
            fill="rgba(196,155,80,0.13)"
            stroke="#c49b50"
            strokeWidth={2}
            strokeDasharray="5 3"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
    </div>
  );
}

const axes = ["x", "y", "width", "height"] as const;
type Fields = Record<(typeof axes)[number], string>;
function fields(box?: ReviewBox): Fields {
  return {
    x: box ? String(box.x) : "",
    y: box ? String(box.y) : "",
    width: box ? String(box.width) : "",
    height: box ? String(box.height) : "",
  };
}

export function ReviewBoxFields({
  draft,
  capture,
  enabled,
  onDraw,
}: {
  draft: ReviewDraft;
  capture: OwnPageReview["review"]["capture"];
  enabled: boolean;
  onDraw(regionId: string, box: ReviewBox | undefined): void;
}) {
  return (
    <BoxFields
      box={draft.box}
      capture={capture}
      enabled={enabled}
      label="Replacement box in native pixels"
      onDraw={(box) => onDraw(draft.regionId, box)}
    />
  );
}

export function BoxFields({
  box,
  capture,
  enabled,
  label,
  onDraw,
}: {
  box: ReviewBox | undefined;
  capture: { width: number; height: number };
  enabled: boolean;
  label: string;
  onDraw(box: ReviewBox | undefined): void;
}) {
  const [values, setValues] = useState(() => fields(box));
  // A pointer draw replaces the numeric draft; partially typed invalid values
  // remain editable rather than being replaced with the previous geometry.
  useEffect(() => {
    if (box) setValues(fields(box));
  }, [box]);
  return (
    <span
      className="research-review-box-fields"
      role="group"
      aria-label={label}
    >
      {axes.map((axis) => (
        <label key={axis}>
          {axis === "x"
            ? "X"
            : axis === "y"
              ? "Y"
              : axis === "width"
                ? "Width"
                : "Height"}
          <input
            type="number"
            step={1}
            min={axis === "x" || axis === "y" ? 0 : 1}
            max={
              axis === "x" || axis === "width" ? capture.width : capture.height
            }
            value={values[axis]}
            disabled={!enabled}
            onChange={(event) => {
              const next = { ...values, [axis]: event.target.value };
              setValues(next);
              const box = {
                x: Number(next.x),
                y: Number(next.y),
                width: Number(next.width),
                height: Number(next.height),
              };
              onDraw(
                axes.every((a) => next[a].trim() !== "") &&
                  validReviewBox(box, capture)
                  ? box
                  : undefined,
              );
            }}
          />
        </label>
      ))}
    </span>
  );
}
