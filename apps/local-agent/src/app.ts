import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { z, ZodError } from "zod";

import {
  CreateExportOnlyRequestSchema,
  ArtifactLocatorActionRequestSchema,
  AuthoringArtifactDescriptorRequestSchema,
  LocalAuthoringArtifactDescriptorSchema,
  RelinkArtifactLocatorRequestSchema,
  ResolveLocalArtifactRequestSchema,
  ClipLibraryQuerySchema,
  PrepareClipLibraryExportRequestSchema,
  SubmitClipLibraryExportRequestSchema,
  VerifyLocalArtifactVersionRequestSchema,
  UpdateLocalClipLibrarySelectionSchema,
  CreateClipCommentRequestSchema,
  UpdateClipCommentRequestSchema,
  DeleteClipCommentRequestSchema,
  ChangeProjectBookmarkStateRequestSchema,
  CreateProjectBookmarkRequestSchema,
  ProjectBookmarkQuerySchema,
  NotificationFeedQuerySchema,
  UpdateProjectBookmarkRequestSchema,
  ClaimLoggedExportDeliveryResponseSchema,
  ExportSettingsPreviewRequestSchema,
  ProcessAcceptedLoggedExportRequestSchema,
  LoggedExportAccessEndedCode,
  ProcessAcceptedLoggedExportResponseSchema,
  ReadinessReportSchema,
  ThisComputerStatusSchema,
  ClearWorkingFilesRequestSchema,
  ClearWorkingFilesResponseSchema,
  type ThisComputerStatus,
  type ClearWorkingFilesResponse,
  RecommendedSetupPlanSchema,
  SetupActionSchema,
  SetupSnapshotSchema,
  type ReadinessReport,
  type RecommendedSetupPlan,
  type SetupAction,
  type SetupSnapshot,
  type HeartbeatExportWorkerRequest,
  type ArtifactLocatorSummary,
  type ArtifactRootSummary,
  type ArtifactCompatibilityRequirements,
  type ArtifactLocatorActionResult,
  type AuthoringArtifactDescriptorRequest,
  type LocalAuthoringArtifactDescriptor,
  type ArtifactResolutionResult,
  type ArtifactVersionSummary,
  type ClipLibraryQuery,
  type ClipLibraryExportSubmission,
  type ExportStoragePreflight,
  type LocalClipLibraryPage,
  type PrepareClipLibraryExportRequest,
  type SubmitClipLibraryExportRequest,
  type UpdateLocalClipLibrarySelection,
  type CreateClipCommentRequest,
  type UpdateClipCommentRequest,
  type DeleteClipCommentRequest,
  type ChangeProjectBookmarkStateRequest,
  type CreateProjectBookmarkRequest,
  type LocalProjectBookmarkPage,
  type OfflineProjectBookmarkCommand,
  type OfflineProjectBookmarkMutationResult,
  type OfflineProjectBookmarkReplayResult,
  type ProjectBookmarkQuery,
  type NotificationFeedPage,
  type NotificationFeedQuery,
  type UpdateProjectBookmarkRequest,
  type OfflineClipCommentMutationResult,
  type OfflineClipCommentReplayResult,
  type AcceptLoggedExportDeliveryRequest,
  type ClaimLoggedExportDeliveryRequest,
  type ClaimLoggedExportDeliveryResponse,
  type LoggedExportDelivery,
  type LoggedExportFailure,
  type LoggedExportFailureResult,
  type LoggedExportCanceled,
  type LoggedExportCanceledResult,
  type LoggedExportExecution,
  type LoggedExportProgressSnapshot,
  type StartLoggedExportExecutionRequest,
  type StartLoggedExportExecutionResponse,
  type HeartbeatLoggedExportExecutionRequest,
  type HeartbeatLoggedExportExecutionResponse,
  type LoggedExportSuccess,
  type LoggedExportSuccessResult,
  type ReconcileLoggedExportFailureRequest,
  type ReconcileLoggedExportCanceledRequest,
  type ReconcileLoggedExportSuccessRequest,
  type RegisterExportWorkerRequest,
  type RegisteredExportWorker,
  type CreateExportOnlyRequest,
  type ExportRequest,
  type ExportSettingsPreview,
  type ExportSettingsPreviewRequest,
  type ResolvedExportSettingsSnapshot,
  HealthResponseSchema,
  ImportWebPageRequestSchema,
  MaxWebPageHtmlBytes,
  MaxAudioBytes,
  AudioAssetManifestSchema,
  AudioSpeechTranscriptSchema,
  LocalOperationFailureSchema,
  LocalRuntimeDrainResultSchema,
  LocalRuntimeQuiescenceSchema,
  LanguageTagSchema,
  TranscriptWorkspaceResponseSchema,
  type TranscriptWorkspaceResponse,
  rightsBasisRequiredMessage,
} from "@research-video/contracts";
import {
  currentExportWorkerAdvertisement,
  validateStoredResolvedSettingsSnapshot,
  withInstalledExportWorkerAvailability,
  type ExportWorkerCapabilityProvider,
} from "@research-video/export-settings";
import type {
  LocalExportWorkerIdentity,
  LocalExportWorkerIdentityRepository,
} from "@research-video/db-local";
import type { LocalExportOnceResult } from "./export-run-once.ts";
import {
  isLoggedExportAccessEnded,
  type LocalExportSupervisorSnapshot,
  type LocalExportSupervisor,
} from "./export-supervisor.ts";
import type { LocalRuntimeCoordinator } from "./local-runtime.ts";
import type { LocalDesktopSetupService } from "./desktop-setup.ts";

const DesktopModelPinSchema = z
  .object({
    displayName: z.string().trim().min(1).max(160),
    expectedBytes: z
      .number()
      .int()
      .positive()
      .max(8 * 1024 * 1024 * 1024),
    expectedSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    version: z.string().trim().min(1).max(160),
  })
  .strict();

const DesktopNativeSelectionSchema = z.discriminatedUnion("target", [
  z
    .object({
      target: z.literal("output_root"),
      path: z.string().min(1).max(4_096),
      selectionId: z.uuid().optional(),
    })
    .strict(),
  z
    .object({
      target: z.literal("cache_root"),
      path: z.string().min(1).max(4_096),
    })
    .strict(),
  z
    .object({
      target: z.enum(["ffmpeg", "ffprobe", "yt_dlp", "whisper_cli"]),
      path: z.string().min(1).max(4_096),
    })
    .strict(),
  z
    .object({
      target: z.literal("whisper_model"),
      path: z.string().min(1).max(4_096),
      pin: DesktopModelPinSchema,
    })
    .strict(),
]);

const DesktopModelActivationSchema = z
  .object({
    target: z.literal("whisper_model"),
    path: z.string().min(1).max(4_096),
    pin: DesktopModelPinSchema,
  })
  .strict();

const DesktopRecommendedSetupSchema = z
  .object({
    model: z
      .object({
        displayName: z.string().trim().min(1).max(160),
        byteSize: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      })
      .strict(),
  })
  .strict();

const DesktopExportSupervisorActionSchema = z
  .object({ enabled: z.boolean() })
  .strict();

import type {
  CutClipResult,
  CutLoggedClipsRequest,
  PinnedClipCutLookup,
} from "./clip-cutter.ts";
import {
  WebPageImportError,
  type createWebPageImporter,
} from "./web-page/import.ts";

import {
  LibraryAudioSpeechError,
  type LibraryAudioTranscriber,
} from "@research-video/providers/library-audio-speech";
import {
  registerLocalFileRoutes,
  type LocalFileDependencies,
} from "./local-files.ts";
import { requestLocalFileCloud } from "./local-files.ts";
import { runAudioTranscriptJob } from "./audio-transcript-job.ts";

import { LocalOriginalRelinkMessage } from "./export-storage-preflight.ts";

