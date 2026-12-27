import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { LibraryItem } from "@research-video/contracts";
import { PdfHighlights } from "./pdf-highlights.tsx";
import { projectPath, type ResearchRequest } from "./research-library-data.ts";
import "./pdf-reader.css";

type Quote = Extract<LibraryItem, { kind: "quote" }>;
export function usePdfPagePicture(request: ResearchRequest, quote: Quote) {
  const page =
    quote.content.highlight?.page ?? quote.content.pdfTypedPage?.page;
  const path = page
    ? `${projectPath(quote.projectId)}/pdfs/${quote.sourceId}/pages/${page}/picture`
    : undefined;
  const identity = useMemo(
    () => ({ request, path, id: quote.id, version: quote.version }),
    [request, path, quote.id, quote.version],
  );
  const [result, setResult] = useState<{
    identity: typeof identity;
    url?: string;
  }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let url: string | undefined;
    void (async () => {
      const response = await request(path, {
        signal: controller.signal,
        cache: "no-store",
      });
      if (
        !response.ok ||
        response.headers.get("content-type")?.split(";")[0] !== "image/png"
      )
        throw new Error("Picture unavailable.");
      const blob = await response.blob();
      controller.signal.throwIfAborted();
      url = URL.createObjectURL(blob);
      const raster = new Image();
      raster.src = url;
      await raster.decode();
      controller.signal.throwIfAborted();
      setResult({ identity, url });
    })().catch(() => {
      if (url) URL.revokeObjectURL(url);
      url = undefined;
      if (!controller.signal.aborted) setResult({ identity });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [identity, path, request]);
  return {
    page,
    url: result?.identity === identity ? result.url : undefined,
    missing: !path || (result?.identity === identity && !result.url),
  };
}

export function PdfPicture({
  quote,
  url,
  imageRef,
}: {
  quote: Quote;
  url: string;
  imageRef?: React.Ref<HTMLImageElement>;
}) {
  const page =
    quote.content.highlight?.page ?? quote.content.pdfTypedPage?.page;
  return (
    <div className="pdf-page pdf-saved-page">
      <img ref={imageRef} src={url} alt={`Saved picture of PDF page ${page}`} />
      <PdfHighlights highlight={quote.content.highlight} />
    </div>
  );
}

export function LibraryPdfPicture({
  request,
  quote,
}: {
  request: ResearchRequest;
  quote: Quote;
}) {
  const picture = usePdfPagePicture(request, quote);
  const dialog = useRef<HTMLDialogElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [larger, setLarger] = useState(false);
  useLayoutEffect(() => {
    if (larger && picture.url && !dialog.current?.open)
      dialog.current?.showModal();
  }, [larger, picture.url]);
  useEffect(() => {
    if (!picture.url) setLarger(false);
  }, [picture.url]);
  if (picture.missing)
    return <p role="status">Saved PDF page picture unavailable.</p>;
  if (!picture.url) return <p role="status">Loading the saved page…</p>;
  return (
    <section className="library-pdf-picture" aria-label="PDF passage picture">
      <PdfPicture quote={quote} url={picture.url} />
      <div className="research-toolbar">
        <span>
          PDF page {picture.page}
          {quote.content.highlight
            ? ` · ${quote.content.highlight.rectangles.length} marked fragments`
            : " · Typed quote, no highlight"}
        </span>
        <button type="button" ref={button} onClick={() => setLarger(true)}>
          View larger
        </button>
      </div>
      {larger && (
        <dialog
          ref={dialog}
          className="library-pdf-larger"
          aria-label="Saved PDF page picture"
          onClose={() => {
            setLarger(false);
            button.current?.focus();
          }}
        >
          <div className="library-pdf-larger-frame">
            <PdfPicture quote={quote} url={picture.url} />
          </div>
          <div className="research-toolbar">
            <span>Full page · Fit to frame</span>
            <button
              autoFocus
              type="button"
              onClick={() => dialog.current?.close()}
            >
              Close
            </button>
          </div>
        </dialog>
      )}
    </section>
  );
}
