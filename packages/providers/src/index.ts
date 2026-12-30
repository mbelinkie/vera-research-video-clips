import {
  ReleaseVideoSchema,
  type ReleaseVideo,
  SourceIdentityV1Schema,
  SourceSearchCandidateSchema,
  YouTubeSearchFiltersSchema,
  TranscriptSourcePlanSchema,
  languagesEquivalent,
  normalizeLanguageTag,
  type BatchSourcePolicy,
  type CaptionTrackCandidate,
  type LanguageCapabilityResult,
  type LanguageDecisionSnapshot,
  type NormalizedTranscript,
  type SourceCapabilityState,
  type SourceIdentityV1,
  type SourceProvider,
  type SourceSearchCandidate,
  type YouTubeSearchFilters,
  type TranscriptSourcePlan,
} from "@research-video/contracts";
import { normalizeTranslatedTranscript } from "@research-video/transcript";

export type VideoMetadata = {
  videoId: string;
  title: string;
  channel?: string;
  durationMs?: number;
  sourceLanguage?: string;
};

export type NormalizedYouTubeVideo = {
  videoId: string;
  canonicalUrl: string;
};

export type SourceSearchInput = {
  query: string;
  pageSize: number;
  cursor?: string;
  youtubeFilters?: YouTubeSearchFilters;
  /** Release links are not necessarily embeddable Research sources. */
  releaseSearch?: true;
  signal?: AbortSignal;
};

export type SourceSearchPage = {
  candidates: SourceSearchCandidate[];
  nextCursor?: string;
  /** Details failed because the upstream daily allowance was exhausted. */
  dailyQuotaExhausted?: true;
};

export interface SourceSearchProvider {
  readonly provider: SourceProvider;
  search(input: SourceSearchInput): Promise<SourceSearchPage>;
}

export class SourceSearchProviderError extends Error {
  constructor(
    message: string,
    readonly state: Exclude<SourceCapabilityState, "available"> | "failed",
    readonly dailyQuotaExhausted = false,
  ) {
    super(message);
  }
}

export class InvalidYouTubeUrlError extends Error {
  readonly statusCode = 400;
  readonly code = "invalid_youtube_url";
}

export interface VideoMetadataProvider {
  resolve(videoId: string, signal?: AbortSignal): Promise<VideoMetadata>;
}

