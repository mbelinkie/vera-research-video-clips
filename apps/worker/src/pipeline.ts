import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";

import {
  isBudgetDenialCode,
  WorkerBudgetDeniedError,
} from "./budget-denial.ts";
import {
  timeTranscriptStage,
  timeTranscriptEncoding,
} from "./transcript-timing.ts";
import { flacDurationSeconds } from "./flac-duration.ts";

import {
  ActiveTranscriptBundleSchema,
  FinalizedObjectSchema,
  NormalizedTranscriptSchema,
  TranscriptManifestSchema,
  TranscriptSourcePlanSchema,
  TranscriptUploadGrantSchema,
  TranscriptionJobPayloadSchema,
  WorkerCreateTranscriptUploadRequestSchema,
  WorkerFinalizeTranscriptRequestSchema,
  type ActiveTranscriptBundle,
  type CaptionTrackCandidate,
  type ClaimedTranscriptionJob,
  type CloudTranslationConsent,
  type DerivedTranslation,
  type DerivedTranslationIdentity,
  type FinalizedObject,
  type KeepOriginalTranscriptRequest,
  type LanguageCapabilityResult,
  PaidTranslationMissedSchema,
  type PaidTranslationMissed,
  type ProviderLanguageEvidence,
  type NormalizedTranscript,
  type TranscriptArtifact,
  type TranscriptManifest,
  type TranscriptUploadGrant,
  type TranscriptionExecutionPolicy,
  type WorkerTranslateTranscriptResponse,
} from "@research-video/contracts";
import {
  languagesEquivalent,
  normalizeLanguageTag,
  rightsBasisRequiredMessage,
} from "@research-video/contracts";
import type {
  AcquiredMedia,
  MediaAcquisitionProvider,
} from "@research-video/media";
import {
  ProviderFinalFailureError,
  SourceUnavailableError,
  captionSettlesSpokenLanguage,
  isWorkCanceled,
  workCanceledCode,
  selectTranscriptSource,
  uploadedEnglishPair,
  gateCaptionLanguage,
  translateCanonicalTranscript,
  type CaptionProvider,
  type SpeechToTextProvider,
  type SpeechTranslationProvider,
  type TranslationProvider,
} from "@research-video/providers";
import { normalizeAcquiredCaption } from "@research-video/providers/captions-local";
import { AlignmentShutdownUnconfirmedError } from "@research-video/providers/alignment-local";
import { transcriptToSrt } from "@research-video/transcript";

import {
  ActionableLanguageGateError,
  SpeechLaneRequiredError,
  type TranscriptionExecutionContext,
  type TranscriptionJobExecutor,
} from "./worker.ts";

type UploadArtifactType = Exclude<TranscriptArtifact["type"], "manifest">;

import { alignExclusively } from "./word-timing.ts";

export interface TranscriptPublicationClient {
  createUpload(
    jobId: string,
    input: {
      attempt: number;
      lineageId: string;
      version: number;
      artifactTypes: UploadArtifactType[];
    },
  ): Promise<TranscriptUploadGrant>;
  upload(
    target: TranscriptUploadGrant["targets"][number],
    bytes: Uint8Array,
    contentType: string,
  ): Promise<FinalizedObject>;
  finalize(
    jobId: string,
    input: {
      attempt: number;
      uploadId: string;
      idempotencyKey: string;
      manifest: FinalizedObject & { type: "manifest" };
      wordTiming?: boolean;
      paidTranslationMissed?: PaidTranslationMissed;
    },
  ): Promise<ActiveTranscriptBundle>;
  /** Saves a foreign original and hands its job to a person to decide. */
  keepOriginal?(
    jobId: string,
    input: KeepOriginalTranscriptRequest,
  ): Promise<void>;
  readKeptOriginal?(
    jobId: string,
    attempt: number,
  ): Promise<NormalizedTranscript>;
}

/** `alreadyPaid` hands back a saved result, so there is nothing to settle. */
type PaidSpeechToText = SpeechToTextProvider & { alreadyPaid?: true };

export type TranscriptPipelineOptions = {
  captions?: CaptionProvider;
  media?: MediaAcquisitionProvider;
  speechToText?: SpeechToTextProvider;
  alignment?: TranscriptAlignmentProvider;
  resolveCloudSpeechToText?: (
    providerId: string,
    context: {
      grantId?: string;
      projectId: string;
      start: boolean;
      operationId: string;
      attempt: number;
      policy: TranscriptionExecutionPolicy;
      /** Measured from the acquired audio; absent when unreadable. */
      audioSeconds?: number;
    },
  ) => PaidSpeechToText | undefined | Promise<PaidSpeechToText | undefined>;
  finishCloudSpeechToText?: (input: {
    operationId: string;
    attempt: number;
    state: "succeeded" | "failed" | "canceled";
    quantity?: number;
    /** Charged although it gave no result. Without a quantity, what was held
     * counts as the cost. */
    billed?: true;
    sanitizedFailureCode?: string;
    /** Omitted when the provider's private files were deleted. */
    cleanup?: "failed";
  }) => Promise<void>;
  translation?: TranslationProvider;
  /** Puts a foreign video into English, only when someone asks for it. */
  speechTranslation?: SpeechTranslationProvider | undefined;
  cloudTranslationCapability?: (
    providerId: string,
    sourceLanguage: string,
    targetLanguage: string,
  ) => LanguageCapabilityResult | undefined;
  claimedTranslation?: ClaimedTranslationClient;
  publication: TranscriptPublicationClient;
  scratchRoot: string;
  now?: () => Date;
};

export interface TranscriptAlignmentProvider {
  supports(transcript: NormalizedTranscript): boolean;
  align(input: {
    transcript: NormalizedTranscript;
    inputPath: string;
    scratchDirectory: string;
    signal: AbortSignal;
  }): Promise<NormalizedTranscript>;
}

export interface ClaimedTranslationClient {
  translate(input: {
    jobId: string;
    attempt: number;
    consent: CloudTranslationConsent;
    uploadId: string;
    sourceArtifact: FinalizedObject & { type: "original-normalized" };
    targetLanguage: string;
    signal?: AbortSignal;
  }): Promise<WorkerTranslateTranscriptResponse>;
}

