import { YouTubeCommentPreferencesSchema } from "@research-video/contracts";
import type { YouTubeComments } from "./youtube-comments.ts";
import {
  budgetedYouTubeSearch,
  type SearchBudget,
} from "./youtube-search-budget.ts";
import {
  extractPdfText,
  type PdfProcessor,
} from "@research-video/media/pdf-documents";
import { createPdfImporter, registerPdfRoutes } from "./pdf-import.ts";
import type { PlannedDowntime } from "./planned-downtime.ts";
import { createHash } from "node:crypto";

import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { isResearchPageFile } from "./front-door/web-app.ts";
import { installSharedHttpAdmission } from "./shared-http-admission.ts";
import type { SharedProcessAdmission } from "../../../scripts/pilot-host/shared-process-admission.ts";
import { z, ZodError } from "zod";

import {
  AuthenticationError,
  requirePlatformCapability,
} from "@research-video/auth";
import { pilotBackupGateIsActive } from "@research-video/db-cloud";
import {
  LocalStagedUploadUrlIssuer,
  type TranscriptObjectStore,
} from "@research-video/storage";
import {
  CatalogConflictError,
  CatalogStaleChangeError,
  CatalogKeywordExistsError,
  CatalogPhraseOwnedError,
  PaidServiceNotAllowedError,
  PaidServiceRequestError,
  requireShownEstimate,
  CatalogInvalidRequestError,
  CatalogNotFoundError,
  CatalogMemberAccountUnavailableError,
  TranscriptIntegrityError,
  sourceKeywordPageChanges,
  type SharedProjectCatalog,
  type PageEvidenceProvider,
} from "@research-video/catalog";
import {
  deterministicProviderOperationId,
  batchProviderConsents,
  MonthlyLimitReachedError,
  type LanguageServiceControlPlane,
} from "@research-video/catalog/language-services";
import {
  PaidServiceSchema,
  PaidServiceJobQuerySchema,
  UpdatePaidServicePolicySchema,
  UpdatePaidServiceLimitSchema,
  CreatePaidServiceRequestSchema,
  DecidePaidServiceRequestSchema,
  EstimatePaidServiceRequestSchema,
  PaidServiceRequestCommandSchema,
  StartPaidServiceRequestSchema,
  RemoveProjectMemberRequestSchema,
  TransferProjectOwnershipRequestSchema,
  ChangeProjectMemberRoleRequestSchema,
  CreateSourceRequestSchema,
  UpdateSourceRequestSchema,
  UpdateSourceReasonRequestSchema,
  CreateSourceDiscussionCommentSchema,
  SourceDiscussionIdsSchema,
  SourceDiscussionReadSchema,
  SourceListQuerySchema,
  SourceKeywordHitsReadRequestSchema,
  YouTubeSourceLookupQuerySchema,
  CatalogKnownRowsSchema,
  CreateItemRequestSchema,
  DeleteQuoteRequestSchema,
  CreateTranscriptClipItemRequestSchema,
  UpdateItemRequestSchema,
  SetItemHiddenRequestSchema,
  ItemListQuerySchema,
  ResearchSearchQuerySchema,
  DialogImportSearchQuerySchema,
  LibraryImportCommandSchema,
  ItemCountQuerySchema,
  LibraryEntryQuerySchema,
  ItemSnapshotQuerySchema,
  CreateProjectInvitationByEmailRequestSchema,
  PublishedEnglishTranscriptSchema,
  ClipEvidenceVersionSchema,
  PublishedClipEvidenceTracksSchema,
  encodeVerifiedCompactClipEvidence,
  AssignableProjectRoleSchema,
  CreateProjectInvitationRequestSchema,
  ProjectInvitationListQuerySchema,
  DecideProjectInvitationRequestSchema,
  RevokeProjectInvitationRequestSchema,
  JoinOpenProjectRequestSchema,
  RenameProjectRequestSchema,
  UpdateProjectDescriptionRequestSchema,
  ChangeProjectStateRequestSchema,
  ProjectOpenedRequestSchema,
  ProjectStateCommandSchema,
  ProjectReleaseCommandSchema,
  ReleaseVideoSchema,
  UpdateProjectGovernanceRequestSchema,
  AcceptLoggedExportDeliveryRequestSchema,
  ArtifactVersionHistoryQuerySchema,
  ResolveArtifactCompatibilityRequestSchema,
  CancelLoggedExportRequestSchema,
  AddProjectVideoRequestSchema,
  BatchPreflightRequestSchema,
  BatchPreflightResponseSchema,
  CreateClipCandidateRequestSchema,
  CreateHostedClipCandidateRequestSchema,
  CreateClipExportRequestSchema,
  ReexportArtifactVersionRequestSchema,
  CreateLoggedExportBatchRequestSchema,
  CreateExportPresetRequestSchema,
  ExportPresetDefaultResponseSchema,
  ExportSettingsPreviewRequestSchema,
  CreateTranscriptionBatchRequestSchema,
  CreateProjectRequestSchema,
  CreateProjectVideoLanguageDecisionRequestSchema,
  ClaimLoggedExportDeliveryRequestSchema,
  ClipLibraryQuerySchema,
  AuthoringClipCatalogQuerySchema,
  AuthoringLibraryClipQuerySchema,
  ClipCommentListQuerySchema,
  CreateClipCommentRequestSchema,
  UpdateClipCommentRequestSchema,
  DeleteClipCommentRequestSchema,
  ModerateClipCommentRequestSchema,
  UpdateClipFollowRequestSchema,
  MarkClipCommentNoticeSeenRequestSchema,
  NotificationFeedQuerySchema,
  CreateAuthoringBuildSnapshotRequestSchema,
  PublishDerivedTranslationRequestSchema,
  ProjectVideoWorklistQuerySchema,
  UpdateProjectLocalProcessingRequestSchema,
  UpdateProjectRightsBasisRequestSchema,
  UpdateProjectSourceCaptionsRequestSchema,
  SuggestProjectKeywordRequestSchema,
  CreateProjectKeywordRequestSchema,
  RescanProjectKeywordsRequestSchema,
  ReviewProjectKeywordSuggestionRequestSchema,
  WithdrawProjectKeywordSuggestionRequestSchema,
  UpdateProjectKeywordRequestSchema,
  UpdateProjectKeywordDetailsRequestSchema,
  UpdateProjectKeywordAliasRequestSchema,
  ProjectBookmarkQuerySchema,
  CreateProjectBookmarkRequestSchema,
  UpdateProjectBookmarkRequestSchema,
  ChangeProjectBookmarkStateRequestSchema,
  ClaimProjectKeywordScanRequestSchema,
  HeartbeatProjectKeywordScanRequestSchema,
  GetProjectKeywordScanInputRequestSchema,
  FinalizeProjectKeywordScanRequestSchema,
  FailProjectKeywordScanRequestSchema,
  CreateProjectKeywordScanArtifactUploadRequestSchema,
  LookupDerivedTranslationSchema,
  LocalModelArtifactDownloadSchema,
  ClearCloudProviderPreferenceRequestSchema,
  EvaluateLocalModelCandidateRequestSchema,
  ProviderIdSchema,
  RefreshLocalModelSourceRequestSchema,
  RevokeCloudProviderLaunchGrantRequestSchema,
  UpdateCloudProviderConfigurationRequestSchema,
  UpdateCloudProviderPreferenceRequestSchema,
  UpdateCloudProviderSelectionPreferenceRequestSchema,
  UpdateCloudProviderStateRequestSchema,
  UpdateLocalModelVersionAvailabilityRequestSchema,
  UpdateLocalModelSourceRequestSchema,
  RequestDerivedTranslationSchema,
  CancelTranscriptionBatchItemRequestSchema,
  RetryTranscriptionBatchItemRequestSchema,
  ArchiveTranscriptionBatchRequestSchema,
  TranscriptionBatchControlRequestSchema,
  UpdateHostedTranscriptionApprovalRequestSchema,
  UpdateReviewStatusRequestSchema,
  UpdateOwnProjectVideoFlagRequestSchema,
  UpdateProjectVideoClaimRequestSchema,
  UpdateProjectVideoGovernanceRequestSchema,
  BulkUpdateProjectVideoPriorityRequestSchema,
  UpdateProjectVideoReviewRequestSchema,
  UpdateProjectVideoTriageRequestSchema,
  ProjectVideoActivityQuerySchema,
  MarkProjectVideoActivitySeenRequestSchema,
  UpdateClipCandidateRequestSchema,
  ReviseClipRangeRequestSchema,
  ReviseExportPresetRequestSchema,
  SetExportPresetDefaultRequestSchema,
  SourceProviderCapabilitiesResponseSchema,
  SourceSearchRequestSchema,
  SourceSearchResponseSchema,
  UpdateSessionProfileRequestSchema,
  SessionProfileSchema,
  UserHandleValidationMessage,
  hasPlatformCapability,
  FinalizeTranscriptRequestSchema,
  TranscriptArtifactSchema,
  TranscriptWorkspaceResponseSchema,
  AddEnglishSubtitlesRequestSchema,
  KeepOriginalTranscriptRequestSchema,
  CreateManualTimedTranscriptImportRequestSchema,
  FinalizeManualTimedTranscriptImportRequestSchema,
  ManualTimedTranscriptImportStatusQuerySchema,
  ActivateManualTimedTranscriptCandidateRequestSchema,
  ManualTimedTranscriptCandidateReviewQuerySchema,
  HealthResponseSchema,
  ClaimWordTimingRequestSchema,
  CompleteWordTimingRequestSchema,
  FailWordTimingRequestSchema,
  HeartbeatWordTimingRequestSchema,
  WorkerClaimRequestSchema,
  WorkerFailureRequestSchema,
  WorkerCreateTranscriptUploadRequestSchema,
  WorkerUploadTranscriptArtifactRequestSchema,
  WorkerFinalizeTranscriptRequestSchema,
  WorkerHeartbeatRequestSchema,
  WorkerSourcePlanRequestSchema,
  WorkerObserveLanguageEvidenceRequestSchema,
  WorkerTranslateTranscriptRequestSchema,
  WorkerTranslateTranscriptResponseSchema,
  ExportWorkerCompatibilityRequestSchema,
  HeartbeatExportWorkerRequestSchema,
  RegisterExportWorkerRequestSchema,
  RegisterUserRequestSchema,
  ReconcileLoggedExportFailureRequestSchema,
  ReconcileLoggedExportCanceledRequestSchema,
  ReconcileLoggedExportSuccessRequestSchema,
  RetryLoggedExportRequestSchema,
  StartLoggedExportExecutionRequestSchema,
  HeartbeatLoggedExportExecutionRequestSchema,
  RevokeExportWorkerRequestSchema,
  type ActiveTranscriptBundle,
  type AuthenticatedActor,
  type BatchOptions,
  type BatchPreflightItem,
  type BatchPreflightResponse,
  type SourceOperationCapability,
  type SourceProvider,
  type SourceSearchProviderOutcome,
  type NormalizedTranscript,
} from "@research-video/contracts";
import { SourceKeywordResolveRequestSchema } from "@research-video/contracts/source-keyword-target";
import {
  normalizeYouTubeUrl,
  normalizeReleaseYouTubeLink,
  looksLikeReleaseLink,
  type ReleaseVideoProvider,
  SourceSearchProviderError,
  translateCanonicalTranscript,
  youtubeSourceIdentity,
  type SourceSearchProvider,
  type TranslationProvider,
  type VideoMetadata,
  VideoMetadataLookupError,
  type VideoMetadataProvider,
} from "@research-video/providers";
import type { LanguageServiceRegistry } from "@research-video/providers/language-service-registry";
import { transcriptToSrt } from "@research-video/transcript";
import type { LibraryAudioTranscriber } from "@research-video/providers/library-audio-speech";

import {
  registerAudioRoutes,
  createPublicAudioReader,
  type PublicAudioReader,
  type PublicAudioPreparation,
} from "./audio-import.ts";
import { batchMetadataScheduler } from "./batch-metadata.ts";
import { BatchReviewMetadata, reviewScope } from "./batch-review-metadata.ts";
import type { PublicClientKey } from "./public-client-limit.ts";
import { registerChromeConnection } from "./chrome-connection.ts";
import { registerExtensionCaptureRoutes } from "./extension-capture.ts";
import { isSavedPageDownload } from "./saved-pages.ts";
import { registerPageRoutes } from "./page-routes.ts";
import {
  installPublicRegistrationLimits,
  registerAccountRegistrationRoutes,
  type RegistrationAdmission,
} from "./account-registration-routes.ts";
import {
  registerWebPageReading,
  type PublicPageReader,
} from "./web-page-reading.ts";
import {
  localFilesUnavailableInPilot,
  type BrowserAuth,
} from "./browser-auth/routes.ts";
import {
  isAuthoringGated,
  needsNamedAuthoringSession,
  researchInstead,
} from "./front-door/gate.ts";
import { askLastChanges } from "./front-door/last-changes.ts";
import {
  authoringNotAvailable,
  authoringPlaces,
  isAuthoringPageFile,
  isAuthoringProblemReport,
  isSharedSignOut,
  sharedSignOut,
  isLiveConnection,
  registerAuthoringFrontDoor,
  type AuthoringFrontDoorOptions,
} from "./front-door/adapter.ts";
import { askItemUse } from "./front-door/handover.ts";
import {
  PilotWriteGate,
  PilotWritesPausedError,
  type OperatorCounters,
} from "./pilot-operations.ts";
import {
  installUsageLimits,
  libraryImportRoute,
  mediaSlots,
  onWorkEnd,
  trackRequestWork,
  UsageControl,
  UsageLimitError,
} from "./usage-control.ts";
import { usageLimits } from "./usage-limits.ts";
import { registerStillRoutes, type PublicStillReader } from "./still-import.ts";
import { registerLocalFilePublication } from "./local-files.ts";
import { registerLibraryReferencePictureRoutes } from "./library-reference-pictures.ts";

export interface CloudApiDependencies {
  /** Host-provisioned shared runtime only; never request input. */
  sharedAdmission?: SharedProcessAdmission;
  catalog: SharedProjectCatalog;
  /** Server-owned evidence adapter; absent in the current production wiring. */
  pageEvidenceProvider?: PageEvidenceProvider;
  browserAuth?: Pick<BrowserAuth, "routes" | "register"> &
    Partial<
      Pick<
        BrowserAuth,
        | "verifiedSubject"
        | "admitPublicLogin"
        | "onRequest"
        | "frontDoor"
        | "discordSignInEnabled"
      >
    >;
  /** Only the configured public VERA tunnel listener may set this. */
  publicClientKey?: PublicClientKey | undefined;
  /** Absent, no Authoring address exists (#287). */
  authoring?: Omit<
    AuthoringFrontDoorOptions,
    | "catalog"
    | "writesPaused"
    | "usage"
    | "opened"
    | "sharedSignOut"
    | "sharedAdmission"
  >;
  /** The private Mac listener also scopes paired extension keys to its owner. */
  ownerSubject?: string;
  /** Trusted server configuration, independent of project roles. */
  accountCreatorSubject?: string;
  /** Explicitly provisioned private account-admission adapter; absent by default. */
  registrationAdmission?: RegistrationAdmission;
  registrationPassword?: import("./registration-mail.ts").RegistrationPassword;
  registrationMail?: import("./registration-mail.ts").RegistrationMail;
  /** Requires separate approval to enable; no production wiring yet. */
  accountRegistrationEnabled?: boolean;
  plannedDowntime?: PlannedDowntime;
  languageServices?: LanguageServiceControlPlane;
  authenticate(request: FastifyRequest): Promise<AuthenticatedActor>;
  publicApiOrigin?: string;
  verifyActiveTranscriptArtifacts?: boolean;
  videoMetadataProvider?: VideoMetadataProvider;
  publicStillReader?: PublicStillReader;
  publicPageReader?: PublicPageReader;
  publicPdfReader?: (url: string, person?: string) => Promise<Uint8Array>;
  pdfProcessor?: PdfProcessor;
  publicAudioReader?: PublicAudioReader;
  transcribePublicAudio?: LibraryAudioTranscriber;
  publicAudioPreparation?: PublicAudioPreparation;
  localArtifacts?: {
    store: TranscriptObjectStore;
    issuer: LocalStagedUploadUrlIssuer;
    objectRoot: string;
    /** Shared with the loopback operator listener; created here when absent. */
    gate?: PilotWriteGate;
  };
  /** Runs before every other hook, e.g. Cloudflare Access verification. */
  ingressGuard?: (request: FastifyRequest) => Promise<void>;
  authoringPassagePictures?: true;
  /** Private Authoring credentials enumerate only their issued memberships. */
  issuedProjectMemberships?: (
    request: FastifyRequest,
  ) => ReadonlyMap<string, number>;
  /**
   * Write and storage limits. Browser listeners always have them; the Mac
   * shares one instance across its listeners.
   */
  usage?: UsageControl;
  /** Bounded operator diagnostics; never records identities or URLs. */
  counters?: OperatorCounters;
  sourceSearchProviders?: Partial<Record<SourceProvider, SourceSearchProvider>>;
  youtubeSearchBudget?: SearchBudget;
  releaseVideoProvider?: ReleaseVideoProvider;
  youtubeComments?: YouTubeComments;
  translationProvider?: TranslationProvider;
  languageServiceRegistry?: LanguageServiceRegistry;
  queueDeliveryRequired?: boolean;
  localModelArtifactDownloads?: {
    issue(input: {
      catalogReleaseId: string;
      versionId: string;
      mirroredArtifactId: string;
      artifactSha256: string;
      artifactByteSize: number;
    }): Promise<{ downloadUrl: string; expiresAt: string }>;
    read?(input: {
      mirroredArtifactId: string;
      artifactSha256: string;
      artifactByteSize: number;
    }): Promise<{ bytes: Uint8Array; contentType: string }>;
  };
}

const IdParamsSchema = z.object({ projectId: z.uuid() });
const ProjectMemberParamsSchema = IdParamsSchema.extend({ userId: z.uuid() });
const PublishedTranscriptParamsSchema = IdParamsSchema.extend({
  youtubeVideoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/u),
});
const ProjectSourceParamsSchema = IdParamsSchema.extend({ sourceId: z.uuid() });
const ProjectItemParamsSchema = IdParamsSchema.extend({ itemId: z.uuid() });
/** Lists stay as they always were unless the page asks for people's names. */
function askedForNames(query: unknown): [] | [names: true] {
  return ProjectInvitationListQuerySchema.parse(query).names ? [true] : [];
}
const InvitationParamsSchema = z.object({ invitationId: z.uuid() });
const ProjectInvitationParamsSchema = IdParamsSchema.extend({
  invitationId: z.uuid(),
});
const ProjectVideoParamsSchema = IdParamsSchema.extend({ videoId: z.uuid() });
const LocalModelDownloadParamsSchema = z.object({
  releaseId: z.uuid(),
  versionId: z.uuid(),
});
const ProjectVideoImportParamsSchema = ProjectVideoParamsSchema.extend({
  importId: z.uuid(),
});
const ProjectVideoCandidateParamsSchema = ProjectVideoParamsSchema.extend({
  candidateId: z.uuid(),
});
const ProjectClipParamsSchema = IdParamsSchema.extend({ clipId: z.uuid() });
const ProjectClipCommentParamsSchema = ProjectClipParamsSchema.extend({
  commentId: z.uuid(),
});
const ClipCommentNoticeParamsSchema = z.object({ noticeId: z.uuid() });
const ProjectExportRequestParamsSchema = IdParamsSchema.extend({
  requestId: z.uuid(),
});
const ProjectExportBatchParamsSchema = IdParamsSchema.extend({
  batchId: z.uuid(),
});
const ProjectBatchParamsSchema = IdParamsSchema.extend({ batchId: z.uuid() });
const ProjectBatchItemParamsSchema = ProjectBatchParamsSchema.extend({
  itemId: z.uuid(),
});
const ProjectReviewItemParamsSchema = IdParamsSchema.extend({
  itemId: z.uuid(),
});
const ProjectKeywordSuggestionParamsSchema = IdParamsSchema.extend({
  suggestionId: z.uuid(),
});
const ProjectKeywordParamsSchema = IdParamsSchema.extend({
  keywordId: z.uuid(),
});
const ProjectKeywordAliasParamsSchema = ProjectKeywordParamsSchema.extend({
  aliasId: z.uuid(),
});
const ProjectBookmarkParamsSchema = IdParamsSchema.extend({
  bookmarkId: z.uuid(),
});
const ProjectKeywordScanParamsSchema = IdParamsSchema.extend({
  scanId: z.uuid(),
});
const JobParamsSchema = z.object({ jobId: z.uuid() });
const ProviderParamsSchema = z.object({ providerId: ProviderIdSchema });
const ProviderPreferenceParamsSchema = z.object({
  service: z.enum(["translation", "transcription"]),
});
const GrantParamsSchema = z.object({ grantId: z.uuid() });
const LocalModelSourceParamsSchema = z.object({ sourceId: ProviderIdSchema });
const LocalModelCandidateParamsSchema = z.object({ candidateId: z.uuid() });
const LocalModelVersionParamsSchema = z.object({ versionId: z.uuid() });
const CreateUploadSchema = z.object({
  lineageId: z.uuid(),
  version: z.number().int().positive(),
  artifactTypes: z
    .array(
      z.enum([
        "provider-response",
        "original-normalized",
        "english-normalized",
        "original-srt",
        "english-srt",
      ]),
    )
    .min(1),
});

