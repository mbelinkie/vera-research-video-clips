import {
  keywordWordIndex,
  staleKeywordNotice,
  type RetainedKeywordTarget,
} from "./source-route.ts";
import { useEffect, useRef, useState } from "react";
import {
  AnnotationMode,
  TextLayer,
  type PDFDocumentProxy,
  type RenderTask,
} from "pdfjs-dist";
import {
  pdfViewerScale,
  pdfViewerRasterSize,
} from "@research-video/contracts/pdf-picture-sizing";
import { PdfHighlights, type Highlight } from "./pdf-highlights.tsx";
import { readPdfSelection, type PdfSelectionOutcome } from "./pdf-selection.ts";

export function PdfPage({
  pdf,
  page,
  zoom,
  onSelection,
  highlight,
  keywordTarget,
}: {
  pdf: PDFDocumentProxy;
  page: number;
  zoom: number;
  highlight: Highlight | undefined;
  keywordTarget?:
    Extract<RetainedKeywordTarget, { kind: "pdf_keyword" }> | undefined;
  onSelection?: (selection: PdfSelectionOutcome) => void;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const [keywordNotice, setKeywordNotice] = useState("");
  const revealedKeyword = useRef<string | undefined>(undefined);
  const [availableWidth, setAvailableWidth] = useState(0);
  const wrapper = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useRef<HTMLDivElement>(null);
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

  useEffect(() => {
    if (!availableWidth) return;
    setStatus("loading");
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
      const viewport = selected.getViewport({
        scale: pdfViewerScale(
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
      await Promise.all([render.promise, textLayer.render()]);
      if (cancelled) return;
      setStatus(layer.textContent?.trim() ? "ready" : "image");
      if (keywordTarget && revealedKeyword.current !== keywordTarget.intentId) {
        // Match the same PDF.js extraction used by the cached count. Text
        // divs use a separate rendering normalization; refuse mismatched runs.
        const content = await selected.getTextContent();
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
        const divs = textLayer.textDivs.filter((div) => div.textContent);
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
      }
    }
    void draw().catch(() => {
      if (!cancelled) setStatus("error");
    });
    return () => {
      cancelled = true;
      render?.cancel();
      textLayer?.cancel();
      layer.replaceChildren();
    };
  }, [page, pdf, zoom, availableWidth, keywordTarget]);

  useEffect(() => {
    const pageElement = wrapper.current;
    const layer = text.current;
    if (!onSelection || status !== "ready" || !pageElement || !layer) return;
    const ownerDocument = layer.ownerDocument;
    const selected = () => {
      if (wrapper.current !== pageElement || text.current !== layer) return;
      onSelection(readPdfSelection(page, pageElement, layer));
    };
    ownerDocument.addEventListener("selectionchange", selected);
    return () => ownerDocument.removeEventListener("selectionchange", selected);
  }, [status, onSelection, page]);

  return (
    <>
      {keywordNotice && <p role="status">{keywordNotice}</p>}
      {status === "loading" && <p role="status">Rendering page…</p>}
      {status === "image" && <p>This page has no selectable text.</p>}
      {status === "error" && (
        <p role="alert">This PDF page could not be displayed.</p>
      )}
      <div className="pdf-page-scroll" ref={scroll} hidden={status === "error"}>
        <div
          className="pdf-page"
          ref={wrapper}
          style={{ visibility: status === "loading" ? "hidden" : undefined }}
          role="group"
          aria-label={`PDF page ${page}`}
          onPointerDown={() => onSelection?.({ kind: "empty" })}
        >
          <canvas ref={canvas} aria-hidden="true" />
          <div className="pdf-text-layer" ref={text} />
          <PdfHighlights highlight={highlight} />
        </div>
      </div>
    </>
  );
}