export interface DerivedTranslationPublicationClient {
  publish(input: {
    identity: DerivedTranslationIdentity;
    idempotencyKey: string;
    transcript: NormalizedTranscript;
  }): Promise<DerivedTranslation>;
}

export async function executeDerivedTranslation(input: {
  identity: DerivedTranslationIdentity;
  idempotencyKey: string;
  original: NormalizedTranscript;
  translation: TranslationProvider;
  publication: DerivedTranslationPublicationClient;
  signal?: AbortSignal;
}): Promise<DerivedTranslation> {
  const original = NormalizedTranscriptSchema.parse(input.original);
  if (
    original.track.id !== input.identity.originalTrackId ||
    original.track.contentSha256 !== input.identity.originalContentSha256
  ) {
    throw new TranscriptPipelineError(
      "The preferred translation job does not match its original track snapshot.",
    );
  }
  if (
    languagesEquivalent(
      original.track.language,
      input.identity.targetLanguage,
    ) ||
    languagesEquivalent(input.identity.targetLanguage, "en")
  ) {
    throw new TranscriptPipelineError(
      "Supplemental translation work requires a distinct non-English target.",
    );
  }
  const transcript = await translateCanonicalTranscript(
    input.translation,
    original,
    input.identity.targetLanguage,
    input.signal,
  );
  if (
    transcript.track.kind !== "translation" ||
    transcript.track.sourceTrackId !== original.track.id ||
    !languagesEquivalent(
      transcript.track.language,
      input.identity.targetLanguage,
    )
  ) {
    throw new TranscriptPipelineError(
      "The translation provider returned the wrong preferred track.",
    );
  }
  return input.publication.publish({
    identity: input.identity,
    idempotencyKey: input.idempotencyKey,
    transcript,
  });
}

export class TranscriptPipelineError extends Error {
  readonly code = "transcript_pipeline_failed";
  readonly retryable = true;
}

/** No Producer has confirmed the project's rights basis yet. */
export class RightsBasisRequiredError extends Error {
  readonly code = "rights_basis_required";
  readonly retryable = true;
  constructor() {
    super(rightsBasisRequiredMessage);
  }
}

export class PaidServiceDeniedError extends Error {
  readonly code = "paid_service_not_allowed";
  readonly retryable = false;
  constructor() {
    super("This project does not allow this paid service for your role.");
  }
}

/** What was accepted at Start no longer stands. Only a new Start can show and
 * accept the current terms, so Retry failed cannot help. */
export class PaidTermsChangedError extends Error {
  readonly code = "paid_terms_changed";
  readonly retryable = false;
  constructor() {
    super("The paid service or its terms changed after this was started.");
  }
}

/** The paid service gave a final answer, so Retry failed cannot help. */
export class CloudTranscriptionFailedError extends Error {
  readonly code = "cloud_transcription_failed";
  readonly retryable = false;
  constructor() {
    super("The paid transcription service could not transcribe this source.");
  }
}

/** The work is now larger than a Producer approved. */
export class PaidEstimateRoseError extends Error {
  readonly code = "paid_estimate_rose";
  readonly retryable = false;
  constructor() {
    super("The estimate is now above the approved maximum.");
  }
}

/** The paid translation may be finished and saved in Research, so only a retry
 * may answer, never the free translator (#1022). */
export class PaidTranslationUnconfirmedError extends Error {
  readonly code = "paid_translation_unconfirmed";
  readonly retryable = true;
  constructor() {
    super("The paid translation's result has not arrived yet.");
  }
}

/** The approved paid attempt failed, so Retry failed cannot help. */
export class PaidApprovalUsedError extends Error {
  readonly code = "paid_approval_used";
  readonly retryable = false;
  constructor() {
    super("The approval was used by a paid attempt that did not finish.");
  }
}

export class LocalRecognizerUnavailableError extends Error {
  readonly code = "recognizer_not_configured";
  readonly retryable = false;
  constructor() {
    super(
      "No captions are available and local speech recognition is not configured.",
    );
  }
}

export class LocalTranslationUnavailableError extends Error {
  readonly code = "translation_not_configured";
  readonly retryable = false;
  constructor() {
    super("English translation is not configured for this source language.");
  }
}

