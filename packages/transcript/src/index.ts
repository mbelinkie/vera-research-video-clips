import {
  ClipEvidenceTracksResponseSchema,
  ClipLanguageEvidenceV2Schema,
  NormalizedTranscriptSchema,
  ProjectKeywordMatchArtifactSchema,
  ProjectKeywordScanAliasInputSchema,
  ProjectKeywordScannerSchemaVersion,
  TranscriptAlignmentAudioEvidenceSchema,
  TranscriptSelectionSchema,
  languagesEquivalent,
  keywordPhraseAppliesTo,
  normalizeLanguageTag,
  type ClipLanguageEvidenceV2,
  type NormalizedTranscript,
  type PreferredTranscriptResolution,
  type ProjectKeywordMatchArtifact,
  type ProjectKeywordMatchEvidence,
  type ProjectKeywordScanAliasInput,
  type TranscriptSegment,
  type TranscriptSelection,
  type TranscriptToken,
  type TranscriptTrack,
} from "@research-video/contracts";

export type { TranscriptSegment, TranscriptToken, TranscriptTrack };

// Selection and evidence consume immutable transcript snapshots. Cache only
// successful parses by exact input identity; replacements are revalidated.
const validatedTranscripts = new WeakMap<
  NormalizedTranscript,
  NormalizedTranscript
>();

function validatedTranscript(
  input: NormalizedTranscript,
): NormalizedTranscript {
  const cached = validatedTranscripts.get(input);
  if (cached) return cached;
  const parsed = NormalizedTranscriptSchema.parse(input);
  validatedTranscripts.set(input, parsed);
  return parsed;
}

/** The publication schema, in either form, remembering the tracks it has just validated, so the
 * first selection during playback does not validate every track again (#694).
 * Only this parse's own output is remembered; any other object is validated. */
export const ValidatedClipEvidenceTracksSchema =
  ClipEvidenceTracksResponseSchema.transform((published) => {
    for (const track of [
      published.english,
      published.original,
      published.preferred,
    ])
      if (track) validatedTranscripts.set(track, track);
    return published;
  });

export type DeterministicKeywordScanInput = {
  projectId: string;
  projectVideoId: string;
  transcriptVersionId: string;
  keywordSetVersion: number;
  tracks: readonly NormalizedTranscript[];
  aliases: readonly ProjectKeywordScanAliasInput[];
};

export type DeterministicKeywordScanResult = {
  artifact: ProjectKeywordMatchArtifact;
  bytes: Uint8Array;
  sha256: string;
  occurrenceCount: number;
  matchedKeywordCount: number;
};

/**
 * Produces byte-stable private scan evidence from already verified transcript
 * tracks. It performs literal matching on exact-language tracks, or all tracks for mul.
 */
export async function scanProjectKeywords(
  input: DeterministicKeywordScanInput,
): Promise<DeterministicKeywordScanResult> {
  const aliases = input.aliases
    .map((alias) => ProjectKeywordScanAliasInputSchema.parse(alias))
    .sort((left, right) =>
      [left.keywordId, left.aliasId]
        .join(":")
        .localeCompare([right.keywordId, right.aliasId].join(":")),
    );
  const tracks = input.tracks
    .map((track) => NormalizedTranscriptSchema.parse(track))
    .sort((left, right) => left.track.id.localeCompare(right.track.id));
  const evidence: ProjectKeywordMatchEvidence[] = [];

  for (const track of tracks) {
    const trackLanguage = normalizeLanguageTag(track.track.language);
    const trackAliases = aliases.filter((alias) =>
      keywordPhraseAppliesTo(alias.language, trackLanguage),
    );
    if (trackAliases.length === 0) continue;
    const searchable = buildKeywordSearchTrack(track);
    for (const alias of trackAliases) {
      const terms = keywordTerms(alias.phrase);
      if (terms.length === 0) continue;
      for (
        let index = 0;
        index <= searchable.terms.length - terms.length;
        index += 1
      ) {
        if (
          !terms.every(
            (term, offset) => searchable.terms[index + offset]?.term === term,
          )
        ) {
          continue;
        }
        const matched = searchable.terms.slice(index, index + terms.length);
        const segmentIndexes = [
          ...new Set(matched.map((term) => term.segmentIndex)),
        ];
        if (segmentIndexes.length > 20) continue;
        const segments = segmentIndexes.map(
          (segmentIndex) => track.segments[segmentIndex]!,
        );
        const timedTokens = matched.map((term) => term.token).filter(Boolean);
        const hasTimedTokenBounds =
          timedTokens.length === matched.length &&
          timedTokens.every((token) => hasEvidenceBounds(track.track, token));
        const startMs = hasTimedTokenBounds
          ? timedTokens[0]!.startMs!
          : Math.min(...segments.map((segment) => segment.startMs));
        const endMs = hasTimedTokenBounds
          ? timedTokens.at(-1)!.endMs!
          : Math.max(...segments.map((segment) => segment.endMs));
        evidence.push({
          keywordId: alias.keywordId,
          aliasId: alias.aliasId,
          trackId: track.track.id,
          language: trackLanguage,
          segmentIds: segments.map((segment) => segment.id),
          startMs,
          endMs,
          timingPrecision:
            track.track.timingPrecision === "estimated"
              ? "estimated"
              : hasTimedTokenBounds
                ? "word"
                : "cue",
          context: boundedKeywordContext(segments),
        });
      }
    }
  }

  const occurrences = [];
  const keywordIds = [
    ...new Set(evidence.map((match) => match.keywordId)),
  ].sort();
  for (const keywordId of keywordIds) {
    const remaining = evidence
      .filter((match) => match.keywordId === keywordId)
      .sort(compareKeywordEvidence);
    while (remaining.length > 0) {
      const component = [remaining.shift()!];
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (let index = remaining.length - 1; index >= 0; index -= 1) {
          const candidate = remaining[index]!;
          const repeatsSameTrackAlias = component.some(
            (match) =>
              match.trackId === candidate.trackId &&
              match.aliasId === candidate.aliasId,
          );
          if (
            !repeatsSameTrackAlias &&
            component.some((match) => intervalsOverlap(match, candidate))
          ) {
            component.push(candidate);
            remaining.splice(index, 1);
            expanded = true;
          }
        }
      }
      component.sort(compareKeywordEvidence);
      const startMs = Math.min(...component.map((match) => match.startMs));
      const endMs = Math.max(...component.map((match) => match.endMs));
      occurrences.push({
        id: await stableUuid(
          `keyword-occurrence:${input.projectId}:${input.projectVideoId}:${input.transcriptVersionId}:${input.keywordSetVersion}:${keywordId}:${startMs}:${endMs}:${component.map((match) => `${match.trackId}:${match.aliasId}:${match.startMs}:${match.endMs}`).join("|")}`,
        ),
        keywordId,
        startMs,
        endMs,
        timingPrecision: leastPrecise(
          component.map((match) => match.timingPrecision),
        ),
        evidence: component,
      });
    }
  }
  occurrences.sort(
    (left, right) =>
      left.startMs - right.startMs ||
      left.endMs - right.endMs ||
      left.keywordId.localeCompare(right.keywordId),
  );
  const artifact = ProjectKeywordMatchArtifactSchema.parse({
    schemaVersion: ProjectKeywordScannerSchemaVersion,
    projectId: input.projectId,
    projectVideoId: input.projectVideoId,
    transcriptVersionId: input.transcriptVersionId,
    keywordSetVersion: input.keywordSetVersion,
    scannerSchemaVersion: ProjectKeywordScannerSchemaVersion,
    occurrences,
  });
  const bytes = new TextEncoder().encode(JSON.stringify(artifact));
  return {
    artifact,
    bytes,
    sha256: await sha256Hex(bytes),
    occurrenceCount: artifact.occurrences.length,
    matchedKeywordCount: new Set(
      artifact.occurrences.map((occurrence) => occurrence.keywordId),
    ).size,
  };
}

type KeywordSearchTerm = {
  term: string;
  segmentIndex: number;
  token?: TranscriptToken;
};

function buildKeywordSearchTrack(track: NormalizedTranscript): {
  terms: KeywordSearchTerm[];
} {
  const tokensBySegment = new Map<string, TranscriptToken[]>();
  for (const token of track.tokens) {
    const tokens = tokensBySegment.get(token.segmentId) ?? [];
    tokens.push(token);
    tokensBySegment.set(token.segmentId, tokens);
  }
  const terms: KeywordSearchTerm[] = [];
  track.segments.forEach((segment, segmentIndex) => {
    const segmentTerms = keywordTerms(segment.text);
    const tokens = (tokensBySegment.get(segment.id) ?? []).sort(
      (left, right) => left.ordinal - right.ordinal,
    );
    const tokenTerms = tokens.flatMap((token) =>
      keywordTerms(token.text).map((term) => ({ term, token })),
    );
    const exactTokenMap =
      tokenTerms.length === segmentTerms.length &&
      tokenTerms.every((entry, index) => entry.term === segmentTerms[index]);
    segmentTerms.forEach((term, index) => {
      terms.push({
        term,
        segmentIndex,
        ...(exactTokenMap ? { token: tokenTerms[index]!.token } : {}),
      });
    });
  });
  return { terms };
}

/** Recheck a first-hit receipt against the current verified track using the
 * same term/token mapping and timing rule as the scanner. */
export function matchesKeywordTrackEvidence(
  track: NormalizedTranscript,
  target: {
    aliasPhrase: string;
    segmentIds: readonly string[];
    seekMs: number;
    timingPrecision: "word" | "cue" | "estimated";
  },
): boolean {
  const wanted = keywordTerms(target.aliasPhrase);
  if (!wanted.length) return false;
  const { terms } = buildKeywordSearchTrack(track);
  for (let i = 0; i <= terms.length - wanted.length; i++) {
    if (!wanted.every((term, j) => terms[i + j]?.term === term)) continue;
    const matched = terms.slice(i, i + wanted.length);
    const segments = [...new Set(matched.map((term) => term.segmentIndex))].map(
      (index) => track.segments[index]!,
    );
    if (
      segments.length !== target.segmentIds.length ||
      segments.some((segment, j) => segment.id !== target.segmentIds[j])
    )
      continue;
    const timed = matched.every(
      (term) =>
        term.token?.startMs !== undefined && term.token.endMs !== undefined,
    );
    const start = timed
      ? matched[0]!.token!.startMs!
      : Math.min(...segments.map((segment) => segment.startMs));
    const precision =
      track.track.timingPrecision === "estimated"
        ? "estimated"
        : timed
          ? "word"
          : "cue";
    if (start === target.seekMs && precision === target.timingPrecision)
      return true;
  }
  return false;
}

export function keywordTerms(value: string): string[] {
  return (
    value
      .normalize("NFKC")
      .toLocaleLowerCase("en-US")
      .match(/[\p{L}\p{N}\p{M}]+/gu) ?? []
  );
}

function boundedKeywordContext(segments: readonly TranscriptSegment[]): string {
  const text = segments.map((segment) => segment.text.trim()).join(" ");
  return text.length <= 500 ? text : `${text.slice(0, 499).trimEnd()}…`;
}

function intervalsOverlap(
  left: { startMs: number; endMs: number },
  right: { startMs: number; endMs: number },
): boolean {
  return left.startMs < right.endMs && right.startMs < left.endMs;
}

function compareKeywordEvidence(
  left: ProjectKeywordMatchEvidence,
  right: ProjectKeywordMatchEvidence,
): number {
  return (
    left.startMs - right.startMs ||
    left.endMs - right.endMs ||
    left.trackId.localeCompare(right.trackId) ||
    left.aliasId.localeCompare(right.aliasId)
  );
}