export interface LocalAgentDependencies {
  localFiles?: LocalFileDependencies;
  audioSpeech?: { cloudOrigin: string; transcribe?: LibraryAudioTranscriber };
  importWebPage?: ReturnType<typeof createWebPageImporter>;
  desktopSession?: {
    secret: string;
    origin: string;
  };
  desktopNativeActionSecret?: string;
  exportSupervisor?: Pick<
    LocalExportSupervisor,
    "enable" | "pause" | "snapshot"
  >;
  desktopSetup?: {
    getSnapshot(): SetupSnapshot;
    updateSetup(action: SetupAction): SetupSnapshot;
    getReadinessReport(): Promise<ReadinessReport>;
    getThisComputerStatus?(): Promise<ThisComputerStatus>;
    clearWorkingFiles?(): Promise<ClearWorkingFilesResponse>;
    checkRecommendedSetup(model: {
      displayName: string;
      byteSize: number;
    }): Promise<RecommendedSetupPlan>;
    applyRecommendedSetup(model: {
      displayName: string;
      byteSize: number;
    }): Promise<RecommendedSetupPlan>;
    selectRoot: LocalDesktopSetupService["selectRoot"];
    selectTool(input: {
      target: "ffmpeg" | "ffprobe" | "yt_dlp" | "whisper_cli";
      absolutePath: string;
      displayName?: string;
    }): Promise<SetupSnapshot>;
    activateWhisperModel(input: {
      absolutePath: string;
      pin: {
        displayName: string;
        expectedBytes: number;
        expectedSha256: string;
        version: string;
      };
    }): Promise<SetupSnapshot>;
    getTrustedRuntimeConfig(): Readonly<{
      outputRoot: string | undefined;
      cacheRoot: string | undefined;
      ffmpeg: string | undefined;
      ffprobe: string | undefined;
      ytDlp: string | undefined;
      whisperCli: string | undefined;
      whisperModel: string | undefined;
    }>;
  };
  runtime?: Pick<
    LocalRuntimeCoordinator,
    | "beginDrain"
    | "getQuiescence"
    | "beginOperation"
    | "isDraining"
    | "beginWorkingFilesClear"
    | "activateForRestart"
    | "hasCommittedRestartSelection"
  >;
  authorizeRuntime?(authorization: string): Promise<void>;
  resolveClipLibrary?(input: {
    projectId: string;
    authorization: string;
    query: ClipLibraryQuery;
  }): Promise<LocalClipLibraryPage>;
  resolveLatestClipLibrary?(input: {
    projectId: string;
    authorization: string;
  }): Promise<LocalClipLibraryPage>;
  updateClipLibrarySelection?(input: {
    projectId: string;
    authorization: string;
    command: UpdateLocalClipLibrarySelection;
  }): string[];
  createClipComment?(input: {
    projectId: string;
    clipId: string;
    authorization: string;
    request: CreateClipCommentRequest;
  }): Promise<OfflineClipCommentMutationResult>;
  updateClipComment?(input: {
    projectId: string;
    clipId: string;
    commentId: string;
    authorization: string;
    request: UpdateClipCommentRequest;
  }): Promise<OfflineClipCommentMutationResult>;
  deleteClipComment?(input: {
    projectId: string;
    clipId: string;
    commentId: string;
    authorization: string;
    request: DeleteClipCommentRequest;
  }): Promise<OfflineClipCommentMutationResult>;
  replayClipComments?(input: {
    projectId: string;
    authorization: string;
  }): Promise<OfflineClipCommentReplayResult>;
  listClipCommentConflicts?(input: { projectId: string }): unknown[];
  listProjectBookmarks?(input: {
    projectId: string;
    authorization: string;
    query: ProjectBookmarkQuery;
  }): Promise<LocalProjectBookmarkPage>;
  createProjectBookmark?(input: {
    projectId: string;
    authorization: string;
    request: CreateProjectBookmarkRequest;
  }): Promise<OfflineProjectBookmarkMutationResult>;
  updateProjectBookmark?(input: {
    projectId: string;
    bookmarkId: string;
    authorization: string;
    request: UpdateProjectBookmarkRequest;
  }): Promise<OfflineProjectBookmarkMutationResult>;
  changeProjectBookmarkState?(input: {
    projectId: string;
    bookmarkId: string;
    action: "archive" | "restore";
    authorization: string;
    request: ChangeProjectBookmarkStateRequest;
  }): Promise<OfflineProjectBookmarkMutationResult>;
  replayProjectBookmarks?(input: {
    projectId: string;
    authorization: string;
  }): Promise<OfflineProjectBookmarkReplayResult>;
  listProjectBookmarkOutbox?(input: {
    projectId: string;
    authorization: string;
  }): OfflineProjectBookmarkCommand[];
  prepareClipLibraryExport?(input: {
    projectId: string;
    authorization: string;
    request: PrepareClipLibraryExportRequest;
    signal: AbortSignal;
  }): Promise<ExportStoragePreflight>;
  submitClipLibraryExport?(input: {
    projectId: string;
    authorization: string;
    request: SubmitClipLibraryExportRequest;
    signal: AbortSignal;
  }): Promise<ClipLibraryExportSubmission>;
  prepareAuthoringExport?(input: {
    projectId: string;
    authorization: string;
    request: PrepareClipLibraryExportRequest;
    signal: AbortSignal;
  }): Promise<ExportStoragePreflight>;
  submitAuthoringExport?(input: {
    projectId: string;
    authorization: string;
    request: SubmitClipLibraryExportRequest;
    signal: AbortSignal;
  }): Promise<ClipLibraryExportSubmission>;
  resolveArtifactVersion?(input: {
    projectId: string;
    clipId: string;
    artifactVersionId: string;
    authorization: string;
  }): Promise<ArtifactVersionSummary>;
  verifyArtifactVersion?(input: {
    rootId: string;
    artifactVersion: ArtifactVersionSummary;
  }): Promise<ArtifactLocatorSummary>;
  resolveArtifact?(input: {
    projectId: string;
    clipId: string;
    authorization: string;
    requirements: ArtifactCompatibilityRequirements;
  }): Promise<ArtifactResolutionResult>;
  actOnArtifactLocator?(input: {
    locatorId: string;
    authorization: string;
    action: "verify" | "reveal" | "open";
  }): Promise<ArtifactLocatorActionResult>;
  relinkArtifactLocator?(input: {
    locatorId: string;
    targetRootId: string;
    authorization: string;
  }): Promise<ArtifactLocatorSummary>;
  createAuthoringArtifactDescriptor?(input: {
    projectId: string;
    clipId: string;
    authorization: string;
    request: AuthoringArtifactDescriptorRequest;
  }): Promise<LocalAuthoringArtifactDescriptor>;
  listArtifactRoots?(input: { authorization: string }): ArtifactRootSummary[];
  resolveTranscript?(input: {
    projectId: string;
    catalogVideoId: string;
    authorization: string;
    preferredLanguage: string;
    offlineReviewCapability?: string;
  }): Promise<TranscriptWorkspaceResponse>;
  previewExportSettings?(input: {
    request: ExportSettingsPreviewRequest;
    authorization: string;
  }): Promise<ExportSettingsPreview>;
  capabilityProvider?: ExportWorkerCapabilityProvider;
  createExportOnly?(
    input: CreateExportOnlyRequest,
    snapshot?: ResolvedExportSettingsSnapshot,
    notificationAccountScopeSha256?: string,
  ): unknown;
  findExportOnlyByIdempotencyKey?(
    idempotencyKey: string,
  ): ExportRequest | undefined;
  listExportRequests?(): ExportRequest[];
  cutLoggedClips?(input: CutLoggedClipsRequest): Promise<CutClipResult[]>;
  /** Looks up the verified cut for the saved range a clip-version pin names; never cuts. */
  locatePinnedClipCut?(input: {
    projectId: string;
    clipId: string;
    clipVersion: number;
    authorization: string;
  }): Promise<PinnedClipCutLookup>;
  listLocalNotificationFeed?(
    accountScopeSha256: string,
    query: NotificationFeedQuery,
  ): NotificationFeedPage;
  workerIdentity?: Pick<
    LocalExportWorkerIdentityRepository,
    "get" | "prepareRegistration"
  >;
  registerExportWorker?(input: {
    request: RegisterExportWorkerRequest;
    authorization: string;
  }): Promise<RegisteredExportWorker>;
  heartbeatExportWorker?(input: {
    request: HeartbeatExportWorkerRequest;
    authorization: string;
  }): Promise<RegisteredExportWorker>;
  claimLoggedExportDelivery?(input: {
    request: ClaimLoggedExportDeliveryRequest;
    authorization: string;
  }): Promise<ClaimLoggedExportDeliveryResponse>;
  acceptLoggedExportDelivery?(input: {
    request: AcceptLoggedExportDeliveryRequest;
    authorization: string;
  }): Promise<LoggedExportDelivery>;
  importLoggedDeliveryPending?(delivery: LoggedExportDelivery): ExportRequest;
  activateLoggedDelivery?(delivery: LoggedExportDelivery): ExportRequest;
  rejectPendingLoggedDelivery?(delivery: LoggedExportDelivery): void;
  getPendingLoggedDelivery?(): LoggedExportDelivery | undefined;
  getAcceptedLoggedDelivery?(
    requestId: string,
  ): LoggedExportDelivery | undefined;
  buildLoggedExportSuccessResult?(requestId: string): LoggedExportSuccessResult;
  buildLoggedExportFailureResult?(requestId: string): LoggedExportFailureResult;
  buildLoggedExportCanceledResult?(
    requestId: string,
  ): LoggedExportCanceledResult;
  getLoggedExecution?(requestId: string): LoggedExportExecution | undefined;
  getLoggedExportProgress?(
    requestId: string,
  ): LoggedExportProgressSnapshot | undefined;
  reconcileLoggedExportProgress?(
    progress: LoggedExportProgressSnapshot,
  ): LoggedExportProgressSnapshot;
  startLoggedExportExecution?(input: {
    request: StartLoggedExportExecutionRequest;
    authorization: string;
  }): Promise<StartLoggedExportExecutionResponse>;
  heartbeatLoggedExportExecution?(input: {
    request: HeartbeatLoggedExportExecutionRequest;
    authorization: string;
  }): Promise<HeartbeatLoggedExportExecutionResponse>;
  activateLoggedExecution?(
    execution: LoggedExportExecution,
  ): LoggedExportExecution;
  recordLoggedExecutionHeartbeat?(execution: LoggedExportExecution): void;
  recordLoggedExportNotStartedCancellation?(
    requestId: string,
    reason: "user_requested" | "execution_lease_lost",
    cancelRequestedAt?: string,
  ): void;
  recordLoggedExportPersistedFailureCancellation?(
    requestId: string,
    reason: "user_requested" | "execution_lease_lost",
    cancelRequestedAt?: string,
  ): void;
  runLoggedExportOnce?(input: {
    requestId: string;
    authorizationConfirmed: boolean;
    signal?: AbortSignal;
    requireLoggedExecution?: boolean;
  }): Promise<LocalExportOnceResult>;
  discardCompletedLoggedExportForCancellation?(
    requestId: string,
    reason: "user_requested" | "execution_lease_lost",
  ): Promise<void>;
  reconcileLoggedExportSuccess?(input: {
    request: ReconcileLoggedExportSuccessRequest;
    authorization: string;
  }): Promise<LoggedExportSuccess>;
  reconcileLoggedExportFailure?(input: {
    request: ReconcileLoggedExportFailureRequest;
    authorization: string;
  }): Promise<LoggedExportFailure>;
  reconcileLoggedExportCanceled?(input: {
    request: ReconcileLoggedExportCanceledRequest;
    authorization: string;
  }): Promise<LoggedExportCanceled>;
  executionHeartbeatIntervalMs?: number;
}

const TranscriptParamsSchema = z.object({
  projectId: z.uuid(),
  videoId: z.uuid(),
});
const ClipCutParamsSchema = z.object({ projectId: z.uuid() });
const ClipCutBodySchema = z
  .object({
    clipIds: z.array(z.uuid()).min(1).max(20),
    authorizationConfirmed: z.literal(true),
    expectedClipVersion: z.number().int().positive().optional(),
  })
  .strict()
  .refine((body) => new Set(body.clipIds).size === body.clipIds.length, {
    message: "Duplicate clip IDs are not allowed.",
  })
  .refine(
    (body) =>
      body.expectedClipVersion === undefined || body.clipIds.length === 1,
    { message: "An expected clip revision requires exactly one clip ID." },
  );
const PinnedClipCutBodySchema = z
  .object({ clipVersion: z.number().int().positive() })
  .strict();
const TranscriptQuerySchema = z
  .object({ preferredLanguage: LanguageTagSchema.optional() })
  .strict();
const LocalProjectParamsSchema = z.object({ projectId: z.uuid() });
const LocalClipParamsSchema = z.object({
  projectId: z.uuid(),
  clipId: z.uuid(),
});
const LocalClipCommentParamsSchema = LocalClipParamsSchema.extend({
  commentId: z.uuid(),
});
const LocalProjectBookmarkParamsSchema = LocalProjectParamsSchema.extend({
  bookmarkId: z.uuid(),
});
const ArtifactLocatorParamsSchema = z.object({ locatorId: z.uuid() });

class LocalAuthenticationError extends Error {
  readonly statusCode = 401;
  readonly code = "authentication_required";
}

class LocalClipCutError extends Error {
  readonly statusCode = 422;
  readonly code = "clip_cut_failed";
}

/** Single-line actionable error without URLs, credentials or arbitrary subprocess output. */
export function safeClipCutMessage(error: unknown): string {
  const raw =
    error instanceof Error && !(error instanceof ZodError)
      ? error.message
      : "The clip cut request could not be processed.";
  const sanitized = raw
    .replaceAll(/https?:\/\/\S+/giu, "[source URL]")
    .replaceAll(/\bBearer\s+\S+/giu, "Bearer [redacted]")
    .replaceAll(/[\r\n\t]+/gu, " ")
    .trim()
    .slice(0, 240)
    .replaceAll(/[.!?]+$/gu, "");
  return `${sanitized || "Clip cutting failed"}.`;
}

class LocalArtifactRequestError extends Error {
  readonly statusCode = 409;
  readonly code = "artifact_identity_mismatch";
}

class LocalExportSettingsError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly statusCode: number,
    readonly issues?: ExportSettingsPreview["issues"],
  ) {
    super(message);
  }
}

async function withLocalWorkerCapability(
  preview: ExportSettingsPreview,
  provider?: ExportWorkerCapabilityProvider,
): Promise<ExportSettingsPreview> {
  const localIssues = validateStoredResolvedSettingsSnapshot(preview.snapshot);
  const issues = [...preview.issues];
  for (const issue of localIssues) {
    if (
      !issues.some(
        (candidate) =>
          candidate.field === issue.field && candidate.code === issue.code,
      )
    )
      issues.push(issue);
  }
  const validated = { ...preview, issues };
  return provider
    ? withInstalledExportWorkerAvailability(
        validated,
        await provider.discover(),
      )
    : validated;
}