export function createTranscriptPipelineExecutor(
  options: TranscriptPipelineOptions,
): TranscriptionJobExecutor {
  const now = options.now ?? (() => new Date());
  return async (claimed, context) => {
    const payload = TranscriptionJobPayloadSchema.parse(claimed.job.payload);
    if (!claimed.job.projectId) {
      throw new TranscriptPipelineError(
        "A transcription job must belong to a shared project.",
      );
    }
    if (primaryLanguage(payload.targetLanguage) !== "en") {
      throw new TranscriptPipelineError(
        "The current review workflow requires an English target transcript.",
      );
    }
    if (
      payload.languageDecision &&
      !["confirmed", "unverified"].includes(payload.languageDecision.status)
    ) {
      throw new ActionableLanguageGateError();
    }
    await mkdir(options.scratchRoot, { recursive: true, mode: 0o700 });
    const scratch = await mkdtemp(
      join(options.scratchRoot, `${claimed.job.id}-a${claimed.lease.attempt}-`),
    );
    let cleaned = false;
    let retainScratch = false;
    try {
      const translating =
        payload.translateToEnglish === true && offersTranslation(options);
      const resolved = translating
        ? {
            transcript: await options.publication.readKeptOriginal!(
              claimed.job.id,
              claimed.lease.attempt,
            ),
          }
        : await resolveSourceTranscript(
            options,
            claimed,
            payload,
            scratch,
            context,
            join(options.scratchRoot, `.alignment-${claimed.job.id}`),
            now,
          );
      const source = resolved.transcript;
      const lineageId = await stableUuid(
        `lineage:${claimed.job.projectId}:${payload.catalogVideoId}:${source.track.language}:${payload.targetLanguage}:${languageDecisionIdentity(payload.languageDecision)}`,
      );
      const requiresTranslation =
        primaryLanguage(source.track.language) !==
        primaryLanguage(payload.targetLanguage);
      const uploadedEnglish = requiresTranslation
        ? resolved.uploadedEnglish
        : undefined;
      const suppliedEnglish = uploadedEnglish
        ? await readUploadedEnglish(
            options,
            payload,
            uploadedEnglish,
            source,
            scratch,
            context,
          )
        : undefined;
      // Someone already wrote this video's English, so if it can't be read a
      // person decides what happens next, and never pays to replace it.
      const paidTranslation = uploadedEnglish
        ? undefined
        : payload.translationConsent;
      if (
        requiresTranslation &&
        !translating &&
        !suppliedEnglish &&
        (uploadedEnglish
          ? payload.translateToEnglish !== true
          : !paidTranslation && offersTranslation(options))
      ) {
        if (!options.publication.keepOriginal)
          throw new LocalTranslationUnavailableError();
        await options.publication.keepOriginal(claimed.job.id, {
          attempt: claimed.lease.attempt,
          translatable: translatesHere(
            options,
            source.track.language,
            payload.targetLanguage,
          ),
          transcript: source,
        });
        // The job now waits for someone to ask for English.
        throw new ActionableLanguageGateError();
      }
      const settledEnglish = translating
        ? await translateFromSpeech(options, payload, source, scratch, context)
        : suppliedEnglish;
      const artifactTypes: UploadArtifactType[] = requiresTranslation
        ? [
            "original-normalized",
            "original-srt",
            "english-normalized",
            "english-srt",
          ]
        : ["english-normalized", "english-srt"];
      const grant = await timeTranscriptStage(
        context.timing,
        "upload-grant",
        () =>
          options.publication.createUpload(claimed.job.id, {
            attempt: claimed.lease.attempt,
            lineageId,
            version: 1,
            artifactTypes,
          }),
      );
      const version = grant.version;
      const finalizedArtifacts: FinalizedObject[] = [];
      let uploadedTranslationSource:
        (FinalizedObject & { type: "original-normalized" }) | undefined;
      if (
        requiresTranslation &&
        !settledEnglish &&
        paidTranslation &&
        options.claimedTranslation
      ) {
        const sourceBytes = timeTranscriptEncoding(context.timing, () =>
          encodeJson(source),
        );
        const artifact = await timeTranscriptStage(
          context.timing,
          "artifact-upload",
          () =>
            options.publication.upload(
              requiredTarget(grant, "original-normalized"),
              sourceBytes,
              "application/json",
            ),
        );
        if (artifact.type !== "original-normalized") {
          throw new TranscriptPipelineError(
            "Publication adapter returned the wrong translation source artifact type.",
          );
        }
        uploadedTranslationSource = {
          ...artifact,
          type: "original-normalized",
        };
      }
      const resolvedEnglish = settledEnglish
        ? {
            transcript: settledEnglish,
            serverArtifacts: [],
            paidTranslationMissed: undefined,
          }
        : await resolveEnglishTranscript(
            options,
            claimed,
            payload,
            paidTranslation,
            source,
            grant.uploadId,
            uploadedTranslationSource,
            context,
          );
      const english = resolvedEnglish.transcript;
      await context.setStage("uploading");
      const artifacts = artifactPayloads(source, english);
      if (uploadedTranslationSource) {
        finalizedArtifacts.push(uploadedTranslationSource);
      }
      finalizedArtifacts.push(...resolvedEnglish.serverArtifacts);
      const serverArtifactTypes = new Set<UploadArtifactType>(
        resolvedEnglish.serverArtifacts.map((artifact) => artifact.type),
      );
      for (const artifact of artifacts) {
        if (
          artifact.type === uploadedTranslationSource?.type ||
          serverArtifactTypes.has(artifact.type)
        )
          continue;
        const target = requiredTarget(grant, artifact.type);
        const bytes = timeTranscriptEncoding(context.timing, artifact.bytes);
        finalizedArtifacts.push(
          await timeTranscriptStage(context.timing, "artifact-upload", () =>
            options.publication.upload(target, bytes, artifact.contentType),
          ),
        );
      }
      const transcriptVersionId = await stableUuid(
        `transcript-version:${claimed.job.id}:${source.track.contentSha256}:${english.track.contentSha256}:${languageDecisionIdentity(payload.languageDecision)}`,
      );
      const manifest = TranscriptManifestSchema.parse({
        schemaVersion: 1,
        id: transcriptVersionId,
        projectId: grant.projectId,
        catalogVideoId: grant.catalogVideoId,
        videoId: payload.youtubeVideoId,
        lineageId,
        version,
        sourceLanguage: source.track.language,
        targetLanguage: english.track.language,
        timingPrecision: english.track.timingPrecision,
        provider: source.track.provider,
        ...(source.track.model ? { model: source.track.model } : {}),
        normalizationSchemaVersion: english.track.schemaVersion,
        jobId: claimed.job.id,
        createdBy: claimed.lease.workerId,
        createdAt: now().toISOString(),
        ...(payload.languageDecision
          ? { languageDecision: payload.languageDecision }
          : {}),
        artifacts: finalizedArtifacts,
      });
      const manifestBytes = timeTranscriptEncoding(context.timing, () =>
        encodeJson(manifest),
      );
      const manifestObject = await timeTranscriptStage(
        context.timing,
        "artifact-upload",
        () =>
          options.publication.upload(
            requiredTarget(grant, "manifest"),
            manifestBytes,
            "application/json",
          ),
      );
      if (manifestObject.type !== "manifest") {
        throw new TranscriptPipelineError(
          "Publication adapter returned the wrong manifest artifact type.",
        );
      }

      await cleanupScratch(scratch);
      cleaned = true;
      await timeTranscriptStage(context.timing, "finalize", () =>
        options.publication.finalize(claimed.job.id, {
          attempt: claimed.lease.attempt,
          uploadId: grant.uploadId,
          idempotencyKey: `finalize:${transcriptVersionId}`,
          manifest: { ...manifestObject, type: "manifest" },
          // The text is readable now; its word times follow as their own job.
          wordTiming:
            !requiresTranslation &&
            options.media !== undefined &&
            options.alignment?.supports(source) === true,
          ...(resolvedEnglish.paidTranslationMissed
            ? { paidTranslationMissed: resolvedEnglish.paidTranslationMissed }
            : {}),
        }),
      );
    } catch (error) {
      retainScratch = error instanceof AlignmentShutdownUnconfirmedError;
      throw error;
    } finally {
      if (!cleaned && !retainScratch) await cleanupScratch(scratch);
    }
  };
}