function leastPrecise(
  values: readonly ("word" | "cue" | "estimated")[],
): "word" | "cue" | "estimated" {
  if (values.includes("estimated")) return "estimated";
  if (values.includes("cue")) return "cue";
  return "word";
}

export class TranslationNormalizationError extends Error {
  readonly code = "invalid_translation";
  readonly retryable = false;
}

export type TranslatedSegmentText = {
  sourceSegmentId: string;
  text: string;
};

export type GeneratedTranscriptSegment = {
  startMs: number;
  endMs: number;
  text: string;
};

export type ManualTimedTranscriptImportFormat = "srt" | "vtt";

export class ManualTimedTranscriptImportError extends Error {
  readonly retryable = false;

  constructor(
    readonly code:
      | "manual_import_invalid_language"
      | "manual_import_invalid_duration"
      | "manual_import_invalid_utf8"
      | "manual_import_too_large"
      | "manual_import_invalid_format"
      | "manual_import_empty"
      | "manual_import_too_many_cues"
      | "manual_import_cue_text_too_large"
      | "manual_import_total_text_too_large"
      | "manual_import_cue_order_invalid"
      | "manual_import_cue_out_of_bounds",
  ) {
    super(manualTimedImportErrorMessage(code));
    this.name = "ManualTimedTranscriptImportError";
  }
}

export async function normalizeManualTimedBilingualImport(input: {
  importId: string;
  videoId: string;
  sourceLanguage: string;
  durationMs: number;
  original: {
    format: ManualTimedTranscriptImportFormat;
    bytes: Uint8Array;
  };
  english: {
    format: ManualTimedTranscriptImportFormat;
    bytes: Uint8Array;
  };
  schemaVersion?: number;
  version?: number;
}): Promise<{
  original: NormalizedTranscript;
  english: NormalizedTranscript;
  originalSrt: string;
  englishSrt: string;
}> {
  let sourceLanguage: string;
  try {
    sourceLanguage = normalizeLanguageTag(input.sourceLanguage);
  } catch {
    throw new ManualTimedTranscriptImportError(
      "manual_import_invalid_language",
    );
  }
  if (
    languagesEquivalent(sourceLanguage, "en") ||
    sourceLanguage === "und" ||
    sourceLanguage === "mul"
  ) {
    throw new ManualTimedTranscriptImportError(
      "manual_import_invalid_language",
    );
  }
  if (!Number.isSafeInteger(input.durationMs) || input.durationMs <= 0) {
    throw new ManualTimedTranscriptImportError(
      "manual_import_invalid_duration",
    );
  }
  const originalCues = parseStrictManualTimedText(
    input.original.bytes,
    input.original.format,
    input.durationMs,
  );
  const englishCues = parseStrictManualTimedText(
    input.english.bytes,
    input.english.format,
    input.durationMs,
  );
  const schemaVersion = input.schemaVersion ?? 1;
  const version = input.version ?? 1;
  const original = await normalizeManualTimedTrack({
    importId: input.importId,
    videoId: input.videoId,
    language: sourceLanguage,
    role: "original",
    cues: originalCues,
    schemaVersion,
    version,
  });
  const english = await normalizeManualTimedTrack({
    importId: input.importId,
    videoId: input.videoId,
    language: "en",
    role: "english",
    sourceTrackId: original.track.id,
    cues: englishCues,
    schemaVersion,
    version,
  });
  return {
    original,
    english,
    originalSrt: serializeSrtCues(originalCues),
    englishSrt: serializeSrtCues(englishCues),
  };
}

/** English subtitles someone adds to a foreign video whose own transcript is
 * already kept. The two tracks share source-video time, not cue numbers. */
export async function normalizeEnglishSubtitles(input: {
  importId: string;
  original: NormalizedTranscript;
  format: ManualTimedTranscriptImportFormat;
  bytes: Uint8Array;
  durationMs: number;
}): Promise<NormalizedTranscript> {
  const { track } = input.original;
  return normalizeManualTimedTrack({
    importId: input.importId,
    videoId: track.videoId,
    language: "en",
    role: "english",
    sourceTrackId: track.id,
    cues: parseStrictManualTimedText(
      input.bytes,
      input.format,
      input.durationMs,
    ),
    schemaVersion: track.schemaVersion,
    version: track.version,
  });
}

export async function normalizeGeneratedTranscript(input: {
  videoId: string;
  language: string;
  provider: string;
  model: string;
  segments: readonly GeneratedTranscriptSegment[];
  /** Set when these words translate another track, heard from the same audio. */
  sourceTrackId?: string;
  schemaVersion?: number;
  version?: number;
}): Promise<NormalizedTranscript> {
  const canonicalSegments = input.segments.map((segment, ordinal) => ({
    ordinal,
    startMs: segment.startMs,
    endMs: segment.endMs,
    text: segment.text.trim(),
  }));
  const contentSha256 = await sha256Hex(
    new TextEncoder().encode(JSON.stringify(canonicalSegments)),
  );
  const trackId = await stableUuid(
    `generated-track:${input.videoId}:${input.language}:${input.provider}:${input.model}:${contentSha256}`,
  );
  const segments = await Promise.all(
    canonicalSegments.map(async (segment) => ({
      id: await stableUuid(
        `generated-segment:${trackId}:${segment.ordinal}:${segment.startMs}:${segment.endMs}:${segment.text}`,
      ),
      trackId,
      ...segment,
    })),
  );
  const tokens = (
    await Promise.all(
      segments.map(async (segment) =>
        Promise.all(
          (segment.text.match(/\S+/gu) ?? []).map(async (text, ordinal) => ({
            id: await stableUuid(
              `generated-token:${segment.id}:${ordinal}:${text}`,
            ),
            segmentId: segment.id,
            ordinal,
            text,
          })),
        ),
      ),
    )
  ).flat();
  const transcript = NormalizedTranscriptSchema.parse({
    track: {
      id: trackId,
      videoId: input.videoId,
      language: input.language,
      kind: primaryLanguage(input.language) === "en" ? "english" : "original",
      source: "generated",
      provider: input.provider,
      model: input.model,
      ...(input.sourceTrackId ? { sourceTrackId: input.sourceTrackId } : {}),
      timingPrecision: "cue",
      schemaVersion: input.schemaVersion ?? 1,
      contentSha256,
      version: input.version ?? 1,
    },
    segments,
    tokens,
  });
  assertOrdered(transcript.segments);
  return transcript;
}

export type AcousticAlignmentToken =
  | {
      tokenId: string;
      status: "acoustic";
      startMs: number;
      endMs: number;
    }
  | {
      tokenId: string;
      status: "unaligned";
      startMs: null;
      endMs: null;
    };

/** Whether a word's own bounds are evidence for a selection or a match. After
 * alignment only measured words are: a missed word may keep its caption start
 * (#1087), which is for seeking, and its passage keeps the cue's bounds. */
function hasEvidenceBounds(
  track: TranscriptTrack,
  token: TranscriptToken | undefined,
): token is TranscriptToken & { startMs: number; endMs: number } {
  return (
    token?.startMs !== undefined &&
    token.endMs !== undefined &&
    (track.alignment
      ? token.alignmentStatus === "acoustic"
      : token.alignmentStatus !== "unaligned")
  );
}

export async function applyAcousticAlignment(
  transcript: NormalizedTranscript,
  alignment: {
    artifactId: string;
    tokens: readonly AcousticAlignmentToken[];
    audio?: NonNullable<TranscriptTrack["alignment"]>["audio"];
  },
): Promise<NormalizedTranscript> {
  const source = NormalizedTranscriptSchema.parse(transcript);
  if (source.track.source === "translated") {
    throw new Error(
      "Acoustic alignment must be applied to a speech transcript.",
    );
  }
  const artifactId = alignment.artifactId.trim();
  if (!artifactId || artifactId.length > 512) {
    throw new Error("Alignment artifact ID must contain 1 to 512 characters.");
  }
  if (!Array.isArray(alignment.tokens)) {
    throw new Error("Alignment tokens must be an array.");
  }

  const sourceTokenIds = new Set(source.tokens.map((token) => token.id));
  const seenTokenIds = new Set<string>();
  const acousticByTokenId = new Map<
    string,
    { startMs: number; endMs: number }
  >();
  for (const result of alignment.tokens) {
    if (!result.tokenId.trim()) {
      throw new Error("Alignment token IDs cannot be empty.");
    }
    if (seenTokenIds.has(result.tokenId)) {
      throw new Error(`Alignment repeated token ${result.tokenId}.`);
    }
    if (!sourceTokenIds.has(result.tokenId)) {
      throw new Error(`Alignment returned unknown token ${result.tokenId}.`);
    }
    if (
      result.status === "acoustic" &&
      (!Number.isSafeInteger(result.startMs) ||
        !Number.isSafeInteger(result.endMs) ||
        result.startMs < 0 ||
        result.endMs <= result.startMs)
    ) {
      throw new Error(
        `Alignment bounds for token ${result.tokenId} are invalid.`,
      );
    }
    if (
      result.status === "unaligned" &&
      (result.startMs !== null || result.endMs !== null)
    ) {
      throw new Error(`Unaligned token ${result.tokenId} cannot have bounds.`);
    }
    if (result.status !== "acoustic" && result.status !== "unaligned") {
      throw new Error(
        `Alignment status for token ${result.tokenId} is invalid.`,
      );
    }
    seenTokenIds.add(result.tokenId);
    if (result.status === "acoustic") {
      acousticByTokenId.set(result.tokenId, {
        startMs: result.startMs,
        endMs: result.endMs,
      });
    }
  }

  const tokens: TranscriptToken[] = source.tokens.map((token) => {
    const {
      startMs: _startMs,
      endMs: _endMs,
      endTiming,
      timingConfidence: _timingConfidence,
      alignmentStatus: _alignmentStatus,
      ...identity
    } = token;
    const timing = acousticByTokenId.get(token.id);
    if (timing) {
      return {
        ...identity,
        startMs: timing.startMs,
        endMs: timing.endMs,
        alignmentStatus: "acoustic" as const,
      };
    }
    // A derived end is how captions mark a start they reported themselves.
    // Without an alignment status it stays caption timing, never acoustic.
    if (endTiming === "derived")
      return {
        ...identity,
        startMs: token.startMs,
        endMs: token.endMs,
        endTiming,
      };
    return { ...identity, alignmentStatus: "unaligned" as const };
  });
  const sourceContentSha256 =
    source.track.alignment?.sourceContentSha256 ?? source.track.contentSha256;
  const audio = alignment.audio
    ? { audio: TranscriptAlignmentAudioEvidenceSchema.parse(alignment.audio) }
    : {};
  const fingerprint = await sha256Hex(
    new TextEncoder().encode(
      JSON.stringify({
        artifactId,
        sourceContentSha256,
        ...audio,
        tokens: tokens.map((token) => ({
          tokenId: token.id,
          status: token.alignmentStatus ?? "caption",
          startMs: token.startMs ?? null,
          endMs: token.endMs ?? null,
        })),
      }),
    ),
  );
  const trackId = await stableUuid(`acoustic-alignment-track:${fingerprint}`);

  return NormalizedTranscriptSchema.parse({
    track: {
      ...source.track,
      id: trackId,
      alignment: { artifactId, fingerprint, sourceContentSha256, ...audio },
      timingPrecision:
        tokens.length > 0 &&
        tokens.every((token) => token.alignmentStatus === "acoustic")
          ? "word"
          : "cue",
      schemaVersion: Math.max(2, source.track.schemaVersion),
      contentSha256: fingerprint,
    },
    segments: source.segments.map((segment) => ({ ...segment, trackId })),
    tokens,
  });
}