// A completed POST body is not a disconnect. Observe the response lifetime.
async function withExportRequestSignal<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const cancel = () => {
    if (!reply.raw.writableFinished) controller.abort();
  };
  reply.raw.once("close", cancel);
  try {
    if (
      request.raw.aborted ||
      request.raw.socket?.destroyed ||
      reply.raw.destroyed
    )
      cancel();
    controller.signal.throwIfAborted();
    return await work(controller.signal);
  } catch (error) {
    // A failed parallel preflight can leave sibling checks in flight.
    controller.abort();
    throw error;
  } finally {
    reply.raw.off("close", cancel);
  }
}

export function createLocalAgent(
  dependencies?: LocalAgentDependencies,
): FastifyInstance {
  if (
    dependencies?.desktopSession &&
    (dependencies.desktopSession.secret.length < 43 ||
      dependencies.desktopSession.origin !== "rvc://app")
  ) {
    throw new RangeError("Desktop launch-session configuration is invalid.");
  }
  if (
    dependencies?.desktopSetup &&
    (!dependencies.desktopSession ||
      !dependencies.desktopNativeActionSecret ||
      dependencies.desktopNativeActionSecret.length < 43)
  ) {
    throw new RangeError("Desktop native-action configuration is invalid.");
  }
  const app = Fastify({ logger: false });
  const requestCorrelations = new WeakMap<object, string>();
  const requestRuntimeOperations = new WeakMap<object, () => void>();

  app.addHook("onRequest", (request, reply, done) => {
    const correlationId = randomUUID();
    requestCorrelations.set(request, correlationId);
    reply.header("x-correlation-id", correlationId);
    done();
  });
  const finishRuntimeOperation = (request: FastifyRequest) => {
    requestRuntimeOperations.get(request)?.();
    requestRuntimeOperations.delete(request);
  };
  app.addHook("onSend", (request, _reply, payload, done) => {
    finishRuntimeOperation(request);
    done(null, payload);
  });
  app.addHook("onError", (request, _reply, _error, done) => {
    finishRuntimeOperation(request);
    done();
  });
  app.addHook("preHandler", async (request) => {
    if (dependencies?.desktopSession && request.url !== "/health") {
      const suppliedSession = request.headers["x-research-video-session"];
      const origin = request.headers.origin;
      if (
        typeof suppliedSession !== "string" ||
        suppliedSession !== dependencies.desktopSession.secret ||
        origin !== dependencies.desktopSession.origin
      ) {
        throw new LocalAuthenticationError(
          "The desktop launch session is required for local access.",
        );
      }
    }
    if (
      !dependencies?.runtime ||
      !tracksRuntimeOperation(
        request.method,
        request.url,
        request.routeOptions.url,
      )
    ) {
      return;
    }
    if (dependencies.runtime.isDraining()) {
      const authorization = requireRuntimeAuthorization(
        request.headers.authorization,
      );
      if (!dependencies.authorizeRuntime) {
        throw new LocalAuthenticationError(
          "Authentication is required to start local work while draining.",
        );
      }
      await dependencies.authorizeRuntime(authorization);
    }
    const operation = dependencies.runtime.beginOperation(
      localOperationClass(request.url),
    );
    registerRuntimeOperation(
      request,
      operation.finish,
      requestRuntimeOperations,
    );
  });

  app.setErrorHandler((error, request, reply) => {
    const candidate = error as Error & {
      statusCode?: number;
      code?: string;
      issues?: unknown;
    };
    const statusCode =
      error instanceof ZodError ? 400 : (candidate.statusCode ?? 500);
    const operation = localOperationClass(request.url);
    const operationFailure = LocalOperationFailureSchema.parse({
      operation,
      correlationId: requestCorrelations.get(request) ?? randomUUID(),
      failureClass: localFailureClass(
        error instanceof ZodError ? "invalid_request" : candidate.code,
        statusCode,
        operation,
      ),
      retryable: statusCode >= 500,
    });
    return reply.status(statusCode).send({
      error: {
        code: localFailureCode(candidate.code, operationFailure.failureClass),
        message: localFailureMessage(
          operationFailure.failureClass,
          candidate.code,
          operation,
          candidate.message,
        ),
        retryable: statusCode >= 500,
      },
      operationFailure,
    });
  });

  app.get("/health", async () =>
    HealthResponseSchema.parse({
      service: "local-agent",
      status: "ok",
      version: "0.1.0",
      timestamp: new Date().toISOString(),
    }),
  );

  if (dependencies?.localFiles && dependencies.desktopSession)
    registerLocalFileRoutes(app, dependencies.localFiles, (request) =>
      requireDesktopNativeAction(request, dependencies),
    );

  if (dependencies?.audioSpeech) {
    const { cloudOrigin, transcribe } = dependencies.audioSpeech;
    const { desktopSession } = dependencies;
    const transcribing = new Set<AbortController>();
    app.addHook("preClose", async () => {
      for (const job of transcribing) job.abort();
    });
    const contexts = new WeakMap<
      FastifyRequest,
      {
        sourceId: string;
        projectId: string;
        authorization: string;
        sha256: string;
        durationMs: number;
        origin: "file" | "url";
      }
    >();
    void app.register(async (audio) => {
      audio.addContentTypeParser(
        "application/octet-stream",
        { parseAs: "buffer", bodyLimit: MaxAudioBytes },
        (_request, body, done) => done(null, body),
      );
      audio.post(
        "/api/projects/:projectId/audio/:sourceId/transcript",
        {
          bodyLimit: MaxAudioBytes,
          async onRequest(request) {
            if (
              desktopSession &&
              (request.headers["x-research-video-session"] !==
                desktopSession.secret ||
                request.headers.origin !== desktopSession.origin)
            ) {
              throw new LocalAuthenticationError(
                "The desktop launch session is required for local access.",
              );
            }
            const { projectId, sourceId } = z
              .object({ projectId: z.uuid(), sourceId: z.uuid() })
              .parse(request.params);
            // The desktop proxy exchanges the launch session for a cloud bearer.
            const authorization = desktopSession
              ? `Bearer ${desktopSession.secret}`
              : requireRuntimeAuthorization(request.headers.authorization);
            const headers = { authorization };
            const project = `${cloudOrigin}/api/projects/${projectId}`;
            const access = await fetch(`${project}/source-write-access`, {
              method: "HEAD",
              headers,
              redirect: "error",
              signal: AbortSignal.timeout(10_000),
            });
            if (!access.ok)
              throw new LibraryAudioSpeechError(
                access.status,
                "Project write access is required to transcribe audio.",
              );
            const response = await fetch(`${project}/audio/${sourceId}`, {
              headers,
              redirect: "error",
              signal: AbortSignal.timeout(10_000),
            });
            if (!response.ok)
              throw new LibraryAudioSpeechError(
                response.status,
                "This audio source is unavailable.",
              );
            const manifest = AudioAssetManifestSchema.parse(
              await response.json(),
            );
            if (!transcribe)
              throw new LibraryAudioSpeechError(
                503,
                "Set up FFmpeg and local Whisper in Research before transcribing.",
              );
            contexts.set(request, {
              sourceId,
              projectId,
              authorization,
              sha256:
                manifest.origin.kind === "file"
                  ? manifest.origin.originalSha256
                  : manifest.playbackSha256,
              durationMs: manifest.durationMs,
              origin: manifest.origin.kind,
            });
          },
        },
        async (request, reply) => {
          const context = contexts.get(request)!;
          if (
            request.headers["content-type"] !== "application/octet-stream" ||
            !Buffer.isBuffer(request.body) ||
            createHash("sha256").update(request.body).digest("hex") !==
              context.sha256
          )
            throw new LibraryAudioSpeechError(
              400,
              context.origin === "file"
                ? "Relink the original recording before transcribing."
                : "The kept audio could not be verified.",
            );
          const abort = new AbortController();
          const cancel = () => abort.abort();
          // The desktop app stops work itself, as at sign-out. A browser page
          // goes away whenever someone opens Authoring, so there the claim
          // keeps the work going until it is refused or this agent stops.
          if (desktopSession) reply.raw.once("close", cancel);
          transcribing.add(abort);
          try {
            reply.header("Cache-Control", "private, no-store");
            const bytes = request.body;
            const path = `/api/projects/${context.projectId}/audio/${context.sourceId}/transcript`;
            const { retry } = z
              .object({ retry: z.enum(["true", "false"]).optional() })
              .parse(request.query);
            const status = await runAudioTranscriptJob({
              cloud: (suffix, schema, signal, method, body) =>
                requestLocalFileCloud(
                  { cloudOrigin },
                  fetch,
                  context.authorization,
                  path + suffix,
                  schema,
                  signal,
                  method,
                  body,
                ),
              identity: {
                origin: context.origin,
                audioSha256: context.sha256,
                durationMs: context.durationMs,
              },
              retry: retry === "true",
              signal: abort.signal,
              verify: async (signal) => {
                signal.throwIfAborted();
                if (
                  createHash("sha256").update(bytes).digest("hex") !==
                  context.sha256
                )
                  throw new LibraryAudioSpeechError(
                    409,
                    "Audio no longer matches the source.",
                  );
              },
              recognize: (signal) =>
                transcribe!(
                  context.sourceId,
                  bytes,
                  context.durationMs,
                  signal,
                ),
            });
            if (status.state === "ready") {
              const ready = await requestLocalFileCloud(
                { cloudOrigin },
                fetch,
                context.authorization,
                path,
                z.object({
                  transcript: AudioSpeechTranscriptSchema.nullable(),
                }),
                abort.signal,
              );
              if (ready.transcript) return ready.transcript;
            }
            return status;
          } finally {
            transcribing.delete(abort);
            reply.raw.off("close", cancel);
          }
        },
      );
    });
  }

  if (dependencies?.importWebPage) {
    const importWebPage = dependencies.importWebPage;
    app.post(
      "/api/projects/:projectId/web-page-sources",
      { bodyLimit: MaxWebPageHtmlBytes + 64 * 1024 },
      async (request, reply) => {
        const { projectId } = ClipCutParamsSchema.parse(request.params);
        const authorization = request.headers.authorization;
        if (!authorization || !/^Bearer\s+[^\s]+$/u.test(authorization))
          throw new LocalAuthenticationError(
            "A project bearer credential is required to import a page.",
          );
        const input = ImportWebPageRequestSchema.safeParse(request.body);
        if (!input.success)
          throw new WebPageImportError(
            400,
            "Provide a page address or the browser's page details and HTML.",
          );
        const result = await importWebPage(
          projectId,
          authorization,
          input.data,
        );
        return reply.code(result.status).send(result.source);
      },
    );
  }

  if (dependencies?.desktopSetup) {
    app.get("/api/desktop-setup", async () =>
      SetupSnapshotSchema.parse(dependencies.desktopSetup!.getSnapshot()),
    );
    if (dependencies.desktopSetup.getThisComputerStatus) {
      app.get("/api/desktop-setup/this-computer", async () =>
        ThisComputerStatusSchema.parse(
          await dependencies.desktopSetup!.getThisComputerStatus!(),
        ),
      );
    }
    if (dependencies.desktopSetup.clearWorkingFiles && dependencies.runtime) {
      app.post("/api/desktop-setup/working-files/clear", async (request) => {
        requireDesktopNativeAction(request, dependencies);
        ClearWorkingFilesRequestSchema.parse(request.body);
        const operation = dependencies.runtime!.beginWorkingFilesClear();
        try {
          return ClearWorkingFilesResponseSchema.parse(
            await dependencies.desktopSetup!.clearWorkingFiles!(),
          );
        } finally {
          operation.finish();
        }
      });
    }
    app.get("/api/readiness", async () =>
      ReadinessReportSchema.parse(
        await dependencies.desktopSetup!.getReadinessReport(),
      ),
    );
    app.post("/api/desktop-setup/actions", async (request) =>
      SetupSnapshotSchema.parse(
        dependencies.desktopSetup!.updateSetup(
          SetupActionSchema.parse(request.body),
        ),
      ),
    );
    app.post("/api/desktop-setup/recommended/check", async (request, reply) => {
      requireDesktopNativeAction(request, dependencies);
      const { model } = DesktopRecommendedSetupSchema.parse(request.body);
      return reply.send(
        RecommendedSetupPlanSchema.parse(
          await dependencies.desktopSetup!.checkRecommendedSetup(model),
        ),
      );
    });
    app.post("/api/desktop-setup/recommended/apply", async (request, reply) => {
      requireDesktopNativeAction(request, dependencies);
      const { model } = DesktopRecommendedSetupSchema.parse(request.body);
      return reply.send(
        RecommendedSetupPlanSchema.parse(
          await dependencies.desktopSetup!.applyRecommendedSetup(model),
        ),
      );
    });
    app.post("/api/desktop-setup/native-selection", async (request, reply) => {
      requireDesktopNativeAction(request, dependencies);
      const body = DesktopNativeSelectionSchema.parse(request.body);
      const setup = dependencies.desktopSetup!;
      const runtime = dependencies.runtime;
      if (body.target === "output_root" && runtime) {
        const committed = () =>
          runtime.hasCommittedRestartSelection(body.selectionId);
        let snapshot = setup.getSnapshot();
        if (!committed()) {
          try {
            snapshot = await setup.selectRoot(
              { target: body.target, absolutePath: body.path },
              (activate) =>
                committed()
                  ? setup.getSnapshot()
                  : runtime.activateForRestart(activate, body.selectionId),
            );
          } catch (error) {
            if (!committed()) throw error;
            snapshot = setup.getSnapshot();
          }
        }
        return reply.send(SetupSnapshotSchema.parse(snapshot));
      }
      const snapshot =
        body.target === "output_root" || body.target === "cache_root"
          ? await setup.selectRoot({
              target: body.target,
              absolutePath: body.path,
            })
          : body.target === "whisper_model"
            ? await dependencies.desktopSetup!.activateWhisperModel({
                absolutePath: body.path,
                pin: body.pin,
              })
            : await dependencies.desktopSetup!.selectTool({
                target: body.target,
                absolutePath: body.path,
              });
      return reply.send(SetupSnapshotSchema.parse(snapshot));
    });
    app.post(
      "/api/desktop-setup/model-download/activate",
      async (request, reply) => {
        requireDesktopNativeAction(request, dependencies);
        const body = DesktopModelActivationSchema.parse(request.body);
        return reply.send(
          SetupSnapshotSchema.parse(
            await dependencies.desktopSetup!.activateWhisperModel({
              absolutePath: body.path,
              pin: body.pin,
            }),
          ),
        );
      },
    );
    app.get("/api/desktop-setup/runtime-config", async (request, reply) => {
      requireDesktopNativeAction(request, dependencies);
      const readiness = await dependencies.desktopSetup!.getReadinessReport();
      const ready = new Set(
        readiness.components
          .filter((component) => component.state === "ready")
          .map((component) => component.component),
      );
      const stored = dependencies.desktopSetup!.getTrustedRuntimeConfig();
      return reply.send({
        ...(ready.has("output_root") && stored.outputRoot
          ? { outputRoot: stored.outputRoot }
          : {}),
        ...(ready.has("cache_root") && stored.cacheRoot
          ? { cacheRoot: stored.cacheRoot }
          : {}),
        ...(ready.has("ffmpeg") && stored.ffmpeg
          ? { ffmpeg: stored.ffmpeg }
          : {}),
        ...(ready.has("ffprobe") && stored.ffprobe
          ? { ffprobe: stored.ffprobe }
          : {}),
        ...(ready.has("yt_dlp") && stored.ytDlp ? { ytDlp: stored.ytDlp } : {}),
        ...(ready.has("whisper_cli") && stored.whisperCli
          ? { whisperCli: stored.whisperCli }
          : {}),
        ...(ready.has("whisper_model") && stored.whisperModel
          ? { whisperModel: stored.whisperModel }
          : {}),
      });
    });
    if (dependencies.exportSupervisor) {
      app.post(
        "/api/desktop-setup/export-supervisor",
        async (request, reply) => {
          requireDesktopNativeAction(request, dependencies);
          const action = DesktopExportSupervisorActionSchema.parse(
            request.body,
          );
          if (action.enabled) dependencies.exportSupervisor!.enable();
          else await dependencies.exportSupervisor!.pause();
          return reply.send(
            sanitizeExportSupervisorSnapshot(
              dependencies.exportSupervisor!.snapshot(),
            ),
          );
        },
      );
    }
  }

  if (
    dependencies?.runtime &&
    (dependencies.authorizeRuntime || dependencies.desktopSession)
  ) {
    app.post("/api/runtime/drain", async (request) => {
      const authorization = requireRuntimeAuthorization(
        request.headers.authorization,
      );
      if (!dependencies.desktopSession) {
        await dependencies.authorizeRuntime!(authorization);
      }
      return LocalRuntimeDrainResultSchema.parse(
        dependencies.runtime!.beginDrain(),
      );
    });
    app.get("/api/runtime/quiescence", async (request) => {
      const authorization = requireRuntimeAuthorization(
        request.headers.authorization,
      );
      if (!dependencies.desktopSession) {
        await dependencies.authorizeRuntime!(authorization);
      }
      return LocalRuntimeQuiescenceSchema.parse(
        dependencies.runtime!.getQuiescence(),
      );
    });
  }

  if (dependencies?.resolveClipLibrary) {
    app.get("/api/projects/:projectId/clip-library", async (request) => {
      const { projectId } = LocalProjectParamsSchema.parse(request.params);
      const authorization = request.headers.authorization;
      if (!authorization) {
        throw new LocalAuthenticationError(
          "Authentication is required to read the Clip Library.",
        );
      }
      return dependencies.resolveClipLibrary!({
        projectId,
        authorization,
        query: ClipLibraryQuerySchema.parse(request.query),
      });
    });
  }

  if (dependencies?.resolveLatestClipLibrary) {
    app.get("/api/projects/:projectId/clip-library/latest", async (request) => {
      const { projectId } = LocalProjectParamsSchema.parse(request.params);
      const authorization = request.headers.authorization;
      if (!authorization) {
        throw new LocalAuthenticationError(
          "Authentication is required to restore the Clip Library.",
        );
      }
      return dependencies.resolveLatestClipLibrary!({
        projectId,
        authorization,
      });
    });
  }

  if (dependencies?.updateClipLibrarySelection) {
    app.put(
      "/api/projects/:projectId/clip-library/selection",
      async (request) => {
        const { projectId } = LocalProjectParamsSchema.parse(request.params);
        const authorization = request.headers.authorization;
        if (!authorization) {
          throw new LocalAuthenticationError(
            "Authentication is required to update Clip Library selection.",
          );
        }
        return {
          selectedClipIds: dependencies.updateClipLibrarySelection!({
            projectId,
            authorization,
            command: UpdateLocalClipLibrarySelectionSchema.parse(request.body),
          }),
        };
      },
    );
  }

  if (dependencies?.createClipComment) {
    app.post(
      "/api/projects/:projectId/clips/:clipId/comments",
      async (request, reply) => {
        const { projectId, clipId } = LocalClipParamsSchema.parse(
          request.params,
        );
        const authorization = requireLocalAuthorization(
          request.headers.authorization,
          "Authentication is required to add a clip comment.",
        );
        const result = await dependencies.createClipComment!({
          projectId,
          clipId,
          authorization,
          request: CreateClipCommentRequestSchema.parse(request.body),
        });
        return reply
          .status(result.state === "applied" ? 201 : 202)
          .send(result);
      },
    );
  }

  if (dependencies?.updateClipComment) {
    app.patch(
      "/api/projects/:projectId/clips/:clipId/comments/:commentId",
      async (request, reply) => {
        const { projectId, clipId, commentId } =
          LocalClipCommentParamsSchema.parse(request.params);
        const authorization = requireLocalAuthorization(
          request.headers.authorization,
          "Authentication is required to edit a clip comment.",
        );
        const result = await dependencies.updateClipComment!({
          projectId,
          clipId,
          commentId,
          authorization,
          request: UpdateClipCommentRequestSchema.parse(request.body),
        });
        return reply
          .status(result.state === "applied" ? 200 : 202)
          .send(result);
      },
    );
  }

  if (dependencies?.deleteClipComment) {
    app.delete(
      "/api/projects/:projectId/clips/:clipId/comments/:commentId",
      async (request, reply) => {
        const { projectId, clipId, commentId } =
          LocalClipCommentParamsSchema.parse(request.params);
        const authorization = requireLocalAuthorization(
          request.headers.authorization,
          "Authentication is required to delete a clip comment.",
        );
        const result = await dependencies.deleteClipComment!({
          projectId,
          clipId,
          commentId,
          authorization,
          request: DeleteClipCommentRequestSchema.parse(request.body),
        });
        return reply
          .status(result.state === "applied" ? 200 : 202)
          .send(result);
      },
    );
  }

  if (dependencies?.replayClipComments) {
    app.post(
      "/api/projects/:projectId/clip-comment-outbox/replay",
      async (request) => {
        const { projectId } = LocalProjectParamsSchema.parse(request.params);
        const authorization = requireLocalAuthorization(
          request.headers.authorization,
          "Authentication is required to replay clip comments.",
        );
        return dependencies.replayClipComments!({ projectId, authorization });
      },
    );
  }

  if (dependencies?.listClipCommentConflicts) {
    app.get(
      "/api/projects/:projectId/clip-comment-outbox/conflicts",
      async (request) => {
        const { projectId } = LocalProjectParamsSchema.parse(request.params);
        requireLocalAuthorization(
          request.headers.authorization,
          "Authentication is required to read clip-comment conflicts.",
        );
        return {
          conflicts: dependencies.listClipCommentConflicts!({ projectId }),
        };
      },
    );
  }

  if (dependencies?.listProjectBookmarks) {
    app.get("/api/projects/:projectId/bookmarks", async (request) => {
      const { projectId } = LocalProjectParamsSchema.parse(request.params);
      const authorization = requireLocalAuthorization(
        request.headers.authorization,
        "Authentication is required to read project bookmarks.",
      );
      return dependencies.listProjectBookmarks!({
        projectId,
        authorization,
        query: ProjectBookmarkQuerySchema.parse(request.query),
      });
    });
  }

  if (dependencies?.createProjectBookmark) {
    app.post("/api/projects/:projectId/bookmarks", async (request, reply) => {
      const { projectId } = LocalProjectParamsSchema.parse(request.params);
      const authorization = requireLocalAuthorization(
        request.headers.authorization,
        "Authentication is required to create a project bookmark.",
      );
      const result = await dependencies.createProjectBookmark!({
        projectId,
        authorization,
        request: CreateProjectBookmarkRequestSchema.parse(request.body),
      });
      return reply.status(result.state === "applied" ? 201 : 202).send(result);
    });
  }

  if (dependencies?.updateProjectBookmark) {
    app.patch(
      "/api/projects/:projectId/bookmarks/:bookmarkId",
      async (request, reply) => {
        const { projectId, bookmarkId } =
          LocalProjectBookmarkParamsSchema.parse(request.params);
        const authorization = requireLocalAuthorization(
          request.headers.authorization,
          "Authentication is required to edit a project bookmark.",
        );
        const result = await dependencies.updateProjectBookmark!({
          projectId,
          bookmarkId,
          authorization,
          request: UpdateProjectBookmarkRequestSchema.parse(request.body),
        });
        return reply
          .status(result.state === "applied" ? 200 : 202)
          .send(result);
      },
    );
  }

  if (dependencies?.changeProjectBookmarkState) {
    for (const action of ["archive", "restore"] as const) {
      app.post(
        `/api/projects/:projectId/bookmarks/:bookmarkId/${action}`,
        async (request, reply) => {
          const { projectId, bookmarkId } =
            LocalProjectBookmarkParamsSchema.parse(request.params);
          const authorization = requireLocalAuthorization(
            request.headers.authorization,
            `Authentication is required to ${action} a project bookmark.`,
          );
          const result = await dependencies.changeProjectBookmarkState!({
            projectId,
            bookmarkId,
            action,
            authorization,
            request: ChangeProjectBookmarkStateRequestSchema.parse(
              request.body,
            ),
          });
          return reply
            .status(result.state === "applied" ? 200 : 202)
            .send(result);
        },
      );
    }
  }

  if (dependencies?.replayProjectBookmarks) {
    app.post(
      "/api/projects/:projectId/bookmark-outbox/replay",
      async (request) => {
        const { projectId } = LocalProjectParamsSchema.parse(request.params);
        const authorization = requireLocalAuthorization(
          request.headers.authorization,
          "Authentication is required to replay project bookmarks.",
        );
        return dependencies.replayProjectBookmarks!({
          projectId,
          authorization,
        });
      },
    );
  }

  if (dependencies?.listProjectBookmarkOutbox) {
    app.get("/api/projects/:projectId/bookmark-outbox", async (request) => {
      const { projectId } = LocalProjectParamsSchema.parse(request.params);
      const authorization = requireLocalAuthorization(
        request.headers.authorization,
        "Authentication is required to read the bookmark outbox.",
      );
      return {
        outbox: dependencies.listProjectBookmarkOutbox!({
          projectId,
          authorization,
        }),
      };
    });
  }

  if (dependencies?.prepareClipLibraryExport) {
    app.post(
      "/api/projects/:projectId/clip-library/export-preflight",
      async (request, reply) => {
        const { projectId } = LocalProjectParamsSchema.parse(request.params);
        const authorization = request.headers.authorization;
        if (!authorization) {
          throw new LocalAuthenticationError(
            "Authentication is required to preflight a Clip Library export.",
          );
        }
        const parsed = PrepareClipLibraryExportRequestSchema.parse(
          request.body,
        );
        return withExportRequestSignal(request, reply, (signal) =>
          dependencies.prepareClipLibraryExport!({
            projectId,
            authorization,
            request: parsed,
            signal,
          }),
        );
      },
    );
  }

  if (dependencies?.submitClipLibraryExport) {
    app.post(
      "/api/projects/:projectId/clip-library/exports",
      async (request, reply) => {
        const { projectId } = LocalProjectParamsSchema.parse(request.params);
        const authorization = request.headers.authorization;
        if (!authorization) {
          throw new LocalAuthenticationError(
            "Authentication is required to submit a Clip Library export.",
          );
        }
        const parsed = SubmitClipLibraryExportRequestSchema.parse(request.body);
        const submitted = await withExportRequestSignal(
          request,
          reply,
          (signal) =>
            dependencies.submitClipLibraryExport!({
              projectId,
              authorization,
              request: parsed,
              signal,
            }),
        );
        return reply.status(201).send(submitted);
      },
    );
  }

  if (dependencies?.prepareAuthoringExport) {
    app.post(
      "/api/authoring/projects/:projectId/export-preflight",
      async (request, reply) => {
        const { projectId } = LocalProjectParamsSchema.parse(request.params);
        const authorization = request.headers.authorization;
        if (!authorization) {
          throw new LocalAuthenticationError(
            "Authentication is required to preflight an authoring export.",
          );
        }
        const parsed = PrepareClipLibraryExportRequestSchema.parse(
          request.body,
        );
        return withExportRequestSignal(request, reply, (signal) =>
          dependencies.prepareAuthoringExport!({
            projectId,
            authorization,
            request: parsed,
            signal,
          }),
        );
      },
    );
  }

  if (dependencies?.submitAuthoringExport) {
    app.post(
      "/api/authoring/projects/:projectId/exports",
      async (request, reply) => {
        const { projectId } = LocalProjectParamsSchema.parse(request.params);
        const authorization = request.headers.authorization;
        if (!authorization) {
          throw new LocalAuthenticationError(
            "Authentication is required to submit an authoring export.",
          );
        }
        const parsed = SubmitClipLibraryExportRequestSchema.parse(request.body);
        const submitted = await withExportRequestSignal(
          request,
          reply,
          (signal) =>
            dependencies.submitAuthoringExport!({
              projectId,
              authorization,
              request: parsed,
              signal,
            }),
        );
        return reply.status(201).send(submitted);
      },
    );
  }

  if (
    dependencies?.resolveArtifactVersion &&
    dependencies.verifyArtifactVersion
  ) {
    app.post("/api/artifact-locators/verify", async (request) => {
      const authorization = request.headers.authorization;
      if (!authorization) {
        throw new LocalAuthenticationError(
          "Authentication is required to verify a project artifact.",
        );
      }
      const command = VerifyLocalArtifactVersionRequestSchema.parse(
        request.body,
      );
      const artifactVersion = await dependencies.resolveArtifactVersion!({
        projectId: command.projectId,
        clipId: command.clipId,
        artifactVersionId: command.artifactVersionId,
        authorization,
      });
      return dependencies.verifyArtifactVersion!({
        rootId: command.rootId,
        artifactVersion,
      });
    });
  }

  if (dependencies?.resolveArtifact) {
    app.post(
      "/api/projects/:projectId/clips/:clipId/artifact-resolution",
      async (request) => {
        const { projectId, clipId } = LocalClipParamsSchema.parse(
          request.params,
        );
        const authorization = request.headers.authorization;
        if (!authorization) {
          throw new LocalAuthenticationError(
            "Authentication is required to resolve a project artifact.",
          );
        }
        const command = ResolveLocalArtifactRequestSchema.parse(request.body);
        if (command.requirements.clipId !== clipId) {
          throw new LocalArtifactRequestError(
            "Artifact clip identity differs.",
          );
        }
        return dependencies.resolveArtifact!({
          projectId,
          clipId,
          authorization,
          requirements: command.requirements,
        });
      },
    );
  }

  if (dependencies?.createAuthoringArtifactDescriptor) {
    app.post(
      "/api/authoring/projects/:projectId/clips/:clipId/artifact-descriptor",
      async (request) => {
        const { projectId, clipId } = LocalClipParamsSchema.parse(
          request.params,
        );
        const authorization = request.headers.authorization;
        if (!authorization) {
          throw new LocalAuthenticationError(
            "Authentication is required for authoring artifact handoff.",
          );
        }
        const command = AuthoringArtifactDescriptorRequestSchema.parse(
          request.body,
        );
        if (command.requirements.clipId !== clipId) {
          throw new LocalArtifactRequestError(
            "Authoring compatibility evidence differs from the route clip.",
          );
        }
        return LocalAuthoringArtifactDescriptorSchema.parse(
          await dependencies.createAuthoringArtifactDescriptor!({
            projectId,
            clipId,
            authorization,
            request: command,
          }),
        );
      },
    );
  }

  if (dependencies?.actOnArtifactLocator) {
    for (const action of ["verify", "reveal", "open"] as const) {
      app.post(
        `/api/artifact-locators/:locatorId/${action}`,
        async (request) => {
          const authorization = request.headers.authorization;
          if (!authorization) {
            throw new LocalAuthenticationError(
              "Authentication is required to use a project artifact.",
            );
          }
          const command = ArtifactLocatorActionRequestSchema.parse(
            ArtifactLocatorParamsSchema.parse(request.params),
          );
          z.object({})
            .strict()
            .parse(request.body ?? {});
          return dependencies.actOnArtifactLocator!({
            locatorId: command.locatorId,
            authorization,
            action,
          });
        },
      );
    }
  }

  if (dependencies?.relinkArtifactLocator) {
    app.post("/api/artifact-locators/:locatorId/relink", async (request) => {
      const authorization = request.headers.authorization;
      if (!authorization) {
        throw new LocalAuthenticationError(
          "Authentication is required to relink a project artifact.",
        );
      }
      const params = ArtifactLocatorParamsSchema.parse(request.params);
      const body = z
        .object({ targetRootId: z.uuid() })
        .strict()
        .parse(request.body);
      const command = RelinkArtifactLocatorRequestSchema.parse({
        ...params,
        ...body,
      });
      return dependencies.relinkArtifactLocator!({
        locatorId: command.locatorId,
        targetRootId: command.targetRootId,
        authorization,
      });
    });
  }

  if (dependencies?.listArtifactRoots) {
    app.get("/api/artifact-roots", async (request) => {
      const authorization = request.headers.authorization;
      if (!authorization) {
        throw new LocalAuthenticationError(
          "Authentication is required to list artifact roots.",
        );
      }
      return { roots: dependencies.listArtifactRoots!({ authorization }) };
    });
  }

  if (dependencies?.resolveTranscript) {
    app.get(
      "/api/projects/:projectId/videos/:videoId/transcript",
      async (request) => {
        const { projectId, videoId } = TranscriptParamsSchema.parse(
          request.params,
        );
        const { preferredLanguage = "en" } = TranscriptQuerySchema.parse(
          request.query,
        );
        const authorization = request.headers.authorization;
        if (!authorization) {
          throw new LocalAuthenticationError(
            "Authentication is required to resolve a project transcript.",
          );
        }
        const offlineReviewCapability = dependencies.desktopSession
          ? requireOfflineReviewCapability(
              request.headers["x-research-video-offline-review"],
            )
          : undefined;
        const workspace = TranscriptWorkspaceResponseSchema.parse(
          await dependencies.resolveTranscript!({
            projectId,
            catalogVideoId: videoId,
            authorization,
            preferredLanguage,
            ...(offlineReviewCapability ? { offlineReviewCapability } : {}),
          }),
        );
        if (
          workspace.projectId !== projectId ||
          workspace.catalogVideoId !== videoId
        ) {
          throw Object.assign(
            new Error(
              "Transcript workspace identity did not match the request.",
            ),
            { statusCode: 502, code: "transcript_workspace_identity_mismatch" },
          );
        }
        return workspace;
      },
    );
  }

  if (dependencies?.cutLoggedClips) {
    app.post("/api/projects/:projectId/clips/cut", async (request) => {
      const { projectId } = ClipCutParamsSchema.parse(request.params);
      const authorization = request.headers.authorization;
      if (!authorization || !/^Bearer\s+[^\s]+$/u.test(authorization)) {
        throw new LocalAuthenticationError(
          "A project bearer credential is required to cut logged clips.",
        );
      }
      const body = ClipCutBodySchema.parse(request.body);
      try {
        const clips = await dependencies.cutLoggedClips!({
          projectId,
          clipIds: body.clipIds,
          authorization,
          authorizationConfirmed: true,
          ...(body.expectedClipVersion === undefined
            ? {}
            : { expectedClipVersion: body.expectedClipVersion }),
        });
        return { clips };
      } catch (error) {
        if (error instanceof Error && "statusCode" in error) throw error;
        throw new LocalClipCutError(safeClipCutMessage(error));
      }
    });
  }

  if (dependencies?.locatePinnedClipCut) {
    app.post(
      "/api/projects/:projectId/clips/:clipId/pinned-cut",
      async (request) => {
        const { projectId, clipId } = LocalClipParamsSchema.parse(
          request.params,
        );
        const authorization = request.headers.authorization;
        if (!authorization || !/^Bearer\s+[^\s]+$/u.test(authorization)) {
          throw new LocalAuthenticationError(
            "A project bearer credential is required to look up a pinned clip cut.",
          );
        }
        const body = PinnedClipCutBodySchema.parse(request.body);
        try {
          return await dependencies.locatePinnedClipCut!({
            projectId,
            clipId,
            clipVersion: body.clipVersion,
            authorization,
          });
        } catch (error) {
          if (error instanceof Error && "statusCode" in error) throw error;
          throw new LocalClipCutError(safeClipCutMessage(error));
        }
      },
    );
  }

  if (dependencies?.createExportOnly) {
    if (dependencies.previewExportSettings) {
      app.post("/api/export-settings/preview", async (request) => {
        const authorization = request.headers.authorization;
        if (!authorization) {
          throw new LocalAuthenticationError(
            "Authentication is required to resolve personal export settings.",
          );
        }
        return withLocalWorkerCapability(
          await dependencies.previewExportSettings!({
            request: ExportSettingsPreviewRequestSchema.parse(request.body),
            authorization,
          }),
          dependencies.capabilityProvider,
        );
      });
    }
    app.post("/api/exports", async (request, reply) => {
      const parsed = CreateExportOnlyRequestSchema.parse(request.body);
      const replay = dependencies.findExportOnlyByIdempotencyKey?.(
        parsed.idempotencyKey,
      );
      if (replay) return reply.status(201).send(replay);
      let resolved: ResolvedExportSettingsSnapshot | undefined;
      if (parsed.settingsSelection) {
        const authorization = request.headers.authorization;
        if (!authorization || !dependencies.previewExportSettings) {
          throw new LocalAuthenticationError(
            "Authentication is required to create an export from catalog settings.",
          );
        }
        const preview = await withLocalWorkerCapability(
          await dependencies.previewExportSettings({
            request: {
              sourceLanguageClass: parsed.sourceLanguageClass,
              selection: parsed.settingsSelection,
            },
            authorization,
          }),
          dependencies.capabilityProvider,
        );
        if (
          preview.snapshot.resolutionFingerprint !==
          parsed.expectedResolutionFingerprint
        ) {
          throw new LocalExportSettingsError(
            "Export settings changed after preview. Resolve them again before exporting.",
            "export_settings_stale",
            409,
          );
        }
        if (preview.issues.length) {
          throw new LocalExportSettingsError(
            "The current worker cannot render the resolved export settings.",
            "export_settings_unsupported",
            422,
            preview.issues,
          );
        }
        resolved = preview.snapshot;
      }
      const created = dependencies.createExportOnly!(
        parsed,
        resolved,
        optionalNotificationAccountScope(
          request.headers["x-research-video-account-scope"],
        ),
      );
      return reply.status(201).send(created);
    });
  }

  if (
    dependencies?.workerIdentity &&
    dependencies.capabilityProvider &&
    dependencies.registerExportWorker
  ) {
    app.post("/api/export-workers/register", async (request) => {
      const authorization = request.headers.authorization;
      if (!authorization) {
        throw new LocalAuthenticationError(
          "Authentication is required to register a local export worker.",
        );
      }
      // Discovery is the only source of advertised installed capability data.
      const advertisement = currentExportWorkerAdvertisement(
        await dependencies.capabilityProvider!.discover(),
      );
      const identity = dependencies.workerIdentity!.prepareRegistration(
        advertisement.advertisementFingerprint,
      );
      return dependencies.registerExportWorker!({
        authorization,
        request: {
          workerId: identity.workerId,
          epoch: identity.epoch,
          ...advertisement,
        },
      });
    });
  }

  if (dependencies?.workerIdentity && dependencies.heartbeatExportWorker) {
    app.post("/api/export-workers/heartbeat", async (request) => {
      const authorization = request.headers.authorization;
      if (!authorization) {
        throw new LocalAuthenticationError(
          "Authentication is required to heartbeat a local export worker.",
        );
      }
      const identity: LocalExportWorkerIdentity | undefined =
        dependencies.workerIdentity!.get();
      if (!identity) {
        throw new LocalExportSettingsError(
          "Register this local export worker before sending a heartbeat.",
          "worker_registration_required",
          409,
        );
      }
      return dependencies.heartbeatExportWorker!({
        authorization,
        request: { workerId: identity.workerId, epoch: identity.epoch },
      });
    });
  }

  if (
    dependencies?.workerIdentity &&
    dependencies.claimLoggedExportDelivery &&
    dependencies.acceptLoggedExportDelivery &&
    dependencies.importLoggedDeliveryPending &&
    dependencies.activateLoggedDelivery &&
    dependencies.rejectPendingLoggedDelivery &&
    dependencies.getPendingLoggedDelivery
  ) {
    app.post("/api/export-deliveries/claim", async (request) => {
      const authorization = request.headers.authorization;
      if (!authorization) {
        throw new LocalAuthenticationError(
          "Authentication is required to deliver a logged export.",
        );
      }
      const identity = dependencies.workerIdentity!.get();
      if (!identity) {
        throw new LocalExportSettingsError(
          "Register this local export worker before claiming logged exports.",
          "worker_registration_required",
          409,
        );
      }
      const pending = dependencies.getPendingLoggedDelivery!();
      if (pending) {
        const pendingOperation = dependencies.runtime?.beginOperation(
          "export",
          {
            allowDuringDrain: true,
            exclusiveKey: "logged-export-pending-acceptance",
          },
        );
        try {
          const accepted = await dependencies.acceptLoggedExportDelivery!({
            authorization,
            request: {
              workerId: identity.workerId,
              workerEpoch: identity.epoch,
              deliveryId: pending.deliveryId,
              generation: pending.generation,
              reservationToken: pending.reservationToken,
            },
          });
          dependencies.activateLoggedDelivery!(accepted);
          return ClaimLoggedExportDeliveryResponseSchema.parse({
            delivery: accepted,
          });
        } catch (error) {
          if ((error as { statusCode?: number }).statusCode !== 409)
            throw error;
          dependencies.rejectPendingLoggedDelivery!(pending);
        } finally {
          pendingOperation?.finish();
        }
      }
      if (dependencies.runtime?.isDraining()) {
        if (!dependencies.authorizeRuntime) {
          throw new LocalAuthenticationError(
            "Authentication is required to claim local work while draining.",
          );
        }
        await dependencies.authorizeRuntime(authorization);
      }
      const claimOperation = dependencies.runtime?.beginOperation("export", {
        exclusiveKey: "logged-export-claim",
      });
      try {
        const claimed = ClaimLoggedExportDeliveryResponseSchema.parse(
          await dependencies.claimLoggedExportDelivery!({
            authorization,
            request: {
              workerId: identity.workerId,
              workerEpoch: identity.epoch,
            },
          }),
        );
        if (!claimed.delivery) return claimed;
        if (
          claimed.delivery.workerId !== identity.workerId ||
          claimed.delivery.workerEpoch !== identity.epoch
        ) {
          throw new LocalExportSettingsError(
            "Cloud delivery ownership does not match this registered local worker.",
            "export_delivery_ownership_mismatch",
            409,
          );
        }

        dependencies.importLoggedDeliveryPending!(claimed.delivery);
        let accepted: LoggedExportDelivery;
        try {
          accepted = await dependencies.acceptLoggedExportDelivery!({
            authorization,
            request: {
              workerId: identity.workerId,
              workerEpoch: identity.epoch,
              deliveryId: claimed.delivery.deliveryId,
              generation: claimed.delivery.generation,
              reservationToken: claimed.delivery.reservationToken,
            },
          });
        } catch (error) {
          const statusCode = (error as { statusCode?: number }).statusCode;
          if (statusCode === 409) {
            dependencies.rejectPendingLoggedDelivery!(claimed.delivery);
          }
          throw error;
        }
        dependencies.activateLoggedDelivery!(accepted);
        return ClaimLoggedExportDeliveryResponseSchema.parse({
          delivery: accepted,
        });
      } finally {
        claimOperation?.finish();
      }
    });
  }

  if (
    dependencies?.workerIdentity &&
    dependencies.getAcceptedLoggedDelivery &&
    dependencies.buildLoggedExportSuccessResult &&
    dependencies.runLoggedExportOnce &&
    dependencies.reconcileLoggedExportSuccess
  ) {
    app.post("/api/export-deliveries/process", async (request) => {
      const authorization = request.headers.authorization;
      if (!authorization) {
        throw new LocalAuthenticationError(
          "Authentication is required to process a delivered logged export.",
        );
      }
      const command = ProcessAcceptedLoggedExportRequestSchema.parse(
        request.body,
      );
      const identity = dependencies.workerIdentity!.get();
      if (!identity) {
        throw new LocalExportSettingsError(
          "Register this local export worker before processing logged exports.",
          "worker_registration_required",
          409,
        );
      }
      const delivery = dependencies.getAcceptedLoggedDelivery!(
        command.requestId,
      );
      if (!delivery) {
        throw new LocalExportSettingsError(
          "This logged export has not been durably accepted by the local worker.",
          "logged_export_delivery_not_accepted",
          409,
        );
      }
      if (delivery.workerId !== identity.workerId) {
        throw new LocalExportSettingsError(
          "The accepted delivery belongs to a different local worker identity.",
          "export_delivery_ownership_mismatch",
          409,
        );
      }
      if (dependencies.runtime?.isDraining()) {
        if (!dependencies.authorizeRuntime) {
          throw new LocalAuthenticationError(
            "Authentication is required to process local work while draining.",
          );
        }
        await dependencies.authorizeRuntime(authorization);
      }
      const processOperation = dependencies.runtime?.beginOperation("export", {
        exclusiveKey: `logged-export-process:${command.requestId}`,
      });
      if (processOperation) {
        registerRuntimeOperation(
          request,
          processOperation.finish,
          requestRuntimeOperations,
        );
      }
      if (
        dependencies.buildLoggedExportCanceledResult &&
        dependencies.reconcileLoggedExportCanceled
      ) {
        let persistedCancellation: LoggedExportCanceledResult | undefined;
        try {
          persistedCancellation = dependencies.buildLoggedExportCanceledResult(
            command.requestId,
          );
        } catch (error) {
          if (
            (error as { code?: string }).code !==
            "logged_export_cancellation_not_recorded"
          ) {
            throw error;
          }
        }
        if (persistedCancellation) {
          const persistedExecution = persistedCancellation.executionId
            ? dependencies.getLoggedExecution?.(command.requestId)
            : undefined;
          if (
            persistedCancellation.executionId &&
            (!persistedExecution ||
              persistedExecution.executionId !==
                persistedCancellation.executionId)
          ) {
            throw new LocalExportSettingsError(
              "Persisted cancellation execution ownership is unavailable.",
              "logged_export_execution_ownership_mismatch",
              409,
            );
          }
          const canceled = await dependencies.reconcileLoggedExportCanceled({
            authorization,
            request: {
              workerId: delivery.workerId,
              workerEpoch: delivery.workerEpoch,
              deliveryId: delivery.deliveryId,
              generation: delivery.generation,
              reservationToken: delivery.reservationToken,
              ...(persistedExecution
                ? {
                    executionId: persistedExecution.executionId,
                    leaseToken: persistedExecution.leaseToken,
                  }
                : {}),
              result: persistedCancellation,
            },
          });
          return ProcessAcceptedLoggedExportResponseSchema.parse({
            execution: "canceled",
            canceled,
          });
        }
      }

      if (
        dependencies.buildLoggedExportFailureResult &&
        dependencies.reconcileLoggedExportFailure
      ) {
        let persistedFailure: LoggedExportFailureResult | undefined;
        try {
          persistedFailure = dependencies.buildLoggedExportFailureResult(
            command.requestId,
          );
        } catch (error) {
          if (
            (error as { code?: string }).code !==
            "logged_export_failure_not_recorded"
          ) {
            throw error;
          }
        }
        if (persistedFailure) {
          const failure = await dependencies.reconcileLoggedExportFailure({
            authorization,
            request: {
              workerId: delivery.workerId,
              workerEpoch: delivery.workerEpoch,
              deliveryId: delivery.deliveryId,
              generation: delivery.generation,
              reservationToken: delivery.reservationToken,
              result: persistedFailure,
            },
          });
          return ProcessAcceptedLoggedExportResponseSchema.parse({
            execution: "failed",
            failure,
          });
        }
      }

      if (delivery.workerEpoch !== identity.epoch) {
        throw new LocalExportSettingsError(
          "The accepted delivery belongs to a different local worker epoch.",
          "export_delivery_ownership_mismatch",
          409,
        );
      }

      let executionControl: LoggedExportExecution | undefined;
      let executionCredential: StartLoggedExportExecutionRequest | undefined;
      let controller: AbortController | undefined;
      let stopHeartbeat: (() => Promise<void>) | undefined;
      if (
        dependencies.startLoggedExportExecution &&
        dependencies.heartbeatLoggedExportExecution &&
        dependencies.activateLoggedExecution &&
        dependencies.recordLoggedExecutionHeartbeat &&
        dependencies.recordLoggedExportNotStartedCancellation &&
        dependencies.buildLoggedExportCanceledResult &&
        dependencies.reconcileLoggedExportCanceled
      ) {
        const credential = {
          workerId: delivery.workerId,
          workerEpoch: delivery.workerEpoch,
          deliveryId: delivery.deliveryId,
          generation: delivery.generation,
          reservationToken: delivery.reservationToken,
        };
        executionCredential = credential;
        const started = await dependencies.startLoggedExportExecution({
          authorization,
          request: credential,
        });
        if (started.status === "cancel_requested") {
          dependencies.recordLoggedExportNotStartedCancellation(
            command.requestId,
            "user_requested",
            started.cancelRequestedAt,
          );
          const result = dependencies.buildLoggedExportCanceledResult(
            command.requestId,
          );
          const canceled = await dependencies.reconcileLoggedExportCanceled({
            authorization,
            request: { ...credential, result },
          });
          return ProcessAcceptedLoggedExportResponseSchema.parse({
            execution: "canceled",
            canceled,
          });
        }
        executionControl = dependencies.activateLoggedExecution(
          started.execution,
        );
        if (started.progress && dependencies.reconcileLoggedExportProgress) {
          dependencies.reconcileLoggedExportProgress(started.progress);
        }
        controller = new AbortController();
        if (executionControl.cancelRequestedAt) {
          controller.abort(
            Object.assign(new Error("Export cancellation was requested."), {
              code: "user_requested",
            }),
          );
        } else {
          const heartbeat = startExecutionHeartbeatLoop({
            execution: executionControl,
            credential,
            authorization,
            controller,
            intervalMs: dependencies.executionHeartbeatIntervalMs ?? 5_000,
            heartbeat: dependencies.heartbeatLoggedExportExecution,
            persist: dependencies.recordLoggedExecutionHeartbeat,
            ...(dependencies.getLoggedExportProgress
              ? {
                  readProgress: () =>
                    dependencies.getLoggedExportProgress!(command.requestId),
                }
              : {}),
          });
          stopHeartbeat = heartbeat.stop;
        }
      }

      let execution: LocalExportOnceResult;
      try {
        execution = await dependencies.runLoggedExportOnce!({
          requestId: command.requestId,
          authorizationConfirmed: command.authorizationConfirmed,
          ...(controller ? { signal: controller.signal } : {}),
          ...(executionControl ? { requireLoggedExecution: true } : {}),
        });
      } finally {
        if (stopHeartbeat) await stopHeartbeat();
      }
      if (
        executionControl &&
        dependencies.heartbeatLoggedExportExecution &&
        dependencies.recordLoggedExecutionHeartbeat &&
        controller &&
        !controller.signal.aborted
      ) {
        try {
          const progress = dependencies.getLoggedExportProgress?.(
            command.requestId,
          );
          const finalHeartbeat =
            await dependencies.heartbeatLoggedExportExecution({
              authorization,
              request: {
                workerId: delivery.workerId,
                workerEpoch: delivery.workerEpoch,
                deliveryId: delivery.deliveryId,
                generation: delivery.generation,
                reservationToken: delivery.reservationToken,
                executionId: executionControl.executionId,
                attempt: executionControl.attempt,
                leaseToken: executionControl.leaseToken,
                ...(progress ? { progress } : {}),
              },
            });
          dependencies.recordLoggedExecutionHeartbeat(finalHeartbeat.execution);
          if (finalHeartbeat.execution.cancelRequestedAt) {
            controller.abort(
              Object.assign(new Error("Export cancellation was requested."), {
                code: "user_requested",
              }),
            );
          }
        } catch (error) {
          controller.abort(
            Object.assign(new Error("Export execution ownership was lost."), {
              code: "execution_lease_lost",
              cause: error,
            }),
          );
        }
      }

      if (controller?.signal.aborted || execution.status === "canceled") {
        // Nobody canceled this export; the project is gone for this person. The
        // files it already made are theirs, so nothing is discarded (#1020).
        const lost = (controller?.signal.reason as Error | undefined)?.cause;
        if (isLoggedExportAccessEnded(lost)) throw lost;
        const reason =
          (controller?.signal.reason as { code?: unknown } | undefined)
            ?.code === "user_requested"
            ? "user_requested"
            : "execution_lease_lost";
        if (
          execution.status === "failed" &&
          dependencies.recordLoggedExportPersistedFailureCancellation
        ) {
          dependencies.recordLoggedExportPersistedFailureCancellation(
            command.requestId,
            reason,
            executionControl?.cancelRequestedAt,
          );
        } else if (
          execution.status !== "canceled" &&
          execution.status !== "failed" &&
          dependencies.discardCompletedLoggedExportForCancellation
        ) {
          await dependencies.discardCompletedLoggedExportForCancellation(
            command.requestId,
            reason,
          );
        }
        const result = dependencies.buildLoggedExportCanceledResult!(
          command.requestId,
        );
        const canceled = await dependencies.reconcileLoggedExportCanceled!({
          authorization,
          request: {
            workerId: delivery.workerId,
            workerEpoch: delivery.workerEpoch,
            deliveryId: delivery.deliveryId,
            generation: delivery.generation,
            reservationToken: delivery.reservationToken,
            ...(executionControl
              ? {
                  executionId: executionControl.executionId,
                  leaseToken: executionControl.leaseToken,
                }
              : {}),
            result,
          },
        });
        return ProcessAcceptedLoggedExportResponseSchema.parse({
          execution: "canceled",
          canceled,
        });
      }
      if (execution.status === "failed") {
        if (
          dependencies.buildLoggedExportFailureResult &&
          dependencies.reconcileLoggedExportFailure
        ) {
          const result = dependencies.buildLoggedExportFailureResult(
            command.requestId,
          );
          let failure: LoggedExportFailure;
          try {
            failure = await dependencies.reconcileLoggedExportFailure({
              authorization,
              request: {
                workerId: delivery.workerId,
                workerEpoch: delivery.workerEpoch,
                deliveryId: delivery.deliveryId,
                generation: delivery.generation,
                reservationToken: delivery.reservationToken,
                result,
              },
            });
          } catch (error) {
            if (
              (error as { statusCode?: number }).statusCode !== 409 ||
              !executionControl ||
              !executionCredential ||
              !dependencies.startLoggedExportExecution ||
              !dependencies.recordLoggedExportPersistedFailureCancellation ||
              !dependencies.buildLoggedExportCanceledResult ||
              !dependencies.reconcileLoggedExportCanceled
            ) {
              throw error;
            }
            const replay = await dependencies.startLoggedExportExecution({
              authorization,
              request: executionCredential,
            });
            if (
              replay.status !== "started" ||
              replay.execution.executionId !== executionControl.executionId ||
              !replay.execution.cancelRequestedAt
            ) {
              throw error;
            }
            dependencies.recordLoggedExportPersistedFailureCancellation(
              command.requestId,
              "user_requested",
              replay.execution.cancelRequestedAt,
            );
            const canceledResult = dependencies.buildLoggedExportCanceledResult(
              command.requestId,
            );
            const canceled = await dependencies.reconcileLoggedExportCanceled({
              authorization,
              request: {
                ...executionCredential,
                executionId: executionControl.executionId,
                leaseToken: executionControl.leaseToken,
                result: canceledResult,
              },
            });
            return ProcessAcceptedLoggedExportResponseSchema.parse({
              execution: "canceled",
              canceled,
            });
          }
          return ProcessAcceptedLoggedExportResponseSchema.parse({
            execution: "failed",
            failure,
          });
        }
        throw new LocalExportSettingsError(
          execution.error?.message ?? "Local export processing failed.",
          execution.error?.code ?? "export_runtime_failed",
          409,
        );
      }
      const result = dependencies.buildLoggedExportSuccessResult!(
        command.requestId,
      );
      let reconciliation: LoggedExportSuccess;
      try {
        reconciliation = await dependencies.reconcileLoggedExportSuccess!({
          authorization,
          request: {
            workerId: identity.workerId,
            workerEpoch: identity.epoch,
            deliveryId: delivery.deliveryId,
            generation: delivery.generation,
            reservationToken: delivery.reservationToken,
            result,
          },
        });
      } catch (error) {
        if (
          (error as { statusCode?: number }).statusCode !== 409 ||
          !executionControl ||
          !executionCredential ||
          !dependencies.startLoggedExportExecution ||
          !dependencies.discardCompletedLoggedExportForCancellation ||
          !dependencies.buildLoggedExportCanceledResult ||
          !dependencies.reconcileLoggedExportCanceled
        ) {
          throw error;
        }
        const replay = await dependencies.startLoggedExportExecution({
          authorization,
          request: executionCredential,
        });
        if (
          replay.status !== "started" ||
          replay.execution.executionId !== executionControl.executionId ||
          !replay.execution.cancelRequestedAt
        ) {
          throw error;
        }
        await dependencies.discardCompletedLoggedExportForCancellation(
          command.requestId,
          "user_requested",
        );
        const canceledResult = dependencies.buildLoggedExportCanceledResult(
          command.requestId,
        );
        const canceled = await dependencies.reconcileLoggedExportCanceled({
          authorization,
          request: {
            ...executionCredential,
            executionId: executionControl.executionId,
            leaseToken: executionControl.leaseToken,
            result: canceledResult,
          },
        });
        return ProcessAcceptedLoggedExportResponseSchema.parse({
          execution: "canceled",
          canceled,
        });
      }
      return ProcessAcceptedLoggedExportResponseSchema.parse({
        execution: execution.status,
        reconciliation,
      });
    });
  }

  if (dependencies?.listExportRequests) {
    app.get("/api/exports", async () => dependencies.listExportRequests!());
  }

  if (dependencies?.listLocalNotificationFeed) {
    app.get("/api/notifications", async (request) =>
      dependencies.listLocalNotificationFeed!(
        requireNotificationAccountScope(
          request.headers["x-research-video-account-scope"],
        ),
        NotificationFeedQuerySchema.parse(request.query),
      ),
    );
  }

  return app;
}