/** With no translator that runs by itself, a foreign video keeps its original
 * transcript and a person chooses what happens next. */
function offersTranslation(options: TranscriptPipelineOptions) {
  return (
    !options.translation &&
    options.publication.keepOriginal !== undefined &&
    options.publication.readKeptOriginal !== undefined
  );
}

/** Whether anything on this computer could put the language into English. */
function translatesHere(
  options: TranscriptPipelineOptions,
  language: string,
  targetLanguage: string,
) {
  if (options.translation)
    return (
      options.translation.checkLanguagePair?.(language, targetLanguage)
        .state !== "unsupported"
    );
  return (
    options.media !== undefined &&
    options.speechTranslation?.checkLanguageSupport(language).state ===
      "supported"
  );
}

/** The English someone uploaded with a foreign video, on its own cue times and
 * linked to the original. Nothing when it can't be read. */
async function readUploadedEnglish(
  options: TranscriptPipelineOptions,
  payload: ReturnType<typeof TranscriptionJobPayloadSchema.parse>,
  track: CaptionTrackCandidate,
  original: NormalizedTranscript,
  scratch: string,
  context: TranscriptionExecutionContext,
): Promise<NormalizedTranscript | undefined> {
  try {
    const caption = await askYouTube(context, "caption-acquisition", () =>
      options.captions!.acquire(
        payload.youtubeVideoId,
        track,
        scratch,
        context.signal,
      ),
    );
    return await timeTranscriptStage(
      context.timing,
      "caption-normalization",
      () => normalizeAcquiredCaption(caption, original.track),
    );
  } catch {
    context.signal.throwIfAborted();
    return undefined;
  }
}

/** Runs before the upload grant is taken: it can outlast one. */
async function translateFromSpeech(
  options: TranscriptPipelineOptions,
  payload: ReturnType<typeof TranscriptionJobPayloadSchema.parse>,
  original: NormalizedTranscript,
  scratch: string,
  context: TranscriptionExecutionContext,
): Promise<NormalizedTranscript> {
  const { media, speechTranslation } = options;
  if (!media || !speechTranslation)
    throw new LocalTranslationUnavailableError();
  await context.setStage("acquiring");
  const audio = await askYouTube(context, "media-acquisition", () =>
    media.acquireAuthorizedSource(
      payload.youtubeVideoId,
      scratch,
      context.signal,
    ),
  );
  await context.setStage("translating");
  const started = performance.now();
  return timeTranscriptStage(context.timing, "translation", () =>
    speechTranslation.translateSpeech({
      original,
      inputPath: audio.scratchPath,
      signal: context.signal,
      onProgress: (percent) =>
        context.reportProgress(percent, performance.now() - started),
    }),
  );
}

/** YouTube now and then refuses a request that works seconds later. A failed
 * job waits for the researcher to retry it, so one refusal must not end it. */
async function askYouTube<T>(
  context: TranscriptionExecutionContext,
  stage: Parameters<typeof timeTranscriptStage>[1],
  request: () => Promise<T>,
): Promise<T> {
  try {
    return await timeTranscriptStage(context.timing, stage, request);
  } catch (error) {
    if (context.signal.aborted) throw context.signal.reason;
    if (
      error instanceof SourceUnavailableError ||
      error instanceof SpeechLaneRequiredError
    )
      throw error;
    return timeTranscriptStage(context.timing, stage, request);
  }
}

