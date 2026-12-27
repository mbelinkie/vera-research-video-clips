import { validAudioRange } from "./audio-range.ts";
import {
  ClipSelectionSchema,
  LibrarySourceSchema,
  LibraryItemSchema,
  PdfPreparationStatusSchema,
  StillAssetManifestSchema,
  type LibraryEntry,
  type LibrarySource,
  type ClipSelection,
  type NormalizedTranscript,
  type TranscriptSelection,
} from "@research-video/contracts";
import { deriveTranscriptSelection } from "@research-video/transcript";
import { normalizeYouTubeUrl } from "@research-video/providers";
import {
  projectPath,
  readResearch,
  verifySource,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";

/** Link intake opens only a project-scoped, exact canonical YouTube identity.
 * An unmatched link is handed to the existing explicit batch preflight. */
export function matchingYouTubeSource(
  sources: readonly LibrarySource[],
  projectId: string,
  url: string,
) {
  const normalized = normalizeYouTubeUrl(url);
  const matches = sources.filter((source) => {
    if (source.projectId !== projectId || source.kind !== "youtube")
      return false;
    const identity = source.sourceIdentity;
    // Legacy receipts may carry providerMediaId instead of sourceIdentity.
    if (identity)
      return (
        identity.provider === "youtube" &&
        identity.providerMediaId === normalized.videoId &&
        identity.canonicalUrl === normalized.canonicalUrl
      );
    return source.providerMediaId === normalized.videoId;
  });
  if (matches.length > 1)
    throw new Error(
      "More than one source matches this video in the selected project.",
    );
  return matches[0];
}

export async function findYouTubeSource(
  request: ResearchRequest,
  projectId: string,
  url: string,
  signal: AbortSignal,
) {
  const normalized = normalizeYouTubeUrl(url);
  const query = new URLSearchParams({ videoId: normalized.videoId });
  const sources = await readResearch(
    request,
    `${projectPath(projectId)}/sources/youtube-lookup?${query}`,
    LibrarySourceSchema.array().max(2),
    { signal },
  );
  signal.throwIfAborted();
  for (const source of sources) {
    verifySource(source, projectId);
    if (!matchingYouTubeSource([source], projectId, normalized.canonicalUrl))
      throw new ResearchScopeError(
        "Source does not match the requested video.",
      );
  }
  return {
    canonicalUrl: normalized.canonicalUrl,
    source: matchingYouTubeSource(sources, projectId, normalized.canonicalUrl),
  };
}

/** A transient open, never persisted as navigation or authorization. */
export type RebuiltSourceTarget = Readonly<{
  intentId: string;
  projectId: string;
  sourceId: string;
  providerMediaId: string;
  canonicalUrl: string;
}> &
  (
    | Readonly<{
        kind: "clip";
        clipId: string;
        startMs: number;
        endMs: number;
        selection?: ClipSelection | undefined;
        sourceTimeMs?: number | undefined;
        fallbackNotice?: string | undefined;
      }>
    | Readonly<{
        kind: "keyword";
        seekMs: number;
        timingPrecision: "word" | "cue" | "estimated";
        trackId: string;
        transcriptVersionId: string;
        aliasPhrase: string;
      }>
  );

/** A local video's clip has no YouTube identity: it is only its saved range. */
export type LocalClipTarget = Readonly<{
  kind: "local_clip";
  intentId: string;
  projectId: string;
  sourceId: string;
  clipId: string;
  startMs: number;
  endMs: number;
}>;

export type AudioSelectionTarget = Readonly<{
  kind: "audio_selection";
  intentId: string;
  projectId: string;
  sourceId: string;
  itemId: string;
  startMs: number;
  endMs: number;
}>;

export function matchesAudioTarget(
  target: AudioSelectionTarget,
  source: LibrarySource,
  durationMs: number,
) {
  return (
    source.kind === "audio" &&
    source.id === target.sourceId &&
    source.projectId === target.projectId &&
    validAudioRange(target, durationMs)
  );
}

/** Where opening a source from elsewhere in the project should go. */
export type PdfSourceTarget = Readonly<{
  kind: "pdf_page";
  intentId: string;
  projectId: string;
  sourceId: string;
  sourceVersion: number;
  itemId: string;
  itemVersion: number;
  itemKind: "quote" | "still";
  page: number;
  documentSha256: string;
}>;

export type SourceOpenTarget =
  | RebuiltSourceTarget
  | LocalClipTarget
  | AudioSelectionTarget
  | PdfSourceTarget;

export function pdfQuotePage(item: LibraryEntry): number | undefined {
  return item.kind === "quote"
    ? (item.content.highlight?.page ?? item.content.pdfTypedPage?.page)
    : undefined;
}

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

/** What a source says when a saved range cannot be opened in it. */
export const savedRangeOutside =
  "The saved source range is outside the known video duration or has changed.";

export function matchesRebuiltTarget(
  target: RebuiltSourceTarget,
  source: LibrarySource,
  projectId: string,
): boolean {
  if (
    target.projectId !== projectId ||
    source.projectId !== projectId ||
    target.sourceId !== source.id ||
    source.kind !== "youtube"
  )
    return false;
  try {
    const normalized = normalizeYouTubeUrl(target.canonicalUrl);
    if (
      normalized.videoId !== target.providerMediaId ||
      normalized.canonicalUrl !== target.canonicalUrl
    )
      return false;
    const identity = source.sourceIdentity;
    return identity
      ? identity.provider === "youtube" &&
          identity.providerMediaId === target.providerMediaId &&
          identity.canonicalUrl === target.canonicalUrl
      : source.providerMediaId === target.providerMediaId;
  } catch {
    return false;
  }
}

export function rebuiltTargetTime(
  target: RebuiltSourceTarget,
  durationMs: number,
): number | undefined {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) return undefined;
  const within = (ms: number) =>
    Number.isSafeInteger(ms) && ms >= 0 && ms < durationMs;
  if (target.kind === "keyword")
    return within(target.seekMs) ? target.seekMs : undefined;
  if (
    !within(target.startMs) ||
    !Number.isSafeInteger(target.endMs) ||
    target.endMs <= target.startMs ||
    target.endMs > durationMs
  )
    return undefined;
  if (
    target.selection &&
    (!ClipSelectionSchema.safeParse(target.selection).success ||
      target.selection.exportStartMs !== target.startMs ||
      target.selection.exportEndMs !== target.endMs)
  )
    return undefined;
  const time = target.sourceTimeMs ?? target.startMs;
  return within(time) ? time : undefined;
}