function sanitizeExportSupervisorSnapshot(
  snapshot: LocalExportSupervisorSnapshot,
): LocalExportSupervisorSnapshot {
  return {
    state: snapshot.state,
    enabled: snapshot.enabled,
    registered: snapshot.registered,
    ...(snapshot.issue ? { issue: snapshot.issue } : {}),
  };
}

function requireRuntimeAuthorization(
  authorization: string | undefined,
): string {
  if (!authorization) {
    throw new LocalAuthenticationError(
      "Authentication is required to inspect or drain the local runtime.",
    );
  }
  return authorization;
}

function optionalNotificationAccountScope(
  value: string | string[] | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  return requireNotificationAccountScope(value);
}

function requireNotificationAccountScope(
  value: string | string[] | undefined,
): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new LocalAuthenticationError(
      "A signed-in desktop account is required for local notifications.",
    );
  }
  return value;
}

function requireLocalAuthorization(
  authorization: string | undefined,
  message: string,
): string {
  if (!authorization) throw new LocalAuthenticationError(message);
  return authorization;
}

function requireDesktopNativeAction(
  request: FastifyRequest,
  dependencies: LocalAgentDependencies,
): void {
  const supplied = request.headers["x-research-video-native-action"];
  if (
    typeof supplied !== "string" ||
    !dependencies.desktopNativeActionSecret ||
    supplied !== dependencies.desktopNativeActionSecret
  ) {
    throw new LocalAuthenticationError(
      "The desktop native-action session is required for this operation.",
    );
  }
}