async function resolveSourceTranscript(
  options: TranscriptPipelineOptions,
  claimed: ClaimedTranscriptionJob,
  payload: ReturnType<typeof TranscriptionJobPayloadSchema.parse>,
  scratch: string,
  context: TranscriptionExecutionContext,
  attemptMarker: string,
  now: () => Date,
): Promise<{
  transcript: NormalizedTranscript;
  /** English someone uploaded for this foreign video, not read yet. */
  uploadedEnglish?: CaptionTrackCandidate;
}> {
  let media: Promise<AcquiredMedia> | undefined;
  const acquireMedia = () =>
    (media ??= askYouTube(context, "media-acquisition", () =>
      options.media!.acquireAuthorizedSource(
        payload.youtubeVideoId,
        scratch,
        context.signal,
      ),
    ));
  // Only a free local recognizer listens before the researcher is asked.
  const hearLanguage = async () => {
    if (
      !options.media ||
      !options.speechToText?.detectLanguage ||
      payload.transcriptionExecutionPolicy?.execution === "cloud"
    )
      return undefined;
    await context.setStage("acquiring");
    const { scratchPath } = await acquireMedia();
    try {
      const language = await options.speechToText.detectLanguage({
        inputPath: scratchPath,
        signal: context.signal,
      });
      // With no way to put it into English, asking is what lets the researcher
      // add English subtitles; going on would only end in a failed job.
      return language && reachesTarget(language) ? language : undefined;
    } catch {
      context.signal.throwIfAborted();
      return undefined;
    }
  };
  const reachesTarget = (language: string) => {
    // Hearing something other than what YouTube reported is a disagreement.
    if (pair) return languagesEquivalent(language, pair.original.language);
    if (languagesEquivalent(language, payload.targetLanguage)) return true;
    if (!payload.translationConsent && offersTranslation(options)) return true;
    const capability = translationCapabilityFor(
      options,
      language,
      payload.targetLanguage,
      payload.languageDecision,
      payload.translationConsent,
    );
    return capability
      ? capability.state === "supported"
      : options.translation !== undefined;
  };
  await context.setStage("resolving");
  const tracks = await askYouTube(context, "caption-discovery", async () =>
    options.captions
      ? options.captions.discover(
          payload.youtubeVideoId,
          context.signal,
          scratch,
        )
      : [],
  );
  const confirmedLanguage = confirmedLanguageFrom(payload);
  const selection = {
    targetLanguage: payload.targetLanguage,
    sourcePolicy: payload.sourcePolicy,
    ...(confirmedLanguage ? { confirmedLanguage } : {}),
  };
  const pair = options.captions && uploadedEnglishPair(tracks, selection);
  const uploadedEnglish = pair ? { uploadedEnglish: pair.english } : {};
  let plan = selectTranscriptSource(tracks, selection);

  if (plan.strategy === "caption" && options.captions) {
    const captionTrack = plan.track;
    let transcript: NormalizedTranscript | undefined;
    const captionGate = gateCaptionLanguage({
      track: plan.track,
      ...(payload.creatorReportedLanguage
        ? { creatorLanguage: payload.creatorReportedLanguage }
        : {}),
      ...(payload.languageDecision
        ? { confirmedDecision: payload.languageDecision }
        : {}),
    });
    // Uploaded English leaves nothing to translate.
    const translationCapability = pair
      ? undefined
      : translationCapabilityFor(
          options,
          plan.sourceLanguage,
          payload.targetLanguage,
          payload.languageDecision,
          payload.translationConsent,
        );
    await context.recordSourcePlan(plan);
    let heard = false;
    let languageKnown =
      payload.creatorReportedLanguage !== undefined ||
      payload.languageDecision?.status === "confirmed" ||
      captionSettlesSpokenLanguage(tracks, plan.track);
    if (
      !languageKnown &&
      !tracks.some(
        (track) => track.spokenLanguage || track.kind === "automatic",
      )
    ) {
      const spokenLanguage = await hearLanguage().catch((error: unknown) => {
        // These captions need no audio, so a failed download only means asking.
        if (
          error instanceof SourceUnavailableError ||
          error instanceof SpeechLaneRequiredError
        )
          throw error;
        context.signal.throwIfAborted();
        return undefined;
      });
      heard =
        spokenLanguage !== undefined &&
        captionSettlesSpokenLanguage(
          [{ ...plan.track, spokenLanguage }],
          plan.track,
        );
      languageKnown = heard;
    }
    const observed = await observeLanguageEvidence(
      context,
      claimed,
      payload,
      {
        ...(heard
          ? { source: "speech_detection", provider: "speech-to-text" }
          : {
              source: "caption",
              provider: "caption-discovery",
              captionKind: plan.track.kind,
            }),
        // Reporting no language is what asks the researcher to confirm one.
        ...(languageKnown
          ? { reportedLanguage: normalizeLanguageTag(plan.sourceLanguage) }
          : {}),
        trackFingerprint: trackFingerprint(plan.track),
      },
      translationCapability,
      now,
    );
    if (
      captionGate.state !== "accepted" ||
      (translationCapability && translationCapability.state !== "supported") ||
      observed.gate.state !== "ready"
    ) {
      throw new ActionableLanguageGateError();
    }
    try {
      await context.setStage("acquiring");
      const caption = await askYouTube(context, "caption-acquisition", () =>
        options.captions!.acquire(
          payload.youtubeVideoId,
          captionTrack,
          scratch,
          context.signal,
        ),
      );
      transcript = await timeTranscriptStage(
        context.timing,
        "caption-normalization",
        () => normalizeAcquiredCaption(caption),
      );
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason;
      // With English at hand, the original is only worth hearing for free.
      if (pair && payload.transcriptionExecutionPolicy?.execution === "cloud")
        throw error;
      plan = TranscriptSourcePlanSchema.parse({
        strategy: "speech-to-text",
        targetLanguage: payload.targetLanguage,
        requiresLanguageDetection: true,
        reason: "caption-acquisition-failed",
      });
    }
    if (transcript) {
      // The source plan was recorded before the language gate above.
      return { transcript, ...uploadedEnglish };
    }
  }

  await context.recordSourcePlan(plan);
  // Caption-only installations must still claim and publish captioned videos.
  // Missing fallback is terminal, not an infinite standby or fake transcript.
  // Cloud-policy jobs may run without a local recognizer; the local one is
  // then only needed for the explicit local fallback.
  if (
    !options.media ||
    (!options.speechToText &&
      payload.transcriptionExecutionPolicy?.execution !== "cloud")
  )
    throw new LocalRecognizerUnavailableError();
  const spokenLanguage =
    confirmedLanguageFrom(payload) ?? (await hearLanguage());
  if (!spokenLanguage) {
    await observeLanguageEvidence(
      context,
      claimed,
      payload,
      {
        source: "speech_detection",
        provider: "speech-to-text",
      },
      undefined,
      now,
    );
    throw new ActionableLanguageGateError();
  } else {
    const speechToText = await speechToTextForPolicy(
      options,
      claimed,
      payload,
      false,
    );
    const speechCapability = speechCapabilityFor(speechToText, spokenLanguage);
    const observed = await observeLanguageEvidence(
      context,
      claimed,
      payload,
      {
        source: "speech_detection",
        provider: speechCapability.provider,
        ...(confirmedLanguageFrom(payload)
          ? {}
          : { reportedLanguage: normalizeLanguageTag(spokenLanguage) }),
      },
      undefined,
      now,
      speechCapability,
    );
    if (
      speechCapability.state !== "supported" ||
      observed.gate.state !== "ready"
    ) {
      throw new ActionableLanguageGateError();
    }
  }
  await context.setStage("acquiring");
  const audio = await acquireMedia();
  await context.setStage("transcribing");
  const policy = payload.transcriptionExecutionPolicy;
  const transcriptionInput = {
    videoId: payload.youtubeVideoId,
    inputPath: audio.scratchPath,
    workId: claimed.job.id,
    language: spokenLanguage,
    signal: context.signal,
  };
  let selectedSpeechToText: PaidSpeechToText;
  let startedCloud = false;
  let audioSeconds: number | undefined;
  // Admission can refuse before any paid operation exists. Only a successful
  // start can be settled; a denied start can select the free route once.
  try {
    context.signal.throwIfAborted();
    audioSeconds =
      policy?.execution === "cloud"
        ? await timeTranscriptStage(context.timing, "audio-duration", () =>
            flacDurationSeconds(audio.scratchPath),
          ).catch(() => undefined)
        : undefined;
    context.signal.throwIfAborted();
    selectedSpeechToText = await speechToTextForPolicy(
      options,
      claimed,
      payload,
      true,
      audioSeconds,
    );
    startedCloud =
      policy?.execution === "cloud" && !selectedSpeechToText.alreadyPaid;
  } catch (error) {
    context.signal.throwIfAborted();
    const code =
      error instanceof Error && "code" in error ? error.code : undefined;
    if (!isBudgetDenialCode(code) || policy?.execution !== "cloud") throw error;
    if (
      policy.fallback !== "local" ||
      !options.speechToText ||
      speechCapabilityFor(options.speechToText, spokenLanguage).state !==
        "supported"
    ) {
      throw new WorkerBudgetDeniedError(code);
    }
    selectedSpeechToText = options.speechToText;
  }
  let transcript: NormalizedTranscript;
  try {
    if (!startedCloud) context.signal.throwIfAborted();
    transcript = await timeTranscriptStage(
      context.timing,
      "speech-to-text",
      () => selectedSpeechToText.transcribe(transcriptionInput),
    );
  } catch (error) {
    // Money stays held while the provider may still be working, so Retry
    // failed can recover the same paid job. That is also why local fallback
    // waits for a final answer: it would abandon work still being charged.
    if (!startedCloud || !(error instanceof ProviderFinalFailureError)) {
      throw error;
    }
    const canceled = isWorkCanceled(context.signal);
    await options.finishCloudSpeechToText?.({
      operationId: claimed.job.id,
      attempt: claimed.lease.attempt,
      state: canceled ? "canceled" : "failed",
      sanitizedFailureCode: canceled ? workCanceledCode : error.code,
      ...(error.cleanup === "failed" ? { cleanup: "failed" as const } : {}),
      ...(error.billed
        ? {
            billed: true as const,
            ...(audioSeconds !== undefined ? { quantity: audioSeconds } : {}),
          }
        : {}),
    });
    if (canceled) throw context.signal.reason;
    if (policy?.fallback !== "local") throw new CloudTranscriptionFailedError();
    startedCloud = false;
    // A cloud failure restarts transcription for the whole locally acquired
    // source; partial provider output is never merged into the canonical track.
    context.signal.throwIfAborted();
    if (!options.speechToText) throw new LocalRecognizerUnavailableError();
    transcript = await timeTranscriptStage(
      context.timing,
      "speech-to-text",
      () => options.speechToText!.transcribe(transcriptionInput),
    );
  }
  if (startedCloud) {
    const billedSeconds =
      audioSeconds ??
      Math.max(...transcript.segments.map((segment) => segment.endMs), 0) /
        1_000;
    await options.finishCloudSpeechToText?.({
      operationId: claimed.job.id,
      attempt: claimed.lease.attempt,
      state: "succeeded",
      // The provider bills the whole recording, not only what was said (#1024).
      ...(billedSeconds > 0
        ? { quantity: billedSeconds }
        : { billed: true as const }),
    });
  }
  const translationCapability = pair
    ? undefined
    : translationCapabilityFor(
        options,
        transcript.track.language,
        payload.targetLanguage,
        payload.languageDecision,
        payload.translationConsent,
      );
  const observed = await observeLanguageEvidence(
    context,
    claimed,
    payload,
    {
      source: "speech_detection",
      provider: transcript.track.provider,
      reportedLanguage: normalizeLanguageTag(transcript.track.language),
      trackFingerprint: transcript.track.contentSha256,
    },
    translationCapability,
    now,
  );
  if (
    (translationCapability && translationCapability.state !== "supported") ||
    observed.gate.state !== "ready"
  ) {
    throw new ActionableLanguageGateError();
  }
  return {
    // English is published first and timed afterwards. A translation is built
    // from its source, so a foreign source still has to be timed here.
    transcript:
      options.alignment?.supports(transcript) &&
      primaryLanguage(transcript.track.language) !==
        primaryLanguage(payload.targetLanguage)
        ? await alignForTranslation(
            options.alignment,
            transcript,
            audio.scratchPath,
            scratch,
            context,
            attemptMarker,
          )
        : transcript,
    ...uploadedEnglish,
  };
}

