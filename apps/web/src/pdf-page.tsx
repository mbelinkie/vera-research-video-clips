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
import type { PdfQuoteRequest } from "@research-video/contracts";
import { readPdfSelection, type PdfSelectionOutcome } from "./pdf-selection.ts";

type Highlight = Pick<PdfQuoteRequest["content"]["highlight"], "rectangles">;

export function PdfHighlights({
  highlight,
}: {
  highlight: Highlight | undefined;
}) {
  return highlight?.rectangles.map(({ x, y, width, height }, index) => (
    <span
      key={index}
      className="pdf-highlight"
      aria-hidden="true"
      style={{
        left: `${x * 100}%`,
        top: `${y * 100}%`,
        width: `${width * 100}%`,
        height: `${height * 100}%`,
      }}
    />
  ));
}

export function PdfPage({
  pdf,
  page,
  zoom,
  onSelection,
  highlight,
}: {
  pdf: PDFDocumentProxy;
  page: number;
  zoom: number;
  highlight: Highlight | undefined;
  onSelection?: (selection: PdfSelectionOutcome) => void;
}) {
  const scroll = useRef<HTMLDivElement>(null);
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
      if (!cancelled) setStatus(layer.textContent?.trim() ? "ready" : "image");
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
  }, [page, pdf, zoom, availableWidth]);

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