export async function authenticateDevBearer(
  request: FastifyRequest,
): Promise<AuthenticatedActor> {
  const authorization = request.headers.authorization;
  const match = /^Bearer ([0-9a-f-]{36})\|(.+)$/i.exec(authorization ?? "");
  if (!match?.[1] || !match[2]) {
    throw new AuthenticationError(
      "Use a development bearer token: <user UUID>|<external subject>.",
    );
  }
  return { userId: match[1], externalSubject: match[2] };
}

/** Encodes the legacy media identity in the transcript workspace wire format. */
export function transcriptWorkspaceResponse(
  providerMediaId: string,
  workspace: Omit<
    z.input<typeof TranscriptWorkspaceResponseSchema>,
    "youtubeVideoId"
  >,
) {
  return TranscriptWorkspaceResponseSchema.parse({
    ...workspace,
    youtubeVideoId: providerMediaId,
  });
}

function serverErrorDiagnostic(error: Error & { code?: string }) {
  // Database and provider messages can include input values. Keep the error
  // type, machine code and call sites, without the message or other fields.
  const heading = Error.prototype.toString.call(error);
  const stack = error.stack;
  const code = error.code ?? "";
  return {
    type: error.constructor.name,
    code:
      /^[a-z][a-z0-9_]{0,63}$/i.test(code) || /^[A-Z0-9]{5}$/.test(code)
        ? code
        : undefined,
    stack: stack?.startsWith(`${heading}\n`)
      ? stack.slice(heading.length + 1)
      : undefined,
  };
}

