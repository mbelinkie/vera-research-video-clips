import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AnnotationMode,
  TextLayer,
  type PDFDocumentProxy,
  type RenderTask,
} from "pdfjs-dist";
import { pdfViewerRasterSize } from "@research-video/contracts/pdf-picture-sizing";
import {
  pdfFitZoom,
  pdfReaderScale,
  type PdfZoom,
} from "./pdf-reader-controls.tsx";
import {
  firstPdfTextInView,
  pdfInkBlends,
  pdfInkClip,
  pdfInkRuns,
  pdfInkSlices,
  pdfMatchGeometry,
  pdfMatchScroll,
  pdfTextInView,
  type PageRect,
  type PdfInkBlend,
} from "./pdf-reader-geometry.ts";
import {
  matchItemRanges,
  type IndexedPdfPage,
  type PdfMatch,
} from "./pdf-search-index.ts";
import { PdfHighlights, type Highlight } from "./pdf-highlights.tsx";
import { readPdfSelection, type PdfSelectionOutcome } from "./pdf-selection.ts";

export function PdfPage({
  pdf,
  page,
  zoom,
  onSelection,
  highlight,
  indexedPage,
  keywordMatches,
  findMatches,
  activeFind,
  jump,
  onLocated,
  onNavigate,
  onFitZoom,
  navigationBlocked,
}: {
  pdf: PDFDocumentProxy;
  page: number;
  zoom: PdfZoom;
  indexedPage: IndexedPdfPage | undefined;
  keywordMatches: readonly PdfMatch[];
  findMatches: readonly PdfMatch[];
  activeFind: PdfMatch | undefined;
  jump:
    { token: number; match: PdfMatch; mode: "find" | "keyword" } | undefined;
  onLocated(token: number, located: boolean): void;
  onNavigate(step: number): void;
  onFitZoom(page: number, pdf: PDFDocumentProxy, zoom: number): void;
  navigationBlocked: boolean;
  highlight: Highlight | undefined;
  onSelection?: (selection: PdfSelectionOutcome) => void;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const [availableWidth, setAvailableWidth] = useState(0);
  const wrapper = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const flash = useRef<HTMLDivElement>(null);
  const findMarks = useRef<HTMLDivElement>(null);
  const lastJump = useRef<number | undefined>(undefined);
  // Where the last search hit begins. Not a DOM caret, which would take the
  // typing caret out of the Find box.
  const hit = useRef<{ node: Node; offset: number } | undefined>(undefined);
  const [rendered, setRendered] = useState<{
    pdf: PDFDocumentProxy;
    page: number;
    zoom: PdfZoom;
    width: number;
    layer: TextLayer;
  }>();
  const [failed, setFailed] = useState<{
    pdf: PDFDocumentProxy;
    page: number;
    zoom: PdfZoom;
    width: number;
  }>();
  const [status, setStatus] = useState<"loading" | "ready" | "image" | "error">(
    "loading",
  );

  useEffect(() => {
    const element = scroll.current!;
    const measure = () => {
      if (element.clientWidth > 0) setAvailableWidth(element.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    scroll.current?.scrollTo({ top: 0, left: 0 });
  }, [pdf, page]);

  useEffect(() => {
    if (!availableWidth) return;
    setStatus("loading");
    setRendered(undefined);
    setFailed(undefined);
    const pageElement = wrapper.current!;
    const canvasElement = canvas.current!;
    const layer = text.current!;
    let cancelled = false;
    let render: RenderTask | undefined;
    let textLayer: TextLayer | undefined;
    async function draw() {
      const selected = await pdf.getPage(page);
      if (cancelled) return;
      const natural = selected.getViewport({ scale: 1 });
      onFitZoom(
        page,
        pdf,
        pdfFitZoom(natural.width, natural.height, availableWidth),
      );
      const viewport = selected.getViewport({
        scale: pdfReaderScale(
          natural.width,
          natural.height,
          zoom,
          availableWidth,
        ),
      });
      if (!(viewport.width >= 1 && viewport.height >= 1))
        throw new Error("Unsupported page size.");
      pageElement.style.width = `${viewport.width}px`;
      pageElement.style.height = `${viewport.height}px`;
      pageElement.style.setProperty(
        "--total-scale-factor",
        String(viewport.scale * viewport.userUnit),
      );
      const density = Math.min(window.devicePixelRatio || 1, 2);
      const raster = pdfViewerRasterSize(
        viewport.width,
        viewport.height,
        density,
      );
      canvasElement.width = raster.width;
      canvasElement.height = raster.height;
      render = selected.render({
        canvas: canvasElement,
        viewport,
        transform: [
          canvasElement.width / viewport.width,
          0,
          0,
          canvasElement.height / viewport.height,
          0,
          0,
        ],
        annotationMode: AnnotationMode.DISABLE,
      });
      textLayer = new TextLayer({
        textContentSource: selected.streamTextContent({
          disableNormalization: true,
        }),
        container: layer,
        viewport,
      });
      // PDF.js's text layer multiplies the font size by this factor and
      // applies the inverse transform. Keep the rendered scale unchanged,
      // but reduce browser font-metric rounding as Fit and numeric zoom vary.
      layer.style.setProperty(
        "--min-font-size",
        String(
          Math.max(4, Number(layer.style.getPropertyValue("--min-font-size"))),
        ),
      );
      await Promise.all([render.promise, textLayer.render()]);
      if (!cancelled) {
        setRendered({
          pdf,
          page,
          zoom,
          width: availableWidth,
          layer: textLayer,
        });
        setStatus(layer.textContent?.trim() ? "ready" : "image");
      }
    }
    void draw().catch(() => {
      if (!cancelled) {
        setFailed({ pdf, page, zoom, width: availableWidth });
        setStatus("error");
      }
    });
    return () => {
      cancelled = true;
      render?.cancel();
      textLayer?.cancel();
      layer.replaceChildren();
    };
  }, [page, pdf, zoom, availableWidth, onFitZoom]);

  const current =
    rendered?.pdf === pdf &&
    rendered.page === page &&
    rendered.zoom === zoom &&
    rendered.width === availableWidth
      ? rendered
      : undefined;

  const currentError =
    failed?.pdf === pdf &&
    failed.page === page &&
    failed.zoom === zoom &&
    failed.width === availableWidth;
  useLayoutEffect(() => {
    const ink = overlay.current;
    const original = text.current;
    const pageElement = wrapper.current;
    if (!ink || !original || !pageElement) return;
    ink.replaceChildren();
    if (!current || !indexedPage || !keywordMatches.length) return;
    const geometry = pdfMatchGeometry(
      indexedPage,
      current.layer.textContentItemsStr,
      current.layer.textDivs,
      original,
      pageElement,
    );
    if (!geometry) return;
    const rects = keywordMatches.flatMap((match) => geometry(match) ?? []);
    if (!rects.length) return;
    const source = canvas.current;
    if (!source || !source.width || !source.height) return;
    const ownerDocument = original.ownerDocument;
    const scale = source.width / pageElement.getBoundingClientRect().width;
    // Sample every keyword in one small read of the page: a strip each, eight
    // rows high and four columns to a slice, with its line laid left to right.
    const [stripHeight, perSlice, sheetWidth] = [8, 4, 1024];
    let [x, y] = [0, 0];
    const strips = rects.map((rect) => {
      const { vertical, count } = pdfInkSlices(rect);
      const width = count === 1 ? stripHeight : count * perSlice;
      if (x + width > sheetWidth) [x, y] = [0, y + stripHeight];
      const strip = { rect, vertical, count, width, x, y };
      x += width;
      return strip;
    });
    const samples = ownerDocument.createElement("canvas");
    samples.width = sheetWidth;
    samples.height = y + stripHeight;
    const sampler = samples.getContext("2d", { willReadFrequently: true });
    if (!sampler) return;
    sampler.imageSmoothingEnabled = false;
    const groups = new Map<PdfInkBlend, PageRect[]>();
    for (const { rect, vertical, width, x, y } of strips) {
      if (vertical) sampler.setTransform(0, 1, 1, 0, x, y);
      else sampler.setTransform(1, 0, 0, 1, x, y);
      sampler.drawImage(
        source,
        rect.left * scale,
        rect.top * scale,
        rect.width * scale,
        rect.height * scale,
        0,
        0,
        vertical ? stripHeight : width,
        vertical ? width : stripHeight,
      );
    }
    for (const { rect, vertical, count, width, x, y } of strips) {
      const { data } = sampler.getImageData(x, y, width, stripHeight);
      const blends = pdfInkBlends(data, width, count);
      for (const run of pdfInkRuns(rect, vertical, blends)) {
        const group = groups.get(run.blend);
        if (group) group.push(run.rect);
        else groups.set(run.blend, [run.rect]);
      }
    }
    // Reinforce the original raster's ink horizontally, not the approximate
    // PDF.js text-layer glyphs. Most pages need only the one layer.
    for (const [blend, group] of groups) {
      const copy = ownerDocument.createElement("canvas");
      copy.width = source.width;
      copy.height = source.height;
      copy.getContext("2d")?.drawImage(source, 0.5 * scale, 0);
      copy.style.mixBlendMode = blend;
      copy.style.clipPath = `path("${pdfInkClip(group)}")`;
      ink.append(copy);
    }
    return () => ink.replaceChildren();
  }, [current, indexedPage, keywordMatches]);

  useLayoutEffect(() => {
    const marks = findMarks.current;
    const original = text.current;
    const pageElement = wrapper.current;
    if (!marks || !original || !pageElement) return;
    marks.replaceChildren();
    if (!current || !indexedPage || !findMatches.length) return;
    const geometry = pdfMatchGeometry(
      indexedPage,
      current.layer.textContentItemsStr,
      current.layer.textDivs,
      original,
      pageElement,
    );
    if (!geometry) return;
    for (const match of findMatches) {
      for (const rect of geometry(match) ?? []) {
        const mark = original.ownerDocument.createElement("div");
        mark.className =
          match === activeFind ? "pdf-find-active" : "pdf-find-match";
        Object.assign(mark.style, {
          left: `${rect.left}px`,
          top: `${rect.top}px`,
          width: `${rect.width}px`,
          height: `${rect.height}px`,
        });
        marks.append(mark);
      }
    }
    return () => marks.replaceChildren();
  }, [current, indexedPage, findMatches, activeFind]);

  useLayoutEffect(() => {
    const marks = flash.current;
    const pane = scroll.current;
    const original = text.current;
    const pageElement = wrapper.current;
    if (!marks || !pane || !original || !pageElement) return;
    if (jump && lastJump.current === jump.token) {
      if (!current) marks.replaceChildren();
      return;
    }
    marks.replaceChildren();
    if (!jump || jump.match.page !== page) return;
    if (!current) {
      if (currentError) {
        lastJump.current = jump.token;
        onLocated(jump.token, false);
      }
      return;
    }
    if (!indexedPage) return;
    const geometry = pdfMatchGeometry(
      indexedPage,
      current.layer.textContentItemsStr,
      current.layer.textDivs,
      original,
      pageElement,
    );
    const rects = geometry?.(jump.match);
    lastJump.current = jump.token;
    hit.current = undefined;
    if (!rects?.length) {
      onLocated(jump.token, false);
      return;
    }
    const [start] = matchItemRanges(indexedPage, jump.match);
    const node = start && current.layer.textDivs[start.item]?.firstChild;
    if (node) hit.current = { node, offset: start.start };
    for (const rect of jump.mode === "keyword" ? rects : []) {
      const mark = original.ownerDocument.createElement("div");
      mark.className = "pdf-search-flash";
      Object.assign(mark.style, {
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      });
      marks.append(mark);
    }
    const bounds = pageElement.getBoundingClientRect();
    const viewport = pane.getBoundingClientRect();
    pane.scrollTo({
      ...pdfMatchScroll(
        rects[0]!,
        {
          left: bounds.left - viewport.left - pane.clientLeft,
          top: bounds.top - viewport.top - pane.clientTop,
        },
        {
          left: pane.scrollLeft,
          top: pane.scrollTop,
          width: pane.clientWidth,
          height: pane.clientHeight,
        },
      ),
      behavior: "instant",
    });
    const actual = pageElement.getBoundingClientRect();
    const target = rects[0]!;
    const left = actual.left + target.left - viewport.left - pane.clientLeft;
    const top = actual.top + target.top - viewport.top - pane.clientTop;
    onLocated(
      jump.token,
      left < pane.clientWidth &&
        left + target.width > 0 &&
        top < pane.clientHeight &&
        top + target.height > 0,
    );
  }, [current, currentError, indexedPage, jump, onLocated, page]);

  useEffect(() => {
    const pageElement = wrapper.current;
    const layer = text.current;
    if (
      !onSelection ||
      status !== "ready" ||
      !current ||
      !pageElement ||
      !layer
    )
      return;
    const ownerDocument = layer.ownerDocument;
    const selected = () => {
      if (wrapper.current !== pageElement || text.current !== layer) return;
      onSelection(readPdfSelection(page, pageElement, layer));
    };
    ownerDocument.addEventListener("selectionchange", selected);
    return () => ownerDocument.removeEventListener("selectionchange", selected);
  }, [status, current, onSelection, page]);

  return (
    <>
      {!current && !currentError && <p role="status">Rendering page…</p>}
      {current && status === "image" && (
        <p>This page has no selectable text.</p>
      )}
      {currentError && (
        <p role="alert">This PDF page could not be displayed.</p>
      )}
      <div
        className="pdf-page-scroll pdf-reader-scroll"
        ref={scroll}
        hidden={currentError}
        tabIndex={0}
        aria-label="PDF page reader"
        aria-description={
          navigationBlocked
            ? "Finish logging the current quote first."
            : undefined
        }
        onKeyDown={(event) => {
          if (event.key === "PageUp" || event.key === "PageDown") {
            event.preventDefault();
            if (!navigationBlocked) onNavigate(event.key === "PageUp" ? -1 : 1);
          } else if (
            event.key.startsWith("Arrow") &&
            event.shiftKey &&
            !navigationBlocked &&
            current &&
            status === "ready" &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.nativeEvent.isComposing
          ) {
            const layer = text.current;
            const selection = layer?.ownerDocument.getSelection();
            if (!layer || !selection || typeof selection.modify !== "function")
              return;
            event.preventDefault();
            // Drawing a page or zoom anew can leave a bare caret on the layer
            // itself. Only a caret in the text is a place to continue from.
            if (
              !layer.contains(selection.anchorNode) ||
              !layer.contains(selection.focusNode) ||
              (selection.isCollapsed && selection.anchorNode?.nodeType !== 3)
            ) {
              const pane = event.currentTarget;
              const box = pane.getBoundingClientRect();
              const left = box.left + pane.clientLeft;
              const top = box.top + pane.clientTop;
              const view = {
                left,
                top,
                right: left + pane.clientWidth,
                bottom: top + pane.clientHeight,
              };
              // A search hit still in view is where the reader is looking.
              const first =
                hit.current &&
                layer.contains(hit.current.node) &&
                pdfTextInView(hit.current, view)
                  ? hit.current
                  : firstPdfTextInView(layer, view);
              if (!first) return;
              selection.collapse(first.node, first.offset);
            }
            const anchor = selection.anchorNode!;
            const focus = selection.focusNode!;
            const anchorOffset = selection.anchorOffset;
            const focusOffset = selection.focusOffset;
            const horizontal =
              event.key === "ArrowLeft" || event.key === "ArrowRight";
            selection.modify(
              "extend",
              event.key === "ArrowLeft" || event.key === "ArrowUp"
                ? "backward"
                : "forward",
              horizontal ? "word" : "line",
            );
            // The current page is the capture boundary; a native movement may
            // not silently extend into toolbar or rail text.
            if (
              !layer.contains(selection.anchorNode) ||
              !layer.contains(selection.focusNode)
            )
              selection.setBaseAndExtent(
                anchor,
                anchorOffset,
                focus,
                focusOffset,
              );
            // Reveal the moving end, not the whole selection (which can be
            // taller than the viewport). Keep scrolling local to this reader.
            const scroller = scroll.current;
            if (scroller && selection.focusNode) {
              const caret = layer.ownerDocument.createRange();
              caret.setStart(selection.focusNode, selection.focusOffset);
              caret.collapse(true);
              const rect = caret.getBoundingClientRect();
              const viewport = scroller.getBoundingClientRect();
              const top = viewport.top + scroller.clientTop;
              const left = viewport.left + scroller.clientLeft;
              const bottom = top + scroller.clientHeight;
              const right = left + scroller.clientWidth;
              const margin = 24;
              if (rect.height > 0) {
                if (rect.top - margin < top)
                  scroller.scrollTop += rect.top - margin - top;
                else if (rect.bottom + margin > bottom)
                  scroller.scrollTop += rect.bottom + margin - bottom;
                if (rect.left - margin < left)
                  scroller.scrollLeft += rect.left - margin - left;
                else if (rect.right + margin > right)
                  scroller.scrollLeft += rect.right + margin - right;
              }
            }
            if (wrapper.current)
              onSelection?.(readPdfSelection(page, wrapper.current, layer));
          }
        }}
      >
        <div
          className={`pdf-page${highlight ? " pdf-page-selection" : ""}`}
          ref={wrapper}
          style={{ visibility: !current ? "hidden" : undefined }}
          role="group"
          aria-label={`PDF page ${page}`}
          onPointerDown={() => onSelection?.({ kind: "empty" })}
        >
          <canvas ref={canvas} aria-hidden="true" />
          <div className="pdf-text-layer" ref={text} />
          <div className="pdf-search-ink" ref={overlay} aria-hidden="true" />
          <div
            className="pdf-search-marks"
            ref={findMarks}
            aria-hidden="true"
          />
          <div className="pdf-search-marks" ref={flash} aria-hidden="true" />
          <PdfHighlights highlight={highlight} />
        </div>
      </div>
    </>
  );
}