export class VideoMetadataLookupError extends Error {
  constructor(
    readonly reason:
      | "http"
      | "network"
      | "invalid-json"
      | "missing-title"
      | "lookup-timeout"
      | "queue-timeout"
      | "queue-full",
    message: string,
    readonly upstreamStatus?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface CaptionDiscoveryProvider {
  /** With the scratch directory `acquire` will use, the lookup may be reused. */
  discover(
    videoId: string,
    signal?: AbortSignal,
    scratchDirectory?: string,
  ): Promise<CaptionTrackCandidate[]>;
}

export type AcquiredCaption = {
  videoId: string;
  track: CaptionTrackCandidate;
  path: string;
  format: "vtt" | "srt";
  byteSize: number;
  provider: string;
};

export interface CaptionAcquisitionProvider {
  acquire(
    videoId: string,
    track: CaptionTrackCandidate,
    scratchDirectory: string,
    signal?: AbortSignal,
  ): Promise<AcquiredCaption>;
}

export interface CaptionProvider
  extends CaptionDiscoveryProvider, CaptionAcquisitionProvider {}

export class ProviderExecutionError extends Error {
  readonly code = "provider_execution_failed";
  readonly retryable = true;
}

/**
 * The provider reported that this work failed, or nothing is left running
 * there. Only this error may release held money: any other failure can leave
 * paid work running that a retry must still be able to recover.
 */
export class ProviderFinalFailureError extends ProviderExecutionError {
  constructor(
    message: string,
    /** Whether the private remote files were confirmed deleted. */
    readonly cleanup: "completed" | "failed",
    /** The provider finished the work and charges for it, but the result
     * cannot be used. */
    readonly billed = false,
  ) {
    super(message);
  }
}

/** The abort reason's code when a person canceled the work. */
export const workCanceledCode = "transcription_cancellation_requested";

/** A person canceled this work, so no later attempt will come back to it.
 * Any other abort is the worker stopping, and a retry resumes the work. */
export function isWorkCanceled(signal: AbortSignal | undefined): boolean {
  const reason: unknown = signal?.aborted ? signal.reason : undefined;
  return (
    reason instanceof Error &&
    "code" in reason &&
    reason.code === workCanceledCode
  );
}

/** The platform answered, and the video itself cannot be watched. */
export class SourceUnavailableError extends Error {
  readonly code = "source_unavailable";
  readonly retryable = true;
}

export type TranscriptSourceSelectionOptions = {
  targetLanguage: string;
  sourceLanguage?: string;
  /** A person's own answer about what is spoken, over anything YouTube says. */
  confirmedLanguage?: string;
  sourcePolicy: BatchSourcePolicy;
};

export class TranscriptSourceResolver {
  constructor(private readonly captions: CaptionDiscoveryProvider) {}

  async resolve(
    videoId: string,
    options: TranscriptSourceSelectionOptions,
    signal?: AbortSignal,
  ): Promise<TranscriptSourcePlan> {
    const tracks = await this.captions.discover(videoId, signal);
    return selectTranscriptSource(tracks, options);
  }
}

export type AcquiredTranscriptSource =
  | {
      plan: Extract<TranscriptSourcePlan, { strategy: "caption" }>;
      caption: AcquiredCaption;
    }
  | {
      plan: Extract<TranscriptSourcePlan, { strategy: "speech-to-text" }>;
    };

export class TranscriptSourceAcquirer {
  readonly #resolver: TranscriptSourceResolver;

  constructor(private readonly captions: CaptionProvider) {
    this.#resolver = new TranscriptSourceResolver(captions);
  }

  async resolveAndAcquire(
    videoId: string,
    options: TranscriptSourceSelectionOptions,
    scratchDirectory: string,
    signal?: AbortSignal,
  ): Promise<AcquiredTranscriptSource> {
    const plan = await this.#resolver.resolve(videoId, options, signal);
    if (plan.strategy === "speech-to-text") return { plan };
    const caption = await this.captions.acquire(
      videoId,
      plan.track,
      scratchDirectory,
      signal,
    );
    return { plan, caption };
  }
}

export function selectTranscriptSource(
  tracks: readonly CaptionTrackCandidate[],
  options: TranscriptSourceSelectionOptions,
): TranscriptSourcePlan {
  if (options.sourcePolicy === "force-generate") {
    return generatedPlan(options.targetLanguage, "forced-generation");
  }
  const available = tracks.filter(
    (track) => track.downloadAccess === "available",
  );
  if (available.length === 0) {
    return generatedPlan(
      options.targetLanguage,
      tracks.length === 0
        ? "no-caption-tracks"
        : "no-downloadable-caption-tracks",
    );
  }
  // Uploaded English goes beside the words actually spoken, not in their place.
  const pair = uploadedEnglishPair(tracks, options);
  if (pair) return captionPlan(pair.original, options.targetLanguage, false);
  // Without English, an uploaded translation is a poorer source than the words
  // actually spoken.
  const spoken = platformSpokenLanguages(tracks);
  const translated = (track: CaptionTrackCandidate) =>
    spoken.length > 0 &&
    !sameLanguage(track.language, options.targetLanguage) &&
    !spoken.some((language) => sameLanguage(language, track.language));
  const ranked = [...available].sort(
    (left, right) =>
      Number(translated(left)) - Number(translated(right)) ||
      captionRank(left, options) - captionRank(right, options) ||
      left.language.localeCompare(right.language) ||
      left.id.localeCompare(right.id),
  );
  const track = ranked[0]!;
  return captionPlan(
    track,
    options.targetLanguage,
    !sameLanguage(track.language, options.targetLanguage),
  );
}

/** A foreign video's own captions and the English someone uploaded with them.
 * Nothing when the signals about the spoken language disagree. */
export function uploadedEnglishPair(
  tracks: readonly CaptionTrackCandidate[],
  options: TranscriptSourceSelectionOptions,
):
  | { original: CaptionTrackCandidate; english: CaptionTrackCandidate }
  | undefined {
  if (options.sourcePolicy === "force-generate") return undefined;
  const signals = options.confirmedLanguage
    ? [options.confirmedLanguage]
    : tracks.flatMap((track) => [
        ...(track.spokenLanguage ? [track.spokenLanguage] : []),
        ...(track.kind === "automatic" ? [track.language] : []),
      ]);
  const [spoken] = signals;
  if (
    !spoken ||
    sameLanguage(spoken, options.targetLanguage) ||
    !signals.every((language) => sameLanguage(language, spoken))
  )
    return undefined;
  const best = (language: string) =>
    tracks
      .filter(
        (track) =>
          track.downloadAccess === "available" &&
          sameLanguage(track.language, language),
      )
      .sort(
        (left, right) =>
          captionRank(left, options) - captionRank(right, options) ||
          left.language.localeCompare(right.language) ||
          left.id.localeCompare(right.id),
      )[0];
  const original = best(spoken);
  const english = best(options.targetLanguage);
  return original && english?.kind === "manual"
    ? { original, english }
    : undefined;
}

function captionPlan(
  track: CaptionTrackCandidate,
  targetLanguage: string,
  requiresTranslation: boolean,
): TranscriptSourcePlan {
  const targetMatch = sameLanguage(track.language, targetLanguage);
  return TranscriptSourcePlanSchema.parse({
    strategy: "caption",
    track,
    sourceLanguage: track.language,
    targetLanguage,
    requiresTranslation,
    reason: targetMatch
      ? track.kind === "manual"
        ? "manual-target-language"
        : "automatic-target-language"
      : track.kind === "manual"
        ? "manual-original-language"
        : "automatic-original-language",
  });
}

/** Whether a caption track's own label is enough to say what is spoken. An
 * uploaded track may be a translation: it is trusted only when the platform's
 * spoken language agrees or, with no such signal, when no other upload language
 * competes with it. */
export function captionSettlesSpokenLanguage(
  tracks: readonly CaptionTrackCandidate[],
  selected: CaptionTrackCandidate,
): boolean {
  const spoken = platformSpokenLanguages(tracks);
  return (
    spoken.length > 0 ? spoken : tracks.map((track) => track.language)
  ).every((language) => sameLanguage(language, selected.language));
}

/** The platform's own word on what is spoken. It only captions speech, so its
 * automatic captions come before the language it reports for the video. */
function platformSpokenLanguages(tracks: readonly CaptionTrackCandidate[]) {
  const captioned = tracks
    .filter((track) => track.kind === "automatic")
    .map((track) => track.language);
  return captioned.length > 0
    ? captioned
    : tracks.flatMap((track) => track.spokenLanguage ?? []);
}

function captionRank(
  track: CaptionTrackCandidate,
  options: TranscriptSourceSelectionOptions,
) {
  const targetMatch = sameLanguage(track.language, options.targetLanguage);
  const sourceMatch = options.sourceLanguage
    ? sameLanguage(track.language, options.sourceLanguage)
    : false;
  const category = targetMatch
    ? track.kind === "manual"
      ? 0
      : 1
    : track.kind === "manual"
      ? 2
      : 3;
  const exactTarget =
    normalizeLanguage(track.language) ===
    normalizeLanguage(options.targetLanguage);
  return (
    category * 10 +
    (targetMatch && !exactTarget ? 1 : 0) +
    (sourceMatch ? 0 : 2)
  );
}

function sameLanguage(left: string, right: string) {
  return primaryLanguage(left) === primaryLanguage(right);
}

function primaryLanguage(language: string) {
  return normalizeLanguage(language).split("-")[0];
}

function normalizeLanguage(language: string) {
  return language.trim().toLowerCase().replaceAll("_", "-");
}

function generatedPlan(
  targetLanguage: string,
  reason:
    | "forced-generation"
    | "no-caption-tracks"
    | "no-downloadable-caption-tracks"
    | "caption-acquisition-failed",
): TranscriptSourcePlan {
  return TranscriptSourcePlanSchema.parse({
    strategy: "speech-to-text",
    targetLanguage,
    requiresLanguageDetection: true,
    reason,
  });
}

export interface SpeechToTextProvider {
  /**
   * Answers only from the adapter's pinned capability metadata.  Implementations
   * must not acquire media or start a recognition command for this preflight.
   */
  checkLanguageSupport?(language: string): LanguageCapabilityResult;
  /** Names the language spoken early in the audio, or nothing when unsure. */
  detectLanguage?(input: {
    inputPath: string;
    signal?: AbortSignal;
  }): Promise<string | undefined>;
  /** A bound recovery that can only finish work the provider already has. */
  recoveryFor?(
    workId: string,
    audio?: { videoId: string; inputPath: string; language?: string },
  ): Promise<SpeechToTextProvider["transcribe"] | undefined>;
  transcribe(input: {
    videoId: string;
    inputPath: string;
    language?: string;
    /** The job this is for. New work may retry audio that failed before. */
    workId?: string;
    /** The result belongs to a different job that already paid for it. */
    onReuse?: (ownerWorkId: string) => void;
    /** Recheck permission after any staging, immediately before dispatch. */
    beforeStart?: () => Promise<void>;
    signal?: AbortSignal;
  }): Promise<NormalizedTranscript>;
}

/** Hears foreign speech and writes it in English, with its own timings. */
export interface SpeechTranslationProvider {
  /** Whether this language can be put into English. Never starts a command. */
  checkLanguageSupport(language: string): LanguageCapabilityResult;
  translateSpeech(input: {
    original: NormalizedTranscript;
    inputPath: string;
    signal?: AbortSignal;
    /** Percent of the speech worked through, each time a part is finished. */
    onProgress?: (percent: number) => void;
  }): Promise<NormalizedTranscript>;
}

export type TranslationRequest = {
  sourceLanguage: string;
  targetLanguage: string;
  segments: ReadonlyArray<{ id: string; text: string }>;
  signal?: AbortSignal;
};

export type TranslationResult = {
  provider: string;
  model?: string;
  segments: Array<{ sourceSegmentId: string; text: string }>;
};

export interface TranslationProvider {
  /**
   * Answers only from the adapter's pinned capability metadata.  Implementations
   * must not send transcript text to a remote translation provider here.
   */
  checkLanguagePair?(
    sourceLanguage: string,
    targetLanguage: string,
  ): LanguageCapabilityResult;
  translate(input: TranslationRequest): Promise<TranslationResult>;
}

/**
 * Provider-reported caption language is evidence, not a label callers may
 * overwrite. This pure gate preserves the selected candidate exactly when it
 * is usable and rejects conflicting evidence before caption acquisition.
 */
export type CaptionLanguageGateInput = {
  track: CaptionTrackCandidate;
  creatorLanguage?: string;
  confirmedDecision?: LanguageDecisionSnapshot;
};

export type CaptionLanguageGateResult =
  | {
      state: "accepted";
      track: CaptionTrackCandidate;
      providerLanguage: string;
      resolvedLanguage: string;
    }
  | {
      state: "conflict";
      track: CaptionTrackCandidate;
      providerLanguage: string;
      creatorLanguage?: string;
      confirmedLanguage?: string;
      reason:
        | "provider_creator_language_conflict"
        | "provider_confirmed_language_conflict";
    };

export function gateCaptionLanguage(
  input: CaptionLanguageGateInput,
): CaptionLanguageGateResult {
  const providerLanguage = normalizeLanguageTag(input.track.language);
  const creatorLanguage = input.creatorLanguage
    ? normalizeLanguageTag(input.creatorLanguage)
    : undefined;
  const confirmedLanguage =
    input.confirmedDecision?.status === "confirmed" &&
    input.confirmedDecision.resolvedLanguage
      ? normalizeLanguageTag(input.confirmedDecision.resolvedLanguage)
      : undefined;

  if (
    confirmedLanguage &&
    !languagesEquivalent(providerLanguage, confirmedLanguage)
  ) {
    return {
      state: "conflict",
      track: input.track,
      providerLanguage,
      ...(creatorLanguage ? { creatorLanguage } : {}),
      confirmedLanguage,
      reason: "provider_confirmed_language_conflict",
    };
  }
  if (
    !confirmedLanguage &&
    creatorLanguage &&
    !languagesEquivalent(providerLanguage, creatorLanguage)
  ) {
    return {
      state: "conflict",
      track: input.track,
      providerLanguage,
      creatorLanguage,
      ...(confirmedLanguage ? { confirmedLanguage } : {}),
      reason: "provider_creator_language_conflict",
    };
  }

  return {
    state: "accepted",
    track: input.track,
    providerLanguage,
    resolvedLanguage: confirmedLanguage ?? creatorLanguage ?? providerLanguage,
  };
}

export async function translateCanonicalTranscript(
  provider: TranslationProvider,
  sourceTranscript: NormalizedTranscript,
  targetLanguage = "en",
  signal?: AbortSignal,
): Promise<NormalizedTranscript> {
  const translated = await provider.translate({
    sourceLanguage: sourceTranscript.track.language,
    targetLanguage,
    segments: sourceTranscript.segments.map(({ id, text }) => ({ id, text })),
    ...(signal ? { signal } : {}),
  });
  return normalizeTranslatedTranscript({
    sourceTranscript,
    targetLanguage,
    provider: translated.provider,
    ...(translated.model ? { model: translated.model } : {}),
    translations: translated.segments,
  });
}

export interface AlignmentProvider {
  align(input: unknown, mediaPath: string): Promise<unknown>;
}

const youtubeIdPattern = /^[A-Za-z0-9_-]{11}$/;
const youtubeHosts = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

export function normalizeYouTubeUrl(input: string): NormalizedYouTubeVideo {
  const candidate = input.trim();
  if (youtubeIdPattern.test(candidate)) return normalized(candidate);

  let url: URL;
  try {
    url = new URL(
      /^(?:https?:)?\/\//i.test(candidate)
        ? candidate.startsWith("//")
          ? `https:${candidate}`
          : candidate
        : `https://${candidate}`,
    );
  } catch {
    throw new InvalidYouTubeUrlError("Enter a valid YouTube video URL.");
  }

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  let videoId: string | null = null;
  if (host === "youtu.be" || host === "www.youtu.be") {
    videoId = url.pathname.split("/").filter(Boolean)[0] ?? null;
  } else if (youtubeHosts.has(host)) {
    const parts = url.pathname.split("/").filter(Boolean);
    if (url.pathname === "/watch") videoId = url.searchParams.get("v");
    else if (["embed", "shorts", "live", "v"].includes(parts[0] ?? ""))
      videoId = parts[1] ?? null;
  }

  if (!videoId || !youtubeIdPattern.test(videoId)) {
    throw new InvalidYouTubeUrlError(
      "Enter a YouTube watch, short, live, embed, youtu.be URL, or video ID.",
    );
  }
  return normalized(videoId);
}

export function youtubeSourceIdentity(input: string): SourceIdentityV1 {
  const normalizedVideo = normalizeYouTubeUrl(input);
  return SourceIdentityV1Schema.parse({
    schemaVersion: 1,
    provider: "youtube",
    providerMediaId: normalizedVideo.videoId,
    canonicalUrl: normalizedVideo.canonicalUrl,
  });
}

/** Product-qualified normalization currently supports YouTube only. Future
 * adapters extend this switch without leaking provider parsing into business
 * logic. */
export function normalizeSourceUrl(input: string): SourceIdentityV1 {
  return youtubeSourceIdentity(input);
}

function normalized(videoId: string): NormalizedYouTubeVideo {
  return {
    videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

/** Only the canonical ID crosses the provider boundary. */
export function normalizeReleaseYouTubeLink(
  input: string,
): NormalizedYouTubeVideo {
  const value = input.trim();
  if (youtubeIdPattern.test(value)) return normalized(value);
  let url: URL;
  try {
    url = new URL(
      value.startsWith("//")
        ? `https:${value}`
        : /^[a-z][a-z0-9+.-]*:/i.test(value)
          ? value
          : `https://${value}`,
    );
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.port
    )
      throw new Error();
  } catch {
    throw new InvalidYouTubeUrlError("Enter a valid YouTube video URL.");
  }
  return normalizeYouTubeUrl(url.href);
}

/** A typed word, not a random video ID: "immigration", "real-estate",
 * "10-year-old", "McCarthyism". IDs mix capitals mid-word or mix in digits. */
const TYPED_WORD =
  /^(?:(?:[a-z]+|[A-Z]+|(?:[A-Z][a-z]+)+)\d*|\d+)(?:-(?:(?:[a-z]+|[A-Z]+|(?:[A-Z][a-z]+)+)\d*|\d+))*$/;
export const isTypedWord = (value: string) => TYPED_WORD.test(value);

/** Whether a release search was given a link or a bare video ID, not words.
 * The page and the server both ask this, so they can't disagree. A title such
 * as "Dr.No" or "Re:Zero" is words. */
export function looksLikeReleaseLink(input: string): boolean {
  const value = input.trim();
  return (
    (youtubeIdPattern.test(value) && !isTypedWord(value)) ||
    /^[a-z][a-z0-9+.-]*:\/\/|^\/\/|^www\.|^[^\s/]+\.[a-z]{2,}(?:[/?#]|:\d)/i.test(
      value,
    )
  );
}

export interface ReleaseVideoProvider {
  /** Missing IDs in a successful, validated response are confirmed unavailable.
   * An unreadable or failed response MUST reject, never masquerade as missing. */
  resolveMany(
    videoIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, ReleaseVideo>>;
}

export class YouTubeReleaseVideoProvider implements ReleaseVideoProvider {
  constructor(
    private readonly apiKey: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now = () => new Date(),
  ) {
    if (!apiKey.trim()) throw new Error("A YouTube Data API key is required.");
  }

  async resolveMany(
    videoIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, ReleaseVideo>> {
    signal?.throwIfAborted();
    const ids = new Set(videoIds);
    if (ids.size > 50 || [...ids].some((id) => !youtubeIdPattern.test(id)))
      throw new InvalidYouTubeUrlError("Invalid YouTube video ID batch.");
    const result = new Map<string, ReleaseVideo>();
    if (!ids.size) return result;
    const url = new URL("https://www.googleapis.com/youtube/v3/videos");
    url.searchParams.set("part", "snippet,status");
    url.searchParams.set("id", [...ids].join(","));
    try {
      const response = await this.fetcher(url, {
        headers: { accept: "application/json", "x-goog-api-key": this.apiKey },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
          : AbortSignal.timeout(15_000),
        redirect: "error",
      });
      if (!response.ok) throw new Error();
      const payload: unknown = await response.json();
      signal?.throwIfAborted();
      if (
        !payload ||
        typeof payload !== "object" ||
        !("items" in payload) ||
        !Array.isArray(payload.items)
      )
        throw new Error();
      const metadataFetchedAt = this.now().toISOString();
      const seen = new Set<string>();
      for (const item of payload.items as unknown[]) {
        if (
          !item ||
          typeof item !== "object" ||
          !("id" in item) ||
          typeof item.id !== "string" ||
          !ids.has(item.id) ||
          seen.has(item.id)
        )
          throw new Error();
        seen.add(item.id);
        const record = item as {
          id: string;
          snippet?: { title?: unknown; publishedAt?: unknown };
          status?: { privacyStatus?: unknown; uploadStatus?: unknown };
        };
        const privacy = record.status?.privacyStatus;
        const upload = record.status?.uploadStatus;
        if (
          privacy === "private" ||
          upload === "deleted" ||
          upload === "rejected" ||
          upload === "failed"
        )
          continue;
        if (privacy !== "public" && privacy !== "unlisted") throw new Error();
        const published = record.snippet?.publishedAt;
        const title = record.snippet?.title;
        if (
          typeof published !== "string" ||
          !ReleaseVideoSchema.shape.publishedAt.safeParse(published).success ||
          !Number.isFinite(Date.parse(published)) ||
          typeof title !== "string"
        )
          throw new Error();
        result.set(
          record.id,
          ReleaseVideoSchema.parse({
            videoId: record.id,
            title: decodeYouTubeText(title),
            publishedAt: new Date(published).toISOString(),
            metadataFetchedAt,
          }),
        );
      }
      return result;
    } catch {
      signal?.throwIfAborted();
      throw new SourceSearchProviderError(
        "YouTube video details are temporarily unavailable.",
        "unavailable",
      );
    }
  }
}

export class YouTubeOEmbedMetadataProvider implements VideoMetadataProvider {
  constructor(
    private readonly fetcher: typeof fetch = fetch,
    private readonly endpoint = "https://www.youtube.com/oembed",
    private readonly retryDelayMs = 250,
  ) {}

  async resolve(videoId: string, signal?: AbortSignal): Promise<VideoMetadata> {
    signal?.throwIfAborted();
    if (!youtubeIdPattern.test(videoId)) {
      throw new InvalidYouTubeUrlError("Invalid YouTube video ID.");
    }
    const url = new URL(this.endpoint);
    url.searchParams.set("url", `https://www.youtube.com/watch?v=${videoId}`);
    url.searchParams.set("format", "json");
    const ask = () =>
      this.fetcher(url, {
        headers: { accept: "application/json" },
        ...(signal ? { signal } : {}),
      });
    // A dropped connection, rate limit or server error says nothing about the
    // video, so it gets one more try. Any other answer is YouTube's own.
    let response = await ask().catch(() => undefined);
    signal?.throwIfAborted();
    if (!response || response.status === 429 || response.status >= 500) {
      await new Promise((done) => setTimeout(done, this.retryDelayMs));
      signal?.throwIfAborted();
      response = await ask().catch((cause: unknown) => {
        signal?.throwIfAborted();
        throw new VideoMetadataLookupError(
          "network",
          "The YouTube metadata request failed.",
          undefined,
          { cause },
        );
      });
    }
    signal?.throwIfAborted();
    if (!response.ok) {
      throw new VideoMetadataLookupError(
        "http",
        `YouTube metadata lookup failed (${response.status}).`,
        response.status,
      );
    }
    const body = await response.text().catch((cause: unknown) => {
      signal?.throwIfAborted();
      throw new VideoMetadataLookupError(
        "network",
        "The YouTube metadata response was interrupted.",
        response.status,
        { cause },
      );
    });
    signal?.throwIfAborted();
    let payload: Record<string, unknown> | null;
    try {
      payload = JSON.parse(body) as Record<string, unknown> | null;
    } catch (cause) {
      throw new VideoMetadataLookupError(
        "invalid-json",
        "YouTube metadata response was not valid JSON.",
        response.status,
        { cause },
      );
    }
    const title =
      typeof payload?.title === "string" ? payload.title.trim() : "";
    const channel =
      typeof payload?.author_name === "string"
        ? payload.author_name.trim()
        : undefined;
    if (!title)
      throw new VideoMetadataLookupError(
        "missing-title",
        "YouTube metadata response omitted the title.",
        response.status,
      );
    return {
      videoId,
      title,
      ...(channel ? { channel } : {}),
    };
  }
}

/** Adds the video length from the official YouTube Data API (`videos.list`,
 * one quota unit) to another metadata lookup, because oEmbed has none and a
 * paid job cannot be estimated without it. Any failed or unusable answer leaves
 * the length unknown, so the monthly limit still refuses the job. */
export class YouTubeDataApiDurationMetadataProvider implements VideoMetadataProvider {
  constructor(
    private readonly metadata: VideoMetadataProvider,
    private readonly apiKey: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly endpoint = "https://www.googleapis.com/youtube/v3/videos",
  ) {}

  async resolve(videoId: string, signal?: AbortSignal): Promise<VideoMetadata> {
    signal?.throwIfAborted();
    const metadata = await this.metadata.resolve(videoId, signal);
    signal?.throwIfAborted();
    const durationMs = await this.lookUpDurationMs(videoId, signal);
    signal?.throwIfAborted();
    return durationMs === undefined ? metadata : { ...metadata, durationMs };
  }

  private async lookUpDurationMs(
    videoId: string,
    signal?: AbortSignal,
  ): Promise<number | undefined> {
    const url = new URL(this.endpoint);
    url.searchParams.set("part", "contentDetails");
    url.searchParams.set("id", videoId);
    try {
      const response = await this.fetcher(url, {
        headers: { accept: "application/json", "x-goog-api-key": this.apiKey },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
          : AbortSignal.timeout(5_000),
      });
      if (!response.ok) return undefined;
      const payload = (await response.json()) as {
        items?: { id?: unknown; contentDetails?: { duration?: unknown } }[];
      };
      const item = payload.items?.find((entry) => entry.id === videoId);
      return youtubeDurationMs(item?.contentDetails?.duration);
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  }
}

/** ISO 8601 length such as `PT1H2M3S`. Live and upcoming videos report zero,
 * which counts as unknown. */
function youtubeDurationMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match =
    /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
      value,
    );
  if (!match) return undefined;
  const [weeks = 0, days = 0, hours = 0, minutes = 0, seconds = 0] = match
    .slice(1)
    .map((part) => Number(part ?? 0));
  const durationMs =
    ((((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds) * 1_000;
  return Number.isSafeInteger(durationMs) && durationMs > 0
    ? durationMs
    : undefined;
}

type YouTubeSearchPayload = {
  nextPageToken?: unknown;
  items?: unknown;
};

/** Official YouTube Data API v3 search adapter. Credentials stay in this
 * backend-only adapter and neither raw responses nor query text are logged. */
export class YouTubeDataApiSearchProvider implements SourceSearchProvider {
  readonly provider = "youtube" as const;

  constructor(
    private readonly apiKey: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly endpoint = "https://www.googleapis.com/youtube/v3/search",
    private readonly detailsEndpoint = "https://www.googleapis.com/youtube/v3/videos",
  ) {
    if (!apiKey.trim()) throw new Error("A YouTube Data API key is required.");
  }

  async search(input: SourceSearchInput): Promise<SourceSearchPage> {
    input.signal?.throwIfAborted();
    const query = input.query.trim();
    if (!query || query.length > 500) {
      throw new SourceSearchProviderError(
        "Enter a search query between 1 and 500 characters.",
        "unavailable",
      );
    }
    const pageSize = Math.max(1, Math.min(25, Math.trunc(input.pageSize)));
    const url = new URL(this.endpoint);
    url.searchParams.set("part", "snippet");
    url.searchParams.set("type", "video");
    url.searchParams.set("q", query);
    url.searchParams.set("maxResults", String(pageSize));
    if (!input.releaseSearch) {
      url.searchParams.set("videoEmbeddable", "true");
      url.searchParams.set("videoSyndicated", "true");
    }
    url.searchParams.set("key", this.apiKey);
    if (input.cursor) url.searchParams.set("pageToken", input.cursor);
    const filters = YouTubeSearchFiltersSchema.safeParse(
      input.youtubeFilters ?? {},
    );
    if (!filters.success) {
      throw new SourceSearchProviderError(
        "Invalid YouTube search filters.",
        "unavailable",
      );
    }
    for (const [name, value] of Object.entries(filters.data)) {
      if (value !== undefined) url.searchParams.set(name, value);
    }

    let response: Response;
    try {
      response = await this.fetcher(url, {
        headers: { accept: "application/json" },
        signal: input.signal
          ? AbortSignal.any([input.signal, AbortSignal.timeout(15_000)])
          : AbortSignal.timeout(15_000),
      });
    } catch {
      input.signal?.throwIfAborted();
      throw new SourceSearchProviderError(
        "YouTube search is temporarily unavailable.",
        "unavailable",
      );
    }
    input.signal?.throwIfAborted();
    if (!response.ok) {
      const failure = await mapYouTubeSearchFailure(response);
      input.signal?.throwIfAborted();
      throw failure;
    }

    let payload: YouTubeSearchPayload;
    try {
      payload = (await response.json()) as YouTubeSearchPayload;
    } catch {
      input.signal?.throwIfAborted();
      throw new SourceSearchProviderError(
        "YouTube search returned an unreadable response.",
        "failed",
      );
    }
    input.signal?.throwIfAborted();
    if (!payload || !Array.isArray(payload.items)) {
      throw new SourceSearchProviderError(
        "YouTube search returned a malformed response.",
        "failed",
      );
    }

    const candidates = payload.items
      .map((item, resultPosition) =>
        normalizeYouTubeSearchItem(item, resultPosition),
      )
      .filter((item): item is SourceSearchCandidate => item !== undefined)
      .slice(0, pageSize);
    const nextCursor =
      typeof payload.nextPageToken === "string" && payload.nextPageToken
        ? payload.nextPageToken
        : undefined;
    const page: SourceSearchPage = {
      candidates,
      ...(nextCursor ? { nextCursor } : {}),
    };
    if (!candidates.length) return page;
    return this.enrich(page, input.signal);
  }

  private async enrich(
    page: SourceSearchPage,
    signal?: AbortSignal,
  ): Promise<SourceSearchPage> {
    signal?.throwIfAborted();
    const url = new URL(this.detailsEndpoint);
    url.searchParams.set("part", "contentDetails,statistics");
    url.searchParams.set(
      "id",
      [
        ...new Set(
          page.candidates.map(
            (candidate) => candidate.sourceIdentity.providerMediaId,
          ),
        ),
      ].join(","),
    );
    try {
      const response = await this.fetcher(url, {
        headers: { accept: "application/json", "x-goog-api-key": this.apiKey },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
          : AbortSignal.timeout(5_000),
      });
      signal?.throwIfAborted();
      if (!response.ok) {
        const error = await mapYouTubeSearchFailure(response);
        signal?.throwIfAborted();
        return error.dailyQuotaExhausted
          ? { ...page, dailyQuotaExhausted: true }
          : page;
      }
      const details = normalizedSearchDetails(await response.json());
      signal?.throwIfAborted();
      return {
        ...page,
        candidates: page.candidates.map((candidate) => ({
          ...candidate,
          ...details.get(candidate.sourceIdentity.providerMediaId),
        })),
      };
    } catch {
      signal?.throwIfAborted();
      return page;
    }
  }
}

type SearchDetails = Pick<
  SourceSearchCandidate,
  "durationMs" | "viewCount" | "hasCaptions"
>;

function normalizedSearchDetails(payload: unknown): Map<string, SearchDetails> {
  const out = new Map<string, SearchDetails>();
  if (!payload || typeof payload !== "object") return out;
  const items = (payload as { items?: unknown }).items;
  if (!Array.isArray(items)) return out;
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as {
      id?: unknown;
      contentDetails?: { duration?: unknown; caption?: unknown };
      statistics?: { viewCount?: unknown };
    };
    if (typeof item.id !== "string" || !youtubeIdPattern.test(item.id))
      continue;
    const durationMs = youtubeDurationMs(item.contentDetails?.duration);
    const value = item.statistics?.viewCount;
    const viewCount =
      typeof value === "string" &&
      /^\d+$/u.test(value) &&
      Number.isSafeInteger(Number(value))
        ? Number(value)
        : undefined;
    out.set(item.id, {
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(viewCount !== undefined ? { viewCount } : {}),
      ...(item.contentDetails?.caption === "true"
        ? { hasCaptions: true as const }
        : {}),
    });
  }
  return out;
}

function normalizeYouTubeSearchItem(
  value: unknown,
  resultPosition: number,
): SourceSearchCandidate | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  const id = item.id as Record<string, unknown> | undefined;
  const snippet = item.snippet as Record<string, unknown> | undefined;
  const videoId = typeof id?.videoId === "string" ? id.videoId : "";
  const title = typeof snippet?.title === "string" ? snippet.title.trim() : "";
  if (!youtubeIdPattern.test(videoId) || !title) return undefined;
  const thumbnails = snippet?.thumbnails as Record<string, unknown> | undefined;
  const thumbnail = ["high", "medium", "default"]
    .map((key) => thumbnails?.[key])
    .find((entry) => entry && typeof entry === "object") as
    Record<string, unknown> | undefined;
  const thumbnailUrl =
    typeof thumbnail?.url === "string" ? thumbnail.url : undefined;
  const creator =
    typeof snippet?.channelTitle === "string" && snippet.channelTitle.trim()
      ? snippet.channelTitle.trim()
      : undefined;
  const publishedAt =
    typeof snippet?.publishedAt === "string" &&
    !Number.isNaN(Date.parse(snippet.publishedAt))
      ? new Date(snippet.publishedAt).toISOString()
      : undefined;
  const sourceIdentity = youtubeSourceIdentity(videoId);
  const candidate = {
    sourceIdentity,
    title: decodeYouTubeText(title),
    ...(creator ? { creator: decodeYouTubeText(creator) } : {}),
    ...(typeof snippet?.channelId === "string" &&
    /^UC[A-Za-z0-9_-]{22}$/u.test(snippet.channelId)
      ? { channelId: snippet.channelId }
      : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    availability: "available" as const,
    provenance: { provider: "youtube" as const, resultPosition },
  };
  const parsed = SourceSearchCandidateSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

async function mapYouTubeSearchFailure(
  response: Response,
): Promise<SourceSearchProviderError> {
  let reasons: string[] = [];
  try {
    const body = (await response.json()) as {
      error?: { errors?: Array<{ reason?: unknown }> };
    };
    reasons = (body.error?.errors ?? [])
      .map((entry) => entry.reason)
      .filter((reason): reason is string => typeof reason === "string");
  } catch {
    // Status remains sufficient; never include the raw provider response.
  }
  if (
    response.status === 429 ||
    reasons.some((reason) =>
      ["quotaExceeded", "dailyLimitExceeded", "rateLimitExceeded"].includes(
        reason,
      ),
    )
  ) {
    return new SourceSearchProviderError(
      "YouTube search quota is currently exhausted. Try again later.",
      "quota-limited",
      reasons.some((reason) =>
        ["quotaExceeded", "dailyLimitExceeded"].includes(reason),
      ),
    );
  }
  if (
    response.status === 401 ||
    reasons.some((reason) =>
      [
        "keyInvalid",
        "ipRefererBlocked",
        "accessNotConfigured",
        "forbidden",
      ].includes(reason),
    )
  ) {
    return new SourceSearchProviderError(
      "YouTube search credentials are not authorized.",
      "auth-required",
    );
  }
  return new SourceSearchProviderError(
    `YouTube search is temporarily unavailable (${response.status}).`,
    "unavailable",
  );
}

function decodeYouTubeText(value: string) {
  const entities: Record<string, string> = {
    "&amp;": "&",
    "&quot;": '"',
    "&#39;": "'",
    "&lt;": "<",
    "&gt;": ">",
  };
  return value.replace(
    /&(amp|quot|#39|lt|gt);/gu,
    (entity) => entities[entity] ?? entity,
  );
}
