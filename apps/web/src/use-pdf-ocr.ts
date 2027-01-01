import { useEffect, useMemo, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  retainRecognizedPdfPage,
  type RecognizedPdfPage,
} from "./pdf-ocr-model.ts";

const emptyPages: ReadonlyMap<number, RecognizedPdfPage> = new Map();
type Identity = { pdf: PDFDocumentProxy; scope: string };
type Status =
  | { kind: "running"; page: number; percent: number }
  | { kind: "failed"; page: number }
  | { kind: "ready"; page: number };

/** Recognition is a local reader-session aid, not a new document revision.
 * Keep one worker at a time and never expose results from a previous scope. */
export function usePdfOcr(pdf: PDFDocumentProxy | undefined, scope: string) {
  const identity = useMemo(
    () => (pdf ? { pdf, scope } : undefined),
    [pdf, scope],
  );
  const [result, setResult] = useState<{
    identity: Identity;
    pages: ReadonlyMap<number, RecognizedPdfPage>;
    status: Status;
  }>();
  const job = useRef<
    { identity: Identity; controller: AbortController } | undefined
  >(undefined);
  const current = result?.identity === identity ? result : undefined;
  const pages = current?.pages ?? emptyPages;

  useEffect(() => {
    setResult((previous) =>
      previous?.identity === identity ? previous : undefined,
    );
    return () => {
      if (job.current?.identity === identity) {
        job.current?.controller.abort();
        job.current = undefined;
      }
    };
  }, [identity]);

  async function recognize(page: number) {
    if (
      !identity ||
      !Number.isInteger(page) ||
      page < 1 ||
      page > identity.pdf.numPages ||
      pages.has(page) ||
      job.current?.identity === identity
    )
      return;
    job.current?.controller.abort();
    const controller = new AbortController();
    const running = { identity, controller };
    job.current = running;
    const publish = (status: Status, next = pages) => {
      if (job.current === running && !controller.signal.aborted)
        setResult({ identity, status, pages: next });
    };
    publish({ kind: "running", page, percent: 0 });
    try {
      const { recognizePdfPage } = await import("./pdf-ocr-engine.ts");
      const words = await recognizePdfPage(
        identity.pdf,
        page,
        controller.signal,
        (percent) => publish({ kind: "running", page, percent }),
      );
      if (!controller.signal.aborted)
        publish(
          { kind: "ready", page },
          retainRecognizedPdfPage(pages, page, words),
        );
    } catch {
      publish({ kind: "failed", page });
    } finally {
      if (job.current === running) job.current = undefined;
    }
  }
  return { pages, status: current?.status, recognize };
}