export async function normalizeTranslatedTranscript(input: {
  sourceTranscript: NormalizedTranscript;
  targetLanguage: string;
  provider: string;
  model?: string;
  translations: readonly TranslatedSegmentText[];
  schemaVersion?: number;
  version?: number;
}): Promise<NormalizedTranscript> {
  const source = NormalizedTranscriptSchema.parse(input.sourceTranscript);
  if (
    primaryLanguage(source.track.language) ===
    primaryLanguage(input.targetLanguage)
  ) {
    throw new TranslationNormalizationError(
      "Translation source and target languages must be different.",
    );
  }

  const translatedBySourceId = new Map<string, string>();
  for (const translation of input.translations) {
    if (translatedBySourceId.has(translation.sourceSegmentId)) {
      throw new TranslationNormalizationError(
        `Translation repeated source segment ${translation.sourceSegmentId}.`,
      );
    }
    const text = translation.text.trim();
    if (!text) {
      throw new TranslationNormalizationError(
        `Translation for source segment ${translation.sourceSegmentId} is empty.`,
      );
    }
    translatedBySourceId.set(translation.sourceSegmentId, text);
  }
  if (translatedBySourceId.size !== source.segments.length) {
    throw new TranslationNormalizationError(
      "Translation must contain exactly one result for every source segment.",
    );
  }

  const canonicalSegments = source.segments.map((segment) => {
    const text = translatedBySourceId.get(segment.id);
    if (!text) {
      throw new TranslationNormalizationError(
        `Translation omitted source segment ${segment.id}.`,
      );
    }
    return {
      sourceSegmentId: segment.id,
      ordinal: segment.ordinal,
      startMs: segment.startMs,
      endMs: segment.endMs,
      text,
    };
  });
  const contentSha256 = await sha256Hex(
    new TextEncoder().encode(JSON.stringify(canonicalSegments)),
  );
  const trackId = await stableUuid(
    `translated-track:${source.track.id}:${input.targetLanguage}:${input.provider}:${input.model ?? "default"}:${contentSha256}`,
  );
  const segments = await Promise.all(
    canonicalSegments.map(async (segment) => ({
      id: await stableUuid(
        `translated-segment:${trackId}:${segment.sourceSegmentId}:${segment.text}`,
      ),
      trackId,
      ordinal: segment.ordinal,
      startMs: segment.startMs,
      endMs: segment.endMs,
      text: segment.text,
    })),
  );
  const tokens = (
    await Promise.all(
      segments.map(async (segment) =>
        Promise.all(
          (segment.text.match(/\S+/gu) ?? []).map(async (text, ordinal) => ({
            id: await stableUuid(
              `translated-token:${segment.id}:${ordinal}:${text}`,
            ),
            segmentId: segment.id,
            ordinal,
            text,
          })),
        ),
      ),
    )
  ).flat();

  return NormalizedTranscriptSchema.parse({
    track: {
      id: trackId,
      videoId: source.track.videoId,
      language: input.targetLanguage,
      kind:
        primaryLanguage(input.targetLanguage) === "en"
          ? "english"
          : "translation",
      source: "translated",
      provider: input.provider,
      ...(input.model ? { model: input.model } : {}),
      sourceTrackId: source.track.id,
      timingPrecision: "cue",
      schemaVersion: input.schemaVersion ?? source.track.schemaVersion,
      contentSha256,
      version: input.version ?? 1,
    },
    segments,
    tokens,
  });
}

type TranscriptFixture = {
  track: TranscriptTrack;
  segments: Array<Omit<TranscriptSegment, "trackId"> & { trackId?: string }>;
  tokens?: TranscriptToken[];
};

export function normalizeTranscriptFixture(
  input: unknown,
): NormalizedTranscript {
  const fixture = input as TranscriptFixture;
  const normalized = NormalizedTranscriptSchema.parse({
    track: fixture.track,
    segments: fixture.segments.map((segment) => ({
      ...segment,
      trackId: segment.trackId ?? fixture.track.id,
    })),
    tokens: fixture.tokens ?? [],
  });
  assertOrdered(normalized.segments);
  return normalized;
}

export class WebVttNormalizationError extends Error {
  readonly code = "invalid_webvtt";
  readonly retryable = false;
}

export class SrtNormalizationError extends Error {
  readonly code = "invalid_srt";
  readonly retryable = false;
}

export type WebVttNormalizationInput = {
  contents: string | Uint8Array;
  videoId: string;
  language: string;
  source: "youtube-manual" | "youtube-auto";
  provider: string;
  /** Set when these captions translate another track of the same video. */
  sourceTrackId?: string;
  schemaVersion?: number;
  version?: number;
};

type ParsedCueLine = {
  text: string;
  rawIndex: number;
  /** The raw line carried inline `<hh:mm:ss.mmm>` word timestamps. */
  hasInlineTiming: boolean;
};

type ParsedCue = {
  inputOrdinal: number;
  startMs: number;
  endMs: number;
  text: string;
  lines: ParsedCueLine[];
  rawLines: string[];
};

type AutoWordTiming = {
  startMs: number;
  endMs?: number;
  endTiming?: "derived";
};

const maxWebVttBytes = 20 * 1024 * 1024;
const maxWebVttCues = 100_000;

export async function normalizeWebVttCaption(
  input: WebVttNormalizationInput,
): Promise<NormalizedTranscript> {
  return normalizeCaptionCues(
    input,
    parseWebVtt(decodeCaption(input.contents, "WebVTT")),
    true,
  );
}

/** Provider-acquired SRT, not the strict clip-relative export sidecar format. */
export async function normalizeSrtCaption(
  input: WebVttNormalizationInput,
): Promise<NormalizedTranscript> {
  return normalizeCaptionCues(
    input,
    parseAcquiredSrt(decodeCaption(input.contents, "SRT")),
    false,
  );
}

async function normalizeCaptionCues(
  input: WebVttNormalizationInput,
  parsedCues: ParsedCue[],
  allowInlineTiming: boolean,
): Promise<NormalizedTranscript> {
  const sortedCues = parsedCues.toSorted(
    (left, right) =>
      left.startMs - right.startMs ||
      left.endMs - right.endMs ||
      left.inputOrdinal - right.inputOrdinal,
  );
  const cues =
    input.source === "youtube-auto"
      ? mergeRollingAutoCaptionCues(sortedCues)
      : sortedCues;
  if (cues.length === 0) {
    throw allowInlineTiming
      ? new WebVttNormalizationError("WebVTT input contains no usable cues.")
      : new SrtNormalizationError("SRT input contains no usable cues.");
  }
  const canonicalCues = cues.map(({ startMs, endMs, text }) => ({
    startMs,
    endMs,
    text,
  }));
  const cueWordTimings = cues.map((cue) =>
    allowInlineTiming && input.source === "youtube-auto"
      ? extractAutoCaptionWordTimings(cue)
      : [],
  );
  const hasWordStarts = cueWordTimings.some((timings) =>
    timings.some((timing) => timing !== undefined),
  );
  // Old cue-only hashes must remain unchanged. Timed versions include the
  // resolved source-ms starts, derived ends and provenance, not raw VTT tags.
  const canonicalIdentity = hasWordStarts
    ? canonicalCues.map((cue, ordinal) => ({
        ...cue,
        wordTimings: cueWordTimings[ordinal]!.map((timing) =>
          timing
            ? {
                startMs: timing.startMs,
                endMs: timing.endMs ?? null,
                endTiming: timing.endTiming ?? null,
              }
            : null,
        ),
      }))
    : canonicalCues;
  const contentSha256 = await sha256Hex(
    new TextEncoder().encode(JSON.stringify(canonicalIdentity)),
  );
  const trackId = await stableUuid(
    `track:${input.videoId}:${input.language}:${input.source}:${input.provider}:${contentSha256}`,
  );
  const segments = await Promise.all(
    canonicalCues.map(async (cue, ordinal) => ({
      id: await stableUuid(
        `segment:${trackId}:${ordinal}:${cue.startMs}:${cue.endMs}:${cue.text}`,
      ),
      trackId,
      ordinal,
      ...cue,
    })),
  );
  const tokens = (
    await Promise.all(
      segments.map(async (segment) => {
        const words = segment.text.match(/\S+/gu) ?? [];
        return Promise.all(
          words.map(async (text, ordinal) => {
            const timing = cueWordTimings[segment.ordinal]?.[ordinal];
            return {
              id: await stableUuid(`token:${segment.id}:${ordinal}:${text}`),
              segmentId: segment.id,
              ordinal,
              text,
              ...(timing ? { startMs: timing.startMs } : {}),
              ...(timing?.endMs !== undefined
                ? { endMs: timing.endMs, endTiming: "derived" as const }
                : {}),
            };
          }),
        );
      }),
    )
  ).flat();
  const transcript = NormalizedTranscriptSchema.parse({
    track: {
      id: trackId,
      videoId: input.videoId,
      language: input.language,
      kind: primaryLanguage(input.language) === "en" ? "english" : "original",
      source: input.source,
      provider: input.provider,
      ...(input.sourceTrackId ? { sourceTrackId: input.sourceTrackId } : {}),
      timingPrecision: hasWordStarts ? "estimated" : "cue",
      schemaVersion: hasWordStarts
        ? Math.max(2, input.schemaVersion ?? 2)
        : (input.schemaVersion ?? 1),
      contentSha256,
      version: input.version ?? 1,
    },
    segments,
    tokens,
  });
  assertOrdered(transcript.segments);
  return transcript;
}

/** Manual subtitle cues and cue-timed translated derivatives can overlap.
 * Direct acquired caption playback retains its existing lookup behavior. */
export function allowsOverlappingCueTiming(track: TranscriptTrack): boolean {
  return (
    track.source === "manual-import" ||
    (track.source === "translated" && track.timingPrecision === "cue")
  );
}

export function segmentAtTime(
  segments: readonly TranscriptSegment[],
  currentMs: number,
  allowOverlap = false,
): TranscriptSegment | undefined {
  let low = 0;
  let high = segments.length - 1;

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const segment = segments[middle];
    if (!segment) return undefined;
    if (currentMs < segment.startMs) high = middle - 1;
    else if (currentMs >= segment.endMs) low = middle + 1;
    else return segment;
  }

  // A shorter overlapping cue may have ended while an earlier cue is
  // still active. The binary search alone can skip that containing cue.
  for (let index = low - 1; allowOverlap && index >= 0; index -= 1) {
    const segment = segments[index]!;
    if (currentMs >= segment.startMs && currentMs < segment.endMs)
      return segment;
  }
  return undefined;
}

export function searchTranscript(
  segments: readonly TranscriptSegment[],
  query: string,
): TranscriptSegment[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return [...segments];
  return segments.filter((segment) =>
    segment.text.toLocaleLowerCase().includes(normalizedQuery),
  );
}

export type TranscriptSearchRange = Readonly<{
  segmentId: string;
  startOffset: number;
  endOffset: number;
}>;

export type TranscriptSearchOccurrence = Readonly<{
  id: string;
  startSegmentId: string;
  startMs: number;
  timingPrecision: "word" | "cue";
  ranges: readonly TranscriptSearchRange[];
}>;

