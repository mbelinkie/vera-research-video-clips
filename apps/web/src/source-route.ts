import { validAudioRange } from "./audio-range.ts";
import {
  ClipSelectionSchema,
  SourceKeywordTargetSchema,
  type SourceKeywordResolveRequest,
  type SourceKeywordTarget,
  LibrarySourceSchema,
  type LibrarySource,
  type ClipSelection,
  type NormalizedTranscript,
  type TranscriptSelection,
} from "@research-video/contracts";
import {
  deriveTranscriptSelection,
  keywordTerms,
} from "@research-video/transcript";
import { z } from "zod";
import { normalizeYouTubeUrl } from "@research-video/providers";
import {
  projectPath,
  jsonWrite,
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
        segmentIds?: string[] | undefined;
        resolution?: SourceKeywordResolveRequest | undefined;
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
export type RetainedKeywordTarget = Exclude<
  SourceKeywordTarget,
  { kind: "keyword" }
> & { intentId: string; resolution?: SourceKeywordResolveRequest | undefined };
export type SourceOpenTarget =
  | RebuiltSourceTarget
  | LocalClipTarget
  | RetainedKeywordTarget
  | AudioSelectionTarget;

export function matchesRetainedKeywordTarget(
  target: RetainedKeywordTarget,
  source: LibrarySource,
): boolean {
  return (
    target.projectId === source.projectId &&
    target.sourceId === source.id &&
    (target.kind === "saved_page_keyword" || target.kind === "web_keyword"
      ? source.kind === "web_page"
      : target.kind === source.kind + "_keyword")
  );
}

export async function readFirstKeywordTarget(
  request: ResearchRequest,
  projectId: string,
  input: SourceKeywordResolveRequest,
  signal: AbortSignal,
): Promise<RebuiltSourceTarget | RetainedKeywordTarget | null> {
  signal.throwIfAborted();
  const { target } = await readResearch(
    request,
    projectPath(projectId) + "/sources/keyword-first-hit",
    z.strictObject({ target: SourceKeywordTargetSchema.nullable() }),
    { ...jsonWrite("POST", input), signal },
  );
  signal.throwIfAborted();
  if (!target) return null;
  if (target.projectId !== projectId || target.sourceId !== input.sourceId)
    throw new ResearchScopeError("Keyword hit belongs to a different source.");
  const expectedKind =
    input.identity.kind === "video"
      ? "keyword"
      : input.identity.kind === "web_page"
        ? "web_keyword"
        : input.identity.kind + "_keyword";
  if (target.kind !== expectedKind)
    throw new ResearchScopeError("Keyword target kind changed.");
  return { ...target, intentId: crypto.randomUUID(), resolution: input };
}

export async function revalidateFirstKeywordTarget(
  request: ResearchRequest,
  target: RebuiltSourceTarget | RetainedKeywordTarget,
  signal: AbortSignal,
): Promise<boolean> {
  if (target.kind === "clip" || !target.resolution) return true;
  const current = await readFirstKeywordTarget(
    request,
    target.projectId,
    target.resolution,
    signal,
  );
  if (!current || current.kind === "clip") return false;
  const { intentId: _old, resolution: _input, ...oldEvidence } = target;
  const { intentId: _new, resolution: _current, ...newEvidence } = current;
  return JSON.stringify(oldEvidence) === JSON.stringify(newEvidence);
}

/** Timed cache terms are counted per cue, without joining adjacent words. */
export function keywordTimedSegment<
  T extends { text: string; startMs: number },
>(
  segments: readonly T[],
  target: { firstTerm: number; aliasPhrase: string; seekMs: number },
): T | undefined {
  const wanted = keywordTerms(target.aliasPhrase);
  if (!wanted.length) return undefined;
  const terms = segments.flatMap((segment) =>
    keywordTerms(segment.text).map((term) => ({ term, segment })),
  );
  const first = terms[target.firstTerm];
  return first?.segment.startMs === target.seekMs &&
    wanted.every((term, i) => terms[target.firstTerm + i]?.term === term)
    ? first.segment
    : undefined;
}

/** A normalized term coordinate is not a DOM offset. Resolve it against the
 * exact loaded text, checking the entire alias, before revealing its word. */
export function keywordWordIndex(
  parts: readonly string[],
  firstTerm: number,
  phrase: string,
): number | undefined {
  const all = keywordTerms(parts.join(""));
  const wanted = keywordTerms(phrase);
  if (!wanted.length || wanted.some((term, i) => all[firstTerm + i] !== term))
    return;
  const normalized = parts.map((p) =>
    p.normalize("NFKC").toLocaleLowerCase("en-US"),
  );
  const full = parts.join("").normalize("NFKC").toLocaleLowerCase("en-US");
  if (normalized.join("") !== full) return;
  const offset = [...full.matchAll(/[\p{L}\p{N}\p{M}]+/gu)][firstTerm]?.index;
  if (offset === undefined) return;
  let end = 0;
  return normalized.findIndex((part) => (end += part.length) > offset);
}

export async function keywordTextDigest(text: string): Promise<string> {
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
export function keywordTranscriptDigest(
  segments: readonly { text: string; startMs: number; endMs: number }[],
) {
  return keywordTextDigest(
    JSON.stringify(segments.map((s) => [s.text, s.startMs, s.endMs])),
  );
}
export const staleKeywordNotice =
  "The keyword hit is no longer available in this exact source. Return to Sources and try again.";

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