function tracksRuntimeOperation(
  method: string,
  url: string,
  route?: string,
): boolean {
  if (method === "GET" || method === "HEAD") {
    return route === "/api/projects/:projectId/videos/:videoId/transcript";
  }
  return (
    !["GET", "HEAD", "OPTIONS"].includes(method) &&
    url.startsWith("/api/") &&
    !url.startsWith("/api/runtime/") &&
    !url.startsWith("/api/desktop-setup") &&
    url !== "/api/export-deliveries/claim" &&
    url !== "/api/export-deliveries/process"
  );
}

function registerRuntimeOperation(
  request: FastifyRequest,
  finish: () => void,
  operations: WeakMap<object, () => void>,
): void {
  operations.set(request, finish);
}

function localOperationClass(url: string) {
  if (url.includes("/runtime/")) return "runtime" as const;
  if (url.includes("/transcript")) return "transcript" as const;
  if (url.includes("/authoring/")) return "authoring" as const;
  if (url.includes("artifact")) return "artifact" as const;
  if (url.includes("clip-library")) return "clip_library" as const;
  return "export" as const;
}

function localFailureClass(
  code: string | undefined,
  statusCode: number,
  operation?: ReturnType<typeof localOperationClass>,
) {
  if (statusCode === 401) return "authentication_required" as const;
  if (statusCode === 403) return "authorization_denied" as const;
  if (code === "not_found")
    return operation === "transcript"
      ? ("conflict" as const)
      : ("authorization_denied" as const);
  if (statusCode === 400) return "invalid_request" as const;
  if (code === "runtime_draining") return "runtime_draining" as const;
  if (code?.includes("storage")) return "storage_insufficient" as const;
  if (
    code === "local_cache_integrity_failed" ||
    code === "transcript_integrity_failed" ||
    code === "transcript_workspace_identity_mismatch" ||
    code?.includes("verification") ||
    code?.includes("artifact")
  )
    return "verification_failed" as const;
  if (code?.includes("cleanup")) return "cleanup_required" as const;
  if (code?.includes("lease") || code?.includes("execution"))
    return "execution_lost" as const;
  if (statusCode === 409) return "conflict" as const;
  if (statusCode >= 500) return "provider_unavailable" as const;
  return "internal" as const;
}