/** Re-derive all boundaries, wording and precision; a saved receipt is not a
 * current selection simply because its track and times happen to match. */
export function exactTargetSelection(
  candidate: TranscriptSelection | undefined,
  transcript: NormalizedTranscript | undefined,
): TranscriptSelection | undefined {
  if (
    !candidate ||
    !transcript ||
    candidate.trackId !== transcript.track.id ||
    candidate.transcriptVersion !== transcript.track.version ||
    Boolean(candidate.firstTokenId) !== Boolean(candidate.lastTokenId)
  )
    return undefined;
  try {
    const canonical = deriveTranscriptSelection({
      transcript,
      anchor: {
        segmentId: candidate.firstSegmentId,
        ...(candidate.firstTokenId ? { tokenId: candidate.firstTokenId } : {}),
      },
      focus: {
        segmentId: candidate.lastSegmentId,
        ...(candidate.lastTokenId ? { tokenId: candidate.lastTokenId } : {}),
      },
      paddingBeforeMs: candidate.transcriptStartMs - candidate.exportStartMs,
      paddingAfterMs: candidate.exportEndMs - candidate.transcriptEndMs,
    });
    return canonical.firstSegmentId === candidate.firstSegmentId &&
      canonical.lastSegmentId === candidate.lastSegmentId &&
      canonical.firstTokenId === candidate.firstTokenId &&
      canonical.lastTokenId === candidate.lastTokenId &&
      canonical.transcriptStartMs === candidate.transcriptStartMs &&
      canonical.transcriptEndMs === candidate.transcriptEndMs &&
      canonical.exportStartMs === candidate.exportStartMs &&
      canonical.exportEndMs === candidate.exportEndMs &&
      canonical.text === candidate.text &&
      canonical.timingPrecision === candidate.timingPrecision &&
      canonical.endTiming === candidate.endTiming
      ? canonical
      : undefined;
  } catch {
    return undefined;
  }
}