async function speechToTextForPolicy(
  options: TranscriptPipelineOptions,
  claimed: ClaimedTranscriptionJob,
  payload: ReturnType<typeof TranscriptionJobPayloadSchema.parse>,
  start: boolean,
  audioSeconds?: number,
): Promise<PaidSpeechToText> {
  const policy = payload.transcriptionExecutionPolicy;
  if (!policy || policy.execution === "local") {
    if (!options.speechToText) throw new LocalRecognizerUnavailableError();
    return options.speechToText;
  }
  if (!policy.providerId) {
    throw new TranscriptPipelineError(
      "The cloud transcription policy is missing its provider identifier.",
    );
  }
  if (
    !claimed.job.projectId ||
    !payload.transcriptionGrantId ||
    !options.resolveCloudSpeechToText
  )
    throw new PaidServiceDeniedError();
  const provider = await options.resolveCloudSpeechToText(policy.providerId, {
    projectId: claimed.job.projectId,
    start,
    ...(payload.transcriptionGrantId
      ? { grantId: payload.transcriptionGrantId }
      : {}),
    operationId: claimed.job.id,
    attempt: claimed.lease.attempt,
    policy,
    ...(audioSeconds !== undefined ? { audioSeconds } : {}),
  });
  if (!provider) {
    throw new TranscriptPipelineError(
      `The selected cloud transcription provider (${policy.providerId}) is unavailable on this worker.`,
    );
  }
  return provider;
}

async function alignForTranslation(
  alignment: TranscriptAlignmentProvider,
  transcript: NormalizedTranscript,
  inputPath: string,
  scratchDirectory: string,
  context: TranscriptionExecutionContext,
  attemptMarker: string,
) {
  context.signal.throwIfAborted();
  await context.setStage("aligning");
  return alignExclusively({
    alignment,
    transcript,
    inputPath,
    scratchDirectory,
    attemptMarker,
    signal: context.signal,
    timing: context.timing,
  });
}