function localFailureMessage(
  failureClass: ReturnType<typeof localFailureClass>,
  candidateCode?: string,
  operation?: ReturnType<typeof localOperationClass>,
  message?: string,
): string {
  if (candidateCode === "working_files_busy")
    return "Working files are busy. Try again when local work is idle.";
  if (candidateCode === "working_files_unavailable")
    return "Working-files storage is unavailable.";
  if (candidateCode === "invalid_root" && operation === "clip_library")
    return "The selected folder is not a canonical writable folder.";
  if (candidateCode === "local_original_relink_required") {
    return LocalOriginalRelinkMessage;
  }
  if (candidateCode === "rights_basis_required")
    return rightsBasisRequiredMessage;
  if (candidateCode === "offline_transcript_not_authorized") {
    return "Reconnect to verify project access before reviewing this cached transcript.";
  }
  if (candidateCode && SafeLocalMessageCodes.has(candidateCode) && message) {
    return message;
  }
  if (candidateCode === "not_found" && operation === "transcript") {
    return "No active transcript exists yet. Retry this video or open Project Videos to inspect progress and resolve required language confirmation.";
  }
  switch (failureClass) {
    case "authentication_required":
      return "Authentication is required.";
    case "authorization_denied":
      return "This operation is not available.";
    case "invalid_request":
      return "The request is invalid.";
    case "conflict":
      return "The operation conflicts with current durable state.";
    case "runtime_draining":
      return "The local export runtime is draining.";
    case "storage_insufficient":
      return "Local storage is insufficient for this operation.";
    case "verification_failed":
      if (candidateCode === "transcript_integrity_failed")
        return "Published transcript unavailable. Stored content could not be verified.";
      return "Local data verification failed. Refresh the transcript when the project connection is available.";
    case "provider_unavailable":
      return "A required local or cloud provider is unavailable.";
    case "execution_lost":
      return "Durable export execution ownership is unavailable.";
    case "cleanup_required":
      return "Local source cleanup requires attention.";
    case "internal":
      return "Internal server error.";
  }
}