export function searchTranscriptOccurrences(
  transcript: NormalizedTranscript | undefined,
  query: string,
): TranscriptSearchOccurrence[] {
  if (!transcript) return [];
  const normalizedQuery = query
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase();
  if (!normalizedQuery) return [];

  const characters: string[] = [];
  const origins: Array<{ segmentIndex: number; offset: number }> = [];
  let pendingWhitespace = false;
  transcript.segments.forEach((segment, segmentIndex) => {
    if (characters.length) pendingWhitespace = true;
    for (let offset = 0; offset < segment.text.length; offset += 1) {
      const character = segment.text[offset]!;
      if (/\s/u.test(character)) {
        pendingWhitespace = true;
        continue;
      }
      if (pendingWhitespace && characters.length) {
        characters.push(" ");
        origins.push({ segmentIndex, offset });
      }
      pendingWhitespace = false;
      for (const lowerCharacter of character.toLocaleLowerCase()) {
        characters.push(lowerCharacter);
        origins.push({ segmentIndex, offset });
      }
    }
  });

  const normalizedTranscript = characters.join("");
  const occurrences: TranscriptSearchOccurrence[] = [];
  let cursor = 0;
  while (cursor <= normalizedTranscript.length - normalizedQuery.length) {
    const matchStart = normalizedTranscript.indexOf(normalizedQuery, cursor);
    if (matchStart < 0) break;
    const matchEnd = matchStart + normalizedQuery.length;
    const startOrigin = origins[matchStart];
    const endOrigin = origins[matchEnd - 1];
    if (!startOrigin || !endOrigin) break;

    const ranges: TranscriptSearchRange[] = [];
    for (
      let segmentIndex = startOrigin.segmentIndex;
      segmentIndex <= endOrigin.segmentIndex;
      segmentIndex += 1
    ) {
      const segment = transcript.segments[segmentIndex]!;
      ranges.push({
        segmentId: segment.id,
        startOffset:
          segmentIndex === startOrigin.segmentIndex ? startOrigin.offset : 0,
        endOffset:
          segmentIndex === endOrigin.segmentIndex
            ? endOrigin.offset + 1
            : segment.text.length,
      });
    }

    const firstSegment = transcript.segments[startOrigin.segmentIndex]!;
    const segmentTokens = transcript.tokens.filter(
      (token) => token.segmentId === firstSegment.id,
    );
    let tokenCursor = 0;
    const timedToken = segmentTokens.find((token) => {
      const tokenOffset = firstSegment.text.indexOf(token.text, tokenCursor);
      if (tokenOffset < 0) return false;
      tokenCursor = tokenOffset + token.text.length;
      return (
        token.startMs !== undefined &&
        startOrigin.offset >= tokenOffset &&
        startOrigin.offset < tokenOffset + token.text.length
      );
    });
    occurrences.push({
      id: `${matchStart}:${matchEnd}`,
      startSegmentId: firstSegment.id,
      startMs: timedToken?.startMs ?? firstSegment.startMs,
      timingPrecision: timedToken?.startMs === undefined ? "cue" : "word",
      ranges,
    });
    cursor = matchEnd;
  }
  return occurrences;
}

export function transcriptTextForTimeRange(
  transcript: NormalizedTranscript,
  startMs: number,
  endMs: number,
): string {
  return parsedTranscriptTextForTimeRange(
    NormalizedTranscriptSchema.parse(transcript),
    startMs,
    endMs,
  );
}

// Only used with a validated transcript snapshot.
function parsedTranscriptTextForTimeRange(
  parsed: NormalizedTranscript,
  startMs: number,
  endMs: number,
): string {
  if (
    !Number.isSafeInteger(startMs) ||
    !Number.isSafeInteger(endMs) ||
    startMs < 0 ||
    endMs <= startMs
  ) {
    throw new Error("Transcript evidence bounds are invalid.");
  }
  const text = parsed.segments
    .filter((segment) => segment.endMs > startMs && segment.startMs < endMs)
    .map((segment) => segment.text.trim())
    .filter(Boolean)
    .join(" ")
    .trim();
  if (!text) {
    throw new Error("The selected range has no transcript evidence.");
  }
  return text;
}

export function buildClipLanguageEvidence(input: {
  original: NormalizedTranscript;
  english: NormalizedTranscript;
  preferred?: NormalizedTranscript;
  startMs: number;
  endMs: number;
}): ClipLanguageEvidenceV2 {
  const original = validatedTranscript(input.original);
  const english = validatedTranscript(input.english);
  if (!languagesEquivalent(english.track.language, "en")) {
    throw new Error("Clip logging requires a canonical English track.");
  }
  if (
    english.track.id !== original.track.id &&
    english.track.sourceTrackId !== original.track.id
  ) {
    throw new Error("The English track is not linked to the native track.");
  }
  const preferred = input.preferred
    ? validatedTranscript(input.preferred)
    : undefined;
  const includePreferred =
    preferred &&
    !languagesEquivalent(preferred.track.language, "en") &&
    !languagesEquivalent(preferred.track.language, original.track.language);
  if (
    includePreferred &&
    (preferred.track.kind !== "translation" ||
      preferred.track.sourceTrackId !== original.track.id)
  ) {
    throw new Error(
      "The preferred track must be a direct translation of the native track.",
    );
  }
  const snapshot = (
    role: "native" | "english" | "preferred",
    transcript: NormalizedTranscript,
  ) => ({
    role,
    language: transcript.track.language,
    text: parsedTranscriptTextForTimeRange(
      transcript,
      input.startMs,
      input.endMs,
    ),
    trackId: transcript.track.id,
    trackVersion: transcript.track.version,
    ...(transcript.track.sourceTrackId
      ? { sourceTrackId: transcript.track.sourceTrackId }
      : {}),
    timingPrecision: transcript.track.timingPrecision,
  });
  return ClipLanguageEvidenceV2Schema.parse({
    schemaVersion: 2,
    native: snapshot("native", original),
    english: snapshot("english", english),
    ...(includePreferred
      ? { preferred: snapshot("preferred", preferred) }
      : {}),
  });
}

export async function resolvePreferredTranscript(input: {
  preferredLanguage: string;
  original: NormalizedTranscript;
  english: NormalizedTranscript;
  findLocal?: (
    targetLanguage: string,
  ) => Promise<NormalizedTranscript | undefined>;
  findShared?: (
    targetLanguage: string,
  ) => Promise<NormalizedTranscript | undefined>;
  requestTranslation?: (
    targetLanguage: string,
  ) => Promise<NormalizedTranscript | undefined>;
}): Promise<PreferredTranscriptResolution> {
  const preferredLanguage = normalizeLanguageTag(input.preferredLanguage);
  const original = NormalizedTranscriptSchema.parse(input.original);
  const english = NormalizedTranscriptSchema.parse(input.english);
  if (languagesEquivalent(original.track.language, preferredLanguage)) {
    return { state: "ready", source: "original", transcript: original };
  }
  if (languagesEquivalent(preferredLanguage, "en")) {
    if (!languagesEquivalent(english.track.language, "en")) {
      return {
        state: "preferred_translation_unavailable",
        targetLanguage: preferredLanguage,
        reason: "The canonical English track is unavailable.",
      };
    }
    return { state: "ready", source: "english", transcript: english };
  }
  const usable = (candidate: NormalizedTranscript | undefined) => {
    if (!candidate) return undefined;
    const parsed = NormalizedTranscriptSchema.safeParse(candidate);
    if (!parsed.success) return undefined;
    const track = parsed.data.track;
    return track.kind === "translation" &&
      track.sourceTrackId === original.track.id &&
      languagesEquivalent(track.language, preferredLanguage)
      ? parsed.data
      : undefined;
  };
  const local = usable(await input.findLocal?.(preferredLanguage));
  if (local) return { state: "ready", source: "local", transcript: local };
  const shared = usable(await input.findShared?.(preferredLanguage));
  if (shared) return { state: "ready", source: "shared", transcript: shared };
  if (!input.requestTranslation) {
    return { state: "needs_translation", targetLanguage: preferredLanguage };
  }
  try {
    const generated = usable(await input.requestTranslation(preferredLanguage));
    return generated
      ? { state: "ready", source: "generated", transcript: generated }
      : {
          state: "preferred_translation_unavailable",
          targetLanguage: preferredLanguage,
          reason: "The translation provider returned no usable track.",
        };
  } catch (error) {
    return {
      state: "preferred_translation_unavailable",
      targetLanguage: preferredLanguage,
      reason:
        error instanceof Error
          ? error.message
          : "The preferred translation is unavailable.",
    };
  }
}

export type TranscriptSelectionBoundary = {
  segmentId: string;
  tokenId?: string;
};

/** Whitespace-insensitive form used to compare a client's selected text. */
export function normalizeSelectionText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function deriveTranscriptSelection(input: {
  transcript: NormalizedTranscript;
  anchor: TranscriptSelectionBoundary;
  focus: TranscriptSelectionBoundary;
  paddingBeforeMs?: number;
  paddingAfterMs?: number;
  sourceDurationMs?: number;
}): TranscriptSelection {
  const transcript = validatedTranscript(input.transcript);
  const paddingBeforeMs = validNonnegativeInteger(
    input.paddingBeforeMs ?? 0,
    "Selection padding before",
  );
  const paddingAfterMs = validNonnegativeInteger(
    input.paddingAfterMs ?? 0,
    "Selection padding after",
  );
  const sourceDurationMs =
    input.sourceDurationMs === undefined
      ? undefined
      : validPositiveInteger(input.sourceDurationMs, "Source duration");
  const orderedSegments = transcript.segments.toSorted(
    (left, right) => left.ordinal - right.ordinal,
  );
  const segmentIndexes = new Map(
    orderedSegments.map((segment, index) => [segment.id, index]),
  );
  // Index once instead of filtering all 30k tokens for each segment. Preserve
  // the segment order, per-segment ordinal order and original boundary checks.
  const tokensBySegment = new Map<string, TranscriptToken[]>();
  for (const token of transcript.tokens) {
    const bucket = tokensBySegment.get(token.segmentId);
    if (bucket) bucket.push(token);
    else tokensBySegment.set(token.segmentId, [token]);
  }
  const orderedTokens = orderedSegments.flatMap((segment) =>
    (tokensBySegment.get(segment.id) ?? []).toSorted(
      (left, right) => left.ordinal - right.ordinal,
    ),
  );
  const tokenIndexes = new Map(
    orderedTokens.map((token, index) => [token.id, index]),
  );

  const anchor = resolveSelectionBoundary({
    boundary: input.anchor,
    segmentIndexes,
    tokenIndexes,
    tokens: orderedTokens,
  });
  const focus = resolveSelectionBoundary({
    boundary: input.focus,
    segmentIndexes,
    tokenIndexes,
    tokens: orderedTokens,
  });
  const bothBoundariesAreTokens =
    anchor.tokenIndex !== undefined && focus.tokenIndex !== undefined;
  const anchorPosition = bothBoundariesAreTokens
    ? anchor.tokenIndex!
    : anchor.segmentIndex;
  const focusPosition = bothBoundariesAreTokens
    ? focus.tokenIndex!
    : focus.segmentIndex;
  const [rawFirst, rawLast] =
    anchorPosition <= focusPosition ? [anchor, focus] : [focus, anchor];
  const first = bothBoundariesAreTokens
    ? rawFirst
    : { segmentIndex: rawFirst.segmentIndex };
  const last = bothBoundariesAreTokens
    ? rawLast
    : { segmentIndex: rawLast.segmentIndex };
  const firstSegment = orderedSegments[first.segmentIndex]!;
  const lastSegment = orderedSegments[last.segmentIndex]!;
  const firstToken =
    first.tokenIndex === undefined
      ? undefined
      : orderedTokens[first.tokenIndex];
  const lastToken =
    last.tokenIndex === undefined ? undefined : orderedTokens[last.tokenIndex];
  const tokenBounds =
    hasEvidenceBounds(transcript.track, firstToken) &&
    hasEvidenceBounds(transcript.track, lastToken)
      ? { startMs: firstToken.startMs, endMs: lastToken.endMs }
      : undefined;
  const hasDerivedEnd =
    tokenBounds !== undefined && lastToken?.endTiming === "derived";
  const transcriptStartMs = tokenBounds?.startMs ?? firstSegment.startMs;
  // Manual subtitle cues and their cue-only translations can overlap or be nested. Include the entire
  // selected cue range, even if the last cue ends before an earlier one.
  // Keep existing word-timed and acquired-caption selection semantics.
  let cueEndMs = lastSegment.endMs;
  if (
    !tokenBounds &&
    (transcript.track.source === "manual-import" ||
      transcript.track.source === "translated")
  ) {
    for (
      let index = first.segmentIndex;
      index < last.segmentIndex;
      index += 1
    ) {
      cueEndMs = Math.max(cueEndMs, orderedSegments[index]!.endMs);
    }
  }
  const transcriptEndMs = tokenBounds?.endMs ?? cueEndMs;
  const text =
    first.tokenIndex !== undefined && last.tokenIndex !== undefined
      ? orderedTokens
          .slice(first.tokenIndex, last.tokenIndex + 1)
          .map((token) => token.text)
          .join(" ")
      : orderedSegments
          .slice(first.segmentIndex, last.segmentIndex + 1)
          .map((segment) => segment.text)
          .join(" ");
  const unboundedExportEndMs = transcriptEndMs + paddingAfterMs;

  return TranscriptSelectionSchema.parse({
    selectionType: "transcript_range",
    trackId: transcript.track.id,
    transcriptVersion: transcript.track.version,
    firstSegmentId: firstSegment.id,
    lastSegmentId: lastSegment.id,
    ...(firstToken ? { firstTokenId: firstToken.id } : {}),
    ...(lastToken ? { lastTokenId: lastToken.id } : {}),
    transcriptStartMs,
    transcriptEndMs,
    exportStartMs: Math.max(0, transcriptStartMs - paddingBeforeMs),
    exportEndMs:
      sourceDurationMs === undefined
        ? unboundedExportEndMs
        : Math.min(sourceDurationMs, unboundedExportEndMs),
    text,
    timingPrecision: tokenBounds
      ? hasDerivedEnd || transcript.track.timingPrecision === "estimated"
        ? "estimated"
        : "word"
      : transcript.track.timingPrecision === "estimated"
        ? "estimated"
        : "cue",
    ...(hasDerivedEnd ? { endTiming: "derived" as const } : {}),
  });
}

