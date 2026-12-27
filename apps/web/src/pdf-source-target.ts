// Loaded with a PDF or on opening one from Library, so it stays out of startup.
import {
  LibraryItemSchema,
  PdfPreparationStatusSchema,
  StillAssetManifestSchema,
  type LibraryEntry,
  type LibrarySource,
} from "@research-video/contracts";
import {
  projectPath,
  readResearch,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";
import { pdfQuotePage, type PdfSourceTarget } from "./source-route.ts";

export function matchesPdfTarget(
  target: PdfSourceTarget,
  source: LibrarySource,
  item: LibraryEntry,
  digest: string,
): boolean {
  return (
    source.kind === "pdf" &&
    target.projectId === source.projectId &&
    target.sourceId === source.id &&
    target.sourceVersion === source.version &&
    item.projectId === target.projectId &&
    item.sourceId === target.sourceId &&
    item.id === target.itemId &&
    item.version === target.itemVersion &&
    item.kind === target.itemKind &&
    digest === target.documentSha256 &&
    Number.isSafeInteger(target.page) &&
    target.page >= 1 &&
    target.page <=
      (("pageCount" in source.details ? source.details.pageCount : undefined) ??
        1000) &&
    (item.kind === "still" || pdfQuotePage(item) === target.page)
  );
}

export async function readPdfSourceTarget(
  request: ResearchRequest,
  item: LibraryEntry,
  source: LibrarySource,
  intentId: string,
  signal: AbortSignal,
): Promise<PdfSourceTarget> {
  if (
    source.kind !== "pdf" ||
    (item.kind !== "quote" && item.kind !== "still") ||
    item.projectId !== source.projectId ||
    item.sourceId !== source.id
  )
    throw new ResearchScopeError("This item does not belong to the PDF.");
  const base = projectPath(source.projectId);
  const latest = await readResearch(
    request,
    `${base}/items/${item.id}`,
    LibraryItemSchema,
    { signal },
  );
  if (
    latest.id !== item.id ||
    latest.version !== item.version ||
    latest.kind !== item.kind ||
    latest.projectId !== source.projectId ||
    latest.sourceId !== source.id
  )
    throw new ResearchScopeError(
      "The saved PDF item changed. Reopen it in Library.",
    );
  const preparation = await readResearch(
    request,
    `${base}/pdfs/${source.id}/preparation`,
    PdfPreparationStatusSchema,
    { signal },
  );
  let page = pdfQuotePage(latest);
  if (latest.kind === "still") {
    const manifest = await readResearch(
      request,
      `${base}/stills/${latest.id}/assets`,
      StillAssetManifestSchema,
      { signal },
    );
    if (
      manifest.provenance.kind !== "pdf_page_crop" ||
      manifest.provenance.pdfPage?.documentSha256 !== preparation.documentSha256
    )
      throw new ResearchScopeError(
        "The saved still does not belong to this PDF document.",
      );
    page = manifest.provenance.pdfPage.page;
  }
  const target: PdfSourceTarget = {
    kind: "pdf_page",
    intentId,
    projectId: source.projectId,
    sourceId: source.id,
    sourceVersion: source.version,
    itemId: item.id,
    itemVersion: item.version,
    itemKind: item.kind,
    page: page ?? 0,
    documentSha256: preparation.documentSha256,
  };
  signal.throwIfAborted();
  if (!matchesPdfTarget(target, source, latest, preparation.documentSha256))
    throw new ResearchScopeError(
      "The saved PDF item changed. Reopen it in Library.",
    );
  return target;
}

export async function readExactPdfTarget(
  request: ResearchRequest,
  target: PdfSourceTarget,
  source: LibrarySource,
  digest: string,
  signal: AbortSignal,
) {
  if (
    source.kind !== "pdf" ||
    source.projectId !== target.projectId ||
    source.id !== target.sourceId ||
    source.version !== target.sourceVersion ||
    digest !== target.documentSha256
  )
    throw new ResearchScopeError("The saved PDF source changed.");
  const item = await readResearch(
    request,
    `${projectPath(source.projectId)}/items/${target.itemId}`,
    LibraryItemSchema,
    { signal },
  );
  if (!matchesPdfTarget(target, source, item, digest))
    throw new ResearchScopeError(
      "The saved PDF item changed. Reopen it in Library.",
    );
  if (item.kind === "still") {
    const manifest = await readResearch(
      request,
      `${projectPath(source.projectId)}/stills/${item.id}/assets`,
      StillAssetManifestSchema,
      { signal },
    );
    if (
      manifest.provenance.kind !== "pdf_page_crop" ||
      manifest.provenance.pdfPage?.page !== target.page ||
      manifest.provenance.pdfPage.documentSha256 !== digest
    )
      throw new ResearchScopeError(
        "The saved still does not belong to this PDF page.",
      );
  }
  signal.throwIfAborted();
  return item;
}
