import {
  keywordWordIndex,
  staleKeywordNotice,
  type RetainedKeywordTarget,
} from "./source-route.ts";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AnnotationMode,
  OPS,
  TextLayer,
  type PageViewport,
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
  pdfBoldInk,
  pdfInkClip,
  pdfMatchGeometry,
  pdfMatchScroll,
  pdfTextInView,
  type PageRect,
} from "./pdf-reader-geometry.ts";
import {
  matchItemRanges,
  type IndexedPdfPage,
  type PdfMatch,
} from "./pdf-search-index.ts";
import {
  drawRecognizedPdfLayer,
  type RecognizedPdfPage,
} from "./pdf-ocr-model.ts";
import { PdfHighlights, type Highlight } from "./pdf-highlights.tsx";
import { readPdfSelection, type PdfSelectionOutcome } from "./pdf-selection.ts";

export function PdfPage({
  pdf,
  page,
  zoom,
  onSelection,
  highlight,
  keywordTarget,
  indexedPage,
  keywordMatches,
  findMatches,
  activeFind,
  jump,
  onLocated,
  onNavigate,
  onFitZoom,
  navigationBlocked,
  embedded = false,
  caption,
  saved,
  boxTool,
  scanActions,
  recognized,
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
  embedded?: boolean;
  /** Which page this is, above it. The page's own label says it aloud. */
  caption?: string;
  /** Quotes already logged on this page. */
  saved?: readonly Highlight[] | undefined;
  boxTool?: ReactNode;
  scanActions?: ReactNode;
  recognized?: RecognizedPdfPage | undefined;
  highlight: Highlight | undefined;
  keywordTarget?:
    Extract<RetainedKeywordTarget, { kind: "pdf_keyword" }> | undefined;
  onSelection?: (selection: PdfSelectionOutcome) => void;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const [keywordNotice, setKeywordNotice] = useState("");
  const revealedKeyword = useRef<string | undefined>(undefined);
  const reader = () =>
    embedded
      ? scroll.current?.closest<HTMLDivElement>(".pdf-reader-window")
      : scroll.current;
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
    layer: Pick<TextLayer, "textDivs" | "textContentItemsStr">;
    recognized: RecognizedPdfPage | undefined;
    viewport: PageViewport;
    transform: number[];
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
    const element = reader()!;
    const measure = () => {
      if (element.clientWidth > 0) setAvailableWidth(element.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [embedded]);

  useLayoutEffect(() => {
    if (!embedded) scroll.current?.scrollTo({ top: 0, left: 0 });
  }, [pdf, page, embedded]);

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
      const transform = [
        canvasElement.width / viewport.width,
        0,
        0,
        canvasElement.height / viewport.height,
        0,
        0,
      ];
      render = selected.render({
        canvas: canvasElement,
        viewport,
        transform,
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
        const hasNativeText = Boolean(layer.textContent?.trim());
        const recognizedLayer =
          !hasNativeText && recognized
            ? drawRecognizedPdfLayer(layer, recognized, viewport)
            : undefined;
        setRendered({
          pdf,
          page,
          zoom,
          width: availableWidth,
          layer: recognizedLayer ?? textLayer,
          recognized,
          viewport,
          transform,
        });
        setStatus(hasNativeText || recognizedLayer ? "ready" : "image");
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
      layer.style.removeProperty("width");
      layer.style.removeProperty("height");
      layer.removeAttribute("data-main-rotation");
    };
  }, [page, pdf, zoom, availableWidth, onFitZoom, recognized]);

  const current =
    rendered?.pdf === pdf &&
    rendered.page === page &&
    rendered.zoom === zoom &&
    rendered.width === availableWidth &&
    rendered.recognized === recognized
      ? rendered
      : undefined;

  useEffect(() => {
    if (
      !current ||
      !keywordTarget ||
      revealedKeyword.current === keywordTarget.intentId
    )
      return;
    let cancelled = false;
    void current.pdf
      .getPage(current.page)
      .then((selected) => selected.getTextContent())
      .then(
        (content) => {
          if (cancelled) return;
          revealedKeyword.current = keywordTarget.intentId;
          const items = content.items.flatMap((item) =>
            "str" in item ? [item] : [],
          );
          const parts = items.map(
            (item) => item.str + (item.hasEOL ? "\n" : " "),
          );
          const index = keywordWordIndex(
            parts,
            keywordTarget.firstTerm,
            keywordTarget.aliasPhrase,
          );
          const nonempty = items.flatMap((item, i) => (item.str ? [i] : []));
          const divs = current.layer.textDivs.filter((div) => div.textContent);
          const item = index === undefined ? undefined : items[index];
          const div =
            index === undefined ? undefined : divs[nonempty.indexOf(index)];
          if (
            item &&
            div &&
            divs.length === nonempty.length &&
            item.str.normalize("NFKC") === div.textContent?.normalize("NFKC")
          ) {
            div.scrollIntoView({ block: "center", inline: "nearest" });
            setKeywordNotice("Opened first keyword hit.");
          } else setKeywordNotice(staleKeywordNotice);
        },
        () => {
          if (!cancelled) setKeywordNotice(staleKeywordNotice);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [current, keywordTarget]);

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
    if (current.recognized) {
      for (const rect of rects) {
        const mark = original.ownerDocument.createElement("div");
        mark.className = "pdf-ocr-keyword";
        Object.assign(mark.style, {
          left: `${rect.left}px`,
          top: `${rect.top}px`,
          width: `${rect.width}px`,
          height: `${rect.height}px`,
        });
        ink.append(mark);
      }
      return () => ink.replaceChildren();
    }
    const source = canvas.current;
    if (!source || !source.width || !source.height) return;
    const ownerDocument = original.ownerDocument;
    const scale = source.width / pageElement.getBoundingClientRect().width;
    const sheet = () => {
      const canvas = ownerDocument.createElement("canvas");
      canvas.width = source.width;
      canvas.height = source.height;
      return canvas;
    };
    // The same page again without its text, to tell letters from what is
    // behind them. Only pages with a keyword need it.
    const paper = sheet();
    let cancelled = false;
    let render: RenderTask | undefined;
    async function embolden() {
      const selected = await current!.pdf.getPage(current!.page);
      if (cancelled) return;
      render = selected.render({
        canvas: paper,
        viewport: current!.viewport,
        transform: current!.transform,
        annotationMode: AnnotationMode.DISABLE,
        operationsFilter: (index, { fnArray }) =>
          fnArray[index] !== OPS.showText,
      });
      await render.promise;
      if (cancelled) return;
      const from = source!.getContext("2d")!;
      const behind = paper.getContext("2d")!;
      const layers = { darken: sheet(), lighten: sheet() };
      const used = new Set<keyof typeof layers>();
      const shift = 0.5 * scale;
      const margin = Math.floor(shift) + 1;
      for (const rect of rects) {
        const left = Math.floor(rect.left * scale);
        const top = Math.max(0, Math.floor(rect.top * scale));
        const area = [
          left - margin,
          top,
          Math.ceil((rect.left + rect.width) * scale) - left + margin,
          Math.min(
            source!.height,
            Math.ceil((rect.top + rect.height) * scale),
          ) - top,
        ] as const;
        if (area[2] <= margin || area[3] <= 0) continue;
        const ink = pdfBoldInk(
          from.getImageData(...area),
          behind.getImageData(...area),
          shift,
        );
        for (const kind of ["darken", "lighten"] as const) {
          const pixels = ink[kind];
          if (!pixels) continue;
          used.add(kind);
          layers[kind]
            .getContext("2d")!
            .putImageData(
              new ImageData(pixels, area[2], area[3]),
              area[0],
              area[1],
              margin,
              0,
              area[2] - margin,
              area[3],
            );
        }
      }
      for (const kind of used) {
        const layer = layers[kind];
        layer.style.mixBlendMode = kind === "darken" ? "multiply" : "screen";
        layer.style.clipPath = `path("${pdfInkClip(rects)}")`;
        ink!.append(layer);
      }
    }
    void embolden()
      // Bold is an aid. A page that cannot be drawn twice still reads.
      .catch(() => undefined)
      .finally(() => {
        paper.width = paper.height = 0;
      });
    return () => {
      cancelled = true;
      render?.cancel();
      ink.replaceChildren();
    };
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
    const pane = reader();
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
  }, [current, currentError, indexedPage, jump, onLocated, page, embedded]);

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
      {caption && (
        <span
          className="pdf-page-caption"
          data-caption={
            caption + (current && status === "image" ? " · image-only" : "")
          }
          aria-hidden="true"
        />
      )}
      {keywordNotice && <p role="status">{keywordNotice}</p>}
      {!current && !currentError && <p role="status">Rendering page…</p>}
      {current && status === "image" && (
        <div className="pdf-scan-note" role="note">
          <p>
            <b>Image-only page.</b> Text here can’t be selected or found.
          </p>
          {scanActions}
        </div>
      )}
      {current && status === "ready" && recognized && (
        <p className="pdf-scan-note">
          Recognized text is available while this PDF is open. Check it against
          the page before quoting.
        </p>
      )}
      {currentError && (
        <p role="alert">This PDF page could not be displayed.</p>
      )}
      <div
        className={
          embedded ? "pdf-reader-sheet" : "pdf-page-scroll pdf-reader-scroll"
        }
        ref={scroll}
        hidden={currentError}
        tabIndex={embedded ? -1 : 0}
        aria-label={embedded ? undefined : "PDF page reader"}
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
            const insideReaderText = (node: Node | null) =>
              !!node &&
              (embedded
                ? Array.from(
                    reader()?.querySelectorAll(
                      ".pdf-page[data-pdf-ready=true] .pdf-text-layer",
                    ) ?? [],
                  ).some((candidate) => candidate.contains(node))
                : layer.contains(node));
            if (
              !insideReaderText(selection.anchorNode) ||
              !insideReaderText(selection.focusNode) ||
              (selection.isCollapsed && selection.anchorNode?.nodeType !== 3)
            ) {
              const pane = reader() ?? event.currentTarget;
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
              !insideReaderText(selection.anchorNode) ||
              !insideReaderText(selection.focusNode)
            )
              selection.setBaseAndExtent(
                anchor,
                anchorOffset,
                focus,
                focusOffset,
              );
            // Reveal the moving end, not the whole selection (which can be
            // taller than the viewport). Keep scrolling local to this reader.
            const scroller = reader();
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
          data-pdf-page={page}
          data-pdf-ready={Boolean(current && status === "ready")}
          style={{ visibility: !current ? "hidden" : undefined }}
          role="group"
          aria-label={`PDF page ${page}`}
          onPointerDown={() => onSelection?.({ kind: "empty" })}
        >
          <canvas ref={canvas} aria-hidden="true" />
          {current &&
            saved?.map((quote, index) => (
              <PdfHighlights
                key={index}
                highlight={quote}
                className="pdf-saved-mark"
              />
            ))}
          <div className="pdf-text-layer" ref={text} />
          <div className="pdf-search-ink" ref={overlay} aria-hidden="true" />
          <div
            className="pdf-search-marks"
            ref={findMarks}
            aria-hidden="true"
          />
          <div className="pdf-search-marks" ref={flash} aria-hidden="true" />
          <PdfHighlights highlight={highlight} />
          {current && boxTool}
        </div>
      </div>
    </>
  );
}