/**
 * Derives exact transcript evidence for a manually marked player range without
 * changing the range's speech classification. A missing strict overlap is an
 * ordinary `undefined` result, never evidence that the range contains no
 * speech.
 */
export function derivePlayerRangeTranscriptAttachment(input: {
  transcript: NormalizedTranscript;
  sourceStartMs: number;
  sourceEndMs: number;
  exportStartMs: number;
  exportEndMs: number;
}): TranscriptSelection | undefined {
  const transcript = NormalizedTranscriptSchema.parse(input.transcript);
  const sourceStartMs = validNonnegativeInteger(
    input.sourceStartMs,
    "Player source start",
  );
  const sourceEndMs = validPositiveInteger(
    input.sourceEndMs,
    "Player source end",
  );
  const exportStartMs = validNonnegativeInteger(
    input.exportStartMs,
    "Player export start",
  );
  const exportEndMs = validPositiveInteger(
    input.exportEndMs,
    "Player export end",
  );
  if (sourceEndMs <= sourceStartMs) {
    throw new Error("Player source end must be after its start.");
  }
  if (exportStartMs > sourceStartMs || exportEndMs < sourceEndMs) {
    throw new Error("Player export bounds must include the source range.");
  }

  const segments = transcript.segments
    .filter(
      (segment) =>
        segment.endMs > sourceStartMs && segment.startMs < sourceEndMs,
    )
    .toSorted((left, right) => left.ordinal - right.ordinal);
  const firstSegment = segments[0];
  const lastSegment = segments.at(-1);
  if (!firstSegment || !lastSegment) return undefined;

  const segmentIds = new Set(segments.map((segment) => segment.id));
  const timedTokens = transcript.tokens
    .filter(
      (token) =>
        segmentIds.has(token.segmentId) &&
        hasEvidenceBounds(transcript.track, token) &&
        token.endMs > sourceStartMs &&
        token.startMs < sourceEndMs,
    )
    .toSorted(
      (left, right) =>
        left.startMs! - right.startMs! || left.ordinal - right.ordinal,
    );
  const firstToken = timedTokens[0];
  const lastToken = timedTokens.at(-1);
  const useWordEvidence = Boolean(firstToken && lastToken);
  const transcriptStartMs = Math.max(
    sourceStartMs,
    useWordEvidence ? firstToken!.startMs! : firstSegment.startMs,
  );
  const transcriptEndMs = Math.min(
    sourceEndMs,
    useWordEvidence
      ? lastToken!.endMs!
      : transcript.track.source === "manual-import" ||
          transcript.track.source === "translated"
        ? segments.reduce(
            (end, segment) => Math.max(end, segment.endMs),
            lastSegment.endMs,
          )
        : lastSegment.endMs,
  );
  if (transcriptEndMs <= transcriptStartMs) return undefined;
  const text = (useWordEvidence ? timedTokens : segments)
    .map((entry) => entry.text.trim())
    .filter(Boolean)
    .join(" ")
    .trim();
  if (!text) return undefined;

  return TranscriptSelectionSchema.parse({
    selectionType: "transcript_range",
    trackId: transcript.track.id,
    transcriptVersion: transcript.track.version,
    firstSegmentId: firstSegment.id,
    lastSegmentId: lastSegment.id,
    ...(useWordEvidence
      ? {
          firstTokenId: firstToken!.id,
          lastTokenId: lastToken!.id,
        }
      : {}),
    transcriptStartMs,
    transcriptEndMs,
    exportStartMs,
    exportEndMs,
    text,
    timingPrecision: useWordEvidence
      ? "word"
      : transcript.track.timingPrecision === "estimated"
        ? "estimated"
        : "cue",
  });
}

export function updateTranscriptSelectionExportBounds(
  selection: TranscriptSelection,
  input: {
    startMs: number;
    endMs: number;
    sourceDurationMs?: number;
  },
): TranscriptSelection {
  const startMs = validNonnegativeInteger(input.startMs, "Export start");
  const endMs = validPositiveInteger(input.endMs, "Export end");
  if (input.sourceDurationMs !== undefined) {
    const sourceDurationMs = validPositiveInteger(
      input.sourceDurationMs,
      "Source duration",
    );
    if (endMs > sourceDurationMs) {
      throw new Error("Export end cannot exceed the source duration.");
    }
  }
  return TranscriptSelectionSchema.parse({
    ...TranscriptSelectionSchema.parse(selection),
    exportStartMs: startMs,
    exportEndMs: endMs,
  });
}

type ResolvedSelectionBoundary = {
  segmentIndex: number;
  tokenIndex?: number;
};

function resolveSelectionBoundary(input: {
  boundary: TranscriptSelectionBoundary;
  segmentIndexes: ReadonlyMap<string, number>;
  tokenIndexes: ReadonlyMap<string, number>;
  tokens: readonly TranscriptToken[];
}): ResolvedSelectionBoundary {
  const segmentIndex = input.segmentIndexes.get(input.boundary.segmentId);
  if (segmentIndex === undefined) {
    throw new Error(`Unknown transcript segment ${input.boundary.segmentId}.`);
  }
  if (!input.boundary.tokenId) return { segmentIndex };
  const tokenIndex = input.tokenIndexes.get(input.boundary.tokenId);
  const token = tokenIndex === undefined ? undefined : input.tokens[tokenIndex];
  if (!token || token.segmentId !== input.boundary.segmentId) {
    throw new Error(
      `Transcript token ${input.boundary.tokenId} does not belong to segment ${input.boundary.segmentId}.`,
    );
  }
  return { segmentIndex, tokenIndex: tokenIndex! };
}

