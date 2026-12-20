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
  ClaimedCaptionCheckpointSchema,
  WorkerCaptionCheckpointRequestSchema,
  FinalizedObjectSchema,
  NormalizedTranscriptSchema,
  TranscriptManifestSchema,
  TranscriptSourcePlanSchema,
  TranscriptUploadGrantSchema,
  TranscriptionJobPayloadSchema,
  WorkerCreateTranscriptUploadRequestSchema,
  WorkerFinalizeTranscriptRequestSchema,
  type ActiveTranscriptBundle,
  type ClaimedTranscriptionJob,
  type ClaimedCaptionCheckpoint,
  type TranscriptPublicationPhase,
  type CloudTranslationConsent,
  type DerivedTranslation,
  type DerivedTranslationIdentity,
  type FinalizedObject,
  type LanguageCapabilityResult,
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
} from "@research-video/contracts";
import type { MediaAcquisitionProvider } from "@research-video/media";
import {
  ProviderExecutionError,
  TranscriptSourceResolver,
  gateCaptionLanguage,
  translateCanonicalTranscript,
  type CaptionProvider,
  type SpeechToTextProvider,
  type TranslationProvider,
} from "@research-video/providers";
import { normalizeAcquiredCaption } from "@research-video/providers/captions-local";
import { AlignmentShutdownUnconfirmedError } from "@research-video/providers/alignment-local";
import {
  isExactCaptionTimingUpgrade,
  transcriptToSrt,
} from "@research-video/transcript";

import {
  ActionableLanguageGateError,
  type TranscriptionExecutionContext,
  type TranscriptionJobExecutor,
} from "./worker.ts";

type UploadArtifactType = Exclude<TranscriptArtifact["type"], "manifest">;

export interface TranscriptPublicationClient {
  readCaptionCheckpoint(
    jobId: string,
    attempt: number,
  ): Promise<ClaimedCaptionCheckpoint | undefined>;
  createUpload(
    jobId: string,
    input: {
      attempt: number;
      phase?: TranscriptPublicationPhase;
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
      phase?: TranscriptPublicationPhase;
      uploadId: string;
      idempotencyKey: string;
      manifest: FinalizedObject & { type: "manifest" };
    },
  ): Promise<ActiveTranscriptBundle>;
}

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
  ) =>
    | SpeechToTextProvider
    | undefined
    | Promise<SpeechToTextProvider | undefined>;
  finishCloudSpeechToText?: (input: {
    operationId: string;
    attempt: number;
    state: "succeeded" | "failed";
    quantity?: number;
    sanitizedFailureCode?: string;
  }) => Promise<void>;
  translation?: TranslationProvider;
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