export function createCloudApi(
  options?: CloudApiDependencies,
): FastifyInstance {
  const usage =
    options?.usage ?? (options?.browserAuth ? new UsageControl() : undefined);
  const dependencies = options && {
    ...options,
    ...(usage && { usage }),
    publicAudioReader: options.publicAudioReader ?? createPublicAudioReader(),
  };
  // Signed local-object capabilities may exceed Fastify's default 100-byte
  // dynamic parameter limit; the verifier still caps and validates the token.
  const app = Fastify({
    logger: false,
    // Shared shutdown cuts off HTTP transfers, then waits for their work leases.
    ...(dependencies?.sharedAdmission ? { forceCloseConnections: true } : {}),
    ...(dependencies?.authoring
      ? { http: { shouldUpgradeCallback: isLiveConnection } }
      : {}),
    routerOptions: { maxParamLength: 4_096 },
    rewriteUrl: (request) =>
      dependencies?.browserAuth && request.url?.startsWith("/cloud-api/")
        ? request.url.slice("/cloud-api".length)
        : (request.url ?? "/"),
  });

  // A stranger the ingress guard refuses must not cost a durable lease.
  if (dependencies?.ingressGuard)
    app.addHook("onRequest", dependencies.ingressGuard);
  const browserBoundary = dependencies?.browserAuth;
  if (browserBoundary?.admitPublicLogin)
    app.addHook("onRequest", (request, reply) =>
      browserBoundary.admitPublicLogin!(request, reply),
    );
  if (dependencies) installPublicRegistrationLimits(app, dependencies);
  const researchSessions = dependencies?.browserAuth?.frontDoor;
  const authoringSessions = dependencies?.authoring?.sessions;
  const frontDoor = authoringSessions ?? researchSessions;
  const signOut =
    dependencies?.sharedAdmission && frontDoor
      ? sharedSignOut(
          app,
          dependencies.sharedAdmission,
          researchSessions,
          authoringSessions,
        )
      : undefined;
  const places =
    usage &&
    dependencies?.browserAuth &&
    (dependencies.authoring || dependencies.sharedAdmission)
      ? authoringPlaces(usage, frontDoor, {
          authoring: dependencies.authoring,
          shared: Boolean(dependencies.sharedAdmission),
          publicClientKey: dependencies.publicClientKey,
        })
      : undefined;
  trackRequestWork(
    app,
    usage,
    (request) =>
      isSavedPageDownload(request) || places?.tracks(request) === true,
  );
  // Nor may one person's queue for that lease be everybody's queue (#890).
  if (places) app.addHook("onRequest", places.enter);
  if (dependencies?.sharedAdmission)
    installSharedHttpAdmission(
      app,
      dependencies.sharedAdmission,
      (request) =>
        isResearchPageFile(request) ||
        isSharedSignOut(request) ||
        (Boolean(dependencies.authoring) &&
          isAuthoringPageFile(request) &&
          !needsNamedAuthoringSession(dependencies.authoring, request)),
    );
  const serverErrors = new WeakMap<
    FastifyRequest,
    ReturnType<typeof serverErrorDiagnostic>
  >();
  const loggedServerErrors = new WeakSet<FastifyRequest>();
  // A streamed response can reach the client without ever finishing.
  app.addHook("onSend", (request, reply, _payload, done) => {
    if (reply.statusCode === 500 && !loggedServerErrors.has(request)) {
      loggedServerErrors.add(request);
      console.error(
        JSON.stringify({
          event: "cloud_api_error",
          method: request.method,
          route: request.routeOptions.url ?? "<unmatched>",
          statusCode: reply.statusCode,
          error: serverErrors.get(request) ?? { code: "internal_error" },
        }),
      );
    }
    done();
  });
  app.setErrorHandler((error, request, reply) => {
    const candidate = error as Error & {
      statusCode?: number;
      code?: string;
      issues?: unknown;
    };
    // The database's own refusal of a change to an archived or deleted project.
    if (candidate.code === "VP409") {
      candidate.statusCode = 409;
      candidate.code = "project_archived";
    }
    const statusCode =
      error instanceof ZodError ? 400 : (candidate.statusCode ?? 500);
    if (statusCode === 500)
      serverErrors.set(request, serverErrorDiagnostic(candidate));
    if (error instanceof UsageLimitError)
      reply.header("retry-after", error.retryAfterSeconds);
    return reply.status(statusCode).send({
      error: {
        code:
          error instanceof ZodError
            ? "invalid_request"
            : (candidate.code ?? "internal_error"),
        message:
          statusCode === 500 ? "Internal server error." : candidate.message,
        retryable: statusCode >= 500,
        ...(error instanceof MonthlyLimitReachedError ||
        error instanceof PaidServiceRequestError
          ? { details: error.details }
          : {}),
        ...(candidate.issues ? { issues: candidate.issues } : {}),
        ...(error instanceof CatalogStaleChangeError ||
        error instanceof CatalogKeywordExistsError ||
        error instanceof CatalogPhraseOwnedError
          ? { current: error.current }
          : {}),
        ...(error instanceof PaidServiceNotAllowedError
          ? { decision: error.decision }
          : {}),
      },
    });
  });

  app.get("/health", async () =>
    HealthResponseSchema.parse({
      service: "cloud-api",
      status: "ok",
      version: "0.1.0",
      timestamp: new Date().toISOString(),
    }),
  );

  if (!dependencies) return app;
  const { catalog, authenticate, browserAuth } = dependencies;
  const { counters } = dependencies;
  if (!browserAuth) {
    // Development/managed bearer auth trusts the caller's claimed identity, so
    // it must never serve anything that arrived through a Cloudflare tunnel
    // (for example if a dev server ever took the pilot's port).
    app.addHook("onRequest", async (request) => {
      if (
        Object.keys(request.headers).some((name) =>
          /^cf-(?:connecting-ip|ray|visitor|access-jwt-assertion|ipcountry)$/u.test(
            name.toLowerCase(),
          ),
        )
      )
        throw Object.assign(new Error("Request not permitted."), {
          statusCode: 403,
          code: "tunnel_refused",
        });
    });
  }
  if (counters) {
    app.addHook("onSend", async (request, reply, payload) => {
      let errorCode: string | undefined;
      if (reply.statusCode >= 400 && typeof payload === "string") {
        try {
          const parsed = JSON.parse(payload) as { error?: { code?: unknown } };
          if (typeof parsed.error?.code === "string")
            errorCode = parsed.error.code;
        } catch {
          // Not an API error body.
        }
      }
      counters.record(reply.statusCode, request.url, errorCode);
      return payload;
    });
  }
  const authoringGated = (request: FastifyRequest, verifiedUserId?: string) =>
    isAuthoringGated(dependencies?.authoring, request, verifiedUserId);
  browserAuth?.routes(
    app,
    dependencies.plannedDowntime,
    authoringGated,
    researchSessions && signOut,
    dependencies.youtubeComments?.available === true,
    dependencies.authoring?.people?.length
      ? async (request) => {
          // The report route is both an Authoring address and an /api mutation.
          // Refuse outsiders before the generic browser mutation check can give
          // a different authentication response or charge a denied person's quota.
          // Allowed requests still take every original Origin/CSRF and usage check.
          if (
            !isAuthoringProblemReport(request) ||
            !needsNamedAuthoringSession(dependencies.authoring, request)
          )
            return;
          const session = await dependencies.authoring?.sessions.find(request);
          if (authoringGated(request, session?.actor.userId))
            throw authoringNotAvailable();
        }
      : undefined,
    (request, verifiedUserId) =>
      needsNamedAuthoringSession(dependencies.authoring, request) &&
      !authoringGated(request, verifiedUserId),
  );

  if (dependencies.localArtifacts) {
    const { store, issuer, objectRoot } = dependencies.localArtifacts;
    const gate =
      dependencies.localArtifacts.gate ?? new PilotWriteGate(objectRoot);
    // The operator creates the filesystem gate before a backup. Check once
    // before admitting a write and again after incrementing the in-flight
    // count, so a write racing with gate creation cannot escape the drain.
    const registered = new WeakSet<FastifyRequest>();
    const finish = (request: FastifyRequest) => {
      if (registered.delete(request)) gate.inFlightWrites--;
    };
    app.addHook("onRequest", async (request) => {
      if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return;
      // Signing out writes nothing a backup copies, and must always work.
      // Nor does Authoring's private credential exchange: a paused disk must
      // not stop its reads. Only the private listener has that route (#287).
      if (
        [
          "/auth/logout",
          "/authoring/account/sign-out",
          "/internal/authoring/v1/credential",
        ].includes(request.routeOptions.url ?? "")
      )
        return;
      if (await pilotBackupGateIsActive(objectRoot)) {
        throw new PilotWritesBlockedError();
      }
      if (await gate.diskPaused()) throw new PilotWritesPausedError();
      registered.add(request);
      gate.inFlightWrites++;
      // Not onResponse or onRequestAbort: neither runs for a client that left
      // once its body had arrived, and the write itself may still be running.
      onWorkEnd(request, () => finish(request));
      if (await pilotBackupGateIsActive(objectRoot)) {
        finish(request);
        throw new PilotWritesBlockedError();
      }
    });
    // Behind the tunnel every request arrives from loopback, so the browser
    // (public) listener never serves maintenance state; the separate
    // loopback-only operator listener does.
    if (!browserAuth)
      app.get("/__maintenance/status", async () => ({
        writesBlocked: await pilotBackupGateIsActive(objectRoot),
        inFlightWrites: gate.inFlightWrites,
      }));
    // Encapsulated parser: never alter the ordinary JSON catalog API. The
    // capabilities are issued after authorization by the catalog; no caller
    // can choose a filesystem path or unpinned download version.
    app.register(async (local) => {
      local.removeContentTypeParser("application/json");
      local.removeContentTypeParser("text/plain");
      local.addContentTypeParser(
        "*",
        { parseAs: "buffer", bodyLimit: 32 * 1024 * 1024 },
        (_request, body, done) => done(null, body),
      );
      local.put(
        "/__objects/:token",
        { bodyLimit: 32 * 1024 * 1024 },
        async (request, reply) => {
          const token = z
            .object({ token: z.string() })
            .parse(request.params).token;
          const capability = issuer.verify(token, "PUT");
          if (capability.projectId)
            await catalog.requireFileGrantProject(
              capability.projectId,
              "upload",
            );
          const data = request.body;
          if (!Buffer.isBuffer(data))
            return reply
              .code(415)
              .send({ error: "Binary request body required" });
          const contentType = request.headers["content-type"];
          if (
            typeof contentType !== "string" ||
            !contentType ||
            contentType.length > 200
          ) {
            return reply.code(415).send({ error: "Content type required" });
          }
          const sha256 = createHash("sha256").update(data).digest("hex");
          const write = async () => {
            // The access check has passed, so its project may be charged.
            const project = /(?:^|\/)projects\/([0-9a-f-]{36})\//u.exec(
              capability.key,
            )?.[1];
            if (project) usage?.attachProject(request, project);
            // Repeating a finished upload is the same upload, not a new
            // immutable version on the shared disk.
            const current = await store.head?.(capability.key);
            if (
              current?.sha256 === sha256 &&
              current.byteSize === data.byteLength &&
              current.contentType === contentType
            )
              return current;
            return store.put({
              key: capability.key,
              bytes: data,
              contentType,
              sha256,
            });
          };
          // The browser hook has already checked origin, session and CSRF.
          // Workers never use a browser listener, so their path is unchanged.
          const stored = browserAuth
            ? await catalog.withTimedTranscriptUploadAccess(
                await authenticate(request),
                capability.key,
                write,
              )
            : await write();
          return reply
            .header("x-amz-version-id", stored.versionId)
            .code(200)
            .send();
        },
      );
      local.get("/__objects/:token", async (request, reply) => {
        if (browserAuth) reply.header("cache-control", "no-store");
        const token = z
          .object({ token: z.string() })
          .parse(request.params).token;
        const capability = issuer.verify(token, "GET");
        if (capability.projectId)
          await catalog.requireFileGrantProject(
            capability.projectId,
            "download",
          );
        if (browserAuth) {
          if (!capability.projectId || !capability.key.startsWith("projects/"))
            return reply.code(404).send({ error: "Object version not found" });
          await catalog.getOwnMembership(
            await authenticate(request),
            capability.projectId,
          );
          reply
            .header("content-disposition", "attachment")
            .header("x-content-type-options", "nosniff");
        }
        const found = await store.get(capability.key, capability.versionId);
        if (!found)
          return reply.code(404).send({ error: "Object version not found" });
        return reply
          .header("x-amz-version-id", found.versionId)
          .type(found.contentType)
          .send(Buffer.from(found.bytes));
      });
    });
  }

  // After sign-in, Origin and CSRF. These budgets protect Research's own catalog
  // and disk, so they cover `/api/` (a problem report included) and uploads.
  // The front door charges Authoring's requests and live edits to the same
  // allowance itself, after its own checks (#890). Sign-in limits hold for both.
  if (usage && browserAuth)
    installUsageLimits(app, {
      usage,
      catalog,
      authenticate,
      verifiedSubject: browserAuth.verifiedSubject,
    });

  // A gated person's Authoring address opens the project in Research, which
  // also explains having no access or no such project (#306).
  if (browserAuth)
    app.addHook("onRequest", async (request, reply) => {
      const instead =
        request.method === "GET" && authoringGated(request)
          ? researchInstead(request.url)
          : undefined;
      if (
        instead &&
        needsNamedAuthoringSession(dependencies.authoring, request)
      ) {
        const session = await dependencies.authoring?.sessions.find(request);
        if (!authoringGated(request, session?.actor.userId)) return;
      }
      if (instead)
        return reply
          .header("cache-control", "no-store")
          .code(303)
          .redirect(instead);
    });
  if (browserAuth && dependencies.authoring)
    registerAuthoringFrontDoor(app, {
      ...dependencies.authoring,
      ...(signOut && { sharedSignOut: signOut }),
      ...(dependencies.sharedAdmission && {
        sharedAdmission: dependencies.sharedAdmission,
      }),
      catalog,
      opened: (actor, { projectId, admissionEpoch }) =>
        catalog.recordOwnObservedShellMode(actor, projectId, {
          mode: "authoring",
          admissionEpoch,
          revision: String(Date.now()),
        }),
      ...(usage && { usage }),
      writesPaused: async () => {
        const local = dependencies.localArtifacts;
        return Boolean(
          local &&
          ((await pilotBackupGateIsActive(local.objectRoot)) ||
            (await local.gate?.diskPaused())),
        );
      },
    });

  const captureSlots = {
    picture: mediaSlots(),
    savedPage: mediaSlots(usageLimits.savedPages),
  };
  const pdfImporter = createPdfImporter(dependencies);
  registerChromeConnection(app, dependencies, captureSlots, pdfImporter);
  registerExtensionCaptureRoutes(app, dependencies, captureSlots);
  registerPageRoutes(app, dependencies);
  registerAccountRegistrationRoutes(app, dependencies);
  registerWebPageReading(app, dependencies);

  // The browser BFF registers its own session route.
  if (!browserAuth)
    app.get("/api/session", async (request, reply) => {
      await authenticate(request);
      return reply.status(204).send();
    });

  app.post("/api/session/register", async (request) => {
    const body = RegisterUserRequestSchema.parse(request.body);
    if (browserAuth) return browserAuth.register(request, body.displayName);
    const actor = await authenticate(request);
    const user = await catalog.registerUser(
      actor,
      body.displayName,
      body.handle,
    );
    return { ...user, canStartProjects: await catalog.canStartProjects(actor) };
  });

  const languageServices = dependencies.languageServices;
  const batchReviews = new BatchReviewMetadata();
  const resolveBatchOptions = async (
    actor: AuthenticatedActor,
    projectId: string,
    options: Omit<BatchOptions, "sourcePolicy"> & {
      sourcePolicy?: BatchOptions["sourcePolicy"] | undefined;
    },
  ): Promise<BatchOptions> => ({
    ...options,
    sourcePolicy:
      options.sourcePolicy ??
      ((await catalog.getProjectSourceCaptions(actor, projectId)).preferred
        ? "prefer-existing"
        : "force-generate"),
  });
  /** Keeps spending honest without a worker's report. It must never stop the
   * request it runs beside; the next one tries again. */
  const settleAbandonedPaidWork = async () => {
    try {
      await languageServices?.settleAbandonedOperations();
    } catch {
      // Still held, so nothing extra can be spent meanwhile.
    }
  };

  const requireBatchProviderConsent = async (
    actor: AuthenticatedActor,
    projectId: string,
    options: BatchOptions,
  ) => {
    const paidTranscription =
      options.transcriptionExecutionPolicy?.execution === "cloud";
    const paidTranslation = Boolean(options.translationConsent);
    if (!paidTranscription && !paidTranslation) return;
    if (paidTranscription)
      await catalog.requirePaidServiceAllowed(
        actor,
        projectId,
        "transcription",
      );
    if (paidTranslation)
      await catalog.requirePaidServiceAllowed(actor, projectId, "translation");
    if (!languageServices) throw new PaidServiceNotAllowedError("not_set_up");
    await settleAbandonedPaidWork();
    for (const consent of batchProviderConsents(options))
      await languageServices.prepareProjectProviderConsent(
        actor,
        projectId,
        consent,
      );
  };
  if (languageServices) {
    const authenticateLanguageAdmin = async (request: FastifyRequest) => {
      const actor = await authenticate(request);
      requirePlatformCapability(actor, "manage_language_services");
      return actor;
    };

    app.get("/api/language-service-providers", async (request) => {
      await authenticate(request);
      return languageServices.listEnabledProviders();
    });

    app.get("/api/account/cloud-provider-access", async (request) =>
      languageServices.listAccountAccess(await authenticate(request)),
    );

    app.get("/api/account/cloud-provider-preferences", async (request) =>
      languageServices.getAccountProviderPreferences(
        await authenticate(request),
      ),
    );

    app.put(
      "/api/account/cloud-provider-preferences/:service",
      async (request) => {
        const { service } = ProviderPreferenceParamsSchema.parse(
          request.params,
        );
        return languageServices.updateAccountProviderPreference(
          await authenticate(request),
          service,
          UpdateCloudProviderPreferenceRequestSchema.parse(request.body),
        );
      },
    );
    app.delete(
      "/api/account/cloud-provider-preferences/:service",
      async (request, reply) => {
        const { service } = ProviderPreferenceParamsSchema.parse(
          request.params,
        );
        await languageServices.clearAccountProviderPreference(
          await authenticate(request),
          service,
          ClearCloudProviderPreferenceRequestSchema.parse(request.body),
        );
        return reply.status(204).send();
      },
    );

    app.get(
      "/api/account/cloud-provider-selection-preferences",
      async (request) =>
        languageServices.getAccountProviderSelectionPreferences(
          await authenticate(request),
        ),
    );
    app.put(
      "/api/account/cloud-provider-selection-preferences/:service",
      async (request) => {
        const { service } = ProviderPreferenceParamsSchema.parse(
          request.params,
        );
        return languageServices.updateAccountProviderSelectionPreference(
          await authenticate(request),
          service,
          UpdateCloudProviderSelectionPreferenceRequestSchema.parse(
            request.body,
          ),
        );
      },
    );
    app.delete(
      "/api/account/cloud-provider-selection-preferences/:service",
      async (request, reply) => {
        const { service } = ProviderPreferenceParamsSchema.parse(
          request.params,
        );
        await languageServices.clearAccountProviderPreference(
          await authenticate(request),
          service,
          ClearCloudProviderPreferenceRequestSchema.parse(request.body),
        );
        return reply.status(204).send();
      },
    );

    const retiredAccountAuthority = {
      error: {
        code: "account_provider_authority_retired",
        message:
          "Paid provider access is now set by the project. Update your app to start paid work.",
      },
    };
    for (const path of [
      "/api/account/cloud-provider-requests",
      "/api/account/cloud-provider-access/:requestId/withdraw",
      "/api/account/cloud-provider-launch-grants",
    ])
      app.post(path, async (request, reply) => {
        await authenticate(request);
        return reply.status(410).send(retiredAccountAuthority);
      });

    app.delete(
      "/api/account/cloud-provider-launch-grants/:grantId",
      async (request, reply) => {
        const { grantId } = GrantParamsSchema.parse(request.params);
        await languageServices.revokeLaunchGrant(
          await authenticate(request),
          grantId,
          RevokeCloudProviderLaunchGrantRequestSchema.parse(request.body),
        );
        return reply.status(204).send();
      },
    );

    app.get("/api/admin/language-service-providers", async (request) => {
      await authenticateLanguageAdmin(request);
      return languageServices.listAdminProviders();
    });

    app.post(
      "/api/admin/language-service-providers/:providerId/state",
      async (request) => {
        const actor = await authenticateLanguageAdmin(request);
        const { providerId } = ProviderParamsSchema.parse(request.params);
        return languageServices.updateProviderState(
          actor,
          providerId,
          UpdateCloudProviderStateRequestSchema.parse(request.body),
        );
      },
    );

    app.post(
      "/api/admin/language-service-providers/:providerId/configuration",
      async (request) => {
        const actor = await authenticateLanguageAdmin(request);
        const { providerId } = ProviderParamsSchema.parse(request.params);
        return languageServices.updateProviderConfiguration(
          actor,
          providerId,
          UpdateCloudProviderConfigurationRequestSchema.parse(request.body),
        );
      },
    );

    app.get("/api/admin/cloud-provider-requests", async (request) => {
      await authenticateLanguageAdmin(request);
      return languageServices.listPendingAccessRequests();
    });

    app.post(
      "/api/admin/cloud-provider-requests/:requestId/decision",
      async (request, reply) => {
        await authenticateLanguageAdmin(request);
        return reply.status(410).send(retiredAccountAuthority);
      },
    );

    app.get("/api/admin/cloud-provider-usage", async (request) => {
      await authenticateLanguageAdmin(request);
      return languageServices.listUsage();
    });

    app.get("/api/admin/local-model-sources", async (request) => {
      await authenticateLanguageAdmin(request);
      return languageServices.listLocalModelSources();
    });

    app.post(
      "/api/admin/local-model-sources/:sourceId/state",
      async (request) => {
        const actor = await authenticateLanguageAdmin(request);
        const { sourceId } = LocalModelSourceParamsSchema.parse(request.params);
        return languageServices.updateLocalModelSource(
          actor,
          sourceId,
          UpdateLocalModelSourceRequestSchema.parse(request.body),
        );
      },
    );

    app.post(
      "/api/admin/local-model-sources/:sourceId/refresh",
      async (request, reply) => {
        const actor = await authenticateLanguageAdmin(request);
        const { sourceId } = LocalModelSourceParamsSchema.parse(request.params);
        const operation = await languageServices.queueSourceRefresh(
          actor,
          sourceId,
          RefreshLocalModelSourceRequestSchema.parse(request.body),
        );
        return reply.status(202).send(operation);
      },
    );

    app.get("/api/admin/local-model-candidates", async (request) => {
      await authenticateLanguageAdmin(request);
      return languageServices.listLocalModelCandidates();
    });

    app.get("/api/admin/local-model-versions", async (request) => {
      await authenticateLanguageAdmin(request);
      return languageServices.listLocalModelVersions();
    });

    app.post(
      "/api/admin/local-model-candidates/:candidateId/evaluate",
      async (request, reply) => {
        const actor = await authenticateLanguageAdmin(request);
        const { candidateId } = LocalModelCandidateParamsSchema.parse(
          request.params,
        );
        const operation = await languageServices.queueCandidateEvaluation(
          actor,
          candidateId,
          EvaluateLocalModelCandidateRequestSchema.parse(request.body),
        );
        return reply.status(202).send(operation);
      },
    );

    app.post(
      "/api/admin/local-model-versions/:versionId/availability",
      async (request) => {
        const actor = await authenticateLanguageAdmin(request);
        const { versionId } = LocalModelVersionParamsSchema.parse(
          request.params,
        );
        return languageServices.updateLocalModelAvailability(
          actor,
          versionId,
          UpdateLocalModelVersionAvailabilityRequestSchema.parse(request.body),
        );
      },
    );

    app.get("/api/local-model-catalog", async (request, reply) => {
      await authenticate(request);
      const release = await languageServices.getLocalModelCatalog();
      return release ? release : reply.status(204).send();
    });

    if (dependencies.localModelArtifactDownloads) {
      app.get(
        "/api/local-model-catalog/:releaseId/versions/:versionId/download",
        async (request) => {
          await authenticate(request);
          const { releaseId, versionId } = LocalModelDownloadParamsSchema.parse(
            request.params,
          );
          const source = await languageServices.getLocalModelArtifactSource(
            releaseId,
            versionId,
          );
          const target =
            await dependencies.localModelArtifactDownloads!.issue(source);
          return LocalModelArtifactDownloadSchema.parse({
            catalogReleaseId: releaseId,
            versionId,
            artifactSha256: source.artifactSha256,
            artifactByteSize: source.artifactByteSize,
            ...target,
          });
        },
      );
      if (dependencies.localModelArtifactDownloads.read) {
        app.get(
          "/api/local-model-catalog/:releaseId/versions/:versionId/artifact",
          async (request, reply) => {
            await authenticate(request);
            const { releaseId, versionId } =
              LocalModelDownloadParamsSchema.parse(request.params);
            const { expiresAt } = z
              .object({ expiresAt: z.iso.datetime() })
              .parse(request.query);
            const expiry = Date.parse(expiresAt);
            if (expiry <= Date.now() || expiry > Date.now() + 5 * 60 * 1_000) {
              return reply.status(410).send({
                error: {
                  code: "local_model_download_expired",
                  message: "The local-model download target has expired.",
                  retryable: true,
                },
              });
            }
            const source = await languageServices.getLocalModelArtifactSource(
              releaseId,
              versionId,
            );
            const object =
              await dependencies.localModelArtifactDownloads!.read!(source);
            return reply
              .header("cache-control", "private, no-store")
              .header("content-length", String(object.bytes.byteLength))
              .type(object.contentType)
              .send(Buffer.from(object.bytes));
          },
        );
      }
    }
  }

  app.put("/api/export-workers/self", async (request) =>
    catalog.registerExportWorker(
      await authenticate(request),
      RegisterExportWorkerRequestSchema.parse(request.body),
    ),
  );

  app.post("/api/export-workers/self/heartbeat", async (request) =>
    catalog.heartbeatExportWorker(
      await authenticate(request),
      HeartbeatExportWorkerRequestSchema.parse(request.body),
    ),
  );

  app.post("/api/export-workers/self/revoke", async (request, reply) => {
    await catalog.revokeExportWorker(
      await authenticate(request),
      RevokeExportWorkerRequestSchema.parse(request.body),
    );
    return reply.status(204).send();
  });

  app.post("/api/export-deliveries/claim", async (request) =>
    catalog.claimLoggedExportDelivery(
      await authenticate(request),
      ClaimLoggedExportDeliveryRequestSchema.parse(request.body),
    ),
  );

  app.post("/api/export-deliveries/accept", async (request) =>
    catalog.acceptLoggedExportDelivery(
      await authenticate(request),
      AcceptLoggedExportDeliveryRequestSchema.parse(request.body),
    ),
  );

  app.post("/api/export-deliveries/execution/start", async (request) =>
    catalog.startLoggedExportExecution(
      await authenticate(request),
      StartLoggedExportExecutionRequestSchema.parse(request.body),
    ),
  );

  app.post("/api/export-deliveries/execution/heartbeat", async (request) =>
    catalog.heartbeatLoggedExportExecution(
      await authenticate(request),
      HeartbeatLoggedExportExecutionRequestSchema.parse(request.body),
    ),
  );

  app.get(
    "/api/projects/:projectId/export-requests/:requestId/progress",
    async (request) => {
      const { projectId, requestId } = ProjectExportRequestParamsSchema.parse(
        request.params,
      );
      return catalog.getLoggedExportProgress(
        await authenticate(request),
        projectId,
        requestId,
      );
    },
  );

  app.post(
    "/api/projects/:projectId/clips/:clipId/artifact-versions/:artifactVersionId/compatibility",
    async (request) => {
      const { projectId, clipId, artifactVersionId } = z
        .object({
          projectId: z.uuid(),
          clipId: z.uuid(),
          artifactVersionId: z.uuid(),
        })
        .parse(request.params);
      const command = ResolveArtifactCompatibilityRequestSchema.parse(
        request.body,
      );
      if (command.requirements.clipId !== clipId) {
        throw Object.assign(
          new Error("Compatibility requirements must target the route clip."),
          { statusCode: 400, code: "invalid_request" },
        );
      }
      return catalog.resolveArtifactVersionCompatibility(
        await authenticate(request),
        projectId,
        clipId,
        artifactVersionId,
        command.requirements,
      );
    },
  );

  app.post(
    "/api/projects/:projectId/keyword-suggestions/:suggestionId/withdraw",
    async (request) => {
      const { projectId, suggestionId } =
        ProjectKeywordSuggestionParamsSchema.parse(request.params);
      return catalog.withdrawProjectKeywordSuggestion(
        await authenticate(request),
        projectId,
        suggestionId,
        WithdrawProjectKeywordSuggestionRequestSchema.parse(request.body),
      );
    },
  );

  app.patch("/api/projects/:projectId/keywords/:keywordId", async (request) => {
    const { projectId, keywordId } = ProjectKeywordParamsSchema.parse(
      request.params,
    );
    return catalog.updateProjectKeyword(
      await authenticate(request),
      projectId,
      keywordId,
      UpdateProjectKeywordRequestSchema.parse(request.body),
    );
  });

  app.patch(
    "/api/projects/:projectId/keywords/:keywordId/details",
    async (request) => {
      const { projectId, keywordId } = ProjectKeywordParamsSchema.parse(
        request.params,
      );
      return catalog.updateProjectKeywordDetails(
        await authenticate(request),
        projectId,
        keywordId,
        UpdateProjectKeywordDetailsRequestSchema.parse(request.body),
      );
    },
  );

  app.patch(
    "/api/projects/:projectId/keywords/:keywordId/aliases/:aliasId",
    async (request) => {
      const { projectId, keywordId, aliasId } =
        ProjectKeywordAliasParamsSchema.parse(request.params);
      return catalog.updateProjectKeywordAlias(
        await authenticate(request),
        projectId,
        keywordId,
        aliasId,
        UpdateProjectKeywordAliasRequestSchema.parse(request.body),
      );
    },
  );

  app.get("/api/projects/:projectId/bookmarks", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listProjectBookmarks(
      await authenticate(request),
      projectId,
      ProjectBookmarkQuerySchema.parse(request.query),
    );
  });

  app.post("/api/projects/:projectId/bookmarks", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.createProjectBookmark(
      await authenticate(request),
      projectId,
      CreateProjectBookmarkRequestSchema.parse(request.body),
    );
  });

  app.patch(
    "/api/projects/:projectId/bookmarks/:bookmarkId",
    async (request) => {
      const { projectId, bookmarkId } = ProjectBookmarkParamsSchema.parse(
        request.params,
      );
      return catalog.updateProjectBookmark(
        await authenticate(request),
        projectId,
        bookmarkId,
        UpdateProjectBookmarkRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/bookmarks/:bookmarkId/archive",
    async (request) => {
      const { projectId, bookmarkId } = ProjectBookmarkParamsSchema.parse(
        request.params,
      );
      return catalog.archiveProjectBookmark(
        await authenticate(request),
        projectId,
        bookmarkId,
        ChangeProjectBookmarkStateRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/bookmarks/:bookmarkId/restore",
    async (request) => {
      const { projectId, bookmarkId } = ProjectBookmarkParamsSchema.parse(
        request.params,
      );
      return catalog.restoreProjectBookmark(
        await authenticate(request),
        projectId,
        bookmarkId,
        ChangeProjectBookmarkStateRequestSchema.parse(request.body),
      );
    },
  );

  app.patch("/api/projects/:projectId/worklist/triage", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.updateProjectVideoTriage(
      await authenticate(request),
      projectId,
      UpdateProjectVideoTriageRequestSchema.parse(request.body),
    );
  });

  app.get("/api/projects/:projectId/activity", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listProjectVideoActivity(
      await authenticate(request),
      projectId,
      ProjectVideoActivityQuerySchema.parse(request.query),
    );
  });

  app.patch("/api/projects/:projectId/activity/seen", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.markProjectVideoActivitySeen(
      await authenticate(request),
      projectId,
      MarkProjectVideoActivitySeenRequestSchema.parse(request.body),
    );
  });

  app.post("/api/export-deliveries/reconcile-success", async (request) =>
    catalog.reconcileLoggedExportSuccess(
      await authenticate(request),
      ReconcileLoggedExportSuccessRequestSchema.parse(request.body),
    ),
  );

  app.post("/api/export-deliveries/reconcile-failure", async (request) =>
    catalog.reconcileLoggedExportFailure(
      await authenticate(request),
      ReconcileLoggedExportFailureRequestSchema.parse(request.body),
    ),
  );

  app.post("/api/export-deliveries/reconcile-canceled", async (request) =>
    catalog.reconcileLoggedExportCanceled(
      await authenticate(request),
      ReconcileLoggedExportCanceledRequestSchema.parse(request.body),
    ),
  );

  app.post(
    "/api/projects/:projectId/export-requests/:requestId/cancel",
    async (request) => {
      const { projectId, requestId } = ProjectExportRequestParamsSchema.parse(
        request.params,
      );
      return catalog.cancelLoggedExport(
        await authenticate(request),
        projectId,
        requestId,
        CancelLoggedExportRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/export-requests/:requestId/retry",
    async (request) => {
      const { projectId, requestId } = ProjectExportRequestParamsSchema.parse(
        request.params,
      );
      return catalog.retryLoggedExport(
        await authenticate(request),
        projectId,
        requestId,
        RetryLoggedExportRequestSchema.parse(request.body),
      );
    },
  );

  if (dependencies.youtubeComments) {
    const comments = dependencies.youtubeComments;
    app.get("/api/session/youtube-comments", async (request, reply) => {
      const user = await catalog.getCurrentUser(await authenticate(request));
      reply.header("cache-control", "no-store");
      return comments.preference(user.id);
    });
    app.patch("/api/session/youtube-comments", async (request) => {
      const user = await catalog.getCurrentUser(await authenticate(request));
      const { enabled } = YouTubeCommentPreferencesSchema.strict().parse(
        request.body,
      );
      return comments.setPreference(user.id, enabled);
    });
    app.post("/api/session/youtube-comments/claim", async (request, reply) => {
      const user = await catalog.getCurrentUser(await authenticate(request));
      reply.header("cache-control", "no-store");
      return { card: await comments.claim(user.id) };
    });
    app.post(
      "/api/session/youtube-comments/present",
      async (request, reply) => {
        const user = await catalog.getCurrentUser(await authenticate(request));
        const { reservationId } = z
          .strictObject({ reservationId: z.uuid() })
          .parse(request.body);
        reply.header("cache-control", "no-store");
        return { card: await comments.present(user.id, reservationId) };
      },
    );
    app.post(
      "/api/session/youtube-comments/guidance",
      async (request, reply) => {
        const user = await catalog.getCurrentUser(await authenticate(request));
        reply.header("cache-control", "no-store");
        return { show: await comments.claimGuidance(user.id) };
      },
    );
  }
  // The authenticated actor always keeps the real canonical subject on the
  // server. The historical profile wire field is not an authentication proof;
  // do not expose a standalone Discord snowflake to the browser.
  const publicSessionProfile = (
    user: Awaited<ReturnType<typeof catalog.getCurrentUser>>,
  ) =>
    user.externalSubject.startsWith("discord:")
      ? { ...user, externalSubject: `account:${user.id}` }
      : user;

  app.get("/api/session/profile", async (request) => {
    const actor = await authenticate(request);
    return SessionProfileSchema.parse({
      ...publicSessionProfile(await catalog.getCurrentUser(actor)),
      canStartProjects: await catalog.canStartProjects(actor),
      platformAdministrator: hasPlatformCapability(
        actor,
        "manage_language_services",
      ),
    });
  });

  app.patch("/api/session/profile", async (request) => {
    const actor = await authenticate(request);
    const parsed = UpdateSessionProfileRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      if (parsed.error.issues.some((issue) => issue.path[0] === "handle")) {
        throw new CatalogInvalidRequestError(UserHandleValidationMessage);
      }
      throw parsed.error;
    }
    return SessionProfileSchema.parse({
      ...publicSessionProfile(
        await catalog.updateSessionProfile(actor, parsed.data),
      ),
      canStartProjects: await catalog.canStartProjects(actor),
      platformAdministrator: hasPlatformCapability(
        actor,
        "manage_language_services",
      ),
    });
  });

  app.get("/api/export-presets", async (request) =>
    catalog.listPersonalExportPresets(await authenticate(request)),
  );

  app.post("/api/export-settings/preview", async (request) =>
    catalog.previewPersonalExportSettings(
      await authenticate(request),
      ExportSettingsPreviewRequestSchema.parse(request.body),
    ),
  );

  app.post("/api/export-presets", async (request, reply) => {
    const preset = await catalog.createPersonalExportPreset(
      await authenticate(request),
      CreateExportPresetRequestSchema.parse(request.body),
    );
    return reply.status(201).send(preset);
  });

  app.patch("/api/export-presets", async (request) =>
    catalog.revisePersonalExportPreset(
      await authenticate(request),
      ReviseExportPresetRequestSchema.parse(request.body),
    ),
  );

  app.get("/api/export-presets/default", async (request) => {
    const presetDefault = await catalog.getPersonalExportPresetDefault(
      await authenticate(request),
    );
    return ExportPresetDefaultResponseSchema.parse(
      presetDefault ? { default: presetDefault } : {},
    );
  });

  app.put("/api/export-presets/default", async (request) =>
    ExportPresetDefaultResponseSchema.parse({
      default: await catalog.setPersonalExportPresetDefault(
        await authenticate(request),
        SetExportPresetDefaultRequestSchema.parse(request.body),
      ),
    }),
  );

  app.get("/api/research/search", async (request, reply) => {
    const actor = await authenticate(request);
    reply.header("cache-control", "private, no-store");
    return catalog.searchResearch(
      actor,
      ResearchSearchQuerySchema.parse(request.query),
    );
  });

  app.get(
    "/api/projects/:projectId/library/import-search",
    async (request, reply) => {
      const actor = await authenticate(request);
      const { projectId } = IdParamsSchema.parse(request.params);
      reply.header("cache-control", "private, no-store");
      return catalog.searchDialogImport(
        actor,
        projectId,
        DialogImportSearchQuerySchema.parse(request.query),
      );
    },
  );

  app.get("/api/projects", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const { state } = z
      .object({ state: z.enum(["active", "archived"]).default("active") })
      .parse(request.query);
    const actor = await authenticate(request);
    const issuedMemberships = dependencies.issuedProjectMemberships?.(request);
    return issuedMemberships
      ? catalog.listProjects(actor, false, state, true, issuedMemberships)
      : catalog.listProjects(actor, false, state);
  });

  // Opening modes are authoritative, but optional activity must not block them.
  app.get("/api/home/opening-modes", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const actor = await authenticate(request);
    return catalog.getOwnHomeOpeningModes(
      actor,
      authoringGated(request, actor.userId),
    );
  });

  /** Each person's own view of their projects, never anyone else's (#306). */
  app.get("/api/home", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const actor = await authenticate(request);
    const gated = authoringGated(request, actor.userId);
    const { authoring } = dependencies;
    return catalog.getOwnHomeState(
      actor,
      gated,
      // Nobody asks Authoring anything for a person it is closed to.
      gated || !authoring
        ? undefined
        : await askLastChanges(authoring, actor.userId),
    );
  });

  app.post("/api/projects/:projectId/opened", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const actor = await authenticate(request);
    await catalog.recordOwnResearchOpened(
      actor,
      projectId,
      ProjectOpenedRequestSchema.parse(request.body),
    );
    return reply.status(204).send();
  });

  app.post("/api/projects/:projectId/state/:command", async (request) => {
    const { projectId, command } = IdParamsSchema.extend({
      command: ProjectStateCommandSchema,
    }).parse(request.params);
    return catalog.changeProjectState(
      await authenticate(request),
      projectId,
      command,
      ChangeProjectStateRequestSchema.parse(request.body),
    );
  });

  const resolveReleaseVideo = async (videoId: string) => {
    try {
      if (!dependencies.releaseVideoProvider) throw new Error();
      const raw = (
        await dependencies.releaseVideoProvider.resolveMany([videoId])
      ).get(videoId);
      if (!raw) return null;
      const video = ReleaseVideoSchema.parse(raw);
      if (video.videoId !== videoId) throw new Error();
      return video;
    } catch {
      throw Object.assign(
        new Error("YouTube video details are temporarily unavailable."),
        {
          statusCode: 503,
          code: "release_video_unavailable",
        },
      );
    }
  };

  app.get("/api/projects/:projectId/release", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.getProjectSummary(await authenticate(request), projectId);
  });

  app.post(
    "/api/projects/:projectId/release/lookup",
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      const { projectId } = IdParamsSchema.parse(request.params);
      const actor = await authenticate(request);
      await catalog.authorizeProjectRelease(actor, projectId);
      const { link } = z
        .object({ link: z.string().trim().min(1).max(2048) })
        .strict()
        .parse(request.body);
      const { videoId } = normalizeReleaseYouTubeLink(link);
      const video = await resolveReleaseVideo(videoId);
      await catalog.authorizeProjectRelease(actor, projectId);
      return { video };
    },
  );

  app.post(
    "/api/projects/:projectId/release/search",
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      const { projectId } = IdParamsSchema.parse(request.params);
      const actor = await authenticate(request);
      await catalog.authorizeProjectRelease(actor, projectId);
      const { query } = z
        .object({ query: z.string().trim().min(1).max(500) })
        .strict()
        .parse(request.body);
      if (looksLikeReleaseLink(query)) {
        throw Object.assign(
          new Error("Use the video link lookup for URLs or video IDs."),
          {
            statusCode: 400,
            code: "invalid_release_search",
          },
        );
      }
      const adapter = dependencies.sourceSearchProviders?.youtube;
      const budget = dependencies.youtubeSearchBudget;
      const outcome = adapter
        ? await budgetedYouTubeSearch(budget, () =>
            adapter.search({ query, pageSize: 12, releaseSearch: true }),
          )
        : {
            state: "unavailable" as const,
            explanation:
              "YouTube search is not configured for this deployment.",
          };
      await catalog.authorizeProjectRelease(actor, projectId);
      return SourceSearchResponseSchema.parse({
        outcomes: [
          "page" in outcome
            ? {
                provider: "youtube",
                state: "success",
                candidates: outcome.page.candidates.filter(
                  (candidate) => candidate.publishedAt,
                ),
              }
            : { provider: "youtube", candidates: [], ...outcome },
        ],
        ...(budget ? { youtubeSearchBudget: await budget.read() } : {}),
      });
    },
  );

  app.post(
    "/api/projects/:projectId/release/:command",
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      const { projectId, command } = IdParamsSchema.extend({
        command: z.enum(["mark", "change-video", "undo", "put-back"]),
      }).parse(request.params);
      const actor = await authenticate(request);
      const body = z.record(z.string(), z.unknown()).parse(request.body);
      if ("command" in body)
        throw Object.assign(new Error("Release command belongs in the URL."), {
          statusCode: 400,
          code: "invalid_request",
        });
      const input = ProjectReleaseCommandSchema.parse({ ...body, command });
      const prepared = await catalog.prepareProjectRelease(
        actor,
        projectId,
        input,
      );
      if ("receipt" in prepared) return prepared.receipt;
      const video = prepared.videoId
        ? await resolveReleaseVideo(prepared.videoId)
        : undefined;
      if (video === null && command !== "put-back") {
        throw Object.assign(
          new Error("This YouTube video is no longer available."),
          {
            statusCode: 409,
            code: "release_video_missing",
          },
        );
      }
      return catalog.changeProjectRelease(actor, projectId, input, video);
    },
  );

  app.get("/api/account/paid-services", async (request) =>
    catalog.getAccountPaidServices(await authenticate(request)),
  );

  app.get("/api/projects/:projectId/paid-services", async (request) => {
    const actor = await authenticate(request);
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.getProjectPaidServices(actor, projectId);
  });

  app.put(
    "/api/projects/:projectId/paid-services/:service",
    async (request) => {
      const actor = await authenticate(request);
      const { projectId, service } = IdParamsSchema.extend({
        service: PaidServiceSchema,
      })
        .strict()
        .parse(request.params);
      return catalog.updateProjectPaidService(
        actor,
        projectId,
        service,
        UpdatePaidServicePolicySchema.parse(request.body),
      );
    },
  );

  app.put("/api/projects/:projectId/paid-service-limit", async (request) => {
    const actor = await authenticate(request);
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.updateProjectPaidServiceLimit(
      actor,
      projectId,
      UpdatePaidServiceLimitSchema.parse(request.body),
    );
  });

  /** Looked up at YouTube each time: a stored length can come from a client. */
  const paidSourceDuration = async (
    actor: AuthenticatedActor,
    projectId: string,
    sourceId: string,
  ) => {
    const videoId = await catalog.paidSourceVideoId(actor, projectId, sourceId);
    if (!videoId || !dependencies.videoMetadataProvider) return undefined;
    const metadata = await dependencies.videoMetadataProvider
      .resolve(videoId)
      .catch(() => undefined);
    return metadata?.videoId === videoId ? metadata.durationMs : undefined;
  };
  app.get("/api/projects/:projectId/paid-service-jobs", async (request) => {
    const actor = await authenticate(request);
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.lookupPaidServiceJob(
      actor,
      projectId,
      PaidServiceJobQuerySchema.parse(request.query),
    );
  });

  const paidRequestsPath = "/api/projects/:projectId/paid-service-requests";
  const PaidRequestParamsSchema = IdParamsSchema.extend({
    requestId: z.uuid(),
  });

  app.get(paidRequestsPath, async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listPaidServiceRequests(
      await authenticate(request),
      projectId,
    );
  });

  app.post(`${paidRequestsPath}/estimate`, async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const body = EstimatePaidServiceRequestSchema.parse(request.body);
    const actor = await authenticate(request);
    return catalog.estimatePaidServiceRequest(
      actor,
      projectId,
      body,
      await paidSourceDuration(actor, projectId, body.sourceId),
    );
  });

  app.post(paidRequestsPath, async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const body = CreatePaidServiceRequestSchema.parse(request.body);
    const actor = await authenticate(request);
    if (!languageServices) throw new PaidServiceNotAllowedError("not_set_up");
    return reply
      .status(201)
      .send(
        await catalog.createPaidServiceRequest(
          actor,
          projectId,
          body,
          await paidSourceDuration(actor, projectId, body.sourceId),
        ),
      );
  });

  app.post(`${paidRequestsPath}/:requestId/decision`, async (request) => {
    const { projectId, requestId } = PaidRequestParamsSchema.parse(
      request.params,
    );
    return catalog.decidePaidServiceRequest(
      await authenticate(request),
      projectId,
      requestId,
      DecidePaidServiceRequestSchema.parse(request.body),
    );
  });

  for (const action of ["withdraw", "release"] as const)
    app.post(`${paidRequestsPath}/:requestId/${action}`, async (request) => {
      const { projectId, requestId } = PaidRequestParamsSchema.parse(
        request.params,
      );
      return catalog.closePaidServiceRequest(
        await authenticate(request),
        projectId,
        requestId,
        action,
        PaidServiceRequestCommandSchema.parse(request.body).expectedVersion,
      );
    });

  app.post(`${paidRequestsPath}/:requestId/start`, async (request, reply) => {
    const { projectId, requestId } = PaidRequestParamsSchema.parse(
      request.params,
    );
    const body = StartPaidServiceRequestSchema.parse(request.body);
    const actor = await authenticate(request);
    const context = await catalog.paidServiceRequestStartContext(
      actor,
      projectId,
      requestId,
    );
    if (context.batchId)
      return catalog.getTranscriptionBatch(actor, projectId, context.batchId);
    if (!languageServices) throw new PaidServiceNotAllowedError("not_set_up");
    const started = await catalog.startPaidServiceRequest(actor, projectId, {
      requestId,
      expectedVersion: body.expectedVersion,
      estimateMicros: body.estimateMicros,
      ...(body.disclosureVersion !== undefined
        ? { disclosureVersion: body.disclosureVersion }
        : {}),
      ...(body.consentAccepted === true
        ? { consentAccepted: true as const }
        : {}),
      durationMs: await paidSourceDuration(actor, projectId, context.sourceId),
    });
    return reply.status(201).send(started);
  });

  app.post("/api/projects", async (request, reply) => {
    const project = await catalog.createProject(
      await authenticate(request),
      CreateProjectRequestSchema.parse(request.body),
    );
    return reply.status(201).send(project);
  });

  app.get("/api/projects/discover", async (request) =>
    catalog.discoverOpenProjects(await authenticate(request)),
  );

  app.get("/api/project-invitations", async (request) =>
    catalog.listMyProjectInvitations(
      await authenticate(request),
      ...askedForNames(request.query),
    ),
  );

  app.patch("/api/project-invitations/:invitationId", async (request) => {
    const { invitationId } = InvitationParamsSchema.parse(request.params);
    return catalog.decideProjectInvitation(
      await authenticate(request),
      invitationId,
      DecideProjectInvitationRequestSchema.parse(request.body),
    );
  });

  app.post("/api/projects/:projectId/join", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.joinOpenProject(
      await authenticate(request),
      projectId,
      JoinOpenProjectRequestSchema.parse(request.body),
    );
  });

  app.get("/api/projects/:projectId/members", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const actor = await authenticate(request);
    const includeDiscordContact =
      browserAuth?.discordSignInEnabled === true &&
      z
        .object({ discordContact: z.literal("1").optional() })
        .safeParse(request.query).data?.discordContact === "1";
    if (includeDiscordContact) {
      reply.header("cache-control", "no-store");
      return catalog.listProjectMembers(actor, projectId, true);
    }
    return catalog.listProjectMembers(actor, projectId);
  });

  app.get("/api/projects/:projectId/governance-events", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listGovernanceEvents(await authenticate(request), projectId);
  });

  app.post("/api/projects/:projectId/invitations", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const invitation = await catalog.createProjectInvitation(
      await authenticate(request),
      projectId,
      CreateProjectInvitationRequestSchema.parse(request.body),
    );
    return reply.status(201).send(invitation);
  });

  app.get("/api/projects/:projectId/invitations", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const { names, inviteeNames } = ProjectInvitationListQuerySchema.parse(
      request.query,
    );
    return catalog.listProjectInvitations(
      await authenticate(request),
      projectId,
      ...(inviteeNames
        ? ([names === "1", true] as const)
        : askedForNames(request.query)),
    );
  });

  app.delete(
    "/api/projects/:projectId/invitations/:invitationId",
    async (request) => {
      const { projectId, invitationId } = ProjectInvitationParamsSchema.parse(
        request.params,
      );
      return catalog.revokeProjectInvitation(
        await authenticate(request),
        projectId,
        invitationId,
        RevokeProjectInvitationRequestSchema.parse(request.body),
      );
    },
  );

  app.patch("/api/projects/:projectId", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.renameProject(
      await authenticate(request),
      projectId,
      RenameProjectRequestSchema.parse(request.body),
    );
  });

  app.patch("/api/projects/:projectId/description", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.updateProjectDescription(
      await authenticate(request),
      projectId,
      UpdateProjectDescriptionRequestSchema.parse(request.body),
    );
  });

  app.patch("/api/projects/:projectId/governance", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.updateProjectGovernance(
      await authenticate(request),
      projectId,
      UpdateProjectGovernanceRequestSchema.parse(request.body),
    );
  });

  app.get("/api/projects/:projectId/export-presets", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listProjectExportPresets(
      await authenticate(request),
      projectId,
    );
  });

  app.post(
    "/api/projects/:projectId/export-settings/preview",
    async (request) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      return catalog.previewProjectExportSettings(
        await authenticate(request),
        projectId,
        ExportSettingsPreviewRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/export-workers/availability",
    async (request) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      return catalog.compatibleExportWorkerAvailability(
        await authenticate(request),
        projectId,
        ExportWorkerCompatibilityRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/export-presets",
    async (request, reply) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      const preset = await catalog.createProjectExportPreset(
        await authenticate(request),
        projectId,
        CreateExportPresetRequestSchema.parse(request.body),
      );
      return reply.status(201).send(preset);
    },
  );

  app.patch("/api/projects/:projectId/export-presets", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.reviseProjectExportPreset(
      await authenticate(request),
      projectId,
      ReviseExportPresetRequestSchema.parse(request.body),
    );
  });

  app.get(
    "/api/projects/:projectId/export-presets/default",
    async (request) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      const presetDefault = await catalog.getProjectExportPresetDefault(
        await authenticate(request),
        projectId,
      );
      return ExportPresetDefaultResponseSchema.parse(
        presetDefault ? { default: presetDefault } : {},
      );
    },
  );

  app.put(
    "/api/projects/:projectId/export-presets/default",
    async (request) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      return ExportPresetDefaultResponseSchema.parse({
        default: await catalog.setProjectExportPresetDefault(
          await authenticate(request),
          projectId,
          SetExportPresetDefaultRequestSchema.parse(request.body),
        ),
      });
    },
  );

  const memberGrantAttempts = new Map<string, number[]>();
  const takeMemberGrantAttempt = (actorId: string) => {
    const now = Date.now();
    const cutoff = now - 10 * 60_000;
    for (const [id, attempts] of memberGrantAttempts) {
      if (attempts.at(-1)! <= cutoff) memberGrantAttempts.delete(id);
    }
    const recent =
      memberGrantAttempts.get(actorId)?.filter((time) => time > cutoff) ?? [];
    if (
      recent.length >= 10 ||
      (!recent.length && memberGrantAttempts.size >= 1_000)
    ) {
      throw Object.assign(
        new Error("Too many sharing attempts. Try again in 10 minutes."),
        { statusCode: 429, code: "member_grant_rate_limited" },
      );
    }
    memberGrantAttempts.set(actorId, [...recent, now]);
  };

  app.post(
    "/api/projects/:projectId/members/by-email",
    async (request, reply) => {
      const actor = await authenticate(request);
      const { projectId } = IdParamsSchema.parse(request.params);
      const body = CreateProjectInvitationByEmailRequestSchema.parse(
        request.body,
      );
      try {
        const invitation = await catalog.createProjectInvitationByEmail(
          actor,
          projectId,
          body,
          () => takeMemberGrantAttempt(actor.userId),
        );
        return reply.status(201).send(invitation);
      } catch (error) {
        if (!(error instanceof CatalogMemberAccountUnavailableError))
          throw error;
        if (error.reason === "stale-verification")
          throw new CatalogMemberAccountUnavailableError(
            "The email address needs to be verified again before an invitation can be sent. Ask the recipient to sign in to VERA, then invite again.",
            error.reason,
          );
        const creatorSubject = dependencies?.accountCreatorSubject;
        const creator =
          creatorSubject && actor.externalSubject !== creatorSubject
            ? await catalog.findUserByVerifiedSubject(creatorSubject)
            : undefined;
        const name = creator?.displayName.trim();
        const next =
          creatorSubject && actor.externalSubject === creatorSubject
            ? "Create the account in Amazon Cognito, then invite again."
            : name
              ? `Only ${name} can create VERA accounts. Ask ${name}, then invite again.`
              : "Ask the VERA account administrator to create the account, then invite again.";
        throw new CatalogMemberAccountUnavailableError(
          `There’s no VERA account for ${body.email}, so no invitation was sent. ${next}`,
        );
      }
    },
  );

  app.get("/api/projects/:projectId/my-membership", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.getOwnProjectAccess(await authenticate(request), projectId);
  });

  app.get("/api/projects/:projectId/research-access", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.getResearchProjectAccess(
      await authenticate(request),
      projectId,
    );
  });

  app.post("/api/projects/:projectId/members", async (request, reply) => {
    IdParamsSchema.parse(request.params);
    await authenticate(request);
    z.strictObject({
      userId: z.uuid(),
      role: AssignableProjectRoleSchema,
    }).parse(request.body);
    return reply.status(410).send({
      code: "direct_grant_retired",
      message: "Create a pending project invitation instead.",
    });
  });

  app.patch(
    "/api/projects/:projectId/members/:userId",
    async (request, reply) => {
      const { projectId, userId } = ProjectMemberParamsSchema.parse(
        request.params,
      );
      const body = ChangeProjectMemberRoleRequestSchema.parse(request.body);
      await catalog.changeMemberRole(
        await authenticate(request),
        projectId,
        userId,
        body.role,
        body.expectedVersion,
      );
      return reply.status(204).send();
    },
  );

  app.delete(
    "/api/projects/:projectId/members/:userId",
    async (request, reply) => {
      const { projectId, userId } = ProjectMemberParamsSchema.parse(
        request.params,
      );
      const { expectedVersion } = RemoveProjectMemberRequestSchema.parse(
        request.body,
      );
      await catalog.removeMember(
        await authenticate(request),
        projectId,
        userId,
        expectedVersion,
      );
      return reply.status(204).send();
    },
  );

  app.post(
    "/api/projects/:projectId/members/transfer",
    async (request, reply) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      const body = TransferProjectOwnershipRequestSchema.parse(request.body);
      await catalog.transferOwnership(
        await authenticate(request),
        projectId,
        body.targetUserId,
        body.expectedOwnerVersion,
        body.expectedTargetVersion,
      );
      return reply.status(204).send();
    },
  );

  app.post("/api/projects/:projectId/videos", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const body = AddProjectVideoRequestSchema.parse(request.body);
    if (
      body.sourceIdentity?.provider &&
      body.sourceIdentity.provider !== "youtube"
    ) {
      throw new CatalogInvalidRequestError(
        "Only YouTube sources are product-qualified for project ingest in this release.",
      );
    }
    const video = await catalog.addVideo(
      await authenticate(request),
      projectId,
      {
        youtubeVideoId: body.youtubeVideoId,
        canonicalUrl: body.canonicalUrl,
        ...(body.sourceIdentity ? { sourceIdentity: body.sourceIdentity } : {}),
        ...(body.sourceFingerprint
          ? { sourceFingerprint: body.sourceFingerprint }
          : {}),
        title: body.title,
        ...(body.durationMs === undefined
          ? {}
          : { durationMs: body.durationMs }),
        ...(body.channel === undefined ? {} : { channel: body.channel }),
        ...(body.sourceLanguage === undefined
          ? {}
          : { sourceLanguage: body.sourceLanguage }),
      },
      { automaticLocalProcessing: true },
    );
    return reply.status(201).send(video);
  });

  app.get("/api/projects/:projectId/videos", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listVideos(await authenticate(request), projectId);
  });

  app.get("/api/projects/:projectId/source-capabilities", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    await catalog.getProject(await authenticate(request), projectId);
    const budget = dependencies.sourceSearchProviders?.youtube
      ? dependencies.youtubeSearchBudget
      : undefined;
    return SourceProviderCapabilitiesResponseSchema.parse({
      ...buildSourceProviderCapabilities(
        dependencies.sourceSearchProviders,
        Boolean(dependencies.videoMetadataProvider),
      ),
      ...(budget ? { youtubeSearchBudget: await budget.read() } : {}),
    });
  });

  app.post("/api/projects/:projectId/source-search", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const actor = await authenticate(request);
    await catalog.authorizeSourceWrite(actor, projectId);
    const body = SourceSearchRequestSchema.parse(request.body);
    const budget = dependencies.sourceSearchProviders?.youtube
      ? dependencies.youtubeSearchBudget
      : undefined;
    const outcomes = await Promise.all(
      body.providers.map(
        async (provider): Promise<SourceSearchProviderOutcome> => {
          const adapter = dependencies.sourceSearchProviders?.[provider];
          if (!adapter) {
            return {
              provider,
              state: provider === "youtube" ? "unavailable" : "unsupported",
              candidates: [],
              explanation:
                provider === "youtube"
                  ? "YouTube search is not configured for this deployment."
                  : `${providerDisplayName(provider)} official search is not available for this deployment.`,
            };
          }
          const search = () =>
            adapter.search({
              query: body.query,
              pageSize: body.pageSize,
              ...(body.cursors?.[provider]
                ? { cursor: body.cursors[provider] }
                : {}),
              ...(provider === "youtube" && body.youtubeFilters
                ? { youtubeFilters: body.youtubeFilters }
                : {}),
            });
          let page;
          if (provider === "youtube") {
            const outcome = await budgetedYouTubeSearch(budget, search);
            if (!("page" in outcome))
              return { provider, candidates: [], ...outcome };
            page = outcome.page;
          } else {
            try {
              page = await search();
            } catch (error) {
              return {
                provider,
                state:
                  error instanceof SourceSearchProviderError
                    ? error.state
                    : "failed",
                candidates: [],
                explanation:
                  error instanceof SourceSearchProviderError
                    ? error.message
                    : `${providerDisplayName(provider)} search failed. Try again.`,
              };
            }
          }
          const present =
            provider === "youtube" && page.candidates.length
              ? await catalog.findProjectYouTubeMediaIds(
                  actor,
                  projectId,
                  page.candidates.map(
                    (candidate) => candidate.sourceIdentity.providerMediaId,
                  ),
                )
              : new Set<string>();
          return {
            provider,
            state: "success",
            candidates: page.candidates.map((candidate) =>
              provider === "youtube"
                ? {
                    ...candidate,
                    inProject: present.has(
                      candidate.sourceIdentity.providerMediaId,
                    ),
                  }
                : candidate,
            ),
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
          };
        },
      ),
    );
    return SourceSearchResponseSchema.parse({
      outcomes,
      ...(budget ? { youtubeSearchBudget: await budget.read() } : {}),
    });
  });

  app.get("/api/projects/:projectId/worklist", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listProjectVideoWorklist(
      await authenticate(request),
      projectId,
      ProjectVideoWorklistQuerySchema.parse(request.query),
    );
  });

  app.get("/api/projects/:projectId/rights-basis", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.getProjectRightsBasis(
      await authenticate(request),
      projectId,
    );
  });

  app.put("/api/projects/:projectId/rights-basis", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.updateProjectRightsBasis(
      await authenticate(request),
      projectId,
      UpdateProjectRightsBasisRequestSchema.parse(request.body),
    );
  });

  app.get("/api/projects/:projectId/local-processing", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.getProjectLocalProcessingStatus(
      await authenticate(request),
      projectId,
    );
  });

  app.patch("/api/projects/:projectId/local-processing", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.updateProjectLocalProcessing(
      await authenticate(request),
      projectId,
      UpdateProjectLocalProcessingRequestSchema.parse(request.body),
    );
  });

  app.get(
    "/api/projects/:projectId/settings/source-captions",
    async (request) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      return catalog.getProjectSourceCaptions(
        await authenticate(request),
        projectId,
      );
    },
  );

  app.patch(
    "/api/projects/:projectId/settings/source-captions",
    async (request) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      return catalog.updateProjectSourceCaptions(
        await authenticate(request),
        projectId,
        UpdateProjectSourceCaptionsRequestSchema.parse(request.body),
      );
    },
  );

  app.get("/api/projects/:projectId/keywords", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listProjectKeywords(await authenticate(request), projectId);
  });

  app.post("/api/projects/:projectId/keywords", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const result = await catalog.createProjectKeyword(
      await authenticate(request),
      projectId,
      CreateProjectKeywordRequestSchema.parse(request.body),
    );
    return reply.status(201).send(result);
  });

  app.post("/api/projects/:projectId/keywords/rescan", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.rescanProjectKeywords(
      await authenticate(request),
      projectId,
      RescanProjectKeywordsRequestSchema.parse(request.body),
    );
  });

  app.post("/api/projects/:projectId/keyword-suggestions", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.suggestProjectKeyword(
      await authenticate(request),
      projectId,
      SuggestProjectKeywordRequestSchema.parse(request.body),
    );
  });

  app.post(
    "/api/projects/:projectId/keyword-suggestions/:suggestionId/review",
    async (request) => {
      const { projectId, suggestionId } =
        ProjectKeywordSuggestionParamsSchema.parse(request.params);
      return catalog.reviewProjectKeywordSuggestion(
        await authenticate(request),
        projectId,
        suggestionId,
        ReviewProjectKeywordSuggestionRequestSchema.parse(request.body),
      );
    },
  );

  app.get(
    "/api/projects/:projectId/worklist/:videoId/keyword-scan",
    async (request) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      return catalog.getProjectKeywordScanSummary(
        await authenticate(request),
        projectId,
        videoId,
      );
    },
  );

  app.post(
    "/api/projects/:projectId/worklist/:videoId/keyword-scan",
    async (request) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      return catalog.scheduleProjectKeywordScan(
        await authenticate(request),
        projectId,
        videoId,
      );
    },
  );

  app.post(
    "/api/projects/:projectId/keyword-scans/claim",
    async (request, reply) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      const claim = await catalog.claimProjectKeywordScan(
        await authenticate(request),
        projectId,
        ClaimProjectKeywordScanRequestSchema.parse(request.body),
      );
      return claim === undefined ? reply.status(204).send() : claim;
    },
  );

  app.post("/api/keyword-scans/claim", async (request, reply) => {
    const claim = await catalog.claimProjectKeywordScan(
      await authenticate(request),
      undefined,
      ClaimProjectKeywordScanRequestSchema.parse(request.body),
    );
    return claim === undefined ? reply.status(204).send() : claim;
  });

  app.post(
    "/api/projects/:projectId/keyword-scans/:scanId/input",
    async (request) => {
      const { projectId, scanId } = ProjectKeywordScanParamsSchema.parse(
        request.params,
      );
      return catalog.getProjectKeywordScanInput(
        await authenticate(request),
        projectId,
        scanId,
        GetProjectKeywordScanInputRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/keyword-scans/:scanId/heartbeat",
    async (request) => {
      const { projectId, scanId } = ProjectKeywordScanParamsSchema.parse(
        request.params,
      );
      return catalog.heartbeatProjectKeywordScan(
        await authenticate(request),
        projectId,
        scanId,
        HeartbeatProjectKeywordScanRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/keyword-scans/:scanId/finalize",
    async (request) => {
      const { projectId, scanId } = ProjectKeywordScanParamsSchema.parse(
        request.params,
      );
      return catalog.finalizeProjectKeywordScan(
        await authenticate(request),
        projectId,
        scanId,
        FinalizeProjectKeywordScanRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/keyword-scans/:scanId/artifact-upload",
    async (request) => {
      const { projectId, scanId } = ProjectKeywordScanParamsSchema.parse(
        request.params,
      );
      return catalog.createProjectKeywordScanArtifactUpload(
        await authenticate(request),
        projectId,
        scanId,
        CreateProjectKeywordScanArtifactUploadRequestSchema.parse(request.body),
      );
    },
  );

  app.get(
    "/api/projects/:projectId/keyword-scans/:scanId/artifact-download",
    async (request) => {
      const { projectId, scanId } = ProjectKeywordScanParamsSchema.parse(
        request.params,
      );
      return catalog.getProjectKeywordScanArtifactDownload(
        await authenticate(request),
        projectId,
        scanId,
      );
    },
  );

  app.post(
    "/api/projects/:projectId/keyword-scans/:scanId/fail",
    async (request) => {
      const { projectId, scanId } = ProjectKeywordScanParamsSchema.parse(
        request.params,
      );
      return catalog.failProjectKeywordScan(
        await authenticate(request),
        projectId,
        scanId,
        FailProjectKeywordScanRequestSchema.parse(request.body),
      );
    },
  );

  app.patch(
    "/api/projects/:projectId/worklist/:videoId/flag",
    async (request) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      return catalog.updateOwnProjectVideoFlag(
        await authenticate(request),
        projectId,
        videoId,
        UpdateOwnProjectVideoFlagRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/worklist/:videoId/claim",
    async (request) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      return catalog.updateProjectVideoClaim(
        await authenticate(request),
        projectId,
        videoId,
        UpdateProjectVideoClaimRequestSchema.parse(request.body),
      );
    },
  );

  app.patch("/api/projects/:projectId/worklist/priority", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.bulkUpdateProjectVideoPriority(
      await authenticate(request),
      projectId,
      BulkUpdateProjectVideoPriorityRequestSchema.parse(request.body),
    );
  });

  app.patch(
    "/api/projects/:projectId/worklist/:videoId/governance",
    async (request) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      return catalog.updateProjectVideoGovernance(
        await authenticate(request),
        projectId,
        videoId,
        UpdateProjectVideoGovernanceRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/worklist/:videoId/review",
    async (request) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      return catalog.updateProjectVideoReview(
        await authenticate(request),
        projectId,
        videoId,
        UpdateProjectVideoReviewRequestSchema.parse(request.body),
      );
    },
  );

  app.get(
    "/api/projects/:projectId/videos/:videoId/language-gate",
    async (request) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      return catalog.getProjectVideoLanguageGate(
        await authenticate(request),
        projectId,
        videoId,
      );
    },
  );

  app.post(
    "/api/projects/:projectId/videos/:videoId/language-decisions",
    async (request) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      return catalog.confirmProjectVideoLanguageDecision(
        await authenticate(request),
        projectId,
        videoId,
        CreateProjectVideoLanguageDecisionRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/videos/:videoId/derived-translations/lookup",
    async (request, reply) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      const actor = await authenticate(request);
      const body = LookupDerivedTranslationSchema.parse(request.body);
      if (body.identity.catalogVideoId !== videoId) {
        return reply.status(400).send({
          error: {
            code: "invalid_request",
            message: "Translation video identity does not match the route.",
            retryable: false,
          },
        });
      }
      const ready = await catalog.getDerivedTranslation(
        actor,
        projectId,
        body.identity,
      );
      return ready === undefined
        ? reply.status(204).send()
        : reply.status(200).send(ready);
    },
  );

  app.post(
    "/api/projects/:projectId/videos/:videoId/derived-translations/resolve",
    async (request, reply) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      const actor = await authenticate(request);
      const body = RequestDerivedTranslationSchema.parse(request.body);
      if (body.identity.catalogVideoId !== videoId) {
        return reply.status(400).send({
          error: {
            code: "invalid_request",
            message: "Translation video identity does not match the route.",
            retryable: false,
          },
        });
      }
      const ready = await catalog.getDerivedTranslation(
        actor,
        projectId,
        body.identity,
      );
      if (ready) return ready;
      const job = await catalog.requestDerivedTranslation(
        actor,
        projectId,
        body,
      );
      return reply.status(202).send({ job });
    },
  );

  app.post(
    "/api/projects/:projectId/videos/:videoId/derived-translations/publish",
    async (request, reply) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      const body = PublishDerivedTranslationRequestSchema.parse(request.body);
      if (body.identity.catalogVideoId !== videoId) {
        return reply.status(400).send({
          error: {
            code: "invalid_request",
            message: "Translation video identity does not match the route.",
            retryable: false,
          },
        });
      }
      const translation = await catalog.publishDerivedTranslation(
        await authenticate(request),
        projectId,
        body,
      );
      return reply.status(201).send(translation);
    },
  );

  app.head(
    "/api/projects/:projectId/source-write-access",
    async (request, reply) => {
      if (browserAuth) {
        // HEAD responses have no body. Keep the error code available to callers.
        const error = localFilesUnavailableInPilot();
        return reply
          .header("x-vera-error-code", error.code)
          .code(error.statusCode)
          .send();
      }
      const { projectId } = IdParamsSchema.parse(request.params);
      await catalog.authorizeSourceWrite(
        await authenticate(request),
        projectId,
      );
      return reply.header("cache-control", "no-store").code(204).send();
    },
  );

  app.register(async (audioRoutes) => {
    registerAudioRoutes(audioRoutes, dependencies);
  });
  app.register(async (stillRoutes) => {
    registerStillRoutes(stillRoutes, dependencies);
  });
  app.register(async (localFiles) => {
    registerLocalFilePublication(localFiles, dependencies);
  });
  app.register(async (pdfRoutes) => {
    registerPdfRoutes(pdfRoutes, dependencies, pdfImporter);
  });
  app.register(async (pictureRoutes) => {
    registerLibraryReferencePictureRoutes(pictureRoutes, dependencies);
  });

  app.post("/api/projects/:projectId/sources", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const created = await catalog.library.createSourceWithDisposition(
      await authenticate(request),
      projectId,
      CreateSourceRequestSchema.parse(request.body),
    );
    return reply
      .status(created.disposition === "reused" ? 200 : 201)
      .send(created.source);
  });

  app.get("/api/projects/:projectId/sources", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const actor = await authenticate(request);
    const { known, ...params } = z
      .record(z.string(), z.unknown())
      .parse(request.query);
    const query = SourceListQuerySchema.parse(params);
    if (known === undefined)
      return catalog.library.listSources(actor, projectId, query);
    reply.header("cache-control", "private, no-store");
    return catalog.library.sourceChanges(
      actor,
      projectId,
      query,
      CatalogKnownRowsSchema.parse(known),
    );
  });

  app.post(
    "/api/projects/:projectId/sources/keyword-hits",
    async (request, reply) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      const actor = await authenticate(request);
      const { known, ...query } = SourceKeywordHitsReadRequestSchema.parse(
        request.body,
      );
      reply.header("cache-control", "private, no-store");
      const page = await catalog.listSourceKeywordHits(actor, projectId, query);
      // The response is a coherent snapshot; derive missing text counts off
      // the request path. A later authorized refresh sees the new revision.
      void catalog
        .refreshSourceKeywordText(actor, projectId, extractPdfText)
        .catch(() => {
          request.log.warn("Source keyword text refresh failed");
        });
      return known === undefined ? page : sourceKeywordPageChanges(page, known);
    },
  );

  app.post(
    "/api/projects/:projectId/sources/keyword-first-hit",
    async (request, reply) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      const actor = await authenticate(request);
      const input = SourceKeywordResolveRequestSchema.parse(request.body);
      reply.header("cache-control", "private, no-store");
      return {
        target: await catalog.resolveSourceKeywordHit(actor, projectId, input),
      };
    },
  );

  app.get(
    "/api/projects/:projectId/sources/youtube-lookup",
    async (request, reply) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      const { videoId } = YouTubeSourceLookupQuerySchema.parse(request.query);
      reply.header("cache-control", "private, no-store");
      return catalog.library.lookupYouTubeSources(
        await authenticate(request),
        projectId,
        videoId,
      );
    },
  );

  app.get(
    "/api/projects/:projectId/sources/snapshot",
    async (request, reply) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      z.strictObject({}).parse(request.query);
      reply.header("cache-control", "private, no-store");
      return catalog.library.sourceSnapshot(
        await authenticate(request),
        projectId,
      );
    },
  );

  app.get("/api/projects/:projectId/items/snapshot", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    reply.header("cache-control", "private, no-store");
    return catalog.library.itemSnapshot(
      await authenticate(request),
      projectId,
      ItemSnapshotQuerySchema.parse(request.query),
    );
  });

  app.get("/api/projects/:projectId/source-counts", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    z.strictObject({}).parse(request.query);
    reply.header("cache-control", "private, no-store");
    return catalog.library.sourceCounts(await authenticate(request), projectId);
  });

  app.get("/api/projects/:projectId/item-count", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const { includePages } = ItemCountQuerySchema.parse(request.query);
    reply.header("cache-control", "private, no-store");
    return catalog.library.itemCount(
      await authenticate(request),
      projectId,
      includePages === "true",
    );
  });

  app.get(
    "/api/projects/:projectId/sources/:sourceId/youtube-details",
    async (request, reply) => {
      const { projectId, sourceId } = ProjectSourceParamsSchema.parse(
        request.params,
      );
      reply.header("cache-control", "no-store");
      return catalog.youtubeSourceDetails(
        await authenticate(request),
        projectId,
        sourceId,
      );
    },
  );

  app.get(
    "/api/projects/:projectId/sources/:sourceId/comments",
    async (request) => {
      const { projectId, sourceId } = ProjectSourceParamsSchema.parse(
        request.params,
      );
      const { offset } = z
        .strictObject({
          offset: z.coerce
            .number()
            .int()
            .nonnegative()
            .max(2147483647)
            .default(0),
        })
        .parse(request.query);
      return catalog.videoComments(
        await authenticate(request),
        projectId,
        sourceId,
        offset,
      );
    },
  );

  app.get(
    "/api/projects/:projectId/source-discussion-counts",
    async (request, reply) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      const { ids } = z
        .strictObject({ ids: z.string().max(1110) })
        .parse(request.query);
      reply.header("cache-control", "private, no-store");
      return catalog.library.sourceDiscussionCounts(
        await authenticate(request),
        projectId,
        SourceDiscussionIdsSchema.parse(ids.split(",")),
      );
    },
  );

  app.get(
    "/api/projects/:projectId/sources/:sourceId/discussion",
    async (request, reply) => {
      const { projectId, sourceId } = ProjectSourceParamsSchema.parse(
        request.params,
      );
      const { offset } = z
        .strictObject({
          offset: z.coerce.number().int().min(0).max(100_000).default(0),
        })
        .parse(request.query);
      reply.header("cache-control", "private, no-store");
      return catalog.library.sourceDiscussion(
        await authenticate(request),
        projectId,
        sourceId,
        offset,
      );
    },
  );

  app.post(
    "/api/projects/:projectId/sources/:sourceId/discussion",
    async (request, reply) => {
      const { projectId, sourceId } = ProjectSourceParamsSchema.parse(
        request.params,
      );
      const result = await catalog.library.addSourceDiscussionComment(
        await authenticate(request),
        projectId,
        sourceId,
        CreateSourceDiscussionCommentSchema.parse(request.body),
      );
      return reply.code(201).send(result);
    },
  );

  app.post(
    "/api/projects/:projectId/sources/:sourceId/discussion/read",
    async (request) => {
      const { projectId, sourceId } = ProjectSourceParamsSchema.parse(
        request.params,
      );
      return catalog.library.readSourceDiscussionComments(
        await authenticate(request),
        projectId,
        sourceId,
        SourceDiscussionReadSchema.parse(request.body),
      );
    },
  );

  app.get(
    "/api/projects/:projectId/sources/:sourceId/reason",
    async (request, reply) => {
      const { projectId, sourceId } = ProjectSourceParamsSchema.parse(
        request.params,
      );
      const reason = await catalog.library.getSourceReason(
        await authenticate(request),
        projectId,
        sourceId,
      );
      return reply.header("Cache-Control", "private, no-store").send(reason);
    },
  );
  app.patch(
    "/api/projects/:projectId/sources/:sourceId/reason",
    async (request, reply) => {
      const { projectId, sourceId } = ProjectSourceParamsSchema.parse(
        request.params,
      );
      const reason = await catalog.library.updateSourceReason(
        await authenticate(request),
        projectId,
        sourceId,
        UpdateSourceReasonRequestSchema.parse(request.body),
      );
      return reply.header("Cache-Control", "private, no-store").send(reason);
    },
  );

  app.get("/api/projects/:projectId/sources/:sourceId", async (request) => {
    const { projectId, sourceId } = ProjectSourceParamsSchema.parse(
      request.params,
    );
    return catalog.library.getSource(
      await authenticate(request),
      projectId,
      sourceId,
    );
  });

  app.patch("/api/projects/:projectId/sources/:sourceId", async (request) => {
    const { projectId, sourceId } = ProjectSourceParamsSchema.parse(
      request.params,
    );
    return catalog.library.updateSource(
      await authenticate(request),
      projectId,
      sourceId,
      UpdateSourceRequestSchema.parse(request.body),
    );
  });

  app.post(libraryImportRoute, async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const actor = await authenticate(request);
    const input = LibraryImportCommandSchema.parse(request.body);
    reply.header("cache-control", "private, no-store");
    const charge = (records: number) =>
      usage?.chargeLibraryImport(request, records, projectId);
    return "kind" in input
      ? catalog.importDialog(actor, projectId, input, charge)
      : catalog.importLibrary(actor, projectId, input, charge);
  });

  app.get(libraryImportRoute + "/:operationId", async (request, reply) => {
    const { projectId, operationId } = IdParamsSchema.extend({
      operationId: z.uuid(),
    }).parse(request.params);
    const actor = await authenticate(request);
    reply.header("cache-control", "private, no-store");
    return catalog.dialogImportStatus(actor, projectId, operationId);
  });

  app.post("/api/projects/:projectId/library/seen", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    reply.header("cache-control", "private, no-store");
    return catalog.library.markLibrarySeen(
      await authenticate(request),
      projectId,
    );
  });

  app.post("/api/projects/:projectId/items", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const actor = await authenticate(request);
    const { body } = request;
    const created =
      typeof body === "object" && body !== null && "clip" in body
        ? await catalog.library.createTranscriptClip(
            actor,
            projectId,
            CreateTranscriptClipItemRequestSchema.parse(body),
          )
        : await catalog.library.createItem(
            actor,
            projectId,
            CreateItemRequestSchema.parse(body),
          );
    return reply.status(201).send(created);
  });

  app.get("/api/projects/:projectId/items", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const actor = await authenticate(request);
    const { known, ...params } = z
      .record(z.string(), z.unknown())
      .parse(request.query);
    if (known === undefined)
      return catalog.library.listItems(
        actor,
        projectId,
        ItemListQuerySchema.parse(params),
      );
    const query = LibraryEntryQuerySchema.parse(params);
    reply.header("cache-control", "private, no-store");
    return catalog.library.itemChanges(
      actor,
      projectId,
      query,
      CatalogKnownRowsSchema.parse(known),
    );
  });

  app.get(
    "/api/projects/:projectId/items/:itemId/import-origin",
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      const { projectId, itemId } = ProjectItemParamsSchema.parse(
        request.params,
      );
      const actor = await authenticate(request);
      z.strictObject({}).parse(request.query);
      return catalog.library.resolveImportOrigin(actor, projectId, itemId);
    },
  );

  app.get("/api/projects/:projectId/items/:itemId", async (request, reply) => {
    const { projectId, itemId } = ProjectItemParamsSchema.parse(request.params);
    const actor = await authenticate(request);
    const { known, locate, includePages } = z
      .strictObject({
        known: CatalogKnownRowsSchema.optional(),
        locate: z.literal("true").optional(),
        ...ItemCountQuerySchema.shape,
      })
      .refine(
        (query) =>
          (query.known === undefined || query.locate === undefined) &&
          // A plain item read never returns a Page.
          (query.includePages === undefined ||
            query.known !== undefined ||
            query.locate !== undefined),
      )
      .parse(request.query);
    if (locate === "true") {
      reply.header("cache-control", "private, no-store");
      return catalog.library.locateQuote(
        actor,
        projectId,
        itemId,
        includePages === "true",
      );
    }
    if (known === undefined)
      return catalog.library.getItem(actor, projectId, itemId);
    reply.header("cache-control", "private, no-store");
    return catalog.library.itemChanges(
      actor,
      projectId,
      { limit: 1, offset: 0, includePages },
      known,
      itemId,
    );
  });

  app.patch("/api/projects/:projectId/items/:itemId", async (request) => {
    const { projectId, itemId } = ProjectItemParamsSchema.parse(request.params);
    return catalog.library.updateItem(
      await authenticate(request),
      projectId,
      itemId,
      UpdateItemRequestSchema.parse(request.body),
    );
  });

  app.put("/api/projects/:projectId/items/:itemId/hidden", async (request) => {
    const { projectId, itemId } = ProjectItemParamsSchema.parse(request.params);
    const { hidden, includeHideReceipt, ...undo } =
      SetItemHiddenRequestSchema.parse(request.body);
    const { hideId, ...item } = await catalog.library.setItemHidden(
      await authenticate(request),
      projectId,
      itemId,
      hidden,
      undo,
    );
    return includeHideReceipt ? { item, hideId } : item;
  });

  app.delete(
    "/api/projects/:projectId/items/:itemId",
    async (request, reply) => {
      const { projectId, itemId } = ProjectItemParamsSchema.parse(
        request.params,
      );
      const { expectedVersion } = DeleteQuoteRequestSchema.parse(request.body);
      const { authoring } = dependencies;
      await catalog.library.deleteItem(
        await authenticate(request),
        projectId,
        itemId,
        expectedVersion,
        authoring && ((id) => askItemUse(authoring.port, authoring.secret, id)),
      );
      return reply.status(204).send();
    },
  );

  app.post("/api/projects/:projectId/clips", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const clip = await catalog.createClipCandidate(
      await authenticate(request),
      projectId,
      CreateClipCandidateRequestSchema.parse(request.body),
    );
    return reply.status(201).send(clip);
  });

  app.post("/api/projects/:projectId/clips/hosted", async (request, reply) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    const clip = await catalog.createHostedClipCandidate(
      await authenticate(request),
      projectId,
      CreateHostedClipCandidateRequestSchema.parse(request.body),
    );
    return reply.status(201).send(clip);
  });

  app.get("/api/projects/:projectId/clips", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listClipCandidates(await authenticate(request), projectId);
  });

  app.get("/api/projects/:projectId/clip-library", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listClipLibrary(
      await authenticate(request),
      projectId,
      ClipLibraryQuerySchema.parse(request.query),
    );
  });

  app.get("/api/projects/:projectId/clips.csv", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const { projectId } = IdParamsSchema.parse(request.params);
    const csv = await catalog.exportClipCandidatesCsv(
      await authenticate(request),
      projectId,
    );
    return reply
      .type("text/csv; charset=utf-8")
      .header(
        "content-disposition",
        `attachment; filename="project-clips-${projectId}.csv"`,
      )
      .send(csv);
  });

  app.get(
    "/api/projects/:projectId/clip-comments.csv",
    async (request, reply) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      const csv = await catalog.exportClipCommentsCsv(
        await authenticate(request),
        projectId,
      );
      return reply
        .type("text/csv; charset=utf-8")
        .header(
          "content-disposition",
          `attachment; filename="project-clip-comments-${projectId}.csv"`,
        )
        .send(csv);
    },
  );

  app.get("/api/projects/:projectId/clip-tags", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listProjectClipTags(await authenticate(request), projectId);
  });

  app.get("/api/projects/:projectId/clips/:clipId", async (request) => {
    const { projectId, clipId } = ProjectClipParamsSchema.parse(request.params);
    const actor = await authenticate(request);
    // Timing first: if it settles in between, the clip read is the newer one.
    const wordTiming = await catalog.getClipWordTiming(
      actor,
      projectId,
      clipId,
    );
    const clip = await catalog.getClipCandidate(actor, projectId, clipId, true);
    return wordTiming ? { ...clip, wordTiming } : clip;
  });

  app.get(
    "/api/projects/:projectId/clips/:clipId/comments",
    async (request) => {
      const { projectId, clipId } = ProjectClipParamsSchema.parse(
        request.params,
      );
      return catalog.listClipComments(
        await authenticate(request),
        projectId,
        clipId,
        ClipCommentListQuerySchema.parse(request.query),
      );
    },
  );

  app.get(
    "/api/projects/:projectId/clips/:clipId/comments/:commentId",
    async (request) => {
      const { projectId, clipId, commentId } =
        ProjectClipCommentParamsSchema.parse(request.params);
      return catalog.readClipComment(
        await authenticate(request),
        projectId,
        clipId,
        commentId,
      );
    },
  );

  app.post(
    "/api/projects/:projectId/clips/:clipId/comments",
    async (request, reply) => {
      const { projectId, clipId } = ProjectClipParamsSchema.parse(
        request.params,
      );
      const comment = await catalog.createClipComment(
        await authenticate(request),
        projectId,
        clipId,
        CreateClipCommentRequestSchema.parse(request.body),
      );
      return reply.status(201).send(comment);
    },
  );

  app.put("/api/projects/:projectId/clips/:clipId/follow", async (request) => {
    const { projectId, clipId } = ProjectClipParamsSchema.parse(request.params);
    return catalog.updateClipFollow(
      await authenticate(request),
      projectId,
      clipId,
      UpdateClipFollowRequestSchema.parse(request.body),
    );
  });

  app.get("/api/activity/clip-comments", async (request) =>
    catalog.listClipCommentNotices(await authenticate(request)),
  );

  app.get("/api/notifications", async (request) =>
    catalog.listNotificationFeed(
      await authenticate(request),
      NotificationFeedQuerySchema.parse(request.query),
    ),
  );

  app.patch("/api/activity/clip-comments/:noticeId/seen", async (request) => {
    const { noticeId } = ClipCommentNoticeParamsSchema.parse(request.params);
    return catalog.markClipCommentNoticeSeen(
      await authenticate(request),
      noticeId,
      MarkClipCommentNoticeSeenRequestSchema.parse(request.body),
    );
  });

  app.get(
    "/api/authoring/projects/:projectId/my-role-changed-by",
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      const { projectId } = IdParamsSchema.parse(request.params);
      const { membershipVersion } = z
        .strictObject({
          membershipVersion: z.coerce
            .number()
            .int()
            .positive()
            .max(2_147_483_647),
        })
        .parse(request.query);
      return catalog.getOwnRoleChangedBy(
        await authenticate(request),
        projectId,
        membershipVersion,
      );
    },
  );

  app.get(
    "/api/authoring/projects/:projectId/clip-catalog",
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      const { projectId } = IdParamsSchema.parse(request.params);
      return catalog.listAuthoringClipCatalog(
        await authenticate(request),
        projectId,
        AuthoringClipCatalogQuerySchema.parse(request.query),
      );
    },
  );

  app.get(
    "/api/authoring/projects/:projectId/library-clips/:clipId",
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");
      const { projectId, clipId } = ProjectClipParamsSchema.parse(
        request.params,
      );
      return catalog.getAuthoringLibraryClip(
        await authenticate(request),
        projectId,
        clipId,
        AuthoringLibraryClipQuerySchema.parse(request.query),
      );
    },
  );

  app.get("/api/authoring/projects/:projectId/clips", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listClipLibrary(
      await authenticate(request),
      projectId,
      ClipLibraryQuerySchema.parse(request.query),
    );
  });

  app.get(
    "/api/authoring/projects/:projectId/clips/:clipId/comments",
    async (request) => {
      const { projectId, clipId } = ProjectClipParamsSchema.parse(
        request.params,
      );
      return catalog.listClipComments(
        await authenticate(request),
        projectId,
        clipId,
        ClipCommentListQuerySchema.parse(request.query),
      );
    },
  );

  app.post(
    "/api/authoring/projects/:projectId/build-snapshots",
    async (request, reply) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      const snapshot = await catalog.createAuthoringBuildSnapshot(
        await authenticate(request),
        projectId,
        CreateAuthoringBuildSnapshotRequestSchema.parse(request.body),
      );
      return reply.status(201).send(snapshot);
    },
  );

  app.patch(
    "/api/projects/:projectId/clips/:clipId/comments/:commentId",
    async (request) => {
      const { projectId, clipId, commentId } =
        ProjectClipCommentParamsSchema.parse(request.params);
      return catalog.updateClipComment(
        await authenticate(request),
        projectId,
        clipId,
        commentId,
        UpdateClipCommentRequestSchema.parse(request.body),
      );
    },
  );

  app.delete(
    "/api/projects/:projectId/clips/:clipId/comments/:commentId",
    async (request) => {
      const { projectId, clipId, commentId } =
        ProjectClipCommentParamsSchema.parse(request.params);
      return catalog.deleteOwnClipComment(
        await authenticate(request),
        projectId,
        clipId,
        commentId,
        DeleteClipCommentRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/clips/:clipId/comments/:commentId/moderate",
    async (request) => {
      const { projectId, clipId, commentId } =
        ProjectClipCommentParamsSchema.parse(request.params);
      return catalog.moderateClipComment(
        await authenticate(request),
        projectId,
        clipId,
        commentId,
        ModerateClipCommentRequestSchema.parse(request.body),
      );
    },
  );

  app.get(
    "/api/projects/:projectId/clips/:clipId/artifact-versions",
    async (request) => {
      const { projectId, clipId } = ProjectClipParamsSchema.parse(
        request.params,
      );
      return catalog.listArtifactVersionHistory(
        await authenticate(request),
        projectId,
        clipId,
        ArtifactVersionHistoryQuerySchema.parse(request.query),
      );
    },
  );

  app.get(
    "/api/projects/:projectId/clips/:clipId/artifact-versions/:artifactVersionId",
    async (request) => {
      const { projectId, clipId, artifactVersionId } = z
        .object({
          projectId: z.uuid(),
          clipId: z.uuid(),
          artifactVersionId: z.uuid(),
        })
        .parse(request.params);
      return catalog.getArtifactVersion(
        await authenticate(request),
        projectId,
        clipId,
        artifactVersionId,
      );
    },
  );

  app.patch("/api/projects/:projectId/clips/:clipId", async (request) => {
    const { projectId, clipId } = ProjectClipParamsSchema.parse(request.params);
    return catalog.updateClipCandidate(
      await authenticate(request),
      projectId,
      clipId,
      UpdateClipCandidateRequestSchema.parse(request.body),
    );
  });

  app.post(
    "/api/projects/:projectId/clips/:clipId/range-revisions",
    async (request) => {
      const { projectId, clipId } = ProjectClipParamsSchema.parse(
        request.params,
      );
      return catalog.reviseClipRange(
        await authenticate(request),
        projectId,
        clipId,
        ReviseClipRangeRequestSchema.parse(request.body),
      );
    },
  );

  app.get(
    "/api/projects/:projectId/clips/:clipId/range-revisions",
    async (request) => {
      const { projectId, clipId } = ProjectClipParamsSchema.parse(
        request.params,
      );
      return catalog.listClipRangeRevisions(
        await authenticate(request),
        projectId,
        clipId,
      );
    },
  );

  app.post(
    "/api/projects/:projectId/clips/:clipId/exports",
    async (request, reply) => {
      const { projectId, clipId } = ProjectClipParamsSchema.parse(
        request.params,
      );
      const created = await catalog.createClipExport(
        await authenticate(request),
        projectId,
        clipId,
        CreateClipExportRequestSchema.parse(request.body),
      );
      return reply.status(201).send(created);
    },
  );

  app.post(
    "/api/projects/:projectId/clips/:clipId/artifact-versions/:artifactVersionId/reexport",
    async (request, reply) => {
      const { projectId, clipId, artifactVersionId } = z
        .object({
          projectId: z.uuid(),
          clipId: z.uuid(),
          artifactVersionId: z.uuid(),
        })
        .parse(request.params);
      const created = await catalog.reexportArtifactVersion(
        await authenticate(request),
        projectId,
        clipId,
        artifactVersionId,
        ReexportArtifactVersionRequestSchema.parse(request.body),
      );
      return reply.status(201).send(created);
    },
  );

  app.post(
    "/api/projects/:projectId/export-batches",
    async (request, reply) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      const batch = await catalog.createLoggedExportBatch(
        await authenticate(request),
        projectId,
        CreateLoggedExportBatchRequestSchema.parse(request.body),
      );
      return reply.status(201).send(batch);
    },
  );

  app.get("/api/projects/:projectId/export-batches", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listLoggedExportBatches(
      await authenticate(request),
      projectId,
    );
  });

  app.get(
    "/api/projects/:projectId/export-batches/:batchId",
    async (request) => {
      const { projectId, batchId } = ProjectExportBatchParamsSchema.parse(
        request.params,
      );
      return catalog.getLoggedExportBatch(
        await authenticate(request),
        projectId,
        batchId,
      );
    },
  );

  if (dependencies.videoMetadataProvider) {
    app.post(
      "/api/projects/:projectId/videos/resolve",
      async (request, reply) => {
        const { projectId } = IdParamsSchema.parse(request.params);
        const actor = await authenticate(request);
        await catalog.authorizeSourceWrite(actor, projectId);
        const { url } = z
          .object({ url: z.string().trim().min(1) })
          .parse(request.body);
        const normalized = normalizeYouTubeUrl(url);
        const metadata = await dependencies.videoMetadataProvider!.resolve(
          normalized.videoId,
        );
        const video = await catalog.addVideo(
          actor,
          projectId,
          {
            youtubeVideoId: normalized.videoId,
            canonicalUrl: normalized.canonicalUrl,
            sourceIdentity: youtubeSourceIdentity(normalized.videoId),
            title: metadata.title,
            ...(metadata.channel ? { channel: metadata.channel } : {}),
            ...(metadata.durationMs === undefined
              ? {}
              : { durationMs: metadata.durationMs }),
            ...(metadata.sourceLanguage
              ? { sourceLanguage: metadata.sourceLanguage }
              : {}),
          },
          { automaticLocalProcessing: true },
        );
        return reply.status(201).send(video);
      },
    );

    app.post("/api/projects/:projectId/videos/preflight", async (request) => {
      const { projectId } = IdParamsSchema.parse(request.params);
      const actor = await authenticate(request);
      const body = BatchPreflightRequestSchema.parse(request.body);
      const options = await resolveBatchOptions(actor, projectId, body);
      await catalog.requireRightsBasisForBatchOptions(
        actor,
        projectId,
        options,
      );
      await requireBatchProviderConsent(actor, projectId, options);
      const collected = new Map<string, VideoMetadata>();
      const preflight = await preflightTranscriptionBatch(
        catalog,
        dependencies.videoMetadataProvider!,
        actor,
        projectId,
        body.inputs,
        options,
        Boolean(dependencies.verifyActiveTranscriptArtifacts),
        false,
        { collected, sourcePolicyInherited: body.sourcePolicy === undefined },
      );
      await markAlreadyInProject(catalog, actor, projectId, preflight.items);
      // Only validated, provider-origin fields from ready rows are retained.
      const reviewed = new Map<string, VideoMetadata>();
      for (const item of preflight.items) {
        const id = item.youtubeVideoId;
        if (item.status !== "ready" || !id || !item.title || !collected.has(id))
          continue;
        reviewed.set(id, {
          videoId: id,
          title: item.title,
          ...(item.channel === undefined ? {} : { channel: item.channel }),
          ...(item.durationMs === undefined
            ? {}
            : { durationMs: item.durationMs }),
          ...(item.sourceLanguage === undefined
            ? {}
            : { sourceLanguage: item.sourceLanguage }),
        });
      }
      const reviewId = batchReviews.put(
        reviewScope(actor, projectId, body.inputs, options),
        reviewed,
      );
      return { ...preflight, ...(reviewId ? { reviewId } : {}) };
    });

    app.post(
      "/api/projects/:projectId/transcription-batches",
      async (request, reply) => {
        const { projectId } = IdParamsSchema.parse(request.params);
        const actor = await authenticate(request);
        const body = CreateTranscriptionBatchRequestSchema.parse(request.body);
        // Checking a batch again can change the review ID, inherited policy,
        // price and translation consent. A replay returns the admitted batch
        // without starting new work.
        const {
          submissionId,
          reviewId: _reviewId,
          reviewedSourcePolicy,
          acceptedEstimateMicros: _accepted,
          translationConsent: _consent,
          ...intent
        } = body;
        const submission = submissionId
          ? {
              id: submissionId,
              fingerprint: createHash("sha256")
                .update(JSON.stringify(intent))
                .digest("hex"),
            }
          : undefined;
        if (submission) {
          const replay = await catalog.replayTranscriptionBatch(
            actor,
            projectId,
            submission,
          );
          if (replay) return reply.status(201).send(replay);
        }
        const {
          directAdd,
          reviewedSourcePolicy: _reviewedPolicy,
          ...batchBody
        } = body;
        if (directAdd) await catalog.authorizeSourceWrite(actor, projectId);
        const sourcePolicyInherited = batchBody.sourcePolicy === undefined;
        const options = await resolveBatchOptions(actor, projectId, batchBody);
        if (
          reviewedSourcePolicy !== undefined &&
          options.sourcePolicy !== reviewedSourcePolicy
        )
          throw Object.assign(
            new Error("Run preflight for the selected project."),
            { statusCode: 409, code: "batch_source_policy_changed" },
          );
        await catalog.requireRightsBasisForBatchOptions(
          actor,
          projectId,
          options,
        );
        await requireBatchProviderConsent(actor, projectId, options);
        const preflight = await preflightTranscriptionBatch(
          catalog,
          dependencies.videoMetadataProvider!,
          actor,
          projectId,
          body.inputs,
          options,
          Boolean(dependencies.verifyActiveTranscriptArtifacts),
          true,
          {
            sourcePolicyInherited,
            reviewed: batchReviews.get(
              body.reviewId,
              reviewScope(actor, projectId, body.inputs, options),
            ),
          },
        );
        // Creating the batch is the explicit start, so it must repeat the
        // estimate the person was shown.
        if (preflight.paidEstimate)
          requireShownEstimate(
            preflight.paidEstimate.estimateMicros,
            body.acceptedEstimateMicros,
          );
        if (
          directAdd &&
          preflight.items.length === 1 &&
          preflight.items[0]?.status === "metadata-failed"
        ) {
          // This specific refusal precedes any catalog admission, so a
          // direct Link caller can safely retry after metadata recovers.
          throw Object.assign(new Error("Video details are unavailable."), {
            statusCode: 422,
            code: "direct_youtube_metadata_unavailable",
          });
        }
        const created = await catalog.createTranscriptionBatch(actor, {
          projectId,
          name: body.name,
          ...(submission ? { submission } : {}),
          options: preflight.options,
          items: preflight.items,
          sourcePolicyInherited,
          ...(body.acceptedEstimateMicros !== undefined
            ? { acceptedEstimateMicros: body.acceptedEstimateMicros }
            : {}),
          trustVerifiedPreflight: Boolean(
            dependencies.verifyActiveTranscriptArtifacts,
          ),
        });
        // New submissions create a named batch even when sources or jobs are
        // reused. The catalog records the submission and dispositions atomically.
        return reply.status(201).send(created);
      },
    );
  }

  app.get("/api/projects/:projectId/transcription-batches", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listTranscriptionBatches(
      await authenticate(request),
      projectId,
    );
  });

  app.get(
    "/api/projects/:projectId/transcription-batches/:batchId",
    async (request) => {
      const { projectId, batchId } = ProjectBatchParamsSchema.parse(
        request.params,
      );
      return catalog.getTranscriptionBatch(
        await authenticate(request),
        projectId,
        batchId,
      );
    },
  );

  app.get("/api/projects/:projectId/review-inbox", async (request) => {
    const { projectId } = IdParamsSchema.parse(request.params);
    return catalog.listReviewInbox(await authenticate(request), projectId);
  });

  app.patch(
    "/api/projects/:projectId/review-inbox/:itemId",
    async (request) => {
      const { projectId, itemId } = ProjectReviewItemParamsSchema.parse(
        request.params,
      );
      return catalog.updateReviewStatus(
        await authenticate(request),
        projectId,
        itemId,
        UpdateReviewStatusRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/transcription-batches/:batchId/items/:itemId/cancel",
    async (request) => {
      const { projectId, batchId, itemId } = ProjectBatchItemParamsSchema.parse(
        request.params,
      );
      return catalog.cancelTranscriptionBatchItem(
        await authenticate(request),
        projectId,
        batchId,
        itemId,
        CancelTranscriptionBatchItemRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/transcription-batches/:batchId/items/:itemId/retry",
    async (request) => {
      const { projectId, batchId, itemId } = ProjectBatchItemParamsSchema.parse(
        request.params,
      );
      return catalog.retryTranscriptionBatchItem(
        await authenticate(request),
        projectId,
        batchId,
        itemId,
        RetryTranscriptionBatchItemRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/transcription-batches/:batchId/control",
    async (request) => {
      const { projectId, batchId } = ProjectBatchParamsSchema.parse(
        request.params,
      );
      return catalog.controlTranscriptionBatch(
        await authenticate(request),
        projectId,
        batchId,
        TranscriptionBatchControlRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/transcription-batches/:batchId/archive",
    async (request) => {
      const { projectId, batchId } = ProjectBatchParamsSchema.parse(
        request.params,
      );
      return catalog.archiveTranscriptionBatch(
        await authenticate(request),
        projectId,
        batchId,
        ArchiveTranscriptionBatchRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/transcription-batches/:batchId/hosted-approval",
    async (request) => {
      const { projectId, batchId } = ProjectBatchParamsSchema.parse(
        request.params,
      );
      return catalog.updateHostedTranscriptionApproval(
        await authenticate(request),
        projectId,
        batchId,
        UpdateHostedTranscriptionApprovalRequestSchema.parse(request.body),
      );
    },
  );

  app.post(
    "/api/transcription-jobs/word-timing/claim",
    async (request, reply) => {
      const { leaseSeconds, savedBefore } = ClaimWordTimingRequestSchema.parse(
        request.body,
      );
      const claimed = await catalog.claimWordTimingJob(
        await authenticate(request),
        leaseSeconds,
        ...(savedBefore ? [new Date(savedBefore)] : []),
      );
      return claimed === undefined
        ? reply.status(204).send()
        : reply.status(200).send(claimed);
    },
  );

  app.post(
    "/api/transcription-jobs/word-timing/:jobId/heartbeat",
    async (request, reply) => {
      const { jobId } = JobParamsSchema.parse(request.params);
      const body = HeartbeatWordTimingRequestSchema.parse(request.body);
      await catalog.heartbeatWordTimingJob(
        await authenticate(request),
        jobId,
        body.attempt,
        body.leaseSeconds,
      );
      return reply.status(204).send();
    },
  );

  app.post(
    "/api/transcription-jobs/word-timing/:jobId/fail",
    async (request, reply) => {
      const { jobId } = JobParamsSchema.parse(request.params);
      const body = FailWordTimingRequestSchema.parse(request.body);
      await catalog.failWordTimingJob(await authenticate(request), jobId, body);
      return reply.status(204).send();
    },
  );

  app.post(
    "/api/transcription-jobs/word-timing/:jobId/complete",
    { bodyLimit: 32_000_000 },
    async (request) => {
      const { jobId } = JobParamsSchema.parse(request.params);
      const body = CompleteWordTimingRequestSchema.parse(request.body);
      return catalog.completeWordTiming(
        await authenticate(request),
        jobId,
        body,
      );
    },
  );

  app.post("/api/transcription-jobs/claim", async (request, reply) => {
    const body = WorkerClaimRequestSchema.parse(request.body);
    const actor = await authenticate(request);
    const claimed = await catalog.claimTranscriptionJob(
      actor,
      body.executionLocation,
      body.leaseSeconds,
      dependencies.queueDeliveryRequired ?? false,
    );
    await settleAbandonedPaidWork();
    return claimed === undefined
      ? reply.status(204).send()
      : reply.status(200).send(claimed);
  });

  app.post("/api/transcription-jobs/:jobId/heartbeat", async (request) => {
    const { jobId } = JobParamsSchema.parse(request.params);
    const body = WorkerHeartbeatRequestSchema.parse(request.body);
    const actor = await authenticate(request);
    const heartbeat = await catalog.heartbeatTranscriptionJob(
      actor,
      jobId,
      body.attempt,
      body.leaseSeconds,
      body.stage,
      body.progress,
    );
    return heartbeat;
  });

  app.post(
    "/api/transcription-jobs/:jobId/source-plan",
    async (request, reply) => {
      const { jobId } = JobParamsSchema.parse(request.params);
      const body = WorkerSourcePlanRequestSchema.parse(request.body);
      await catalog.recordTranscriptSourcePlan(
        await authenticate(request),
        jobId,
        body.attempt,
        body.plan,
      );
      return reply.status(204).send();
    },
  );

  app.post(
    "/api/transcription-jobs/:jobId/language-evidence",
    async (request) => {
      const { jobId } = JobParamsSchema.parse(request.params);
      return catalog.observeWorkerLanguageEvidence(
        await authenticate(request),
        jobId,
        WorkerObserveLanguageEvidenceRequestSchema.parse(request.body),
      );
    },
  );

  app.post("/api/transcription-jobs/:jobId/translate", async (request) => {
    const { jobId } = JobParamsSchema.parse(request.params);
    const body = WorkerTranslateTranscriptRequestSchema.parse(request.body);
    const actor = await authenticate(request);
    const source = await catalog.loadClaimedTranscriptTranslationSource(
      actor,
      jobId,
      {
        attempt: body.attempt,
        consent: body.consent,
        uploadId: body.uploadId,
        sourceArtifact: body.sourceArtifact,
        targetLanguage: body.targetLanguage,
      },
    );
    const cached = await catalog.getClaimedTranscriptTranslationPublication(
      actor,
      jobId,
      {
        attempt: body.attempt,
        uploadId: body.uploadId,
        sourceArtifact: body.sourceArtifact,
        targetLanguage: body.targetLanguage,
      },
    );
    if (cached) return WorkerTranslateTranscriptResponseSchema.parse(cached);
    const operationId = deterministicProviderOperationId(
      jobId,
      "translation",
      body.consent.provider,
    );
    let translationProvider = dependencies.translationProvider;
    if (!languageServices) throw new PaidServiceNotAllowedError("not_set_up");
    const { grantId, projectId } = await catalog.requireClaimedTranslationGrant(
      actor,
      jobId,
      body.attempt,
      body.consent.provider,
    );
    const paidFor = {
      sourceSha256: body.sourceArtifact.sha256,
      targetLanguage: body.targetLanguage,
    };
    const alreadyPaid = () =>
      languageServices.readPaidTranslation({
        ...paidFor,
        operationId,
        grantId,
        jobId,
        attempt: body.attempt,
        workerId: actor.userId,
      });
    const publish = async (transcript: NormalizedTranscript) => {
      try {
        return await catalog.publishClaimedTranscriptTranslation(actor, jobId, {
          attempt: body.attempt,
          consent: body.consent,
          uploadId: body.uploadId,
          sourceArtifact: body.sourceArtifact,
          targetLanguage: body.targetLanguage,
          transcript,
          subtitleBytes: new TextEncoder().encode(transcriptToSrt(transcript)),
        });
      } catch (error) {
        // A retry can't mend a result that doesn't fit its source.
        if (error instanceof TranscriptIntegrityError) throw error;
        throw new PaidTranslationSavedError({ cause: error });
      }
    };
    const paidTranscript = await alreadyPaid();
    if (paidTranscript) return publish(paidTranscript);
    const estimatedQuantity = source.segments.reduce(
      (total, segment) => total + segment.text.length,
      0,
    );
    const operation = {
      operationId,
      callerId: actor.userId,
      jobId,
      projectId,
      grantId,
      estimatedQuantity,
      quantityMeasured: true,
      providerId: body.consent.provider,
      service: "translation" as const,
      attempt: body.attempt,
      policySnapshot: {
        schemaVersion: 1,
        execution: "cloud",
        providerId: body.consent.provider,
        fallback: "local",
        disclosureVersion: body.consent.disclosureVersion,
      },
      inputMode: "text_segments" as const,
    };
    await languageServices.checkProviderOperation(operation);
    if (dependencies.languageServiceRegistry) {
      try {
        await languageServices.requireProviderAvailable(
          body.consent.provider,
          "translation",
          operationId,
        );
        const runtimeConfiguration =
          await languageServices.getProviderRuntimeConfiguration(
            body.consent.provider,
          );
        translationProvider =
          dependencies.languageServiceRegistry.resolveTranslation(
            body.consent.provider,
            runtimeConfiguration,
          );
      } catch {
        throw new CloudTranslationUnavailableError();
      }
    }
    if (!translationProvider) {
      throw new CloudTranslationUnavailableError();
    }
    // Refuse what cannot work before anything is sent or held.
    if (
      translationProvider.checkLanguagePair?.(
        source.track.language,
        body.targetLanguage,
      ).state === "unsupported"
    )
      throw new CloudTranslationUnavailableError();
    // One call per paid operation: whoever finds it running waits for its
    // result, and an operation that ended without one refuses here.
    while (
      (await languageServices.beginProviderOperation(operation)) ===
      "in_progress"
    ) {
      while (await languageServices.isProviderCallRunning(operationId))
        await new Promise((resolve) =>
          setTimeout(resolve, paidTranslationPollMs),
        );
      const paid = await alreadyPaid();
      if (paid) return publish(paid);
    }
    const paidProvider = translationProvider;
    let transcript: NormalizedTranscript;
    try {
      transcript = await languageServices.whileProviderCallRuns(
        operationId,
        () =>
          translateCanonicalTranscript(
            paidProvider,
            source,
            body.targetLanguage,
          ),
      );
    } catch (error) {
      // The text goes out in parts, and what was billed before the error is
      // unknown, so it counts as spent.
      await languageServices.finishProviderOperation({
        operationId,
        attempt: body.attempt,
        state: "failed",
        cleanup: "completed",
        billed: true,
        quantity: estimatedQuantity,
        sanitizedFailureCode:
          error instanceof Error && "code" in error
            ? String(error.code)
            : "provider_execution_failed",
      });
      throw error;
    }
    const settle = () =>
      languageServices.finishProviderOperation({
        operationId,
        attempt: body.attempt,
        state: "succeeded",
        cleanup: "completed",
        quantity: estimatedQuantity,
        result: { ...paidFor, transcript },
      });
    // Settling twice records once, and losing this loses what was paid for.
    await settle().catch(settle);
    return publish(transcript);
  });

  app.post("/api/transcription-jobs/:jobId/fail", async (request, reply) => {
    const { jobId } = JobParamsSchema.parse(request.params);
    const body = WorkerFailureRequestSchema.parse(request.body);
    const actor = await authenticate(request);
    await catalog.failTranscriptionJob(actor, jobId, body);
    return reply.status(204).send();
  });

  app.post(
    "/api/transcription-jobs/:jobId/transcript-uploads",
    async (request, reply) => {
      const { jobId } = JobParamsSchema.parse(request.params);
      const body = WorkerCreateTranscriptUploadRequestSchema.parse(
        request.body,
      );
      const grant = await catalog.createClaimedTranscriptUpload(
        await authenticate(request),
        jobId,
        body.attempt,
        {
          lineageId: body.lineageId,
          version: body.version,
          artifactTypes: body.artifactTypes,
        },
      );
      return reply.status(201).send(grant);
    },
  );

  app.post(
    "/api/transcription-jobs/:jobId/transcript-uploads/:uploadId/artifacts",
    { bodyLimit: 18_000_000 },
    async (request) => {
      const { jobId, uploadId } = z
        .object({ jobId: z.uuid(), uploadId: z.uuid() })
        .parse(request.params);
      const body = WorkerUploadTranscriptArtifactRequestSchema.parse(
        request.body,
      );
      const bytes = Buffer.from(body.bytesBase64, "base64");
      if (bytes.toString("base64") !== body.bytesBase64) {
        throw new CatalogInvalidRequestError(
          "Transcript artifact bytes must use canonical base64.",
        );
      }
      return catalog.uploadClaimedTranscriptArtifact(
        await authenticate(request),
        jobId,
        uploadId,
        {
          attempt: body.attempt,
          type: body.type,
          objectKey: body.objectKey,
          contentType: body.contentType,
          bytes,
          sha256: body.sha256,
        },
      );
    },
  );

  app.post(
    "/api/transcription-jobs/:jobId/kept-original",
    { bodyLimit: 32_000_000 },
    async (request, reply) => {
      const { jobId } = JobParamsSchema.parse(request.params);
      const body = KeepOriginalTranscriptRequestSchema.parse(request.body);
      await catalog.keepOriginalTranscript(
        await authenticate(request),
        jobId,
        body,
      );
      return reply.status(204).send();
    },
  );

  app.post(
    "/api/transcription-jobs/:jobId/kept-original/read",
    async (request) => {
      const { jobId } = JobParamsSchema.parse(request.params);
      const { attempt } = KeepOriginalTranscriptRequestSchema.pick({
        attempt: true,
      }).parse(request.body);
      return catalog.readKeptOriginalForJob(
        await authenticate(request),
        jobId,
        attempt,
      );
    },
  );

  app.post("/api/transcription-jobs/:jobId/finalize", async (request) => {
    const { jobId } = JobParamsSchema.parse(request.params);
    const body = WorkerFinalizeTranscriptRequestSchema.parse(request.body);
    const actor = await authenticate(request);
    const finalized = await catalog.finalizeTranscript(
      actor,
      {
        uploadId: body.uploadId,
        idempotencyKey: body.idempotencyKey,
        manifest: body.manifest,
      },
      {
        jobId,
        attempt: body.attempt,
        ...(body.paidTranslationMissed
          ? { paidTranslationMissed: body.paidTranslationMissed }
          : {}),
      },
    );
    return finalized;
  });

  app.post(
    "/api/projects/:projectId/videos/:videoId/transcript-uploads",
    async (request, reply) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      const body = CreateUploadSchema.parse(request.body);
      const grant = await catalog.createTranscriptUpload(
        await authenticate(request),
        {
          projectId,
          catalogVideoId: videoId,
          lineageId: body.lineageId,
          version: body.version,
          artifactTypes: body.artifactTypes,
        },
      );
      return reply.status(201).send(grant);
    },
  );

  app.post(
    "/api/projects/:projectId/videos/:videoId/timed-transcript-imports",
    async (request, reply) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      const grant = await catalog.createManualTimedTranscriptImport(
        await authenticate(request),
        projectId,
        videoId,
        CreateManualTimedTranscriptImportRequestSchema.parse(request.body),
      );
      return reply.status(201).send(grant);
    },
  );

  app.post(
    "/api/projects/:projectId/videos/:videoId/timed-transcript-imports/:importId/finalize",
    async (request) => {
      const { projectId, videoId, importId } =
        ProjectVideoImportParamsSchema.parse(request.params);
      return catalog.finalizeManualTimedTranscriptImport(
        await authenticate(request),
        projectId,
        videoId,
        importId,
        FinalizeManualTimedTranscriptImportRequestSchema.parse(request.body),
      );
    },
  );

  app.get(
    "/api/projects/:projectId/videos/:videoId/timed-transcript-imports",
    async (request) => {
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      const { batchItemId } =
        ManualTimedTranscriptImportStatusQuerySchema.parse(request.query);
      return catalog.getManualTimedTranscriptImportForBatchItem(
        await authenticate(request),
        projectId,
        videoId,
        batchItemId,
      );
    },
  );

  app.get(
    "/api/projects/:projectId/videos/:videoId/timed-transcript-candidates/:candidateId/review",
    async (request) => {
      const { projectId, videoId, candidateId } =
        ProjectVideoCandidateParamsSchema.parse(request.params);
      return catalog.reviewManualTimedTranscriptCandidate(
        await authenticate(request),
        projectId,
        videoId,
        candidateId,
        ManualTimedTranscriptCandidateReviewQuerySchema.parse(request.query),
      );
    },
  );

  app.post(
    "/api/projects/:projectId/videos/:videoId/timed-transcript-candidates/:candidateId/activate",
    async (request) => {
      const { projectId, videoId, candidateId } =
        ProjectVideoCandidateParamsSchema.parse(request.params);
      const body = ActivateManualTimedTranscriptCandidateRequestSchema.parse(
        request.body,
      );
      if (body.candidateId !== candidateId) {
        throw new CatalogConflictError(
          "Corrected transcript candidate identity does not match the route.",
        );
      }
      return catalog.activateManualTimedTranscriptCandidate(
        await authenticate(request),
        projectId,
        videoId,
        body,
      );
    },
  );

  app.post("/api/transcripts/finalize", async (request) =>
    catalog.finalizeTranscript(
      await authenticate(request),
      FinalizeTranscriptRequestSchema.parse(request.body),
    ),
  );

  const withArtifactUrls = (
    projectId: string,
    videoId: string,
    bundle: ActiveTranscriptBundle,
  ) => {
    if (!dependencies?.publicApiOrigin) return bundle;
    const origin = dependencies.publicApiOrigin.replace(/\/$/, "");
    return {
      ...bundle,
      downloads: bundle.downloads.map((artifact) =>
        artifact.downloadUrl.startsWith("memory-download:")
          ? {
              ...artifact,
              downloadUrl: `${origin}/api/projects/${encodeURIComponent(projectId)}/videos/${encodeURIComponent(videoId)}/transcripts/${encodeURIComponent(bundle.transcriptVersionId)}/artifacts/${encodeURIComponent(artifact.type)}`,
            }
          : artifact,
      ),
    };
  };

  app.get(
    "/api/projects/:projectId/videos/:videoId/transcripts/active",
    async (request, reply) => {
      if (browserAuth) reply.header("cache-control", "no-store");
      const { projectId, videoId } = ProjectVideoParamsSchema.parse(
        request.params,
      );
      return withArtifactUrls(
        projectId,
        videoId,
        await catalog.getActiveTranscript(
          await authenticate(request),
          projectId,
          videoId,
        ),
      );
    },
  );

  // A clip whose words were timed overnight has its own transcript version.
  app.get(
    "/api/projects/:projectId/clips/:clipId/transcript",
    async (request, reply) => {
      if (browserAuth) reply.header("cache-control", "no-store");
      const { projectId, clipId } = z
        .object({ projectId: z.uuid(), clipId: z.uuid() })
        .parse(request.params);
      const bundle = await catalog.getClipTranscript(
        await authenticate(request),
        projectId,
        clipId,
      );
      return withArtifactUrls(
        projectId,
        bundle.manifest.catalogVideoId,
        bundle,
      );
    },
  );

  app.get(
    "/api/projects/:projectId/videos/:videoId/transcripts/:transcriptVersionId/artifacts/:artifactType",
    async (request, reply) => {
      const { projectId, videoId, transcriptVersionId, artifactType } = z
        .object({
          projectId: z.uuid(),
          videoId: z.uuid(),
          transcriptVersionId: z.uuid(),
          artifactType: TranscriptArtifactSchema.shape.type,
        })
        .parse(request.params);
      const object = await catalog.getActiveTranscriptArtifact(
        await authenticate(request),
        projectId,
        videoId,
        transcriptVersionId,
        artifactType,
      );
      return reply
        .header("cache-control", "private, max-age=900")
        .type(object.contentType)
        .send(Buffer.from(object.bytes));
    },
  );

  app.get(
    "/api/projects/:projectId/transcripts/english/:youtubeVideoId",
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { projectId, youtubeVideoId } =
        PublishedTranscriptParamsSchema.parse(request.params);
      return PublishedEnglishTranscriptSchema.parse(
        await catalog.readPublishedEnglishTranscript(
          await authenticate(request),
          projectId,
          youtubeVideoId,
        ),
      );
    },
  );

  app.get(
    "/api/projects/:projectId/transcripts/original/:youtubeVideoId",
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { projectId, youtubeVideoId } =
        PublishedTranscriptParamsSchema.parse(request.params);
      return catalog.readKeptOriginalTranscript(
        await authenticate(request),
        projectId,
        youtubeVideoId,
      );
    },
  );

  app.get(
    "/api/projects/:projectId/transcripts/translation/:youtubeVideoId",
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { projectId, youtubeVideoId } =
        PublishedTranscriptParamsSchema.parse(request.params);
      return catalog.getVideoTranslationStatus(
        await authenticate(request),
        projectId,
        youtubeVideoId,
      );
    },
  );

  app.post(
    "/api/projects/:projectId/transcripts/translation/:youtubeVideoId",
    async (request) => {
      const { projectId, youtubeVideoId } =
        PublishedTranscriptParamsSchema.parse(request.params);
      return catalog.startVideoTranslation(
        await authenticate(request),
        projectId,
        youtubeVideoId,
      );
    },
  );

  app.post(
    "/api/projects/:projectId/transcripts/translation/:youtubeVideoId/cancel",
    async (request) => {
      const { projectId, youtubeVideoId } =
        PublishedTranscriptParamsSchema.parse(request.params);
      return catalog.cancelVideoTranslation(
        await authenticate(request),
        projectId,
        youtubeVideoId,
      );
    },
  );

  app.post(
    "/api/projects/:projectId/transcripts/translation/:youtubeVideoId/english-subtitles",
    { bodyLimit: 24_000_000 },
    async (request, reply) => {
      const { projectId, youtubeVideoId } =
        PublishedTranscriptParamsSchema.parse(request.params);
      await catalog.addEnglishSubtitles(
        await authenticate(request),
        projectId,
        youtubeVideoId,
        AddEnglishSubtitlesRequestSchema.parse(request.body),
      );
      return reply.status(204).send();
    },
  );

  app.get(
    "/api/projects/:projectId/transcripts/clip-evidence/:youtubeVideoId",
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { projectId, youtubeVideoId } =
        PublishedTranscriptParamsSchema.parse(request.params);
      const tracks = await catalog.readPublishedClipEvidenceTracks(
        await authenticate(request),
        projectId,
        youtubeVideoId,
      );
      // The catalog has already verified and parsed each track. Pack that
      // result for callers asking for the compact form (#777).
      return (request.query as { form?: unknown }).form === "compact"
        ? encodeVerifiedCompactClipEvidence(tracks)
        : PublishedClipEvidenceTracksSchema.parse(tracks);
    },
  );

  app.get(
    "/api/projects/:projectId/transcripts/clip-evidence-version/:youtubeVideoId",
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const { projectId, youtubeVideoId } =
        PublishedTranscriptParamsSchema.parse(request.params);
      return ClipEvidenceVersionSchema.parse(
        await catalog.getClipEvidenceVersion(
          await authenticate(request),
          projectId,
          youtubeVideoId,
        ),
      );
    },
  );

  return app;
}

class PilotWritesBlockedError extends Error {
  readonly statusCode = 503;
  readonly code = "pilot_backup_in_progress";
  constructor() {
    super("Pilot writes are paused for a backup");
  }
}

const paidTranslationPollMs = 250;

/** Paid for and kept, but not in the project yet. Anything else a worker could
 * do now would replace it or pay again (#1022). */
class PaidTranslationSavedError extends Error {
  readonly statusCode = 409;
  readonly code = "paid_translation_saved";
  constructor(options: ErrorOptions) {
    super("The paid translation is saved. Retry to use it.", options);
  }
}

class CloudTranslationUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = "cloud_translation_unavailable";
  constructor() {
    super("Cloud translation is currently unavailable.");
  }
}

const sourceOperations = [
  "search",
  "metadata",
  "embed-preview",
  "precise-navigation",
  "captions",
  "audio-acquisition",
  "full-media-acquisition",
  "availability",
] as const;

function buildSourceProviderCapabilities(
  searchProviders:
    Partial<Record<SourceProvider, SourceSearchProvider>> | undefined,
  youtubeMetadataConfigured: boolean,
) {
  const providers: SourceProvider[] = [
    "youtube",
    "tiktok",
    "instagram",
    "facebook",
  ];
  return {
    providers: providers.map((provider) => ({
      provider,
      operations: sourceOperations.map(
        (operation): SourceOperationCapability => {
          if (operation === "search") {
            const configured = Boolean(searchProviders?.[provider]);
            return {
              operation,
              state: configured
                ? "available"
                : provider === "youtube"
                  ? "unavailable"
                  : "unsupported",
              configured,
              ...(!configured
                ? {
                    explanation: providerSearchUnavailableExplanation(provider),
                  }
                : {}),
            };
          }
          if (provider !== "youtube") {
            return {
              operation,
              state: "unsupported",
              configured: false,
              explanation: `${providerDisplayName(provider)} is not product-qualified in this release.`,
            };
          }
          if (operation === "metadata" && !youtubeMetadataConfigured) {
            return {
              operation,
              state: "unavailable",
              configured: false,
              explanation: "YouTube metadata lookup is not configured.",
            };
          }
          return { operation, state: "available", configured: true };
        },
      ),
    })),
  };
}

function providerDisplayName(provider: SourceProvider) {
  if (provider === "youtube") return "YouTube";
  if (provider === "tiktok") return "TikTok";
  if (provider === "instagram") return "Instagram";
  return "Facebook";
}

function providerSearchUnavailableExplanation(provider: SourceProvider) {
  if (provider === "youtube") {
    return "YouTube search requires a configured official Data API key.";
  }
  if (provider === "facebook") {
    return "Facebook official search is limited to authorized Pages and assets and is not enabled.";
  }
  return `${providerDisplayName(provider)} search requires qualifying official API access and is not enabled.`;
}

/**
 * Mark reviewed videos this project already holds, whatever their
 * transcription state, using the same lookup that labels search results.
 * The disposition is left alone: a batch may still retry or regenerate them.
 * An existing-transcript row is project-scoped, so it already says so.
 */
async function markAlreadyInProject(
  catalog: SharedProjectCatalog,
  actor: AuthenticatedActor,
  projectId: string,
  items: BatchPreflightItem[],
) {
  const unmarked = items.filter(
    (item) =>
      item.youtubeVideoId &&
      (item.status === "ready" || item.status === "metadata-failed"),
  );
  // The lookup takes at most one page of search results at a time.
  for (let start = 0; start < unmarked.length; start += 25) {
    const page = unmarked.slice(start, start + 25);
    const present = await catalog.findProjectYouTubeMediaIds(
      actor,
      projectId,
      page.map((item) => item.youtubeVideoId!),
    );
    for (const item of page)
      if (present.has(item.youtubeVideoId!))
        item.error = {
          code: "already_in_project",
          message: item.error
            ? `Already in this project. ${item.error.message}`
            : "Already in this project.",
        };
  }
}

export async function preflightTranscriptionBatch(
  catalog: SharedProjectCatalog,
  metadataProvider: VideoMetadataProvider,
  actor: AuthenticatedActor,
  projectId: string,
  inputs: readonly string[],
  options: BatchOptions,
  verifyActiveTranscriptArtifacts = false,
  refuseOverBudget = false,
  review: {
    reviewed?: ReadonlyMap<string, VideoMetadata> | undefined;
    collected?: Map<string, VideoMetadata>;
    sourcePolicyInherited?: boolean;
  } = {},
): Promise<BatchPreflightResponse> {
  // The project default controls acquisition when there is no transcript.
  const reuseActiveTranscript =
    options.sourcePolicy !== "force-generate" || review.sourcePolicyInherited;
  const normalized = inputs.map((input, inputIndex) => {
    try {
      return {
        input: input.trim(),
        inputIndex,
        normalized: normalizeYouTubeUrl(input),
      };
    } catch {
      return { input: input.trim(), inputIndex };
    }
  });
  const firstIndexByVideo = new Map<string, number>();
  const uniqueVideoIds: string[] = [];
  for (const entry of normalized) {
    if (!entry.normalized) continue;
    if (!firstIndexByVideo.has(entry.normalized.videoId)) {
      firstIndexByVideo.set(entry.normalized.videoId, entry.inputIndex);
      uniqueVideoIds.push(entry.normalized.videoId);
    }
  }
  const projectStates = await catalog.findProjectVideoTranscriptStates(
    actor,
    projectId,
    uniqueVideoIds,
  );
  const items: BatchPreflightItem[] = new Array(normalized.length);
  const lookups: (() => Promise<void>)[] = [];
  const scheduler = batchMetadataScheduler(metadataProvider);
  for (const entry of normalized) {
    if (!entry.normalized) {
      items[entry.inputIndex] = {
        inputIndex: entry.inputIndex,
        input: entry.input,
        status: "unsupported",
        processingNeed: "none",
        error: {
          code: "unsupported_video_url",
          message: "Enter a supported YouTube URL or video ID.",
        },
      };
      continue;
    }
    const firstIndex = firstIndexByVideo.get(entry.normalized.videoId)!;
    if (firstIndex !== entry.inputIndex) {
      items[entry.inputIndex] = {
        inputIndex: entry.inputIndex,
        input: entry.input,
        status: "duplicate",
        processingNeed: "none",
        youtubeVideoId: entry.normalized.videoId,
        canonicalUrl: entry.normalized.canonicalUrl,
        sourceIdentity: youtubeSourceIdentity(entry.normalized.videoId),
        duplicateOfInputIndex: firstIndex,
      };
      continue;
    }
    const projectState = projectStates.get(entry.normalized.videoId);
    let activeTranscriptAvailable = Boolean(
      projectState?.activeTranscriptVersionId,
    );
    if (
      verifyActiveTranscriptArtifacts &&
      projectState?.activeTranscriptVersionId &&
      reuseActiveTranscript
    ) {
      activeTranscriptAvailable = false;
      try {
        await catalog.getActiveTranscript(
          actor,
          projectId,
          projectState.catalogVideoId,
        );
        activeTranscriptAvailable = true;
      } catch (error) {
        if (
          !(error instanceof CatalogNotFoundError) &&
          !(error instanceof TranscriptIntegrityError)
        ) {
          throw error;
        }
      }
    }
    if (
      projectState?.activeTranscriptVersionId &&
      activeTranscriptAvailable &&
      reuseActiveTranscript
    ) {
      items[entry.inputIndex] = {
        inputIndex: entry.inputIndex,
        input: entry.input,
        status: "existing-transcript",
        processingNeed: "reuse-shared",
        youtubeVideoId: entry.normalized.videoId,
        canonicalUrl: projectState.canonicalUrl,
        sourceIdentity: youtubeSourceIdentity(entry.normalized.videoId),
        title: projectState.title,
        ...(projectState.channel ? { channel: projectState.channel } : {}),
        ...(projectState.durationMs === undefined
          ? {}
          : { durationMs: projectState.durationMs }),
        ...(projectState.sourceLanguage
          ? { sourceLanguage: projectState.sourceLanguage }
          : {}),
        catalogVideoId: projectState.catalogVideoId,
        activeTranscriptVersionId: projectState.activeTranscriptVersionId,
      };
      continue;
    }
    const identity = entry.normalized;
    lookups.push(async () => {
      try {
        const cached = review.reviewed?.get(identity.videoId);
        const metadata = cached ?? (await scheduler.resolve(identity.videoId));
        if (!cached && metadata.videoId === identity.videoId) {
          review.collected?.set(identity.videoId, metadata);
        }
        items[entry.inputIndex] = {
          inputIndex: entry.inputIndex,
          input: entry.input,
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: identity.videoId,
          canonicalUrl: identity.canonicalUrl,
          sourceIdentity: youtubeSourceIdentity(identity.videoId),
          title: metadata.title,
          ...(metadata.channel ? { channel: metadata.channel } : {}),
          ...(metadata.durationMs === undefined
            ? {}
            : { durationMs: metadata.durationMs }),
          ...(metadata.sourceLanguage
            ? { sourceLanguage: metadata.sourceLanguage }
            : {}),
          ...(projectState
            ? { catalogVideoId: projectState.catalogVideoId }
            : {}),
        };
      } catch (error) {
        const failure = error instanceof Error ? error : undefined;
        const lookupError =
          error instanceof VideoMetadataLookupError ? error : undefined;
        const cause = failure?.cause;
        const rootCause =
          cause instanceof Error ? (cause.cause ?? cause) : cause;
        console.warn(
          JSON.stringify({
            event: "youtube_metadata_lookup_failed",
            reason: lookupError?.reason ?? "unexpected",
            upstreamStatus: lookupError?.upstreamStatus,
            error: failure ? serverErrorDiagnostic(failure) : undefined,
            cause:
              rootCause instanceof Error
                ? serverErrorDiagnostic(rootCause)
                : undefined,
          }),
        );
        items[entry.inputIndex] = {
          inputIndex: entry.inputIndex,
          input: entry.input,
          status: "metadata-failed",
          processingNeed: "none",
          youtubeVideoId: identity.videoId,
          canonicalUrl: identity.canonicalUrl,
          error: {
            code: "metadata_lookup_failed",
            message: "Video metadata could not be resolved.",
          },
        };
      }
    });
  }
  await Promise.all(lookups.map((lookup) => lookup()));
  const budget = await catalog.estimateProjectPaidBatch(
    actor,
    projectId,
    items,
    options,
    refuseOverBudget,
  );
  return BatchPreflightResponseSchema.parse({
    projectId,
    options,
    items,
    ...budget,
    summary: {
      total: items.length,
      ready: items.filter((item) => item.status === "ready").length,
      existingTranscripts: items.filter(
        (item) => item.status === "existing-transcript",
      ).length,
      duplicates: items.filter((item) => item.status === "duplicate").length,
      unsupported: items.filter((item) => item.status === "unsupported").length,
      metadataFailed: items.filter((item) => item.status === "metadata-failed")
        .length,
    },
  });
}