async function resolveEnglishTranscript(
  options: TranscriptPipelineOptions,
  claimed: ClaimedTranscriptionJob,
  payload: ReturnType<typeof TranscriptionJobPayloadSchema.parse>,
  consent: CloudTranslationConsent | undefined,
  source: NormalizedTranscript,
  uploadId: string,
  uploadedSource:
    (FinalizedObject & { type: "original-normalized" }) | undefined,
  context: TranscriptionExecutionContext,
): Promise<{
  transcript: NormalizedTranscript;
  serverArtifacts: (FinalizedObject & { type: UploadArtifactType })[];
  /** Set when paid translation was chosen but the free one made this. */
  paidTranslationMissed?: PaidTranslationMissed;
}> {
  if (
    primaryLanguage(source.track.language) ===
    primaryLanguage(payload.targetLanguage)
  ) {
    return { transcript: source, serverArtifacts: [] };
  }
  if (consent) {
    if (!options.claimedTranslation) throw new PaidServiceDeniedError();
    await context.setStage("translating");
    if (!uploadedSource) {
      throw new TranscriptPipelineError(
        "Cloud translation requires a verified uploaded source artifact.",
      );
    }
    try {
      const published = await timeTranscriptStage(
        context.timing,
        "translation",
        () =>
          options.claimedTranslation!.translate({
            jobId: claimed.job.id,
            attempt: claimed.lease.attempt,
            consent,
            uploadId,
            sourceArtifact: uploadedSource,
            targetLanguage: payload.targetLanguage,
            signal: context.signal,
          }),
      );
      return {
        transcript: published.transcript,
        serverArtifacts: [
          published.normalizedArtifact,
          published.subtitleArtifact,
        ],
      };
    } catch (error) {
      const code =
        error instanceof Error && "code" in error ? error.code : undefined;
      if (
        code === "paid_service_not_allowed" ||
        code === "paid_estimate_rose" ||
        code === "paid_translation_unconfirmed"
      )
        throw error;
      if (isBudgetDenialCode(code)) {
        context.signal.throwIfAborted();
        if (
          !options.translation ||
          options.translation.checkLanguagePair?.(
            source.track.language,
            payload.targetLanguage,
          ).state === "unsupported"
        ) {
          throw new WorkerBudgetDeniedError(code);
        }
      }
      if (code === "rights_basis_required") throw error;
      if (context.signal.aborted || !options.translation) throw error;
      // A cloud failure discards all remote partial output and makes exactly one
      // local attempt. It never selects a second cloud provider, and the result
      // says that the paid translation is not what made it.
      const missed = PaidTranslationMissedSchema.safeParse(code);
      return {
        paidTranslationMissed: missed.success
          ? missed.data
          : "paid_translation_failed",
        transcript: await timeTranscriptStage(
          context.timing,
          "translation",
          () =>
            translateCanonicalTranscript(
              options.translation!,
              source,
              payload.targetLanguage,
              context.signal,
            ),
        ).catch((localError: unknown) => {
          // Retry can't lift these refusals, so they must not be hidden behind
          // a free translator that could not help either.
          if (
            !context.signal.aborted &&
            (code === "paid_terms_changed" || code === "paid_approval_used")
          )
            throw error;
          throw localError;
        }),
        serverArtifacts: [],
      };
    }
  }
  if (!options.translation) {
    throw new LocalTranslationUnavailableError();
  }
  await context.setStage("translating");
  return {
    transcript: await timeTranscriptStage(context.timing, "translation", () =>
      translateCanonicalTranscript(
        options.translation!,
        source,
        payload.targetLanguage,
        context.signal,
      ),
    ),
    serverArtifacts: [],
  };
}

function confirmedLanguageFrom(
  payload: ReturnType<typeof TranscriptionJobPayloadSchema.parse>,
) {
  return payload.languageDecision?.status === "confirmed"
    ? payload.languageDecision.resolvedLanguage
    : undefined;
}

function speechCapabilityFor(
  provider: SpeechToTextProvider,
  language: string,
): LanguageCapabilityResult {
  if (provider.checkLanguageSupport) {
    return provider.checkLanguageSupport(language);
  }
  return {
    state: "unknown",
    provider: "speech-to-text",
    operation: "speech_to_text",
    sourceLanguage: normalizeLanguageTag(language),
    reason: "capability_not_advertised",
  };
}

function translationCapabilityFor(
  options: TranscriptPipelineOptions,
  sourceLanguage: string,
  targetLanguage: string,
  decision: ReturnType<
    typeof TranscriptionJobPayloadSchema.parse
  >["languageDecision"],
  consent?: CloudTranslationConsent,
): LanguageCapabilityResult | undefined {
  if (languagesEquivalent(sourceLanguage, targetLanguage)) return undefined;
  if (consent)
    return options.cloudTranslationCapability?.(
      consent.provider,
      sourceLanguage,
      targetLanguage,
    );
  // Nothing has to translate it yet: the original is kept and English offered.
  if (offersTranslation(options)) return undefined;
  if (options.translation?.checkLanguagePair) {
    return options.translation.checkLanguagePair(
      sourceLanguage,
      targetLanguage,
    );
  }
  if (!decision || decision.status !== "confirmed") return undefined;
  return {
    state: "unknown",
    provider: "translation-provider",
    operation: "translation",
    sourceLanguage: normalizeLanguageTag(sourceLanguage),
    targetLanguage: normalizeLanguageTag(targetLanguage),
    reason: "capability_not_advertised",
  };
}

async function observeLanguageEvidence(
  context: TranscriptionExecutionContext,
  claimed: ClaimedTranscriptionJob,
  payload: ReturnType<typeof TranscriptionJobPayloadSchema.parse>,
  evidence: Omit<
    ProviderLanguageEvidence,
    "id" | "projectId" | "videoId" | "jobId" | "attempt" | "createdAt"
  >,
  translationCapability: LanguageCapabilityResult | undefined,
  now: () => Date,
  speechCapability?: LanguageCapabilityResult,
) {
  return context.observeLanguageEvidence({
    attempt: claimed.lease.attempt,
    evidence: {
      id: randomUUID(),
      projectId: claimed.job.projectId!,
      videoId: payload.catalogVideoId,
      ...evidence,
      jobId: claimed.job.id,
      attempt: claimed.lease.attempt,
      createdAt: now().toISOString(),
    },
    ...(speechCapability ? { speechCapability } : {}),
    ...(translationCapability ? { translationCapability } : {}),
  });
}

function trackFingerprint(track: {
  id: string;
  language: string;
  kind: "manual" | "automatic";
  translatable: boolean;
  downloadAccess: "available" | "authorization-required" | "unavailable";
}) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        id: track.id,
        language: track.language,
        kind: track.kind,
        translatable: track.translatable,
        downloadAccess: track.downloadAccess,
      }),
    )
    .digest("hex");
}

function languageDecisionIdentity(
  decision: ReturnType<
    typeof TranscriptionJobPayloadSchema.parse
  >["languageDecision"],
) {
  return JSON.stringify(decision ?? null);
}