export class PaidServiceDeniedError extends Error {
  readonly code = "paid_service_not_allowed";
  readonly retryable = false;
  constructor() {
    super("This project does not allow this paid service for your role.");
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

class CaptionTimingUnavailableError extends Error {
  readonly code = "caption_timing_unavailable";
  constructor() {
    super(
      "Captions remain available, but complete word timing could not be prepared.",
    );
  }
}

class PreviousAlignmentPendingError extends Error {
  readonly code = "previous_alignment_pending";

  constructor() {
    super(
      "An earlier word alignment attempt must stop before retrying on this worker.",
    );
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
    let scratch = await mkdtemp(
      join(options.scratchRoot, `${claimed.job.id}-a${claimed.lease.attempt}-`),
    );
    let cleaned = false;
    let retainScratch = false;
    try {
      const marker = join(options.scratchRoot, `.alignment-${claimed.job.id}`);
      let checkpoint =
        claimed.lease.attempt > 1
          ? await options.publication.readCaptionCheckpoint(
              claimed.job.id,
              claimed.lease.attempt,
            )
          : undefined;
      const cleanup = async () => {
        await cleanupScratch(scratch);
        cleaned = true;
      };
      if (!checkpoint) {
        const resolved = await resolveSourceTranscript(
          options,
          claimed,
          payload,
          scratch,
          context,
          marker,
          now,
        );
        const source = resolved.transcript;
        const lineageId = await stableUuid(
          `lineage:${claimed.job.projectId}:${payload.catalogVideoId}:${source.track.language}:${payload.targetLanguage}:${languageDecisionIdentity(payload.languageDecision)}`,
        );
        if (!resolved.progressive) {
          await publishTranscript(
            options,
            claimed,
            payload,
            source,
            lineageId,
            context,
            now,
            cleanup,
          );
          return;
        }
        const published = await publishTranscript(
          options,
          claimed,
          payload,
          source,
          lineageId,
          context,
          now,
          cleanup,
          "caption_base",
        );
        // The durable server pin, not local mutable state, is the alignment input.
        checkpoint = await options.publication.readCaptionCheckpoint(
          claimed.job.id,
          claimed.lease.attempt,
        );
        if (
          !checkpoint ||
          checkpoint.lineageId !== lineageId ||
          checkpoint.transcriptVersionId !== published.transcriptVersionId ||
          JSON.stringify(checkpoint.transcript) !==
            JSON.stringify(published.source)
        )
          throw new TranscriptPipelineError(
            "Finalized caption checkpoint is missing or changed.",
          );
        scratch = await mkdtemp(
          join(
            options.scratchRoot,
            `${claimed.job.id}-a${claimed.lease.attempt}-`,
          ),
        );
        cleaned = false;
      }
      const base = checkpoint.transcript;
      const expectedLineageId = await stableUuid(
        `lineage:${claimed.job.projectId}:${payload.catalogVideoId}:${base.track.language}:${payload.targetLanguage}:${languageDecisionIdentity(payload.languageDecision)}`,
      );
      if (
        checkpoint.jobId !== claimed.job.id ||
        checkpoint.projectId !== claimed.job.projectId ||
        checkpoint.lineageId !== expectedLineageId ||
        checkpoint.catalogVideoId !== payload.catalogVideoId ||
        base.track.videoId !== payload.youtubeVideoId ||
        primaryLanguage(base.track.language) !== "en" ||
        !["youtube-manual", "youtube-auto"].includes(base.track.source) ||
        base.track.kind !== "english" ||
        base.track.alignment ||
        base.track.timingPrecision === "word"
      )
        throw new TranscriptPipelineError(
          "Caption checkpoint does not match the claimed source.",
        );
      context.signal.throwIfAborted();
      if (!options.media || !options.alignment?.supports(base))
        throw new CaptionTimingUnavailableError();
      const aligned = await alignSourceTranscript(
        options.alignment,
        base,
        () => acquireAlignmentAudio(options, payload, scratch, context),
        scratch,
        context,
        marker,
      );
      const successor = NormalizedTranscriptSchema.parse({
        ...aligned,
        track: { ...aligned.track, version: base.track.version + 1 },
      });
      if (!(await isExactCaptionTimingUpgrade(base, successor)))
        throw new CaptionTimingUnavailableError();
      await publishTranscript(
        options,
        claimed,
        payload,
        successor,
        checkpoint.lineageId,
        context,
        now,
        cleanup,
        "timing_upgrade",
        successor.track.version,
      );
    } catch (error) {
      retainScratch = error instanceof AlignmentShutdownUnconfirmedError;
      throw error;
    } finally {
      if (!cleaned && !retainScratch) await cleanupScratch(scratch);
    }
  };
}

async function publishTranscript(
  options: TranscriptPipelineOptions,
  claimed: ClaimedTranscriptionJob,
  payload: ReturnType<typeof TranscriptionJobPayloadSchema.parse>,
  source: NormalizedTranscript,
  lineageId: string,
  context: TranscriptionExecutionContext,
  now: () => Date,
  cleanup: () => Promise<void>,
  phase?: Exclude<TranscriptPublicationPhase, "standard">,
  minimumVersion = 1,
) {
  const requiresTranslation =
    primaryLanguage(source.track.language) !==
    primaryLanguage(payload.targetLanguage);
  const artifactTypes: UploadArtifactType[] = requiresTranslation
    ? [
        "original-normalized",
        "original-srt",
        "english-normalized",
        "english-srt",
      ]
    : ["english-normalized", "english-srt"];
  const grant = await timeTranscriptStage(context.timing, "upload-grant", () =>
    options.publication.createUpload(claimed.job.id, {
      attempt: claimed.lease.attempt,
      lineageId,
      version: minimumVersion,
      ...(phase ? { phase } : {}),
      artifactTypes,
    }),
  );
  const version = grant.version;
  if (phase) {
    if (
      grant.phase !== phase ||
      grant.jobId !== claimed.job.id ||
      grant.projectId !== claimed.job.projectId ||
      grant.catalogVideoId !== payload.catalogVideoId ||
      grant.lineageId !== lineageId ||
      version < minimumVersion
    )
      throw new TranscriptPipelineError(
        "Caption publication grant does not match the claimed phase.",
      );
    source = NormalizedTranscriptSchema.parse({
      ...source,
      track: { ...source.track, version },
    });
  }
  const finalizedArtifacts: FinalizedObject[] = [];
  let uploadedTranslationSource:
    (FinalizedObject & { type: "original-normalized" }) | undefined;
  if (
    requiresTranslation &&
    payload.translationConsent &&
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
  const resolvedEnglish = await resolveEnglishTranscript(
    options,
    claimed,
    payload,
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
    `transcript-version:${claimed.job.id}:${source.track.contentSha256}:${english.track.contentSha256}:${languageDecisionIdentity(payload.languageDecision)}${phase ? `:${phase}:${version}` : ""}`,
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

  await cleanup();
  context.signal.throwIfAborted();
  const receipt = await timeTranscriptStage(context.timing, "finalize", () =>
    options.publication.finalize(claimed.job.id, {
      attempt: claimed.lease.attempt,
      ...(phase ? { phase } : {}),
      uploadId: grant.uploadId,
      idempotencyKey: `finalize:${transcriptVersionId}`,
      manifest: { ...manifestObject, type: "manifest" },
    }),
  );
  if (
    phase &&
    (receipt.transcriptVersionId !== transcriptVersionId ||
      receipt.manifest.id !== transcriptVersionId ||
      receipt.manifest.jobId !== claimed.job.id ||
      receipt.manifest.projectId !== grant.projectId ||
      receipt.manifest.catalogVideoId !== grant.catalogVideoId ||
      receipt.manifest.lineageId !== lineageId ||
      receipt.manifest.version !== version ||
      receipt.manifestObject.sha256 !== manifestObject.sha256 ||
      receipt.manifestObject.objectVersionId !== manifestObject.objectVersionId)
  )
    throw new TranscriptPipelineError(
      "Caption publication receipt does not match the finalized phase.",
    );
  return { source, transcriptVersionId };
}

async function acquireAlignmentAudio(
  options: TranscriptPipelineOptions,
  payload: ReturnType<typeof TranscriptionJobPayloadSchema.parse>,
  scratch: string,
  context: TranscriptionExecutionContext,
) {
  if (!options.media)
    throw new TranscriptPipelineError(
      "Local word alignment requires an audio acquisition provider.",
    );
  const audio = await timeTranscriptStage(
    context.timing,
    "media-acquisition",
    () =>
      options.media!.acquireAuthorizedSource(
        payload.youtubeVideoId,
        scratch,
        context.signal,
      ),
  );
  return audio.scratchPath;
}

async function resolveSourceTranscript(
  options: TranscriptPipelineOptions,
  claimed: ClaimedTranscriptionJob,
  payload: ReturnType<typeof TranscriptionJobPayloadSchema.parse>,
  scratch: string,
  context: TranscriptionExecutionContext,
  attemptMarker: string,
  now: () => Date,
): Promise<{ transcript: NormalizedTranscript; progressive?: boolean }> {
  await context.setStage("resolving");
  const resolver = new TranscriptSourceResolver(
    options.captions ?? { discover: async () => [] },
  );
  let plan = await timeTranscriptStage(
    context.timing,
    "caption-discovery",
    () =>
      resolver.resolve(
        payload.youtubeVideoId,
        {
          targetLanguage: payload.targetLanguage,
          sourcePolicy: payload.sourcePolicy,
        },
        context.signal,
      ),
  );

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
    const translationCapability = translationCapabilityFor(
      options,
      plan.sourceLanguage,
      payload.targetLanguage,
      payload.languageDecision,
      payload.translationConsent,
    );
    await context.recordSourcePlan(plan);
    const observed = await observeLanguageEvidence(
      context,
      claimed,
      payload,
      {
        source: "caption",
        provider: "caption-discovery",
        reportedLanguage: normalizeLanguageTag(plan.sourceLanguage),
        trackFingerprint: trackFingerprint(plan.track),
        captionKind: plan.track.kind,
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
      let caption:
        | Awaited<ReturnType<NonNullable<typeof options.captions>["acquire"]>>
        | undefined;
      let acquisitionError: unknown;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          caption = await timeTranscriptStage(
            context.timing,
            "caption-acquisition",
            () =>
              options.captions!.acquire(
                payload.youtubeVideoId,
                captionTrack,
                scratch,
                context.signal,
              ),
          );
          break;
        } catch (error) {
          if (context.signal.aborted) throw context.signal.reason;
          acquisitionError = error;
        }
      }
      if (!caption) throw acquisitionError;
      transcript = await timeTranscriptStage(
        context.timing,
        "caption-normalization",
        () => normalizeAcquiredCaption(caption!),
      );
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason;
      plan = TranscriptSourcePlanSchema.parse({
        strategy: "speech-to-text",
        targetLanguage: payload.targetLanguage,
        requiresLanguageDetection: true,
        reason: "caption-acquisition-failed",
      });
    }
    if (transcript) {
      // Only the initial English YouTube caption path uses the two-phase protocol.
      const progressive =
        payload.sourcePolicy !== "force-generate" &&
        (!payload.sourceIdentity ||
          payload.sourceIdentity.provider === "youtube") &&
        primaryLanguage(transcript.track.language) === "en" &&
        captionTrack.downloadAccess === "available" &&
        transcript.track.timingPrecision !== "word" &&
        transcript.tokens.length > 0 &&
        options.alignment?.supports(transcript);
      if (progressive) return { transcript, progressive: true };
      return {
        transcript: await alignSourceTranscript(
          options.alignment,
          transcript,
          () => acquireAlignmentAudio(options, payload, scratch, context),
          scratch,
          context,
          attemptMarker,
        ),
      };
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
  const confirmedLanguage = confirmedLanguageFrom(payload);
  if (!confirmedLanguage) {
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
    const speechCapability = speechCapabilityFor(
      speechToText,
      confirmedLanguage,
    );
    const observed = await observeLanguageEvidence(
      context,
      claimed,
      payload,
      {
        source: "speech_detection",
        provider: speechCapability.provider,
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
  const media = await timeTranscriptStage(
    context.timing,
    "media-acquisition",
    () =>
      options.media!.acquireAuthorizedSource(
        payload.youtubeVideoId,
        scratch,
        context.signal,
      ),
  );
  await context.setStage("transcribing");
  const policy = payload.transcriptionExecutionPolicy;
  const transcriptionInput = {
    videoId: payload.youtubeVideoId,
    inputPath: media.scratchPath,
    ...(confirmedLanguage ? { language: confirmedLanguage } : {}),
    signal: context.signal,
  };
  let selectedSpeechToText: SpeechToTextProvider;
  let startedCloud = false;
  // Admission can refuse before any paid operation exists. Only a successful
  // start can be settled; a denied start can select the free route once.
  try {
    context.signal.throwIfAborted();
    const audioSeconds =
      policy?.execution === "cloud"
        ? await timeTranscriptStage(context.timing, "audio-duration", () =>
            flacDurationSeconds(media.scratchPath),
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
    startedCloud = policy?.execution === "cloud";
  } catch (error) {
    context.signal.throwIfAborted();
    const code =
      error instanceof Error && "code" in error ? error.code : undefined;
    if (!isBudgetDenialCode(code) || policy?.execution !== "cloud") throw error;
    if (
      policy.fallback !== "local" ||
      !options.speechToText ||
      speechCapabilityFor(options.speechToText, confirmedLanguage).state !==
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
    if (
      !startedCloud ||
      !(error instanceof ProviderExecutionError) ||
      policy?.fallback !== "local"
    ) {
      throw error;
    }
    await options.finishCloudSpeechToText?.({
      operationId: claimed.job.id,
      attempt: claimed.lease.attempt,
      state: "failed",
      sanitizedFailureCode: error.code,
    });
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
    await options.finishCloudSpeechToText?.({
      operationId: claimed.job.id,
      attempt: claimed.lease.attempt,
      state: "succeeded",
      quantity:
        Math.max(...transcript.segments.map((segment) => segment.endMs), 0) /
        1_000,
    });
  }
  const translationCapability = translationCapabilityFor(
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
    transcript: await alignSourceTranscript(
      options.alignment,
      transcript,
      async () => media.scratchPath,
      scratch,
      context,
      attemptMarker,
    ),
  };
}

async function speechToTextForPolicy(
  options: TranscriptPipelineOptions,
  claimed: ClaimedTranscriptionJob,
  payload: ReturnType<typeof TranscriptionJobPayloadSchema.parse>,
  start: boolean,
  audioSeconds?: number,
): Promise<SpeechToTextProvider> {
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

async function alignSourceTranscript(
  alignment: TranscriptAlignmentProvider | undefined,
  transcript: NormalizedTranscript,
  audioPath: () => Promise<string>,
  scratchDirectory: string,
  context: TranscriptionExecutionContext,
  attemptMarker: string,
) {
  if (!alignment?.supports(transcript)) return transcript;
  const inputPath = await audioPath();
  context.signal.throwIfAborted();
  await context.setStage("aligning");
  try {
    await mkdir(attemptMarker, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      throw new PreviousAlignmentPendingError();
    throw error;
  }
  // A reclaimed lease can start another attempt before this process returns.
  // Keep the local marker when the engine's shutdown cannot be confirmed.
  let releaseMarker = true;
  try {
    context.signal.throwIfAborted();
    const aligned = await timeTranscriptStage(context.timing, "alignment", () =>
      alignment.align({
        transcript,
        inputPath,
        scratchDirectory,
        signal: context.signal,
      }),
    );
    context.signal.throwIfAborted();
    return aligned;
  } catch (error) {
    releaseMarker = !(error instanceof AlignmentShutdownUnconfirmedError);
    throw error;
  } finally {
    if (releaseMarker) await rmdir(attemptMarker);
  }
}

async function resolveEnglishTranscript(
  options: TranscriptPipelineOptions,
  claimed: ClaimedTranscriptionJob,
  payload: ReturnType<typeof TranscriptionJobPayloadSchema.parse>,
  source: NormalizedTranscript,
  uploadId: string,
  uploadedSource:
    (FinalizedObject & { type: "original-normalized" }) | undefined,
  context: TranscriptionExecutionContext,
) {
  if (
    primaryLanguage(source.track.language) ===
    primaryLanguage(payload.targetLanguage)
  ) {
    return { transcript: source, serverArtifacts: [] };
  }
  if (payload.translationConsent) {
    const consent = payload.translationConsent;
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
      if (code === "paid_service_not_allowed") throw error;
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
      if (context.signal.aborted || !options.translation) throw error;
      // A cloud failure discards all remote partial output and makes exactly one
      // local attempt. It never selects a second cloud provider.
      return {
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
        ),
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

  async readCaptionCheckpoint(jobId: string, attempt: number) {
    const response = await this.api(
      `/api/transcription-jobs/${encodeURIComponent(jobId)}/caption-checkpoint`,
      WorkerCaptionCheckpointRequestSchema.parse({ attempt }),
      true,
    );
    return response === undefined
      ? undefined
      : ClaimedCaptionCheckpointSchema.parse(response);
  }

  async createUpload(
    jobId: string,
    input: {
      attempt: number;
      phase?: TranscriptPublicationPhase;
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
      phase?: TranscriptPublicationPhase;
      uploadId: string;
      idempotencyKey: string;
      manifest: FinalizedObject & { type: "manifest" };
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

  private async api(path: string, body: unknown, allowEmpty = false) {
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
    if (allowEmpty && response.status === 204) return undefined;
    return response.json();
  }
}
