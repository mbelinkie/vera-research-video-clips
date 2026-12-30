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

  function drag(moving: "start" | "end") {
    const pane = reader.current;
    const selection = pane?.ownerDocument.getSelection();
    if (!pane || !selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    const [node, offset] =
      moving === "start"
        ? [range.endContainer, range.endOffset]
        : [range.startContainer, range.startOffset];
    const { ownerDocument } = pane;
    const move = (event: PointerEvent) => {
      const box = pane.getBoundingClientRect();
      if (event.clientY < box.top + 16) pane.scrollTop -= 24;
      else if (event.clientY > box.bottom - 16) pane.scrollTop += 24;
      const place = pdfTextAtPoint(pane, event.clientX, event.clientY);
      // The other end stays put, also when this one passes it.
      if (place && !(place.node === node && place.offset === offset))
        selection.setBaseAndExtent(node, offset, place.node, place.offset);
    };
    const end = () => {
      ownerDocument.removeEventListener("pointermove", move);
      ownerDocument.removeEventListener("pointerup", end);
      ownerDocument.removeEventListener("pointercancel", end);
      stop.current = undefined;
    };
    stop.current?.();
    stop.current = end;
    ownerDocument.addEventListener("pointermove", move);
    ownerDocument.addEventListener("pointerup", end);
    ownerDocument.addEventListener("pointercancel", end);
    pane.focus({ preventScroll: true });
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
        drag(side);
      }}
      // A native press here would start a new selection.
      onMouseDown={(event) => event.preventDefault()}
    />
  ));
}