/** Hosted-workflow errors whose messages are already sanitized and actionable. */
const SafeLocalMessageCodes = new Set([
  "clip_cut_failed",
  "clip_source_disabled",
  "project_clip_access_failed",
  "web_page_import_failed",
  "library_audio_speech_failed",
  "local_file_action_failed",
  "local_file_relink_required",
]);

const SafeLocalErrorCodes = new Set([
  "rights_basis_required",
  "working_files_busy",
  "working_files_unavailable",
  "local_original_relink_required",
  "local_file_action_failed",
  "local_file_relink_required",
  "artifact_identity_mismatch",
  "artifact_reexport_unavailable",
  "authentication_required",
  "authorization_denied",
  "clip_cut_failed",
  "clip_source_disabled",
  "clip_library_export_clip_ineligible",
  "clip_library_export_duration_invalid",
  "clip_library_export_language_evidence_incomplete",
  "clip_library_export_scope_mismatch",
  "clip_library_export_settings_unsupported",
  "export_delivery_ownership_mismatch",
  "export_settings_stale",
  "export_settings_unsupported",
  "export_source_provider_unconfigured",
  "export_storage_capacity_unavailable",
  "export_storage_estimate_invalid",
  "export_storage_estimate_overflow",
  "export_storage_insufficient",
  "export_storage_insufficient_after_acquisition",
  "export_storage_preflight_stale",
  "export_storage_reserve_unavailable",
  "export_storage_settings_missing",
  "export_storage_unknown_confirmation_required",
  "identity_mismatch",
  "incompatible",
  "invalid_model",
  "invalid_path",
  "invalid_root",
  "invalid_request",
  "invalid_tool",
  "launch_failed",
  "local_cache_integrity_failed",
  LoggedExportAccessEndedCode,
  "logged_export_delivery_not_accepted",
  "logged_export_execution_ownership_mismatch",
  "logged_export_failure_cleanup_incomplete",
  "not_found",
  "runtime_draining",
  "runtime_operation_conflict",
  "model_pin_invalid",
  "offline_transcript_not_authorized",
  "project_clip_access_failed",
  "shared_transcript_unavailable",
  "tool_probe_failed",
  "transcript_integrity_failed",
  "transcript_workspace_identity_mismatch",
  "unsupported",
  "web_page_import_failed",
  "worker_registration_required",
]);