function artifactPayloads(
  source: NormalizedTranscript,
  english: NormalizedTranscript,
): Array<{
  type: UploadArtifactType;
  bytes: () => Uint8Array;
  contentType: string;
}> {
  const englishArtifacts = [
    {
      type: "english-normalized" as const,
      bytes: () => encodeJson(english),
      contentType: "application/json",
    },
    {
      type: "english-srt" as const,
      bytes: () => new TextEncoder().encode(transcriptToSrt(english)),
      contentType: "application/x-subrip",
    },
  ];
  if (source.track.id === english.track.id) return englishArtifacts;
  return [
    {
      type: "original-normalized",
      bytes: () => encodeJson(source),
      contentType: "application/json",
    },
    {
      type: "original-srt",
      bytes: () => new TextEncoder().encode(transcriptToSrt(source)),
      contentType: "application/x-subrip",
    },
    ...englishArtifacts,
  ];
}

function requiredTarget(
  grant: TranscriptUploadGrant,
  type: TranscriptArtifact["type"],
) {
  const target = grant.targets.find((candidate) => candidate.type === type);
  if (!target) {
    throw new TranscriptPipelineError(
      `Transcript upload grant omitted the ${type} target.`,
    );
  }
  return target;
}

async function cleanupScratch(path: string) {
  await rm(path, { recursive: true, force: true });
  const remains = await access(path).then(
    () => true,
    () => false,
  );
  if (remains) {
    throw new TranscriptPipelineError(
      "Job scratch cleanup could not be verified before finalization.",
    );
  }
}

function primaryLanguage(language: string) {
  return language.trim().toLowerCase().replaceAll("_", "-").split("-")[0];
}

function encodeJson(value: unknown) {
  return new TextEncoder().encode(JSON.stringify(value));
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

export class HttpTranscriptPublicationClient implements TranscriptPublicationClient {
  readonly #baseUrl: URL;
  readonly #authorization: string;
  readonly #fetcher: typeof fetch;
  readonly #memoryTargets = new Map<
    string,
    { jobId: string; attempt: number; uploadId: string }
  >();

  constructor(options: {
    baseUrl: string;
    authorization: string;
    fetcher?: typeof fetch;
  }) {
    this.#baseUrl = new URL(options.baseUrl);
    this.#authorization = options.authorization;
    this.#fetcher = options.fetcher ?? fetch;
  }

  async createUpload(
    jobId: string,
    input: {
      attempt: number;
      lineageId: string;
      version: number;
      artifactTypes: UploadArtifactType[];
    },
  ) {
    const body = WorkerCreateTranscriptUploadRequestSchema.parse(input);
    const response = await this.api(
      `/api/transcription-jobs/${encodeURIComponent(jobId)}/transcript-uploads`,
      body,
    );
    const grant = TranscriptUploadGrantSchema.parse(response);
    for (const target of grant.targets) {
      if (new URL(target.uploadUrl).protocol === "memory-upload:") {
        this.#memoryTargets.set(target.objectKey, {
          jobId,
          attempt: input.attempt,
          uploadId: grant.uploadId,
        });
      }
    }
    return grant;
  }

  async upload(
    target: TranscriptUploadGrant["targets"][number],
    bytes: Uint8Array,
    contentType: string,
  ): Promise<FinalizedObject> {
    if (new URL(target.uploadUrl).protocol === "memory-upload:") {
      const context = this.#memoryTargets.get(target.objectKey);
      if (!context) {
        throw new TranscriptPipelineError(
          "Memory transcript upload target is missing its claimed-job context.",
        );
      }
      return FinalizedObjectSchema.parse(
        await this.api(
          `/api/transcription-jobs/${encodeURIComponent(context.jobId)}/transcript-uploads/${encodeURIComponent(context.uploadId)}/artifacts`,
          {
            attempt: context.attempt,
            type: target.type,
            objectKey: target.objectKey,
            contentType,
            bytesBase64: Buffer.from(bytes).toString("base64"),
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        ),
      );
    }
    const response = await this.#fetcher(target.uploadUrl, {
      method: "PUT",
      headers: { "content-type": contentType },
      body: Buffer.from(bytes),
    });
    if (!response.ok) {
      throw new TranscriptPipelineError(
        `Transcript artifact upload failed (${response.status}).`,
      );
    }
    const objectVersionId = response.headers.get("x-amz-version-id");
    if (!objectVersionId) {
      throw new TranscriptPipelineError(
        "Transcript upload did not return an object version ID.",
      );
    }
    return FinalizedObjectSchema.parse({
      type: target.type,
      objectKey: target.objectKey,
      objectVersionId,
      byteSize: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }

  async finalize(
    jobId: string,
    input: {
      attempt: number;
      uploadId: string;
      idempotencyKey: string;
      manifest: FinalizedObject & { type: "manifest" };
      wordTiming?: boolean;
      paidTranslationMissed?: PaidTranslationMissed;
    },
  ) {
    const body = WorkerFinalizeTranscriptRequestSchema.parse(input);
    const finalized = ActiveTranscriptBundleSchema.parse(
      await this.api(
        `/api/transcription-jobs/${encodeURIComponent(jobId)}/finalize`,
        body,
      ),
    );
    for (const [objectKey, context] of this.#memoryTargets) {
      if (context.uploadId === input.uploadId)
        this.#memoryTargets.delete(objectKey);
    }
    return finalized;
  }

  async keepOriginal(jobId: string, input: KeepOriginalTranscriptRequest) {
    await this.post(
      `/api/transcription-jobs/${encodeURIComponent(jobId)}/kept-original`,
      input,
    );
  }

  async readKeptOriginal(jobId: string, attempt: number) {
    return NormalizedTranscriptSchema.parse(
      await this.api(
        `/api/transcription-jobs/${encodeURIComponent(jobId)}/kept-original/read`,
        { attempt },
      ),
    );
  }

  private async api(path: string, body: unknown) {
    return (await this.post(path, body)).json();
  }

  private async post(path: string, body: unknown) {
    const response = await this.#fetcher(new URL(path, this.#baseUrl), {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: this.#authorization,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new TranscriptPipelineError(
        `Transcript publication API failed (${response.status}).`,
      );
    }
    return response;
  }
}
