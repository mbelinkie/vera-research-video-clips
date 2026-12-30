import { useEffect, useRef, useState, type RefObject } from "react";
import {
  pdfTextAtPoint,
  readPdfSelectionEnds,
  type PdfSelectionEnd,
} from "./pdf-selection.ts";

/** Handles on both ends of the selected words (#1005). Dragging one moves the
 * native selection, so everything that reads the selection follows. The
 * keyboard has Shift and the arrow keys. */
export function PdfSelectionHandles({
  reader,
}: {
  reader: RefObject<HTMLElement | null>;
}) {
  const [ends, setEnds] = useState<ReturnType<typeof readPdfSelectionEnds>>();
  const [hidden, setHidden] = useState(false);
  const stop = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    const pane = reader.current;
    if (!pane) return;
    const { ownerDocument } = pane;
    let held = false;
    // Kept as places in the scrolled pages, so scrolling needs no new read.
    const measure = () => {
      if (held) return;
      const box = pane.getBoundingClientRect();
      const place = ({ x, top, bottom }: PdfSelectionEnd) => ({
        x: x - box.left - pane.clientLeft + pane.scrollLeft,
        top: top - box.top - pane.clientTop + pane.scrollTop,
        bottom: bottom - box.top - pane.clientTop + pane.scrollTop,
      });
      const found = readPdfSelectionEnds(pane);
      setEnds(found && { start: place(found.start), end: place(found.end) });
    };
    // The approved design shows them once the pointer is released.
    const down = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !pane.contains(event.target))
        return;
      held = true;
      setHidden(true);
    };
    const up = () => {
      if (!held) return;
      held = false;
      setHidden(false);
      measure();
    };
    const resized = new ResizeObserver(measure);
    resized.observe(pane);
    measure();
    ownerDocument.addEventListener("selectionchange", measure);
    ownerDocument.addEventListener("pointerdown", down, true);
    ownerDocument.addEventListener("pointerup", up);
    ownerDocument.addEventListener("pointercancel", up);
    return () => {
      resized.disconnect();
      ownerDocument.removeEventListener("selectionchange", measure);
      ownerDocument.removeEventListener("pointerdown", down, true);
      ownerDocument.removeEventListener("pointerup", up);
      ownerDocument.removeEventListener("pointercancel", up);
    };
  }, [reader]);
  useEffect(() => () => stop.current?.(), []);

  function drag(moving: "start" | "end", pointer: PointerEvent) {
    const pane = reader.current;
    const selection = pane?.ownerDocument.getSelection();
    if (!pane || !selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    const [node, offset] =
      moving === "start"
        ? [range.endContainer, range.endOffset]
        : [range.startContainer, range.startOffset];
    const { ownerDocument } = pane;
    const view = ownerDocument.defaultView!;
    let point = pointer;
    let frame: number | undefined;
    let lastTime: number | undefined;
    const extend = (x: number, y: number) => {
      const place = pdfTextAtPoint(pane, x, y);
      // The other end stays put, also when this one passes it.
      if (place && !(place.node === node && place.offset === offset))
        selection.setBaseAndExtent(node, offset, place.node, place.offset);
    };
    const edge = () => {
      const bounds = pane.getBoundingClientRect();
      const left = bounds.left + pane.clientLeft;
      const paneTop = bounds.top + pane.clientTop;
      const top = Math.max(0, paneTop);
      const bottom = Math.min(view.innerHeight, paneTop + pane.clientHeight);
      let direction = 0;
      if (point.clientX >= left && point.clientX < left + pane.clientWidth) {
        if (point.clientY < top + 16) direction = -1;
        else if (point.clientY >= bottom - 16) direction = 1;
      }
      return { top, bottom, direction };
    };
    const scroll = (time: number) => {
      frame = undefined;
      const { top, bottom, direction } = edge();
      if (!direction) return;
      const previous = pane.scrollTop;
      pane.scrollTop +=
        direction * Math.max(1, Math.min(32, time - (lastTime ?? time - 16)));
      lastTime = time;
      extend(point.clientX, Math.max(top, Math.min(bottom - 1, point.clientY)));
      if (pane.scrollTop !== previous)
        frame = view.requestAnimationFrame(scroll);
    };
    const cancelFrame = () => {
      if (frame !== undefined) view.cancelAnimationFrame(frame);
      frame = undefined;
      lastTime = undefined;
    };
    const move = (event: PointerEvent) => {
      if (event.pointerId !== pointer.pointerId) return;
      point = event;
      extend(event.clientX, event.clientY);
      if (edge().direction) {
        if (frame === undefined) frame = view.requestAnimationFrame(scroll);
      } else {
        cancelFrame();
      }
    };
    const release = (event: PointerEvent) => {
      if (event.pointerId === pointer.pointerId) end();
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") end();
    };
    const end = () => {
      cancelFrame();
      ownerDocument.removeEventListener("pointermove", move);
      ownerDocument.removeEventListener("pointerup", release);
      ownerDocument.removeEventListener("pointercancel", release);
      ownerDocument.removeEventListener("keydown", keydown, true);
      stop.current = undefined;
    };
    stop.current?.();
    stop.current = end;
    ownerDocument.addEventListener("pointermove", move);
    ownerDocument.addEventListener("pointerup", release);
    ownerDocument.addEventListener("pointercancel", release);
    ownerDocument.addEventListener("keydown", keydown, true);
    pane.focus({ preventScroll: true });
    if (edge().direction) frame = view.requestAnimationFrame(scroll);
  }

  if (!ends) return null;
  return (["start", "end"] as const).map((side) => (
    <span
      key={side}
      aria-hidden="true"
      className={`pdf-selection-handle ${side}`}
      style={{
        left: ends[side].x,
        top: ends[side].top,
        height: ends[side].bottom - ends[side].top,
        visibility: hidden ? "hidden" : undefined,
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        drag(side, event.nativeEvent);
      }}
      // A native press here would start a new selection.
      onMouseDown={(event) => event.preventDefault()}
    />
  ));
}