function requireOfflineReviewCapability(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43,512}$/u.test(value)) {
    throw new LocalAuthenticationError(
      "A signed desktop session is required to review cached transcripts.",
    );
  }
  return value;
}

function localFailureCode(
  candidateCode: string | undefined,
  failureClass: ReturnType<typeof localFailureClass>,
): string {
  if (candidateCode && SafeLocalErrorCodes.has(candidateCode)) {
    return candidateCode;
  }
  return failureClass === "internal" ? "internal_error" : failureClass;
}

function startExecutionHeartbeatLoop(input: {
  execution: LoggedExportExecution;
  credential: StartLoggedExportExecutionRequest;
  authorization: string;
  controller: AbortController;
  intervalMs: number;
  heartbeat: NonNullable<
    LocalAgentDependencies["heartbeatLoggedExportExecution"]
  >;
  persist: NonNullable<
    LocalAgentDependencies["recordLoggedExecutionHeartbeat"]
  >;
  readProgress?: () => LoggedExportProgressSnapshot | undefined;
}): { stop: () => Promise<void> } {
  let stopped = false;
  let chain = Promise.resolve();
  const interval = Math.max(10, Math.min(input.intervalMs, 10_000));
  const timer = setInterval(() => {
    chain = chain.then(async () => {
      if (stopped || input.controller.signal.aborted) return;
      try {
        const progress = input.readProgress?.();
        const response = await input.heartbeat({
          authorization: input.authorization,
          request: {
            ...input.credential,
            executionId: input.execution.executionId,
            attempt: input.execution.attempt,
            leaseToken: input.execution.leaseToken,
            ...(progress ? { progress } : {}),
          },
        });
        input.persist(response.execution);
        if (response.execution.cancelRequestedAt) {
          input.controller.abort(
            Object.assign(new Error("Export cancellation was requested."), {
              code: "user_requested",
            }),
          );
        }
      } catch (error) {
        input.controller.abort(
          Object.assign(new Error("Export execution ownership was lost."), {
            code: "execution_lease_lost",
            cause: error,
          }),
        );
      }
    });
  }, interval);
  timer.unref?.();
  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await chain;
    },
  };
}