function validNonnegativeInteger(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a nonnegative integer.`);
  }
  return value;
}

function validPositiveInteger(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}

export function transcriptToSrt(transcript: NormalizedTranscript): string {
  const normalized = NormalizedTranscriptSchema.parse(transcript);
  return serializeSrtCues(normalized.segments);
}

export type ClipRelativeSrtCue = {
  startMs: number;
  endMs: number;
  text: string;
};

export class SrtValidationError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(
    message: string,
    options: { code?: string; retryable?: boolean } = {},
  ) {
    super(message);
    this.name = "SrtValidationError";
    this.code = options.code ?? "srt_invalid";
    this.retryable = options.retryable ?? true;
  }
}

/**
 * Produces source-order cues for exactly one export range. Source transcript
 * timing remains untouched; only the returned sidecar representation is
 * clipped and shifted to zero.
 */
export function deriveClipRelativeSrtCues(input: {
  transcript: NormalizedTranscript;
  startMs: number;
  endMs: number;
  missingCue?: { code: string; message: string };
}): ClipRelativeSrtCue[] {
  const transcript = NormalizedTranscriptSchema.parse(input.transcript);
  assertOrdered(transcript.segments);
  assertSrtBounds(input.startMs, input.endMs, "export range");
  const cues = transcript.segments
    .filter(
      (segment) =>
        segment.endMs > input.startMs && segment.startMs < input.endMs,
    )
    .map((segment) => ({
      startMs: Math.max(segment.startMs, input.startMs) - input.startMs,
      endMs: Math.min(segment.endMs, input.endMs) - input.startMs,
      text: segment.text.trim(),
      ordinal: segment.ordinal,
    }))
    .toSorted(
      (left, right) =>
        left.startMs - right.startMs ||
        left.endMs - right.endMs ||
        left.ordinal - right.ordinal,
    )
    .map(({ ordinal: _ordinal, ...cue }) => cue);
  if (cues.length === 0) {
    throw new SrtValidationError(
      input.missingCue?.message ??
        "The verified English transcript has no cue in the resolved export range. Adjust the range or retry after verifying the transcript.",
      { code: input.missingCue?.code ?? "english_subtitle_cue_missing" },
    );
  }
  validateClipRelativeSrtCues(cues, input.endMs - input.startMs);
  return cues;
}

export function serializeSrtCues(cues: readonly ClipRelativeSrtCue[]): string {
  if (cues.length === 0) {
    throw new SrtValidationError("SRT output requires at least one cue.", {
      code: "srt_empty",
    });
  }
  return cues
    .map((cue, index) => {
      assertSrtCueText(cue.text);
      return `${index + 1}\n${srtTimestamp(cue.startMs)} --> ${srtTimestamp(cue.endMs)}\n${cue.text.trim()}\n`;
    })
    .join("\n");
}

export function clipRelativeSrt(input: {
  transcript: NormalizedTranscript;
  startMs: number;
  endMs: number;
}): string {
  return serializeSrtCues(
    deriveClipRelativeSrtCues({
      ...input,
      missingCue: {
        code: "srt_empty",
        message: "Required transcript has no cues in the clip range.",
      },
    }),
  );
}

export function parseSrt(input: string | Uint8Array): ClipRelativeSrtCue[] {
  let source: string;
  try {
    source =
      typeof input === "string"
        ? input
        : new TextDecoder("utf-8", { fatal: true }).decode(input);
  } catch {
    throw new SrtValidationError("SRT content is not valid UTF-8.", {
      code: "srt_invalid_utf8",
      retryable: false,
    });
  }
  if (new TextEncoder().encode(source).byteLength > 20 * 1024 * 1024) {
    throw new SrtValidationError("SRT content exceeds the 20 MB limit.", {
      code: "srt_too_large",
      retryable: false,
    });
  }
  const blocks = source
    .replace(/^\uFEFF/, "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .trim()
    .split(/\n{2,}/u);
  if (blocks.length === 0 || (blocks.length === 1 && !blocks[0])) {
    throw new SrtValidationError("SRT content contains no cues.", {
      code: "srt_empty",
      retryable: false,
    });
  }
  if (blocks.length > maxWebVttCues) {
    throw new SrtValidationError("SRT content contains too many cues.", {
      code: "srt_too_many_cues",
      retryable: false,
    });
  }
  return blocks.map((block, index) => parseSrtBlock(block, index + 1));
}

export function validateClipRelativeSrtCues(
  cues: readonly ClipRelativeSrtCue[],
  renderedDurationMs: number,
): void {
  if (!Number.isSafeInteger(renderedDurationMs) || renderedDurationMs <= 0) {
    throw new SrtValidationError("Verified rendered duration is invalid.", {
      code: "subtitle_rendered_duration_invalid",
      retryable: false,
    });
  }
  if (cues.length === 0) {
    throw new SrtValidationError("SRT output requires at least one cue.", {
      code: "srt_empty",
      retryable: false,
    });
  }
  let previousStartMs = -1;
  for (const cue of cues) {
    assertSrtBounds(cue.startMs, cue.endMs, "SRT cue");
    assertSrtCueText(cue.text);
    if (cue.startMs < previousStartMs) {
      throw new SrtValidationError("SRT cue ordering is invalid.", {
        code: "srt_order_invalid",
        retryable: false,
      });
    }
    if (cue.endMs > renderedDurationMs) {
      throw new SrtValidationError(
        "SRT cue timing exceeds the verified rendered duration.",
        { code: "srt_out_of_range", retryable: false },
      );
    }
    previousStartMs = cue.startMs;
  }
}

/** The words playback can follow. Once some are measured, only those are: a
 * kept caption start can overlap its measured neighbours. */
export function timedTranscriptTokens(
  tokens: readonly TranscriptToken[],
): Array<TranscriptToken & { startMs: number; endMs: number }> {
  const aligned = tokens.some((token) => token.alignmentStatus === "acoustic");
  return tokens
    .filter(
      (token): token is TranscriptToken & { startMs: number; endMs: number } =>
        token.startMs !== undefined &&
        token.endMs !== undefined &&
        (!aligned || token.alignmentStatus === "acoustic"),
    )
    .toSorted((left, right) => left.startMs - right.startMs);
}

export type TranscriptNavigationToken = Omit<
  TranscriptToken,
  "startMs" | "endMs"
> & {
  startMs: number;
  endMs: number;
  timingPrecision: "word" | "estimated";
};

/**
 * Builds playback-only word navigation bounds without changing canonical
 * transcript evidence. Persisted word starts stay exact. Untimed tokens divide
 * their owning cue into deterministic integer slots and remain explicitly
 * estimated.
 */
export function transcriptNavigationTokens(
  segments: readonly TranscriptSegment[],
  tokens: readonly TranscriptToken[],
): TranscriptNavigationToken[] {
  const tokensBySegment = new Map<string, TranscriptToken[]>();
  for (const token of tokens) {
    const grouped = tokensBySegment.get(token.segmentId) ?? [];
    grouped.push(token);
    tokensBySegment.set(token.segmentId, grouped);
  }

  const segmentOrder = new Map(
    segments.map((segment, index) => [segment.id, index]),
  );
  const navigationTokens = segments.flatMap((segment) => {
    const segmentTokens = (tokensBySegment.get(segment.id) ?? []).toSorted(
      (left, right) => left.ordinal - right.ordinal,
    );
    const tokenCount = segmentTokens.length;
    if (tokenCount === 0) return [];
    const durationMs = segment.endMs - segment.startMs;

    return segmentTokens.map((token, index) => {
      const estimatedStartMs = Math.min(
        segment.endMs - 1,
        segment.startMs + Math.floor((durationMs * index) / tokenCount),
      );
      const estimatedEndMs = Math.min(
        segment.endMs,
        Math.max(
          estimatedStartMs + 1,
          segment.startMs + Math.floor((durationMs * (index + 1)) / tokenCount),
        ),
      );
      if (token.startMs === undefined) {
        return {
          ...token,
          startMs: estimatedStartMs,
          endMs: estimatedEndMs,
          timingPrecision: "estimated" as const,
        };
      }
      return {
        ...token,
        startMs: token.startMs,
        endMs: token.endMs ?? Math.max(token.startMs + 1, estimatedEndMs),
        timingPrecision: "word" as const,
      };
    });
  });

  return navigationTokens.toSorted(
    (left, right) =>
      left.startMs - right.startMs ||
      (segmentOrder.get(left.segmentId) ?? Number.MAX_SAFE_INTEGER) -
        (segmentOrder.get(right.segmentId) ?? Number.MAX_SAFE_INTEGER) ||
      left.ordinal - right.ordinal,
  );
}

export function tokenAtTime(
  tokens: readonly (TranscriptToken & { startMs: number; endMs: number })[],
  currentMs: number,
): (TranscriptToken & { startMs: number; endMs: number }) | undefined {
  let low = 0;
  let high = tokens.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const token = tokens[middle];
    if (!token) return undefined;
    if (currentMs < token.startMs) high = middle - 1;
    else if (currentMs >= token.endMs) low = middle + 1;
    else return token;
  }
  return undefined;
}

export type VirtualWindow = {
  startIndex: number;
  endIndex: number;
  offsetTop: number;
  totalHeight: number;
};

export function transcriptVirtualWindow(input: {
  itemCount: number;
  scrollTop: number;
  viewportHeight: number;
  rowHeight: number;
  overscan?: number;
}): VirtualWindow {
  const itemCount = Math.max(0, Math.floor(input.itemCount));
  const rowHeight = Math.max(1, input.rowHeight);
  const overscan = Math.max(0, Math.floor(input.overscan ?? 5));
  const firstVisible = Math.floor(Math.max(0, input.scrollTop) / rowHeight);
  const visibleCount = Math.ceil(Math.max(0, input.viewportHeight) / rowHeight);
  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(itemCount, firstVisible + visibleCount + overscan);
  return {
    startIndex,
    endIndex,
    offsetTop: startIndex * rowHeight,
    totalHeight: itemCount * rowHeight,
  };
}

function assertOrdered(segments: readonly TranscriptSegment[]) {
  for (let index = 0; index < segments.length; index += 1) {
    const current = segments[index]!;
    const previous = segments[index - 1];
    if (current.ordinal !== index) {
      throw new Error("Transcript segment ordinals must be contiguous.");
    }
    if (previous && current.startMs < previous.startMs) {
      throw new Error("Transcript segments must be ordered by source time.");
    }
  }
}

const manualTimedImportMaxBytes = 20 * 1024 * 1024;
const manualTimedImportMaxCues = 100_000;
const manualTimedImportMaxCueTextBytes = 20_000;
const manualTimedImportMaxTotalTextBytes = 10 * 1024 * 1024;

function parseStrictManualTimedText(
  bytes: Uint8Array,
  format: ManualTimedTranscriptImportFormat,
  durationMs: number,
): ClipRelativeSrtCue[] {
  if (bytes.byteLength === 0) {
    throw new ManualTimedTranscriptImportError("manual_import_empty");
  }
  if (bytes.byteLength > manualTimedImportMaxBytes) {
    throw new ManualTimedTranscriptImportError("manual_import_too_large");
  }
  let cues: ClipRelativeSrtCue[];
  if (format === "srt") {
    try {
      cues = parseSrt(bytes);
    } catch (error) {
      if (error instanceof SrtValidationError) {
        if (error.code === "srt_invalid_utf8") {
          throw new ManualTimedTranscriptImportError(
            "manual_import_invalid_utf8",
          );
        }
        if (error.code === "srt_too_large") {
          throw new ManualTimedTranscriptImportError("manual_import_too_large");
        }
        if (error.code === "srt_empty") {
          throw new ManualTimedTranscriptImportError("manual_import_empty");
        }
        if (error.code === "srt_too_many_cues") {
          throw new ManualTimedTranscriptImportError(
            "manual_import_too_many_cues",
          );
        }
      }
      throw new ManualTimedTranscriptImportError(
        "manual_import_invalid_format",
      );
    }
  } else if (format === "vtt") {
    try {
      cues = parseWebVtt(decodeCaption(bytes, "WebVTT")).map(
        ({ startMs, endMs, text }) => ({ startMs, endMs, text }),
      );
    } catch (error) {
      if (
        error instanceof WebVttNormalizationError &&
        error.message.includes("not valid UTF-8")
      ) {
        throw new ManualTimedTranscriptImportError(
          "manual_import_invalid_utf8",
        );
      }
      throw new ManualTimedTranscriptImportError(
        "manual_import_invalid_format",
      );
    }
  } else {
    throw new ManualTimedTranscriptImportError("manual_import_invalid_format");
  }
  if (cues.length === 0) {
    throw new ManualTimedTranscriptImportError("manual_import_empty");
  }
  if (cues.length > manualTimedImportMaxCues) {
    throw new ManualTimedTranscriptImportError("manual_import_too_many_cues");
  }
  let totalTextBytes = 0;
  for (let index = 0; index < cues.length; index += 1) {
    const cue = cues[index]!;
    const previous = cues[index - 1];
    if (!cue.text.trim() || cue.text.includes("\0")) {
      throw new ManualTimedTranscriptImportError(
        "manual_import_invalid_format",
      );
    }
    const cueTextBytes = new TextEncoder().encode(cue.text).byteLength;
    if (cueTextBytes > manualTimedImportMaxCueTextBytes) {
      throw new ManualTimedTranscriptImportError(
        "manual_import_cue_text_too_large",
      );
    }
    totalTextBytes += cueTextBytes;
    if (totalTextBytes > manualTimedImportMaxTotalTextBytes) {
      throw new ManualTimedTranscriptImportError(
        "manual_import_total_text_too_large",
      );
    }
    if (cue.startMs < 0 || cue.endMs <= cue.startMs || cue.endMs > durationMs) {
      throw new ManualTimedTranscriptImportError(
        "manual_import_cue_out_of_bounds",
      );
    }
    if (previous && cue.startMs < previous.startMs) {
      throw new ManualTimedTranscriptImportError(
        "manual_import_cue_order_invalid",
      );
    }
  }
  return cues;
}

async function normalizeManualTimedTrack(input: {
  importId: string;
  videoId: string;
  language: string;
  role: "original" | "english";
  sourceTrackId?: string;
  cues: readonly ClipRelativeSrtCue[];
  schemaVersion: number;
  version: number;
}): Promise<NormalizedTranscript> {
  const canonicalCues = input.cues.map((cue, ordinal) => ({
    ordinal,
    startMs: cue.startMs,
    endMs: cue.endMs,
    text: cue.text.trim(),
  }));
  const contentSha256 = await sha256Hex(
    new TextEncoder().encode(JSON.stringify(canonicalCues)),
  );
  const trackId = await stableUuid(
    `manual-import:${input.importId}:${input.role}:${input.videoId}:${input.language}:${contentSha256}`,
  );
  const segments = await Promise.all(
    canonicalCues.map(async (cue) => ({
      id: await stableUuid(
        `manual-import-segment:${trackId}:${cue.ordinal}:${cue.startMs}:${cue.endMs}:${cue.text}`,
      ),
      trackId,
      ...cue,
    })),
  );
  const tokens = (
    await Promise.all(
      segments.map(async (segment) =>
        Promise.all(
          (segment.text.match(/\S+/gu) ?? []).map(async (text, ordinal) => ({
            id: await stableUuid(
              `manual-import-token:${segment.id}:${ordinal}:${text}`,
            ),
            segmentId: segment.id,
            ordinal,
            text,
          })),
        ),
      ),
    )
  ).flat();
  const transcript = NormalizedTranscriptSchema.parse({
    track: {
      id: trackId,
      videoId: input.videoId,
      language: input.language,
      kind: input.role,
      source: "manual-import",
      provider: "researcher-timed-import",
      ...(input.sourceTrackId ? { sourceTrackId: input.sourceTrackId } : {}),
      timingPrecision: "cue",
      schemaVersion: input.schemaVersion,
      contentSha256,
      version: input.version,
    },
    segments,
    tokens,
  });
  assertOrdered(transcript.segments);
  return transcript;
}

function manualTimedImportErrorMessage(
  code: ManualTimedTranscriptImportError["code"],
) {
  switch (code) {
    case "manual_import_invalid_language":
      return "The confirmed source language is not eligible for bilingual import.";
    case "manual_import_invalid_duration":
      return "A verified positive video duration is required for timed import.";
    case "manual_import_invalid_utf8":
      return "A timed transcript is not valid UTF-8.";
    case "manual_import_too_large":
      return "A timed transcript exceeds the 20 MB limit.";
    case "manual_import_empty":
      return "A timed transcript contains no cues.";
    case "manual_import_too_many_cues":
      return "A timed transcript contains too many cues.";
    case "manual_import_cue_text_too_large":
      return "A timed transcript cue contains too much text.";
    case "manual_import_total_text_too_large":
      return "A timed transcript contains too much cue text.";
    case "manual_import_cue_order_invalid":
      return "Timed transcript cues must be in strict source order.";
    case "manual_import_cue_out_of_bounds":
      return "Timed transcript cues must stay within the verified video duration.";
    default:
      return "The timed transcript format is invalid.";
  }
}

function srtTimestamp(milliseconds: number) {
  const hours = Math.floor(milliseconds / 3_600_000);
  const minutes = Math.floor((milliseconds % 3_600_000) / 60_000);
  const seconds = Math.floor((milliseconds % 60_000) / 1_000);
  const millis = milliseconds % 1_000;
  return `${hours.toString().padStart(2, "0")}:${minutes
    .toString()
    .padStart(2, "0")}:${seconds.toString().padStart(2, "0")},${millis
    .toString()
    .padStart(3, "0")}`;
}

function parseSrtBlock(
  block: string,
  expectedIndex: number,
): ClipRelativeSrtCue {
  const lines = block.split("\n");
  const index = Number(lines.shift());
  if (!Number.isSafeInteger(index) || index !== expectedIndex) {
    throw new SrtValidationError("SRT cue indexes must be contiguous.", {
      code: "srt_index_invalid",
      retryable: false,
    });
  }
  const timing = lines.shift();
  const match =
    timing === undefined
      ? undefined
      : /^(\d{2,}):([0-5]\d):([0-5]\d),(\d{3})\s+-->\s+(\d{2,}):([0-5]\d):([0-5]\d),(\d{3})$/u.exec(
          timing,
        );
  if (!match) {
    throw new SrtValidationError("SRT cue timing is malformed.", {
      code: "srt_timing_invalid",
      retryable: false,
    });
  }
  const startMs = srtMilliseconds(match.slice(1, 5));
  const endMs = srtMilliseconds(match.slice(5, 9));
  const text = lines.join("\n").trim();
  assertSrtBounds(startMs, endMs, "SRT cue");
  assertSrtCueText(text);
  return { startMs, endMs, text };
}

function srtMilliseconds(parts: readonly string[]) {
  const [hours, minutes, seconds, milliseconds] = parts.map(Number);
  const value =
    hours! * 3_600_000 + minutes! * 60_000 + seconds! * 1_000 + milliseconds!;
  if (!Number.isSafeInteger(value)) {
    throw new SrtValidationError("SRT cue timing is invalid.", {
      code: "srt_timing_invalid",
      retryable: false,
    });
  }
  return value;
}

function assertSrtBounds(startMs: number, endMs: number, label: string) {
  if (
    !Number.isSafeInteger(startMs) ||
    !Number.isSafeInteger(endMs) ||
    startMs < 0 ||
    endMs <= startMs
  ) {
    throw new SrtValidationError(`Invalid ${label} bounds.`, {
      code: "srt_timing_invalid",
      retryable: false,
    });
  }
}

function assertSrtCueText(text: string) {
  if (!text.trim() || text.includes("\0")) {
    throw new SrtValidationError("SRT cue text is invalid.", {
      code: "srt_text_invalid",
      retryable: false,
    });
  }
}

function decodeCaption(input: string | Uint8Array, format: "WebVTT" | "SRT") {
  const NormalizationError =
    format === "WebVTT" ? WebVttNormalizationError : SrtNormalizationError;
  const byteLength =
    typeof input === "string"
      ? new TextEncoder().encode(input).byteLength
      : input.byteLength;
  if (byteLength > maxWebVttBytes) {
    throw new NormalizationError(`${format} input exceeds the 20 MB limit.`);
  }
  try {
    return typeof input === "string"
      ? input
      : new TextDecoder("utf-8", { fatal: true }).decode(input);
  } catch {
    throw new NormalizationError(`${format} input is not valid UTF-8.`);
  }
}

function parseAcquiredSrt(input: string): ParsedCue[] {
  const blocks = input
    .replace(/^\uFEFF/u, "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .split(/\n(?:[\t ]*\n)+/u);
  const cues: ParsedCue[] = [];
  let parsedCueCount = 0;
  for (const rawBlock of blocks) {
    const block = rawBlock.trim();
    if (!block) continue;
    const cueNumber = ++parsedCueCount;
    if (cueNumber > maxWebVttCues) {
      throw new SrtNormalizationError(
        "SRT input exceeds the 100,000 cue limit.",
      );
    }
    const [index, timing, ...rawLines] = block.split("\n");
    if (
      !index ||
      !/^\d+$/u.test(index.trim()) ||
      !Number.isSafeInteger(Number(index)) ||
      Number(index) < 1
    ) {
      throw new SrtNormalizationError(
        `SRT cue ${cueNumber} has an invalid index.`,
      );
    }
    const match =
      /^(\d{2,}):([0-5]\d):([0-5]\d),(\d{3})\s+-->\s+(\d{2,}):([0-5]\d):([0-5]\d),(\d{3})(?:\s+.*)?$/u.exec(
        timing?.trim() ?? "",
      );
    if (!match) {
      throw new SrtNormalizationError(
        `SRT cue ${cueNumber} has invalid timing.`,
      );
    }
    let startMs: number;
    let endMs: number;
    try {
      startMs = srtMilliseconds(match.slice(1, 5));
      endMs = srtMilliseconds(match.slice(5, 9));
      assertSrtBounds(startMs, endMs, "SRT cue");
    } catch (error) {
      if (!(error instanceof SrtValidationError)) throw error;
      throw new SrtNormalizationError(
        `SRT cue ${cueNumber} has invalid bounds.`,
      );
    }
    // SRT carries cue bounds, never VTT inline word-timing markers.
    const lines = normalizeCueLines(rawLines).map((line) => ({
      ...line,
      hasInlineTiming: false,
    }));
    const text = lines.map((line) => line.text).join("\n");
    if (!text) continue;
    cues.push({
      inputOrdinal: cues.length,
      startMs,
      endMs,
      text,
      lines,
      rawLines,
    });
  }
  if (!cues.length) {
    throw new SrtNormalizationError("SRT input contains no usable cues.");
  }
  return cues;
}

function parseWebVtt(input: string): ParsedCue[] {
  const normalized = input
    .replace(/^\uFEFF/, "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n");
  const lines = normalized.split("\n");
  const header = lines.shift();
  if (!header || !/^WEBVTT(?:[\t ].*)?$/.test(header)) {
    throw new WebVttNormalizationError("WebVTT header is missing or invalid.");
  }
  while (/^(?:Kind|Language):[\t ]*\S/u.test(lines[0] ?? "")) {
    lines.shift();
  }
  const firstSeparator = lines.findIndex((line) => line.trim() === "");
  const headerMetadata =
    firstSeparator >= 0 ? lines.slice(0, firstSeparator) : [];
  const bodyLines =
    firstSeparator >= 0 && headerMetadata.every((line) => !line.includes("-->"))
      ? lines.slice(firstSeparator + 1)
      : lines;
  const blocks = bodyLines.join("\n").split(/\n{2,}/u);
  const cues: ParsedCue[] = [];
  let parsedCueCount = 0;
  for (const rawBlock of blocks) {
    const block = rawBlock.trim();
    if (!block) continue;
    const blockLines = block.split("\n");
    const first = blockLines[0]!.trim();
    if (/^(?:NOTE(?:[\t ].*)?|STYLE|REGION)$/u.test(first)) continue;
    const cueNumber = ++parsedCueCount;
    if (parsedCueCount > maxWebVttCues) {
      throw new WebVttNormalizationError(
        "WebVTT input exceeds the 100,000 cue limit.",
      );
    }
    const timingIndex = first.includes("-->") ? 0 : 1;
    const timing = blockLines[timingIndex]?.trim();
    if (!timing || !timing.includes("-->")) {
      throw new WebVttNormalizationError(
        `WebVTT cue ${cueNumber} has no timing line.`,
      );
    }
    const match = /^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/u.exec(timing);
    if (!match?.[1] || !match[2]) {
      throw new WebVttNormalizationError(
        `WebVTT cue ${cueNumber} has invalid timing.`,
      );
    }
    const startMs = parseWebVttTimestamp(match[1]);
    const endMs = parseWebVttTimestamp(match[2]);
    if (endMs <= startMs) {
      throw new WebVttNormalizationError(
        `WebVTT cue ${cueNumber} must end after it starts.`,
      );
    }
    const rawLines = blockLines.slice(timingIndex + 1);
    const lines = normalizeCueLines(rawLines);
    const text = lines.map((line) => line.text).join("\n");
    // YouTube automatic captions emit empty transition cues between rolling
    // lines. They carry no transcript content, so ignore them while retaining
    // strict validation for timing and for files with no usable cues at all.
    if (!text) continue;
    cues.push({
      inputOrdinal: cues.length,
      startMs,
      endMs,
      text,
      lines,
      rawLines,
    });
  }
  if (cues.length === 0) {
    throw new WebVttNormalizationError("WebVTT input contains no usable cues.");
  }
  return cues;
}

function parseWebVttTimestamp(timestamp: string) {
  const match = /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/u.exec(timestamp);
  if (!match?.[2] || !match[3] || !match[4]) {
    throw new WebVttNormalizationError(
      `Invalid WebVTT timestamp: ${timestamp.slice(0, 80)}`,
    );
  }
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const milliseconds = Number(match[4]);
  const total = ((hours * 60 + minutes) * 60 + seconds) * 1_000 + milliseconds;
  if (!Number.isSafeInteger(total)) {
    throw new WebVttNormalizationError("WebVTT timestamp is too large.");
  }
  return total;
}

const inlineTimestampTag = /<(?:\d{2,}:)?[0-5]\d:[0-5]\d\.\d{3}>/u;

function normalizeCueLines(lines: readonly string[]): ParsedCueLine[] {
  return lines
    .map((line, rawIndex) => ({
      rawIndex,
      text: decodeCueEntities(line.replaceAll(/<[^>]*>/gu, ""))
        .replaceAll(/[\t ]+/gu, " ")
        .trim(),
      hasInlineTiming: inlineTimestampTag.test(line),
    }))
    .filter((line) => line.text.length > 0);
}

/**
 * YouTube automatic captions are a rolling two-line display: every window
 * repeats the previously displayed line above the newly spoken one, and a
 * ~10 ms "settle" cue repeats the new line alone. Keeping those windows
 * verbatim stores each spoken line about three times.
 *
 * A window's leading lines are dropped when they match the trailing lines of
 * the previous raw cue's display, but only if their windows touch or overlap.
 * A cue left with nothing new is a settle cue and is dropped. A line carrying
 * inline word timestamps is always newly spoken, so a speaker's genuine
 * repetition is retained. Cue bounds keep the provider's window timing;
 * retained inline markers are still available to normalize unambiguous word starts.
 */
function mergeRollingAutoCaptionCues(cues: readonly ParsedCue[]): ParsedCue[] {
  const merged: ParsedCue[] = [];
  let previousCue: ParsedCue | undefined;
  for (const cue of cues) {
    const previousDisplay =
      previousCue && cue.startMs <= previousCue.endMs ? previousCue.lines : [];
    let carried = 0;
    for (
      let length = Math.min(cue.lines.length, previousDisplay.length);
      length > 0;
      length -= 1
    ) {
      const head = cue.lines.slice(0, length);
      const tail = previousDisplay.slice(previousDisplay.length - length);
      if (
        head.every(
          (line, index) =>
            !line.hasInlineTiming && line.text === tail[index]!.text,
        )
      ) {
        carried = length;
        break;
      }
    }
    previousCue = cue;
    const lines = cue.lines.slice(carried);
    if (lines.length === 0) continue;
    merged.push({
      ...cue,
      inputOrdinal: merged.length,
      lines,
      rawLines:
        carried > 0 ? cue.rawLines.slice(lines[0]!.rawIndex) : cue.rawLines,
      text: lines.map((line) => line.text).join("\n"),
    });
  }
  return merged;
}

/**
 * A YouTube auto-caption inline timestamp identifies one word only when its
 * span renders as exactly one normalized token. No interpolation is allowed.
 * Cue-start anchoring is restricted to a single initial word preceding the
 * first inline timestamp; otherwise ordinary cues remain entirely untimed.
 */
function extractAutoCaptionWordTimings(
  cue: ParsedCue,
): Array<AutoWordTiming | undefined> {
  const words = cue.text.match(/\S+/gu) ?? [];
  const raw = cue.rawLines.join("\n");
  const markers: Array<{ rawOffset: number; startMs: number }> = [];
  let stripped = "";
  let cursor = 0;
  for (const tag of raw.matchAll(/<[^>]*>/gu)) {
    stripped += raw.slice(cursor, tag.index);
    const timestamp = tag[0].slice(1, -1);
    if (/^(?:(?:\d{2,}):)?[0-5]\d:[0-5]\d\.\d{3}$/u.test(timestamp)) {
      try {
        markers.push({
          rawOffset: stripped.length,
          startMs: parseWebVttTimestamp(timestamp),
        });
      } catch {
        // An invalid inline tag cannot establish word timing. Cue timing is
        // still valid, so don't reject or mislabel the whole transcript.
      }
    }
    cursor = tag.index! + tag[0].length;
  }
  if (markers.length === 0) return words.map(() => undefined);
  stripped += raw.slice(cursor);

  const decoded = decodeCueEntities(stripped);
  const decodedWords = [...decoded.matchAll(/\S+/gu)].map((match) => ({
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
  // Refuse timing if decoding/markup would assign a marker to a different
  // token than the existing normalizer emits.
  if (
    decodedWords.length !== words.length ||
    decodedWords.some((word, ordinal) => word.text !== words[ordinal])
  ) {
    return words.map(() => undefined);
  }

  let lastRawOffset = 0;
  let decodedPieces = "";
  const resolved = markers.map((marker) => {
    decodedPieces += decodeCueEntities(
      stripped.slice(lastRawOffset, marker.rawOffset),
    );
    lastRawOffset = marker.rawOffset;
    return { offset: decodedPieces.length, startMs: marker.startMs };
  });
  decodedPieces += decodeCueEntities(stripped.slice(lastRawOffset));
  // Markers splitting an entity are ambiguous: decoding individual pieces
  // would otherwise shift the marker to a different rendered word.
  if (decodedPieces !== decoded) return words.map(() => undefined);

  const offsetCounts = new Map<number, number>();
  for (const marker of resolved) {
    offsetCounts.set(marker.offset, (offsetCounts.get(marker.offset) ?? 0) + 1);
  }
  const spans = [
    {
      from: 0,
      to: resolved[0]!.offset,
      startMs: cue.startMs,
      duplicate: false,
    },
    ...resolved.map((marker, ordinal) => ({
      from: marker.offset,
      to: resolved[ordinal + 1]?.offset ?? decoded.length,
      startMs: marker.startMs,
      duplicate: (offsetCounts.get(marker.offset) ?? 0) > 1,
    })),
  ];

  const starts: Array<number | undefined> = words.map(() => undefined);
  let lastStartMs = -1;
  let wordIndex = 0;
  for (const span of spans) {
    while (decodedWords[wordIndex] && decodedWords[wordIndex]!.end <= span.from)
      wordIndex += 1;
    const word = decodedWords[wordIndex];
    const nextWord = decodedWords[wordIndex + 1];
    if (
      span.duplicate ||
      span.startMs < cue.startMs ||
      span.startMs >= cue.endMs ||
      span.startMs <= lastStartMs ||
      !word ||
      word.start < span.from ||
      word.end > span.to ||
      (nextWord !== undefined && nextWord.start < span.to)
    )
      continue;
    starts[wordIndex] = span.startMs;
    lastStartMs = span.startMs;
  }

  return starts.map((startMs, ordinal) => {
    if (startMs === undefined) return undefined;
    const endMs = deriveAutoWordEndMs(startMs, starts[ordinal + 1], cue.endMs);
    return endMs === undefined
      ? { startMs }
      : { startMs, endMs, endTiming: "derived" };
  });
}

function deriveAutoWordEndMs(
  startMs: number,
  nextWordStartMs: number | undefined,
  cueEndMs: number,
): number | undefined {
  const endMs = Math.min(nextWordStartMs ?? Infinity, startMs + 500, cueEndMs);
  return endMs > startMs ? endMs : undefined;
}

function decodeCueEntities(text: string) {
  const named: Record<string, string> = {
    amp: "&",
    gt: ">",
    lt: "<",
    lrm: "\u200e",
    nbsp: "\u00a0",
    rlm: "\u200f",
  };
  return text.replaceAll(
    /&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/giu,
    (
      entity,
      decimal: string | undefined,
      hex: string | undefined,
      name: string | undefined,
    ) => {
      try {
        if (decimal) return String.fromCodePoint(Number(decimal));
        if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
        return name ? (named[name.toLowerCase()] ?? entity) : entity;
      } catch {
        return entity;
      }
    },
  );
}

function primaryLanguage(language: string) {
  return language.trim().toLowerCase().replaceAll("_", "-").split("-")[0];
}

async function sha256Hex(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes));
  return [...new Uint8Array(digest)]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
}

async function stableUuid(seed: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)),
  ).slice(0, 16);
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = [...digest]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Bounded literal matcher for retained, non-video text. Coordinates are
 * normalized term offsets (not UTF-16 positions). Timed cues use real bounds
 * for alias overlap, retaining repeated occurrences of the same alias. */
export type TextKeywordOccurrence = {
  keywordId: string;
  aliasId: string;
  firstTerm: number;
  endTerm: number;
  startMs?: number;
  endMs?: number;
};
export const MaxKeywordTextCharacters = 2_000_000;
const MaxKeywordTextMatches = 100_000;
export function scanKeywordText(
  text: string | readonly { text: string; startMs: number; endMs: number }[],
  language: string | undefined,
  aliases: readonly ProjectKeywordScanAliasInput[],
): TextKeywordOccurrence[] {
  const sections = typeof text === "string" ? [{ text }] : text;
  if (
    sections.reduce((n, section) => n + section.text.length, 0) >
    MaxKeywordTextCharacters
  )
    throw new Error("Keyword text exceeds the scanning limit.");
  const terms = sections.flatMap((section, segment) =>
    keywordTerms(section.text).map((term) => ({
      term,
      segment,
      ...("startMs" in section
        ? { startMs: section.startMs, endMs: section.endMs }
        : {}),
    })),
  );
  const byFirst = new Map<
    string,
    { alias: ProjectKeywordScanAliasInput; terms: string[] }[]
  >();
  for (const alias of aliases) {
    if (!keywordPhraseAppliesTo(alias.language, language)) continue;
    const phrase = keywordTerms(alias.phrase);
    if (!phrase.length) continue;
    const bucket = byFirst.get(phrase[0]!) ?? [];
    bucket.push({ alias, terms: phrase });
    byFirst.set(phrase[0]!, bucket);
  }
  const byKeyword = new Map<string, TextKeywordOccurrence[]>();
  let evidenceCount = 0;
  let operations = 0;
  for (let i = 0; i < terms.length; i++) {
    for (const { alias, terms: phrase } of byFirst.get(terms[i]!.term) ?? []) {
      operations += phrase.length;
      if (operations > 10_000_000)
        throw new Error("Keyword matching exceeds the work limit.");
      if (!phrase.every((term, j) => terms[i + j]?.term === term)) continue;
      const end = i + phrase.length;
      if (terms[end - 1]!.segment - terms[i]!.segment >= 20) continue;
      if (++evidenceCount > MaxKeywordTextMatches)
        throw new Error("Keyword hits exceed the scanning limit.");
      const bucket = byKeyword.get(alias.keywordId) ?? [];
      const first = terms[i]!;
      bucket.push({
        keywordId: alias.keywordId,
        aliasId: alias.aliasId,
        firstTerm: i,
        endTerm: end,
        ...(first.startMs !== undefined
          ? {
              startMs: first.startMs,
              endMs: Math.max(...terms.slice(i, end).map((t) => t.endMs!)),
            }
          : {}),
      });
      byKeyword.set(alias.keywordId, bucket);
    }
  }
  const output: TextKeywordOccurrence[] = [];
  const start = (h: TextKeywordOccurrence) => h.startMs ?? h.firstTerm;
  const end = (h: TextKeywordOccurrence) => h.endMs ?? h.endTerm;
  const compare = (a: TextKeywordOccurrence, b: TextKeywordOccurrence) =>
    start(a) - start(b) ||
    end(a) - end(b) ||
    a.aliasId.localeCompare(b.aliasId) ||
    a.firstTerm - b.firstTerm;
  for (const matches of byKeyword.values()) {
    matches.sort(compare);
    // Split into overlap windows, then reproduce the existing seed/component
    // alias rule inside each window. Never collapse repeated same-alias hits.
    for (let i = 0; i < matches.length;) {
      let j = i + 1,
        right = end(matches[i]!);
      while (j < matches.length && start(matches[j]!) < right) {
        right = Math.max(right, end(matches[j]!));
        j++;
      }
      const remaining = matches.slice(i, j);
      while (remaining.length) {
        const seed = remaining.shift()!;
        const component = [seed];
        const used = new Set([seed.aliasId]);
        let expanded = true;
        while (expanded) {
          expanded = false;
          for (let k = remaining.length - 1; k >= 0; k--) {
            if (++operations > 10_000_000)
              throw new Error("Keyword overlap exceeds the work limit.");
            const candidate = remaining[k]!;
            if (
              !used.has(candidate.aliasId) &&
              component.some(
                (h) => start(h) < end(candidate) && start(candidate) < end(h),
              )
            ) {
              component.push(candidate);
              used.add(candidate.aliasId);
              remaining.splice(k, 1);
              expanded = true;
            }
          }
        }
        output.push(seed);
      }
      i = j;
    }
  }
  return output.sort(
    (a, b) => compare(a, b) || a.keywordId.localeCompare(b.keywordId),
  );
}
