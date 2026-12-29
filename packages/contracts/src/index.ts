import { z } from "zod";
import { AuthoringLibraryClipSchema } from "./authoring-library-clip.js";
import {
  AudioMimeSchema,
  ClipExportStatusSchema,
  ClipTagNameSchema,
  MaxAudioBytes,
  MaxAudioDurationMs,
} from "./library.js";
import { LocalFileIdentitySchema } from "./local-file-identity.js";
import { MaxPdfBytes, MaxPdfUploadBytes } from "./pdf.js";

export * from "./authoring-library-clip.js";
export * from "./library.js";
export * from "./library-import.js";
export * from "./pdf.js";
export * from "./page-capture.js";
export * from "./saved-page.js";
export * from "./saved-page-quote.js";
export type { PdfPageRepresentationV1 } from "./pdf-page-representation.js";
export * from "./local-file-identity.js";
export * from "./planned-downtime.js";
export * from "./pilot-queue.js";

const IdSchema = z.string().uuid();
const UtcTimestampSchema = z.string().datetime({ offset: true });

export function normalizeLanguageTag(value: string): string {
  const candidate = value.trim().replaceAll("_", "-");
  if (!candidate || candidate.length > 35) {
    throw new Error("Language must be a valid BCP-47 tag.");
  }
  try {
    return new Intl.Locale(candidate).toString();
  } catch {
    throw new Error("Language must be a valid BCP-47 tag.");
  }
}

export function primaryLanguage(value: string): string {
  const normalized = normalizeLanguageTag(value);
  return (
    new Intl.Locale(normalized).language ?? normalized.split("-", 1)[0]!
  ).toLowerCase();
}

export function languagesEquivalent(left: string, right: string): boolean {
  return primaryLanguage(left) === primaryLanguage(right);
}

/** A project phrase matches text in its own language, or any text for "mul". */
export function keywordPhraseAppliesTo(
  phraseLanguage: string,
  textLanguage: string | undefined,
): boolean {
  const language = normalizeLanguageTag(phraseLanguage);
  return (
    language === "mul" ||
    (textLanguage !== undefined &&
      language === normalizeLanguageTag(textLanguage))
  );
}

export function formatLanguageLabel(
  value: string,
  displayLocale = "en",
): string {
  const normalized = normalizeLanguageTag(value);
  const locale = new Intl.Locale(normalized);
  try {
    const languageNames = new Intl.DisplayNames([displayLocale], {
      type: "language",
      fallback: "code",
    });
    const regionNames = new Intl.DisplayNames([displayLocale], {
      type: "region",
      fallback: "code",
    });
    const scriptNames = new Intl.DisplayNames([displayLocale], {
      type: "script",
      fallback: "code",
    });
    const parts = [languageNames.of(locale.language) ?? locale.language];
    if (locale.script)
      parts.push(scriptNames.of(locale.script) ?? locale.script);
    if (locale.region)
      parts.push(regionNames.of(locale.region) ?? locale.region);
    const readable = parts
      .map((part, index) => (index === 0 ? part : `(${part})`))
      .join(" ");
    return `${readable} (${normalized})`;
  } catch {
    return `Language (${normalized})`;
  }
}

export const LanguageTagSchema = z
  .string()
  .trim()
  .min(1)
  .max(35)
  .transform((value, context) => {
    try {
      return normalizeLanguageTag(value);
    } catch (error) {
      context.addIssue({
        code: "custom",
        message:
          error instanceof Error
            ? error.message
            : "Language must be a valid BCP-47 tag.",
      });
      return z.NEVER;
    }
  });

export const ProjectRoleSchema = z.enum([
  "owner",
  "administrator",
  "editor",
  "researcher",
  "viewer",
]);

export const AssignableProjectRoleSchema = ProjectRoleSchema.exclude(["owner"]);

export const ProjectKindSchema = z.enum(["personal", "shared"]);
export const ProjectVisibilitySchema = z.enum([
  "private",
  "invitation_only",
  "open_to_join",
]);

export const UserHandleValidationMessage =
  "Handle must be 2–32 characters using letters, numbers, underscores, or periods (no consecutive periods).";

export function normalizeUserHandle(value: string): string {
  const normalized = value
    .trim()
    .replace(/^@/u, "")
    .normalize("NFKC")
    .toLocaleLowerCase("en-US");
  if (!/^[a-z0-9_.]{2,32}$/u.test(normalized) || normalized.includes("..")) {
    throw new Error(UserHandleValidationMessage);
  }
  return normalized;
}

export const UserHandleSchema = z
  .string()
  .trim()
  .min(2)
  .max(33)
  .transform((value, context) => {
    try {
      return normalizeUserHandle(value);
    } catch (error) {
      context.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "Handle is invalid.",
      });
      return z.NEVER;
    }
  });

export const DiscordUsernameSchema = z
  .string()
  .min(1)
  .max(160)
  .refine(
    (name) => name.trim() === name && !/[\u0000-\u001f\u007f]/u.test(name),
  );

/** Only the admitted account's own available methods, never provider IDs. */
export const OwnSignInMethodsSchema = z
  .object({
    emailPassword: z.boolean(),
    discordUsername: DiscordUsernameSchema.nullable(),
    verifiedEmail: z.lazy(() => MemberEmailSchema).optional(),
  })
  .strict()
  .refine(
    (methods) => methods.emailPassword || methods.discordUsername !== null,
  )
  .refine(
    (methods) => methods.emailPassword || methods.verifiedEmail === undefined,
  );
export type OwnSignInMethods = z.infer<typeof OwnSignInMethodsSchema>;

/** Server-verified provider observation; never an HTTP-supplied identity. */
export const DiscordIdentityObservationSchema = z
  .object({
    subject: z
      .string()
      .regex(/^discord:[1-9][0-9]{0,19}$/u)
      .refine((subject) => {
        const id = subject.slice("discord:".length);
        return id.length < 20 || id <= "18446744073709551615";
      }),
    username: DiscordUsernameSchema,
    observedAt: z.iso.datetime(),
  })
  .strict();
export type DiscordIdentityObservation = z.infer<
  typeof DiscordIdentityObservationSchema
>;

export const AuthenticatedActorSchema = z.object({
  userId: IdSchema,
  externalSubject: z.string().min(1).max(512),
  /**
   * Platform-wide authority is intentionally distinct from project membership.
   * Authentication adapters derive this later; older authenticated sessions
   * remain valid while that derivation is rolled out.
   */
  platformCapabilities: z
    .array(z.enum(["manage_language_services"]))
    .max(32)
    .optional(),
});

export const PlatformCapabilityGuardSchema = z
  .object({
    required: z
      .array(z.enum(["manage_language_services"]))
      .min(1)
      .max(32),
  })
  .strict();

export function hasPlatformCapability(
  actor: z.infer<typeof AuthenticatedActorSchema>,
  capability: z.infer<typeof PlatformCapabilityGuardSchema>["required"][number],
): boolean {
  return actor.platformCapabilities?.includes(capability) ?? false;
}

export const DesktopAuthStatusSchema = z
  .object({
    state: z.enum([
      "signed_out",
      "signing_in",
      "signed_in",
      "refreshing",
      "unavailable",
    ]),
    expiresAt: UtcTimestampSchema.optional(),
    issue: z
      .enum([
        "protected_storage_unavailable",
        "configuration_required",
        "authentication_failed",
        "session_expired",
      ])
      .optional(),
  })
  .strict();

export const DesktopServiceStatusSchema = z
  .object({
    service: z.enum(["local_agent", "transcription_worker"]),
    state: z.enum([
      "stopped",
      "starting",
      "healthy",
      "backing_off",
      "draining",
      "failed",
    ]),
    restartCount: z.number().int().min(0).max(5),
    issue: z
      .enum([
        "spawn_failed",
        "health_timeout",
        "unexpected_exit",
        "drain_timeout",
      ])
      .optional(),
  })
  .strict();

export const DesktopStatusSchema = z
  .object({
    auth: DesktopAuthStatusSchema,
    services: z.array(DesktopServiceStatusSchema).max(2),
  })
  .strict();

const MaxDesktopResearchImageBytes = 24 * 1024 * 1024;
const DesktopResearchImageBytes = z
  .instanceof(Uint8Array)
  .refine(
    (bytes) =>
      bytes.byteLength > 0 && bytes.byteLength <= MaxDesktopResearchImageBytes,
  );

const desktopProjectPath = /^\/api\/projects\/[a-f0-9-]{36}\//iu;
const desktopImageUploadPath =
  /^(?:stills\/from-(?:file|page-picture)|library-reference-pictures\/(?:source|quote)\/[a-f0-9-]{36})$/iu;
const desktopPdfUploadPath = /^pdfs\/from-file$/iu;
const desktopImageReadPath =
  /^(?:stills\/[a-f0-9-]{36}\/assets\/(?:thumbnail|display)|library-reference-pictures\/(?:source|quote)\/[a-f0-9-]{36}\/(?:display|thumbnail)|extension-captures\/[a-f0-9-]{36}\/assets\/(?:top|passage)|local-files\/[a-f0-9-]{36}\/thumbnail|pages\/[a-f0-9-]{36}\/(?:revisions\/[1-9]\d*|refresh\/reviews\/[a-f0-9-]{36})\/raster|pdfs\/[a-f0-9-]{36}\/(?:pages\/[1-9]\d*\/picture|thumbnail)|saved-pages\/[a-f0-9-]{36}\/strips\/\d{1,2}|sources\/[a-f0-9-]{36}\/article-images\/[1-9]\d*\/[0-7])$/iu;

export function isDesktopResearchImageRead(path: string) {
  const pathname = path.split("?", 1)[0] ?? "";
  return (
    desktopProjectPath.test(pathname) &&
    desktopImageReadPath.test(pathname.replace(desktopProjectPath, ""))
  );
}

export function isDesktopPdfDocumentRead(path: string) {
  return /^\/api\/projects\/[a-f0-9-]{36}\/pdfs\/[a-f0-9-]{36}\/document$/iu.test(
    path,
  );
}

export function isDesktopAudioPlaybackPath(path: string) {
  return /^\/api\/projects\/[a-f0-9-]{36}\/audio\/[a-f0-9-]{36}\/playback$/iu.test(
    path,
  );
}

export function isLocalAudioTranscriptionPath(path: string) {
  return /^\/api\/projects\/[a-f0-9-]{36}\/audio\/[a-f0-9-]{36}\/transcript(?:\?retry=true)?$/iu.test(
    path,
  );
}

const DesktopAudioBytes = z
  .instanceof(Uint8Array)
  .refine((bytes) => bytes.byteLength > 0 && bytes.byteLength <= MaxAudioBytes);

export const DesktopApiRequestSchema = z
  .object({
    target: z.enum(["cloud", "local"]),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
    path: z
      .string()
      .min(4)
      .max(2_048)
      .regex(/^\/api\/[A-Za-z0-9?&=._~!$'()*+,;:@%\/-]*$/),
    body: z.string().max(2_000_000).optional(),
    contentType: z
      .union([
        z.literal("application/json"),
        z.literal("application/octet-stream"),
        z.string().regex(/^multipart\/form-data; boundary=[a-z0-9-]{1,70}$/iu),
      ])
      .optional(),
    bytes: DesktopAudioBytes.optional(),
  })
  .strict()
  .superRefine((request, context) => {
    const localAudio =
      request.target === "local" &&
      request.method === "POST" &&
      isLocalAudioTranscriptionPath(request.path) &&
      request.contentType === "application/octet-stream" &&
      request.body === undefined &&
      request.bytes !== undefined;
    if (request.contentType === "application/octet-stream" && !localAudio) {
      context.addIssue({
        code: "custom",
        path: ["bytes"],
        message: "Audio input must stay on the workstation.",
      });
    }
    if (
      !localAudio &&
      (request.bytes !== undefined ||
        request.contentType?.startsWith("multipart/"))
    ) {
      const upload = request.path.replace(desktopProjectPath, "");
      const sizeAllowed = desktopPdfUploadPath.test(upload)
        ? request.bytes !== undefined &&
          request.bytes.byteLength > 0 &&
          request.bytes.byteLength <= MaxPdfUploadBytes
        : desktopImageUploadPath.test(upload) &&
          DesktopResearchImageBytes.safeParse(request.bytes).success;
      if (
        !sizeAllowed ||
        request.body !== undefined ||
        !request.contentType?.startsWith("multipart/") ||
        request.target !== "cloud" ||
        request.method !== "POST" ||
        !desktopProjectPath.test(request.path)
      )
        context.addIssue({
          code: "custom",
          path: ["bytes"],
          message:
            "Desktop multipart uploads are limited to Research pictures and PDFs.",
        });
    }
    let canonical: URL;
    try {
      canonical = new URL(request.path, "https://desktop.invalid");
    } catch {
      context.addIssue({
        code: "custom",
        path: ["path"],
        message: "Desktop API path must be canonical.",
      });
      return;
    }
    if (
      canonical.origin !== "https://desktop.invalid" ||
      !canonical.pathname.startsWith("/api/") ||
      `${canonical.pathname}${canonical.search}` !== request.path ||
      request.path.includes("\\") ||
      /%(?:2e|2f|5c)/iu.test(request.path.split("?", 1)[0] ?? "")
    ) {
      context.addIssue({
        code: "custom",
        path: ["path"],
        message: "Desktop API path must remain inside /api/.",
      });
    }
  });

export const DesktopApiResponseSchema = z
  .object({
    status: z.number().int().min(100).max(599),
    body: z.string().max(4_000_000),
    bytes: DesktopAudioBytes.optional(),
    contentType: z.string().max(160).optional(),
  })
  .strict()
  .superRefine(({ bytes, contentType }, context) => {
    if (
      bytes &&
      (contentType === "application/pdf"
        ? bytes.byteLength > MaxPdfBytes
        : !AudioMimeSchema.safeParse(contentType).success &&
          !DesktopResearchImageBytes.safeParse(bytes).success)
    ) {
      context.addIssue({
        code: "custom",
        path: ["bytes"],
        message: "This Research asset exceeds the desktop response size limit.",
      });
    }
  });

export const DesktopTimedTranscriptUploadRequestSchema = z
  .object({
    importId: IdSchema,
    role: z.enum(["original", "english"]),
    contentType: z.enum(["application/x-subrip", "text/vtt"]),
    bytes: z
      .instanceof(Uint8Array)
      .refine(
        (value) => value.byteLength > 0 && value.byteLength <= 20 * 1024 * 1024,
        { message: "Timed transcript upload bytes are out of bounds." },
      ),
  })
  .strict();

export const DesktopTimedTranscriptUploadResponseSchema = z
  .object({
    objectVersionId: z.string().min(1).max(1_024),
  })
  .strict();

/** Public M7 setup state is deliberately path-, token-, and command-free. */
export const SetupSelectionTargetSchema = z.enum([
  "output_root",
  "cache_root",
  "ffmpeg",
  "ffprobe",
  "yt_dlp",
  "whisper_cli",
  "whisper_model",
]);
export const ComponentKindSchema = z.enum([
  "desktop",
  "authentication",
  "cloud_api",
  "local_database",
  "network",
  "output_root",
  "cache_root",
  "output_storage",
  "cache_storage",
  "caption_provider",
  "media_provider",
  "export_source_provider",
  "speech_to_text_provider",
  "translation_provider",
  "transcription_worker",
  "export_worker",
  "ffmpeg",
  "ffprobe",
  "yt_dlp",
  "whisper_cli",
  "whisper_model",
]);
const ComputerByteCountSchema = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER);
export const ThisComputerFolderStatusSchema = z
  .strictObject({
    target: z.enum(["cache_root", "output_root"]),
    displayName: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .regex(/^[^/\\]+$/)
      .optional(),
    state: z.enum(["ready", "low", "unavailable", "not_set"]),
    freeBytes: ComputerByteCountSchema.nullable(),
  })
  .refine(
    (folder) =>
      (folder.state === "ready" || folder.state === "low") ===
      (folder.freeBytes !== null),
  );
export const ThisComputerStatusSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    folders: z.array(ThisComputerFolderStatusSchema).length(2),
    workingFiles: z.strictObject({
      bytes: ComputerByteCountSchema,
      bytesIsLowerBound: z.boolean(),
      willBeRemade: z.tuple([z.literal("offline_transcript_copies")]),
    }),
    skippedSteps: z.array(ComponentKindSchema).max(21),
    hasSkippedSteps: z.boolean(),
  })
  .superRefine((status, ctx) => {
    if (new Set(status.folders.map((folder) => folder.target)).size !== 2)
      ctx.addIssue({
        code: "custom",
        path: ["folders"],
        message: "Each folder target must appear once.",
      });
    if (
      new Set(status.skippedSteps).size !== status.skippedSteps.length ||
      status.hasSkippedSteps !== status.skippedSteps.length > 0
    )
      ctx.addIssue({
        code: "custom",
        path: ["skippedSteps"],
        message: "Inconsistent skipped steps.",
      });
  });
export const ClearWorkingFilesRequestSchema = z.strictObject({
  confirm: z.literal(true),
});
export const ClearWorkingFilesResponseSchema = z.strictObject({
  clearedAt: UtcTimestampSchema,
  status: ThisComputerStatusSchema,
});
export type ThisComputerFolderStatus = z.infer<
  typeof ThisComputerFolderStatusSchema
>;
export type ThisComputerStatus = z.infer<typeof ThisComputerStatusSchema>;
export type ClearWorkingFilesRequest = z.infer<
  typeof ClearWorkingFilesRequestSchema
>;
export type ClearWorkingFilesResponse = z.infer<
  typeof ClearWorkingFilesResponseSchema
>;
export const ComponentHealthStateSchema = z.enum([
  "ready",
  "blocked",
  "degraded",
  "needs_action",
]);
export const ComponentHealthReasonSchema = z.enum([
  "ready",
  "configuration_required",
  "authentication_required",
  "cloud_unavailable",
  "network_unavailable",
  "permission_required",
  "rights_acknowledgement_required",
  "privacy_acknowledgement_required",
  "translation_consent_required",
  "root_unavailable",
  "root_changed",
  "storage_unavailable",
  "storage_insufficient",
  "storage_recommended",
  "provider_disabled",
  "worker_disabled",
  "worker_unavailable",
  "tool_missing",
  "tool_invalid",
  "tool_changed",
  "tool_incompatible",
  "model_missing",
  "model_invalid",
  "model_changed",
  "model_pin_required",
]);
export const ComponentHealthRemediationSchema = z.enum([
  "none",
  "sign_in",
  "retry",
  "acknowledge_rights",
  "acknowledge_privacy",
  "grant_translation_consent",
  "select_output_root",
  "select_cache_root",
  "free_storage",
  "choose_caption_provider",
  "choose_media_provider",
  "choose_export_source_provider",
  "choose_speech_to_text_provider",
  "choose_translation_provider",
  "enable_worker",
  "select_ffmpeg",
  "select_ffprobe",
  "select_yt_dlp",
  "select_whisper_cli",
  "select_whisper_model",
  "configure_model_pin",
]);
export const ComponentHealthSchema = z
  .object({
    component: ComponentKindSchema,
    state: ComponentHealthStateSchema,
    reason: ComponentHealthReasonSchema,
    remediation: ComponentHealthRemediationSchema,
    referenceId: IdSchema.optional(),
    version: z.string().trim().min(1).max(160).optional(),
    checkedAt: UtcTimestampSchema,
  })
  .strict();

export const ReadinessOperationKindSchema = z.enum([
  "project_browsing",
  "verified_cached_review",
  "project_logging",
  "transcript_processing",
  "export_processing",
]);
export const ReadinessOperationStateSchema = z.enum([
  "ready",
  "blocked",
  "degraded",
]);
export const ReadinessOperationSchema = z
  .object({
    operation: ReadinessOperationKindSchema,
    state: ReadinessOperationStateSchema,
    blockingComponents: z.array(ComponentKindSchema).max(21),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.state === "ready" && value.blockingComponents.length !== 0) {
      context.addIssue({
        code: "custom",
        path: ["blockingComponents"],
        message: "Ready operations cannot report blocking components.",
      });
    }
  });
export const ReadinessRequirementsSchema = z
  .object({
    project_browsing: z.array(ComponentKindSchema).max(21),
    verified_cached_review: z.array(ComponentKindSchema).max(21),
    project_logging: z.array(ComponentKindSchema).max(21),
    transcript_processing: z.array(ComponentKindSchema).max(21),
    export_processing: z.array(ComponentKindSchema).max(21),
  })
  .strict();
export const ReadinessReportSchema = z
  .object({
    schemaVersion: z.literal(1),
    generatedAt: UtcTimestampSchema,
    components: z.array(ComponentHealthSchema).min(1).max(21),
    operations: z.array(ReadinessOperationSchema).length(5),
  })
  .strict()
  .superRefine((report, context) => {
    const components = new Set<string>();
    for (const [index, health] of report.components.entries()) {
      if (components.has(health.component))
        context.addIssue({
          code: "custom",
          path: ["components", index, "component"],
          message: "Each component may appear only once.",
        });
      components.add(health.component);
    }
    const operations = new Set<string>();
    for (const [index, operation] of report.operations.entries()) {
      if (operations.has(operation.operation))
        context.addIssue({
          code: "custom",
          path: ["operations", index, "operation"],
          message: "Each operation may appear only once.",
        });
      operations.add(operation.operation);
    }
    for (const operation of ReadinessOperationKindSchema.options) {
      if (!operations.has(operation))
        context.addIssue({
          code: "custom",
          path: ["operations"],
          message: "Every readiness operation must be reported.",
        });
    }
  });

export function deriveReadinessReport(input: {
  checkedAt: string;
  components: readonly ComponentHealth[];
  requirements: ReadinessRequirements;
}): ReadinessReport {
  const checkedAt = UtcTimestampSchema.parse(input.checkedAt);
  const components = z
    .array(ComponentHealthSchema)
    .min(1)
    .max(21)
    .parse(input.components);
  const requirements = ReadinessRequirementsSchema.parse(input.requirements);
  const healthByComponent = new Map(
    components.map((health) => [health.component, health]),
  );
  const operations = ReadinessOperationKindSchema.options.map((operation) => {
    const blockingComponents = requirements[operation].filter(
      (component) => healthByComponent.get(component)?.state !== "ready",
    );
    const state =
      blockingComponents.length === 0
        ? "ready"
        : blockingComponents.some((component) => {
              const health = healthByComponent.get(component);
              return (
                !health ||
                health.state === "blocked" ||
                health.state === "needs_action"
              );
            })
          ? "blocked"
          : "degraded";
    return { operation, state, blockingComponents };
  });
  return ReadinessReportSchema.parse({
    schemaVersion: 1,
    generatedAt: checkedAt,
    components,
    operations,
  });
}

export const CaptionProviderSetupSchema = z.enum(["disabled", "yt_dlp"]);
export const MediaProviderSetupSchema = z.enum(["disabled", "yt_dlp_audio"]);
export const ExportSourceProviderSetupSchema = z.enum(["disabled", "yt_dlp"]);
export const SpeechToTextProviderSetupSchema = z.enum([
  "disabled",
  "whisper_cpp",
]);
export const TranslationProviderSetupSchema = z.enum([
  "disabled",
  "aws_translate",
]);
export const DesktopSetupSchema = z
  .object({
    schemaVersion: z.literal(1),
    rightsAcknowledged: z.boolean(),
    privacyAcknowledged: z.boolean(),
    workerEnabled: z.boolean(),
    translationConsent: z.boolean(),
    captionProvider: CaptionProviderSetupSchema,
    mediaProvider: MediaProviderSetupSchema,
    exportSourceProvider: ExportSourceProviderSetupSchema,
    speechToTextProvider: SpeechToTextProviderSetupSchema,
    translationProvider: TranslationProviderSetupSchema,
    updatedAt: UtcTimestampSchema,
  })
  .strict();
export const SetupActionSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("set_rights_acknowledgement"),
      acknowledged: z.boolean(),
    })
    .strict(),
  z
    .object({
      action: z.literal("set_privacy_acknowledgement"),
      acknowledged: z.boolean(),
    })
    .strict(),
  z
    .object({ action: z.literal("set_worker_enabled"), enabled: z.boolean() })
    .strict(),
  z
    .object({
      action: z.literal("set_translation_consent"),
      consented: z.boolean(),
    })
    .strict(),
  z
    .object({
      action: z.literal("set_caption_provider"),
      provider: CaptionProviderSetupSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("set_media_provider"),
      provider: MediaProviderSetupSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("set_export_source_provider"),
      provider: ExportSourceProviderSetupSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("set_speech_to_text_provider"),
      provider: SpeechToTextProviderSetupSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("set_translation_provider"),
      provider: TranslationProviderSetupSchema,
    })
    .strict(),
]);
export const LocalComponentReferenceSchema = z
  .object({
    id: IdSchema,
    target: SetupSelectionTargetSchema,
    displayName: z.string().trim().min(1).max(160),
    version: z.string().trim().min(1).max(160).optional(),
    validatedAt: UtcTimestampSchema,
  })
  .strict();
export const SetupSnapshotSchema = z
  .object({
    setup: DesktopSetupSchema.optional(),
    activeComponents: z.array(LocalComponentReferenceSchema).max(7),
  })
  .strict()
  .superRefine((snapshot, context) => {
    const targets = new Set<string>();
    for (const [index, reference] of snapshot.activeComponents.entries()) {
      if (targets.has(reference.target))
        context.addIssue({
          code: "custom",
          path: ["activeComponents", index, "target"],
          message: "Only one active reference may exist for each target.",
        });
      targets.add(reference.target);
    }
  });

const RecommendedSetupRootSchema = z
  .object({
    target: z.enum(["output_root", "cache_root"]),
    displayName: z.string().trim().min(1).max(160),
    state: z.enum([
      "active",
      "will_create",
      "will_use_existing",
      "unavailable",
    ]),
  })
  .strict();
const RecommendedSetupToolSchema = z
  .object({
    target: z.enum(["ffmpeg", "ffprobe", "yt_dlp", "whisper_cli"]),
    displayName: z.string().trim().min(1).max(160),
    state: z.enum(["active", "detected", "missing"]),
    version: z.string().trim().min(1).max(160).optional(),
  })
  .strict();
export const RecommendedSetupPlanSchema = z
  .object({
    state: z.enum(["ready_to_setup", "needs_action", "completed"]),
    roots: z.array(RecommendedSetupRootSchema).length(2),
    tools: z.array(RecommendedSetupToolSchema).length(4),
    model: z
      .object({
        displayName: z.string().trim().min(1).max(160),
        byteSize: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        state: z.enum(["active", "download_required"]),
      })
      .strict(),
    enables: z.array(z.enum(["create_transcripts", "export_clips"])).max(2),
  })
  .strict()
  .superRefine((plan, context) => {
    if (new Set(plan.roots.map((root) => root.target)).size !== 2) {
      context.addIssue({
        code: "custom",
        path: ["roots"],
        message: "Every recommended root must be reported once.",
      });
    }
    if (new Set(plan.tools.map((tool) => tool.target)).size !== 4) {
      context.addIssue({
        code: "custom",
        path: ["tools"],
        message: "Every recommended tool must be reported once.",
      });
    }
  });
export const ModelDownloadProgressSchema = z
  .object({
    target: z.literal("whisper_model"),
    state: z.enum([
      "preparing",
      "downloading",
      "verifying",
      "promoting",
      "completed",
      "canceled",
      "failed",
    ]),
    bytesDownloaded: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    expectedBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .superRefine((progress, context) => {
    if (progress.bytesDownloaded > progress.expectedBytes)
      context.addIssue({
        code: "custom",
        path: ["bytesDownloaded"],
        message: "Downloaded model bytes cannot exceed the expected size.",
      });
  });

export const UserSchema = z.object({
  id: IdSchema,
  externalSubject: z.string().min(1).max(512),
  handle: UserHandleSchema,
  displayName: z.string().trim().min(1).max(160),
  preferredLanguage: LanguageTagSchema,
  createdAt: UtcTimestampSchema,
  updatedAt: UtcTimestampSchema,
});

export const SessionProfileSchema = UserSchema.extend({
  canStartProjects: z.boolean().optional(),
  platformAdministrator: z.boolean(),
});

export const UpdateSessionProfileRequestSchema = z
  .strictObject({
    displayName: z.string().trim().min(1).max(160).optional(),
    handle: UserHandleSchema.optional(),
    preferredLanguage: LanguageTagSchema.optional(),
  })
  .refine(
    (input) =>
      input.displayName !== undefined ||
      input.handle !== undefined ||
      input.preferredLanguage !== undefined,
    "At least one profile field is required.",
  );

export const RegisterUserRequestSchema = z.strictObject({
  displayName: z.string().trim().min(1).max(160),
  handle: UserHandleSchema.optional(),
});

/** One rule for a project's name, whether it is being created or renamed. */
export const ProjectNameSchema = z
  .string()
  .trim()
  .min(1)
  // Keep the UTF-16 limit used by the form and its maxlength attribute.
  .refine(
    (name) => name.length <= 160,
    "Enter a name of 160 characters or fewer.",
  );
const ProjectDescriptionSchema = z
  .string()
  .trim()
  .refine(
    (description) => description.length <= 2_000,
    "Enter a description of 2,000 characters or fewer.",
  );

export const CreateProjectRequestSchema = z
  .object({
    name: ProjectNameSchema,
    description: ProjectDescriptionSchema.default(""),
    kind: ProjectKindSchema.default("shared"),
    visibility: ProjectVisibilitySchema.optional(),
  })
  .transform((project, context) => {
    const visibility =
      project.visibility ??
      (project.kind === "personal" ? "private" : "invitation_only");
    if (
      (project.kind === "personal" && visibility !== "private") ||
      (project.kind === "shared" && visibility !== "invitation_only")
    ) {
      context.addIssue({
        code: "custom",
        path: ["visibility"],
        message:
          "New personal projects must be private; new shared projects must be invitation-only.",
      });
      return z.NEVER;
    }
    return { ...project, visibility };
  });

// Legacy direct grant stays narrow until the route is retired in #285 phase 3.
export const AddProjectMemberRequestSchema = z.object({
  userId: IdSchema,
  role: z.enum(["administrator", "researcher"]),
});

export const MemberEmailSchema = z
  .string()
  .trim()
  .max(254)
  .pipe(z.email())
  .transform((email) => email.toLowerCase());

/** #1048: new enrollment contracts; legacy invitation receipts are unchanged. */
export const EnrollmentDiscordNameSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9_.]{2,32}$/u)
  .refine((name) => !name.includes(".."));

export const EnrollmentInvitationTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("email"), email: MemberEmailSchema }),
  z.strictObject({
    kind: z.literal("discord"),
    username: EnrollmentDiscordNameSchema,
  }),
]);
export const EnrollmentInviteCommandSchema = z.strictObject({
  target: EnrollmentInvitationTargetSchema,
  role: AssignableProjectRoleSchema,
  idempotencyKey: z.string().trim().min(1).max(512),
});
export const EnrollmentPolicySchema = z.enum(["owner", "producer"]);
export const EnrollmentPolicyProjectionSchema = z.strictObject({
  policy: EnrollmentPolicySchema,
  version: z.number().int().positive(),
});
export const ChangeEnrollmentPolicySchema = z.strictObject({
  policy: EnrollmentPolicySchema,
  expectedVersion: z.number().int().positive(),
});
export const EnrollmentInvitationStateSchema = z.enum([
  "awaiting_approval",
  "approved",
  "consumed",
  "cancelled",
  "expired",
]);
export const EnrollmentInvitationSchema = z.strictObject({
  id: IdSchema,
  projectId: IdSchema,
  inviterUserId: IdSchema,
  target: EnrollmentInvitationTargetSchema,
  role: AssignableProjectRoleSchema,
  state: EnrollmentInvitationStateSchema,
  version: z.number().int().positive(),
  createdAt: UtcTimestampSchema,
  expiresAt: UtcTimestampSchema,
});
export const EnrollmentInvitationDecisionSchema = z.strictObject({
  expectedVersion: z.number().int().positive(),
});
export const EnrollmentTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
export const EnrollmentClaimCommandSchema = z.strictObject({
  token: EnrollmentTokenSchema,
});
/** Public token inspection never reveals project, role, provider ID or
 * approval authority. Joined project navigation is a separate admitted call. */
export const EnrollmentClaimProjectionSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("unavailable") }),
  z.strictObject({
    state: z.literal("setup"),
    target: EnrollmentInvitationTargetSchema,
  }),
  z.strictObject({ state: z.literal("waiting") }),
]);
export const EnrollmentInviteReceiptSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("member_granted"),
    userId: IdSchema,
    role: AssignableProjectRoleSchema,
  }),
  z.strictObject({
    kind: z.literal("email_invitation"),
    invitation: EnrollmentInvitationSchema.extend({
      target: z.strictObject({
        kind: z.literal("email"),
        email: MemberEmailSchema,
      }),
    }),
  }),
  z.strictObject({
    kind: z.literal("discord_invitation"),
    invitation: EnrollmentInvitationSchema.extend({
      target: z.strictObject({
        kind: z.literal("discord"),
        username: EnrollmentDiscordNameSchema,
      }),
    }),
    // Returned at creation only. Do not store in governance replay JSON.
    token: EnrollmentTokenSchema.optional(),
  }),
]);
export type EnrollmentInvitationTarget = z.infer<
  typeof EnrollmentInvitationTargetSchema
>;
export type EnrollmentInvitation = z.infer<typeof EnrollmentInvitationSchema>;
export type EnrollmentInvitationState = z.infer<
  typeof EnrollmentInvitationStateSchema
>;
export type EnrollmentPolicy = z.infer<typeof EnrollmentPolicySchema>;
export type EnrollmentInviteCommand = z.infer<
  typeof EnrollmentInviteCommandSchema
>;

// Legacy immediate grant: do not widen; replace with pending invitation in phase 3.
export const GrantProjectMemberByEmailSchema = z.strictObject({
  email: MemberEmailSchema,
  role: z.enum(["editor", "viewer"]),
});

// Legacy PATCH remains narrow until the transactional role decision is connected.
export const UpdateProjectMemberRequestSchema = z.object({
  role: z.enum(["editor", "viewer"]),
  expectedVersion: z.number().int().positive(),
});

/** Pending email admission; replaces the legacy immediate grant in phase 3. */
export const CreateProjectInvitationByEmailRequestSchema = z.strictObject({
  email: MemberEmailSchema,
  role: AssignableProjectRoleSchema,
  idempotencyKey: z.string().trim().min(1).max(512),
  expiresInDays: z.number().int().min(1).max(30).default(7),
});

/** Versioned membership change, to be connected to the locked decision. */
export const ChangeProjectMemberRoleRequestSchema = z.strictObject({
  role: AssignableProjectRoleSchema,
  expectedVersion: z.number().int().positive(),
});

export const RemoveProjectMemberRequestSchema = z.object({
  expectedVersion: z.number().int().positive(),
});

export const TransferProjectOwnershipRequestSchema = z.object({
  targetUserId: IdSchema,
  expectedOwnerVersion: z.number().int().positive(),
  expectedTargetVersion: z.number().int().positive(),
});

const ProjectShape = {
  id: IdSchema,
  name: ProjectNameSchema,
  description: ProjectDescriptionSchema.default(""),
  kind: ProjectKindSchema,
  visibility: ProjectVisibilitySchema,
  version: z.number().int().positive(),
  createdAt: UtcTimestampSchema,
  updatedAt: UtcTimestampSchema,
};

function validateProjectKindVisibility(
  project: { kind: ProjectKind; visibility: ProjectVisibility },
  context: z.RefinementCtx,
) {
  if (
    (project.kind === "personal" && project.visibility !== "private") ||
    (project.kind === "shared" && project.visibility === "private")
  ) {
    context.addIssue({
      code: "custom",
      path: ["visibility"],
      message:
        "Personal projects must be private; shared projects must use invitation-only or open-to-join visibility.",
    });
  }
}

export const ProjectSchema = z
  .object(ProjectShape)
  .superRefine(validateProjectKindVisibility);

/** Catalog-owned release metadata, never accepted from the browser. */
export const ReleaseVideoIdSchema = z.string().regex(/^[A-Za-z0-9_-]{11}$/u);
export const ReleaseVideoSchema = z
  .object({
    videoId: ReleaseVideoIdSchema,
    title: z.string().trim().min(1).max(1000),
    publishedAt: UtcTimestampSchema,
    metadataFetchedAt: UtcTimestampSchema,
  })
  .strict();
export const ProjectReleaseSchema = z
  .object({
    markId: IdSchema,
    revision: z.number().int().positive(),
    markedBy: IdSchema,
    markedAt: UtcTimestampSchema,
    video: ReleaseVideoSchema.optional(),
  })
  .strict();
const releaseCommandBase = z.object({
  expectedRevision: z.number().int().nonnegative().max(2147483647),
  idempotencyKey: z.string().trim().min(1).max(512),
});
export const ProjectReleaseCommandSchema = z.discriminatedUnion("command", [
  releaseCommandBase
    .extend({
      command: z.literal("mark"),
      videoId: ReleaseVideoIdSchema.nullable(),
    })
    .strict(),
  releaseCommandBase
    .extend({
      command: z.literal("change-video"),
      videoId: ReleaseVideoIdSchema.nullable(),
    })
    .strict(),
  releaseCommandBase.extend({ command: z.literal("undo") }).strict(),
  releaseCommandBase
    .extend({
      command: z.literal("put-back"),
      undoKey: releaseCommandBase.shape.idempotencyKey,
    })
    .strict(),
]);
export const ProjectReleaseReceiptSchema = z
  .object({
    projectId: IdSchema,
    revision: z.number().int().positive(),
    markId: IdSchema.optional(),
  })
  .strict();
export type ReleaseVideo = z.infer<typeof ReleaseVideoSchema>;
export type ProjectRelease = z.infer<typeof ProjectReleaseSchema>;
export type ProjectReleaseCommand = z.infer<typeof ProjectReleaseCommandSchema>;
export type ProjectReleaseReceipt = z.infer<typeof ProjectReleaseReceiptSchema>;

/** Who VERA's one Administrator is, told to everyone who can open a project.
 * Absent when no Administrator is configured or their account is disabled. */
export const VeraAdministratorSchema = z.strictObject({
  userId: IdSchema,
  displayName: UserSchema.shape.displayName,
});

export const ProjectSummarySchema = z
  .object({
    ...ProjectShape,
    /** Present only when the project is not active. "closed" appears only in
     * the receipt of its deletion: nobody can read a deleted project. */
    state: z.enum(["archived", "closed"]).optional(),
    releaseRevision: z.number().int().nonnegative().optional(),
    release: ProjectReleaseSchema.optional(),
    ownerDisplayName: UserSchema.shape.displayName.optional(),
    archivedByDisplayName: UserSchema.shape.displayName.optional(),
    archivedAt: UtcTimestampSchema.optional(),
    currentUserRole: ProjectRoleSchema,
    /** Present only for the configured VERA Administrator. The effective
     * role above governs project actions; this is their real membership. */
    administratorAccess: z
      .strictObject({ membershipRole: ProjectRoleSchema.nullable() })
      .optional(),
    /** Names their work in a project whose member list they aren't on. */
    veraAdministrator: VeraAdministratorSchema.optional(),
    memberCount: z.number().int().positive().max(100_000),
  })
  .superRefine(validateProjectKindVisibility);

/** A decimal string preserves ordered PostgreSQL bigint watermarks exactly. */
export const ShellActivityRevisionSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine(
    (value) =>
      value.length < 19 ||
      (value.length === 19 && value <= "9223372036854775807"),
  );
export const ShellModeSchema = z.enum(["research", "authoring"]);
export const OwnProjectShellStateSchema = z.strictObject({
  lastMode: ShellModeSchema.nullable(),
  researchSeenRevision: ShellActivityRevisionSchema.nullable(),
  authoringSeenRevision: ShellActivityRevisionSchema.nullable(),
});
/** Internal verified mode-load receipt; HTTP must establish that the
 * watermark came from the actually observed, committed content. */
export const ObservedShellModeSchema = z.strictObject({
  mode: ShellModeSchema,
  admissionEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  revision: ShellActivityRevisionSchema.nullable(),
});
/** Who last changed one side of a project, for one person's home (#1103). Only
 * a current member is named. `unknown` is an old source that names nobody. */
export const HomeLastChangeSchema = z.discriminatedUnion("who", [
  z.strictObject({
    who: z.literal("member"),
    name: UserSchema.shape.displayName,
    at: UtcTimestampSchema,
  }),
  z.strictObject({
    who: z.enum(["you", "former", "unknown"]),
    at: UtcTimestampSchema,
  }),
]);
/** The person's own home (#306). A null last change means nobody has changed
 * that side. What Authoring did not say, or may not be told to this person, has
 * a null `authoringUpdated` and no `authoringLastChange` at all. */
export const OwnHomeStateSchema = z.strictObject({
  authoringGated: z.boolean(),
  /** What the creator's next project can't be called. Advisory: the server decides. */
  ownProjectNames: z.array(z.string()),
  projects: z.array(
    z.strictObject({
      projectId: IdSchema,
      lastMode: ShellModeSchema.nullable(),
      opensIn: ShellModeSchema,
      researchUpdated: z.boolean(),
      researchLastChange: HomeLastChangeSchema.nullable(),
      authoringUpdated: z.boolean().nullable(),
      authoringLastChange: HomeLastChangeSchema.nullable().optional(),
    }),
  ),
});
/** Research says it was opened; the front door says so for Authoring. */
export const ProjectOpenedRequestSchema = z.strictObject({
  mode: z.literal("research"),
  admissionEpoch: ObservedShellModeSchema.shape.admissionEpoch,
});
export type HomeLastChange = z.infer<typeof HomeLastChangeSchema>;
export type OwnHomeState = z.infer<typeof OwnHomeStateSchema>;
export type ProjectOpenedRequest = z.infer<typeof ProjectOpenedRequestSchema>;
export type ShellMode = z.infer<typeof ShellModeSchema>;
export type OwnProjectShellState = z.infer<typeof OwnProjectShellStateSchema>;
export type ObservedShellMode = z.infer<typeof ObservedShellModeSchema>;

export const ProjectMemberSchema = z.object({
  projectId: IdSchema,
  userId: IdSchema,
  role: ProjectRoleSchema,
  version: z.number().int().positive(),
  createdAt: UtcTimestampSchema,
  updatedAt: UtcTimestampSchema,
});

/** Own-membership only: stable across role edits, increasing across admissions. */
export const OwnProjectMembershipSchema = ProjectMemberSchema.extend({
  admissionEpoch: z.number().int().positive(),
});

/** What a member's page needs to act on the project itself: its current name,
 * version and whether it is archived (#286). Nobody can read a deleted one. */
export const OwnProjectAccessSchema = z.object({
  membership: OwnProjectMembershipSchema,
  project: z.object({
    id: IdSchema,
    name: ProjectNameSchema,
    version: z.number().int().positive(),
    state: z.enum(["active", "archived"]),
  }),
});

/** Research project access is not the same thing as project membership.
 * In particular, the configured VERA Administrator has no admission epoch
 * or member version when visiting a project they have never joined. Keep the
 * membership-only contract above for callers that require a real admission. */
export const ResearchProjectAccessSchema = z
  .discriminatedUnion("kind", [
    OwnProjectAccessSchema.extend({
      kind: z.literal("member"),
      userId: IdSchema,
      effectiveRole: ProjectRoleSchema,
      veraAdministrator: VeraAdministratorSchema.optional(),
    }).strict(),
    OwnProjectAccessSchema.extend({
      kind: z.literal("vera-administrator"),
      userId: IdSchema,
      membership: OwnProjectMembershipSchema.nullable(),
      effectiveRole: z.literal("owner"),
      veraAdministrator: VeraAdministratorSchema.optional(),
    }).strict(),
  ])
  .superRefine((access, ctx) => {
    if (
      access.membership &&
      (access.membership.projectId !== access.project.id ||
        access.membership.userId !== access.userId)
    )
      ctx.addIssue({
        code: "custom",
        path: ["membership"],
        message: "Membership must belong to this project and person.",
      });
    if (
      access.kind === "member" &&
      access.effectiveRole !== access.membership.role
    )
      ctx.addIssue({
        code: "custom",
        path: ["effectiveRole"],
        message: "Member authority must match the stored role.",
      });
  });

/** Scoped current membership for an authorized stale role-change conflict. */
export const ProjectMemberConflictCurrentSchema = ProjectMemberSchema.pick({
  projectId: true,
  userId: true,
  role: true,
  version: true,
}).strict();

export const ProjectMemberDetailsSchema = ProjectMemberSchema.extend({
  displayName: UserSchema.shape.displayName,
  verifiedEmail: MemberEmailSchema.nullable().optional(),
});

export const ProjectMemberSummarySchema = ProjectMemberSchema.extend({
  user: z
    .object({
      id: IdSchema,
      handle: UserHandleSchema,
      displayName: z.string().trim().min(1).max(160),
    })
    .strict(),
});

/** Hosted roster rows retain the nested identity and the legacy flat
 * display name. Verified email is present (possibly null) only for Producers;
 * the catalog must make that disclosure decision using live membership. */
export const ProjectMemberRosterEntrySchema = ProjectMemberDetailsSchema.extend(
  {
    user: ProjectMemberSummarySchema.shape.user,
    discordUsername: DiscordUsernameSchema.optional(),
  },
);

export const ProjectInvitationStateSchema = z.enum([
  "pending",
  "accepted",
  "rejected",
  "revoked",
  "expired",
]);
export const ProjectInvitationSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    projectName: z.string().trim().min(1).max(160),
    invitee: z
      .object({
        id: IdSchema,
        handle: UserHandleSchema,
        /** Only in the authorized Producer list, with the newer opt-in. */
        displayName: UserSchema.shape.displayName.optional(),
      })
      .strict(),
    inviter: z
      .object({
        id: IdSchema,
        handle: UserHandleSchema,
        /** Only in the invited person's own list, when it asks for names. */
        displayName: UserSchema.shape.displayName.optional(),
      })
      .strict(),
    /** The address a Producer typed. Only in the pending list Producers read,
     * when it asks for names; never in receipts. */
    invitedEmail: MemberEmailSchema.optional(),
    role: AssignableProjectRoleSchema,
    state: ProjectInvitationStateSchema,
    version: z.number().int().positive(),
    expiresAt: UtcTimestampSchema,
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
  })
  .strict();
/** Installed apps refuse fields they do not know, so names are asked for. */
export const ProjectInvitationListQuerySchema = z.object({
  names: z.literal("1").optional(),
  inviteeNames: z.literal("1").optional(),
});
export const CreateProjectInvitationRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    handle: UserHandleSchema,
    role: AssignableProjectRoleSchema,
    expiresInDays: z.number().int().min(1).max(30).default(7),
  })
  .strict();
export const DecideProjectInvitationRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedVersion: z.number().int().positive(),
    decision: z.enum(["accept", "reject"]),
  })
  .strict();
export const RevokeProjectInvitationRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedVersion: z.number().int().positive(),
  })
  .strict();
export const OpenProjectDiscoverySchema = z
  .object({
    id: IdSchema,
    name: z.string().trim().min(1).max(160),
    description: z.string().trim().max(2_000),
    memberCount: z.number().int().positive().max(100_000),
  })
  .strict();
export const JoinOpenProjectRequestSchema = z
  .object({ idempotencyKey: z.string().trim().min(1).max(512) })
  .strict();
export const UpdateProjectGovernanceRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedVersion: z.number().int().positive(),
    action: z.discriminatedUnion("type", [
      z
        .object({
          type: z.literal("convert_to_shared"),
          visibility: z.literal("invitation_only").default("invitation_only"),
        })
        .strict(),
      z
        .object({
          type: z.literal("set_visibility"),
          visibility: z.enum(["invitation_only", "open_to_join"]),
          confirmOpenToJoin: z.literal(true).optional(),
        })
        .strict()
        .refine(
          (action) =>
            action.visibility !== "open_to_join" ||
            action.confirmOpenToJoin === true,
          {
            path: ["confirmOpenToJoin"],
            message: "Opening a project requires explicit confirmation.",
          },
        ),
      z
        .object({ type: z.literal("transfer_ownership"), userId: IdSchema })
        .strict(),
      z
        .object({
          type: z.literal("set_member_role"),
          userId: IdSchema,
          role: AssignableProjectRoleSchema,
          expectedMemberVersion: z.number().int().positive(),
        })
        .strict(),
      z
        .object({
          type: z.literal("remove_member"),
          userId: IdSchema,
          expectedMemberVersion: z.number().int().positive(),
        })
        .strict(),
    ]),
  })
  .strict();
export const RenameProjectRequestSchema = z
  .object({
    name: ProjectNameSchema,
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const UpdateProjectDescriptionRequestSchema = z.strictObject({
  description: ProjectDescriptionSchema,
  expectedVersion: z.number().int().positive(),
  idempotencyKey: z.string().trim().min(1).max(512),
});

/** #286: archive, restore and delete all carry the same request. */
export const ChangeProjectStateRequestSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();
export const ProjectStateCommandSchema = z.enum([
  "archive",
  "restore",
  "delete",
]);

export const ProjectGovernanceEventSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    eventType: z.enum([
      "project_converted",
      "visibility_changed",
      "invitation_created",
      "invitation_accepted",
      "invitation_rejected",
      "invitation_revoked",
      "open_joined",
      "member_role_changed",
      "member_removed",
      "ownership_transferred",
      "project_renamed",
      "project_archived",
      "project_restored",
      "project_closed",
      "project_released",
      "project_release_video_changed",
      "project_release_undone",
      "project_release_restored",
    ]),
    actorId: IdSchema,
    targetUserId: IdSchema.optional(),
    createdAt: UtcTimestampSchema,
  })
  .strict();

/** Stable provider identity. Mutable media revision evidence is deliberately
 * stored separately so a provider replacing bytes does not create a new
 * logical source. */
export const SourceProviderSchema = z.enum([
  "youtube",
  "tiktok",
  "instagram",
  "facebook",
]);

export const SourceIdentityV1Schema = z
  .object({
    schemaVersion: z.literal(1),
    provider: SourceProviderSchema,
    providerMediaId: z.string().trim().min(1).max(256),
    canonicalUrl: z.url(),
  })
  .strict();

function validateSourceIdentityCompatibility(
  value: {
    youtubeVideoId: string;
    canonicalUrl: string;
    sourceIdentity?: z.infer<typeof SourceIdentityV1Schema> | undefined;
  },
  context: z.RefinementCtx,
) {
  if (!value.sourceIdentity) return;
  if (value.sourceIdentity.canonicalUrl !== value.canonicalUrl) {
    context.addIssue({
      code: "custom",
      path: ["sourceIdentity", "canonicalUrl"],
      message: "The stable source identity must use the record canonical URL.",
    });
  }
  if (
    value.sourceIdentity.provider === "youtube" &&
    value.sourceIdentity.providerMediaId !== value.youtubeVideoId
  ) {
    context.addIssue({
      code: "custom",
      path: ["sourceIdentity", "providerMediaId"],
      message: "The YouTube source identity must match the legacy video ID.",
    });
  }
}

export const SourceFingerprintEvidenceSchema = z
  .object({
    schemaVersion: z.literal(1),
    algorithm: z.literal("sha256"),
    value: z.string().regex(/^[a-f0-9]{64}$/u),
    observedAt: UtcTimestampSchema,
    byteSize: z.number().int().positive().optional(),
  })
  .strict();

export const SourceOperationSchema = z.enum([
  "search",
  "metadata",
  "embed-preview",
  "precise-navigation",
  "captions",
  "audio-acquisition",
  "full-media-acquisition",
  "availability",
]);

export const SourceCapabilityStateSchema = z.enum([
  "available",
  "unavailable",
  "unsupported",
  "auth-required",
  "quota-limited",
]);

export const SourceOperationCapabilitySchema = z
  .object({
    operation: SourceOperationSchema,
    state: SourceCapabilityStateSchema,
    configured: z.boolean(),
    explanation: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const SourceProviderCapabilitySchema = z
  .object({
    provider: SourceProviderSchema,
    operations: z.array(SourceOperationCapabilitySchema).min(1),
  })
  .strict()
  .superRefine((capability, context) => {
    const operations = capability.operations.map((entry) => entry.operation);
    if (new Set(operations).size !== operations.length) {
      context.addIssue({
        code: "custom",
        path: ["operations"],
        message: "Provider operations must be unique.",
      });
    }
  });

/** The shared team allowance for the current Pacific calendar day. */
export const YouTubeSearchBudgetSchema = z
  .object({
    day: z.iso.date(),
    limit: z.number().int().min(1).max(2_147_483_647),
    remaining: z.number().int().nonnegative(),
  })
  .strict()
  .refine((budget) => budget.remaining <= budget.limit, {
    path: ["remaining"],
    message: "Remaining searches cannot exceed the daily limit.",
  });

export const SourceProviderCapabilitiesResponseSchema = z
  .object({
    providers: z.array(SourceProviderCapabilitySchema).length(4),
    youtubeSearchBudget: YouTubeSearchBudgetSchema.optional(),
  })
  .strict()
  .superRefine((response, context) => {
    const providers = response.providers.map((entry) => entry.provider);
    if (new Set(providers).size !== providers.length) {
      context.addIssue({
        code: "custom",
        path: ["providers"],
        message: "Provider capability entries must be unique.",
      });
    }
  });

export const VideoSchema = z
  .object({
    id: IdSchema,
    youtubeVideoId: z.string().min(1).max(64),
    canonicalUrl: z.url(),
    sourceIdentity: SourceIdentityV1Schema.optional(),
    sourceFingerprint: SourceFingerprintEvidenceSchema.optional(),
    title: z.string().trim().min(1).max(500),
    channel: z.string().trim().min(1).max(300).optional(),
    durationMs: z.number().int().nonnegative().optional(),
    sourceLanguage: z.string().min(2).max(35).optional(),
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
  })
  .superRefine(validateSourceIdentityCompatibility);

export const AddProjectVideoRequestSchema = z
  .object({
    youtubeVideoId: z.string().min(1).max(64),
    canonicalUrl: z.url(),
    sourceIdentity: SourceIdentityV1Schema.optional(),
    sourceFingerprint: SourceFingerprintEvidenceSchema.optional(),
    title: z.string().trim().min(1).max(500),
    channel: z.string().trim().min(1).max(300).optional(),
    durationMs: z.number().int().nonnegative().optional(),
    sourceLanguage: z.string().min(2).max(35).optional(),
  })
  .superRefine(validateSourceIdentityCompatibility);

export const ProjectVideoSchema = z.object({
  projectId: IdSchema,
  videoId: IdSchema,
  activeTranscriptVersionId: IdSchema.optional(),
  createdAt: UtcTimestampSchema,
  updatedAt: UtcTimestampSchema,
});

export const ProjectVideoWorklistQuerySchema = z
  .object({
    cursor: z.string().min(1).max(2_048).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
    view: z.enum(["all", "queue", "reviewed", "dismissed"]).optional(),
  })
  .strict();

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const TranscriptAlignmentAudioEvidenceSchema = z.strictObject({
  /** SHA-256 of little-endian PCM sample bytes, excluding WAV metadata. */
  hash: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  sampleRate: z.literal(16_000),
  durationSamples: z.number().int().positive(),
});

export const TranscriptAlignmentProvenanceSchema = z.strictObject({
  artifactId: z.string().trim().min(1).max(512),
  fingerprint: Sha256Schema,
  sourceContentSha256: Sha256Schema,
  audio: TranscriptAlignmentAudioEvidenceSchema.optional(),
});

export const TranscriptSourceSchema = z.enum([
  "youtube-manual",
  "youtube-auto",
  "manual-import",
  "generated",
  "translated",
  "fixture",
]);

export const ProjectVideoWorklistProcessingStateSchema = z.enum([
  "not_requested",
  "queued",
  "resolving",
  "acquiring",
  "transcribing",
  "translating",
  "aligning",
  "uploading",
  "needs_language_confirmation",
  "blocked",
  "ready",
  "failed",
  "canceled",
]);

export const ProjectVideoWorklistProcessingSchema = z.object({
  state: ProjectVideoWorklistProcessingStateSchema,
  batchId: IdSchema.optional(),
  batchItemId: IdSchema.optional(),
  jobId: IdSchema.optional(),
  attempt: z.number().int().nonnegative(),
  updatedAt: UtcTimestampSchema,
  error: z
    .object({
      code: z.string().trim().min(1).max(160),
      message: z.string().trim().min(1).max(2_000),
      retryable: z.boolean().optional(),
    })
    .optional(),
});

export const ProjectVideoFlaggerSummarySchema = z.object({
  userId: IdSchema,
  handle: UserHandleSchema,
  displayName: z.string().trim().min(1).max(200),
  flaggedAt: UtcTimestampSchema,
});

export const ProjectVideoOwnFlagSchema = z.object({
  active: z.boolean(),
  version: z.number().int().positive(),
  createdAt: UtcTimestampSchema,
  updatedAt: UtcTimestampSchema,
  deactivatedAt: UtcTimestampSchema.optional(),
});

export const TimingPrecisionSchema = z.enum(["word", "cue", "estimated"]);

export const TranscriptTrackSchema = z.object({
  id: IdSchema,
  videoId: z.string().min(1).max(64),
  language: LanguageTagSchema,
  kind: z.enum(["original", "english", "translation"]),
  source: TranscriptSourceSchema,
  provider: z.string().min(1),
  model: z.string().min(1).optional(),
  sourceTrackId: IdSchema.optional(),
  alignment: TranscriptAlignmentProvenanceSchema.optional(),
  timingPrecision: TimingPrecisionSchema,
  schemaVersion: z.number().int().positive(),
  contentSha256: Sha256Schema,
  version: z.number().int().positive(),
});

export const ProjectVideoPrioritySchema = z.enum(["high", "normal", "low"]);
export const ProjectVideoReviewCompletionPolicySchema = z.enum([
  "researcher_or_administrator",
  "administrator_only",
]);

export const ProjectVideoClaimSchema = z.object({
  claimant: z.object({
    userId: IdSchema,
    handle: UserHandleSchema,
    displayName: z.string().trim().min(1).max(200),
  }),
  isCurrentUser: z.boolean(),
  active: z.boolean(),
  generation: z.number().int().positive(),
  version: z.number().int().positive(),
  claimedAt: UtcTimestampSchema,
  heartbeatAt: UtcTimestampSchema,
  expiresAt: UtcTimestampSchema,
});

export const ProjectVideoReviewActorSchema = z.object({
  userId: IdSchema,
  handle: UserHandleSchema,
  displayName: z.string().trim().min(1).max(200),
});

export const ProjectVideoTriageSchema = z
  .object({
    state: z.enum(["active", "dismissed"]),
    version: z.number().int().positive(),
    dismissedAt: UtcTimestampSchema.optional(),
    dismissedBy: ProjectVideoReviewActorSchema.optional(),
    reason: z.string().trim().min(1).max(1_000).optional(),
  })
  .strict()
  .superRefine((triage, context) => {
    const dismissalFields = [triage.dismissedAt, triage.dismissedBy];
    if (
      (triage.state === "active" &&
        [...dismissalFields, triage.reason].some(
          (value) => value !== undefined,
        )) ||
      (triage.state === "dismissed" &&
        dismissalFields.some((value) => value === undefined))
    ) {
      context.addIssue({
        code: "custom",
        message: "Project-video dismissal evidence must match triage state.",
      });
    }
  });

export const ProjectVideoReviewCycleSchema = z
  .object({
    id: IdSchema,
    cycleNumber: z.number().int().positive(),
    status: z.enum(["open", "completed"]),
    version: z.number().int().positive(),
    openedAt: UtcTimestampSchema,
    openedBy: ProjectVideoReviewActorSchema.optional(),
    reopenReason: z.string().trim().min(1).max(1_000).optional(),
    completionPolicy: ProjectVideoReviewCompletionPolicySchema.optional(),
    completedAt: UtcTimestampSchema.optional(),
    completedBy: ProjectVideoReviewActorSchema.optional(),
    completionBasis: z
      .enum(["ready_transcript", "without_ready_transcript_acknowledged"])
      .optional(),
    transcriptVersionId: IdSchema.optional(),
  })
  .strict()
  .superRefine((cycle, context) => {
    const completionFields = [
      cycle.completionPolicy,
      cycle.completedAt,
      cycle.completedBy,
      cycle.completionBasis,
    ];
    if (
      (cycle.status === "open" &&
        [...completionFields, cycle.transcriptVersionId].some(
          (value) => value !== undefined,
        )) ||
      (cycle.status === "completed" &&
        (completionFields.some((value) => value === undefined) ||
          (cycle.completionBasis === "ready_transcript") !==
            (cycle.transcriptVersionId !== undefined)))
    ) {
      context.addIssue({
        code: "custom",
        message: "Review-cycle completion evidence must match its status.",
      });
    }
  });

export const ProjectVideoWorklistItemSchema = z.object({
  projectId: IdSchema,
  video: VideoSchema,
  projectVideoVersion: z.number().int().positive(),
  priority: ProjectVideoPrioritySchema,
  completionPolicy: ProjectVideoReviewCompletionPolicySchema,
  triage: ProjectVideoTriageSchema,
  unreadActivityCount: z.number().int().nonnegative(),
  claim: ProjectVideoClaimSchema.optional(),
  review: ProjectVideoReviewCycleSchema,
  activeTranscriptVersionId: IdSchema.optional(),
  activeFlagCount: z.number().int().nonnegative(),
  flaggers: z.array(ProjectVideoFlaggerSummarySchema).max(25),
  flaggersTruncated: z.boolean(),
  ownFlag: ProjectVideoOwnFlagSchema.optional(),
  processing: ProjectVideoWorklistProcessingSchema,
  keywordScan: z.lazy(() => ProjectKeywordScanSummarySchema),
  clipCount: z.number().int().nonnegative(),
  createdAt: UtcTimestampSchema,
  updatedAt: UtcTimestampSchema,
});

export const ProjectVideoWorklistPageSchema = z.object({
  items: z.array(ProjectVideoWorklistItemSchema).max(50),
  total: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).max(2_048).optional(),
});

/** Keep the legacy worklist wire identity at the contract boundary. */
export function worklistYouTubeMediaId(
  video: z.infer<typeof VideoSchema>,
): string | undefined {
  if (video.sourceIdentity && video.sourceIdentity.provider !== "youtube")
    return undefined;
  return video.youtubeVideoId;
}

export const ProjectLocalProcessingStateSchema = z.enum([
  "automatic",
  "paused",
]);

export const ProjectLocalProcessingPolicySchema = z
  .object({
    state: ProjectLocalProcessingStateSchema,
    version: z.number().int().positive(),
    updatedBy: ProjectVideoReviewActorSchema.optional(),
    updatedAt: UtcTimestampSchema.optional(),
  })
  .strict()
  .superRefine((policy, context) => {
    if ((policy.updatedBy === undefined) !== (policy.updatedAt === undefined)) {
      context.addIssue({
        code: "custom",
        message: "Local-processing policy actor and time must appear together.",
      });
    }
  });

export const ProjectSourceCaptionsSchema = z
  .object({
    preferred: z.boolean(),
    version: z.number().int().positive(),
    updatedBy: ProjectVideoReviewActorSchema.optional(),
    updatedAt: UtcTimestampSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.updatedBy === undefined) !== (value.updatedAt === undefined)) {
      context.addIssue({
        code: "custom",
        message: "Source captions actor and time must appear together.",
      });
    }
  });

export const UpdateProjectSourceCaptionsRequestSchema = z
  .object({
    preferred: z.boolean(),
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export type ProjectSourceCaptions = z.infer<typeof ProjectSourceCaptionsSchema>;
export type UpdateProjectSourceCaptionsRequest = z.infer<
  typeof UpdateProjectSourceCaptionsRequestSchema
>;

export const ProjectLocalProcessingWorkloadSchema = z
  .object({
    queuedJobs: z.number().int().nonnegative(),
    activeJobs: z.number().int().nonnegative(),
    queuedKnownDurationMs: z.number().int().nonnegative(),
    activeKnownDurationMs: z.number().int().nonnegative(),
    queuedUnknownDurationCount: z.number().int().nonnegative(),
    activeUnknownDurationCount: z.number().int().nonnegative(),
    unprocessedActiveVideoCount: z.number().int().nonnegative(),
  })
  .strict();

export const ProjectLocalProcessingStatusSchema = z
  .object({
    projectId: IdSchema,
    policy: ProjectLocalProcessingPolicySchema,
    workload: ProjectLocalProcessingWorkloadSchema,
  })
  .strict();

export function normalizeProjectKeywordPhrase(value: string): string {
  const normalized = value
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase("en-US");
  if (!normalized || normalized.length > 160) {
    throw new Error(
      "Keyword phrases must contain 1–160 normalized characters.",
    );
  }
  return normalized;
}

export const ProjectKeywordPhraseSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .transform((value, context) => {
    try {
      return normalizeProjectKeywordPhrase(value);
    } catch (error) {
      context.addIssue({
        code: "custom",
        message:
          error instanceof Error ? error.message : "Keyword phrase is invalid.",
      });
      return z.NEVER;
    }
  });

export const ProjectKeywordAliasSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    keywordId: IdSchema,
    language: LanguageTagSchema,
    phrase: z.string().trim().min(1).max(160),
    normalizedPhrase: ProjectKeywordPhraseSchema,
    enabled: z.boolean(),
    version: z.number().int().positive(),
    createdBy: ProjectVideoReviewActorSchema,
    updatedBy: ProjectVideoReviewActorSchema.optional(),
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
  })
  .strict();

const ProjectKeywordCountSchema = z.number().int().nonnegative();

export const ProjectKeywordCountsSchema = z.strictObject({
  updating: z.boolean(),
  pendingSourceCount: ProjectKeywordCountSchema,
  failedSourceCount: ProjectKeywordCountSchema,
  notCurrentSourceCount: ProjectKeywordCountSchema,
  countedSourceCount: ProjectKeywordCountSchema,
});

export const ProjectKeywordPhraseConflictSchema = z.strictObject({
  normalizedPhrase: ProjectKeywordPhraseSchema,
  keywordIds: z.array(IdSchema).min(2).max(200),
});

export const ProjectKeywordSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    label: z.string().trim().min(1).max(120),
    description: z.string().trim().max(1_000).optional(),
    enabled: z.boolean(),
    version: z.number().int().positive(),
    createdBy: ProjectVideoReviewActorSchema,
    updatedBy: ProjectVideoReviewActorSchema.optional(),
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
    matchCount: ProjectKeywordCountSchema,
    sourceCount: ProjectKeywordCountSchema,
    aliases: z.array(ProjectKeywordAliasSchema).min(1).max(100),
  })
  .strict();

export const ProjectKeywordSuggestionStateSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "withdrawn",
]);

export const ProjectKeywordSuggestionSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    keywordId: IdSchema.optional(),
    proposedLabel: z.string().trim().min(1).max(120).optional(),
    proposedDescription: z.string().trim().max(1_000).optional(),
    language: LanguageTagSchema,
    phrase: z.string().trim().min(1).max(160),
    normalizedPhrase: ProjectKeywordPhraseSchema,
    rationale: z.string().trim().min(1).max(1_000).optional(),
    state: ProjectKeywordSuggestionStateSchema,
    version: z.number().int().positive(),
    proposedBy: ProjectVideoReviewActorSchema,
    reviewedBy: ProjectVideoReviewActorSchema.optional(),
    reviewedAt: UtcTimestampSchema.optional(),
    reviewReason: z.string().trim().min(1).max(1_000).optional(),
    withdrawnBy: ProjectVideoReviewActorSchema.optional(),
    withdrawnAt: UtcTimestampSchema.optional(),
    withdrawReason: z.string().trim().min(1).max(1_000).optional(),
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((suggestion, context) => {
    if (!suggestion.keywordId && !suggestion.proposedLabel) {
      context.addIssue({
        code: "custom",
        path: ["proposedLabel"],
        message: "A new keyword suggestion requires a display label.",
      });
    }
    const reviewed = ["approved", "rejected"].includes(suggestion.state);
    if (
      reviewed !==
      (suggestion.reviewedBy !== undefined &&
        suggestion.reviewedAt !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Reviewed suggestion actor and time evidence must appear together.",
      });
    }
    const withdrawn = suggestion.state === "withdrawn";
    if (
      withdrawn !==
      (suggestion.withdrawnBy !== undefined &&
        suggestion.withdrawnAt !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Withdrawn suggestion actor and time evidence must appear together.",
      });
    }
    if (reviewed && suggestion.withdrawnBy !== undefined) {
      context.addIssue({
        code: "custom",
        message: "A reviewed suggestion cannot also be withdrawn.",
      });
    }
  });

export const ProjectKeywordCatalogSchema = z
  .object({
    projectId: IdSchema,
    currentUserId: IdSchema.optional(),
    keywordSetVersion: z.number().int().positive(),
    counts: ProjectKeywordCountsSchema,
    phraseConflicts: z.array(ProjectKeywordPhraseConflictSchema),
    keywords: z.array(ProjectKeywordSchema).max(200),
    suggestions: z.array(ProjectKeywordSuggestionSchema).max(200),
  })
  .strict();

// Preserve display text while validating the normalized database value.
function validKeywordPhrase(value: string, maxLength: number): boolean {
  try {
    return normalizeProjectKeywordPhrase(value).length <= maxLength;
  } catch {
    return false;
  }
}

export const CreateProjectKeywordRequestSchema = z.strictObject({
  label: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine(
      (value) => validKeywordPhrase(value, 120),
      "Keyword label must contain 1–120 normalized characters.",
    ),
  description: z.string().trim().max(1_000).optional(),
  aliases: z
    .array(
      z.strictObject({
        language: LanguageTagSchema,
        phrase: z
          .string()
          .trim()
          .min(1)
          .max(160)
          .refine(
            (value) => validKeywordPhrase(value, 160),
            "Keyword phrase must contain 1–160 normalized characters.",
          ),
      }),
    )
    .max(20)
    .optional(),
  idempotencyKey: z.string().trim().min(1).max(512),
});

export const CreateProjectKeywordResponseSchema = z.strictObject({
  projectId: IdSchema,
  keywordSetVersion: z.number().int().positive(),
  keyword: ProjectKeywordSchema,
});

export const RescanProjectKeywordsRequestSchema = z.strictObject({
  idempotencyKey: z.string().trim().min(1).max(512),
});

export const RescanProjectKeywordsResponseSchema = z.strictObject({
  projectId: IdSchema,
  counts: ProjectKeywordCountsSchema,
});

export const SuggestProjectKeywordRequestSchema = z
  .object({
    keywordId: IdSchema.optional(),
    proposedLabel: z.string().trim().min(1).max(120).optional(),
    proposedDescription: z.string().trim().max(1_000).optional(),
    language: LanguageTagSchema,
    phrase: z.string().trim().min(1).max(160),
    rationale: z.string().trim().min(1).max(1_000).optional(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict()
  .superRefine((suggestion, context) => {
    if (!suggestion.keywordId && !suggestion.proposedLabel) {
      context.addIssue({
        code: "custom",
        path: ["proposedLabel"],
        message: "A new keyword suggestion requires a display label.",
      });
    }
    if (suggestion.keywordId && suggestion.proposedLabel) {
      context.addIssue({
        code: "custom",
        path: ["proposedLabel"],
        message: "An alias suggestion cannot rename its target keyword.",
      });
    }
  });

export const SuggestProjectKeywordResponseSchema = z.discriminatedUnion(
  "resolution",
  [
    z
      .object({
        resolution: z.enum(["created", "existing_pending"]),
        suggestion: ProjectKeywordSuggestionSchema,
      })
      .strict(),
    z
      .object({
        resolution: z.literal("already_approved"),
        keyword: ProjectKeywordSchema,
        alias: ProjectKeywordAliasSchema,
      })
      .strict(),
  ],
);

export const ReviewProjectKeywordSuggestionRequestSchema = z
  .object({
    action: z.enum(["approve", "reject"]),
    expectedSuggestionVersion: z.number().int().positive(),
    expectedKeywordSetVersion: z.number().int().positive(),
    reason: z.string().trim().min(1).max(1_000).optional(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const ReviewProjectKeywordSuggestionResponseSchema = z
  .object({
    projectId: IdSchema,
    keywordSetVersion: z.number().int().positive(),
    suggestion: ProjectKeywordSuggestionSchema,
    keyword: ProjectKeywordSchema.optional(),
    alias: ProjectKeywordAliasSchema.optional(),
  })
  .strict()
  .superRefine((response, context) => {
    const approved = response.suggestion.state === "approved";
    if (
      approved !==
      (response.keyword !== undefined && response.alias !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Approved suggestions require their canonical keyword and alias.",
      });
    }
  });

export const WithdrawProjectKeywordSuggestionRequestSchema = z
  .object({
    expectedSuggestionVersion: z.number().int().positive(),
    reason: z.string().trim().min(1).max(1_000).optional(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const WithdrawProjectKeywordSuggestionResponseSchema = z
  .object({
    projectId: IdSchema,
    keywordSetVersion: z.number().int().positive(),
    suggestion: ProjectKeywordSuggestionSchema,
  })
  .strict();

export const UpdateProjectKeywordRequestSchema = z
  .object({
    label: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(1_000).nullable().optional(),
    enabled: z.boolean().optional(),
    expectedKeywordVersion: z.number().int().positive(),
    expectedKeywordSetVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict()
  .refine(
    (command) =>
      command.label !== undefined ||
      command.description !== undefined ||
      command.enabled !== undefined,
    { message: "A keyword update must change at least one editable field." },
  );

// Complete versioned alias snapshot; existing aliases are never removed by Save.
const keywordDetailsAliasFields = {
  language: LanguageTagSchema,
  phrase: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .refine(
      (value) => validKeywordPhrase(value, 160),
      "Keyword phrase must contain 1–160 normalized characters.",
    ),
  enabled: z.boolean(),
};

export const UpdateProjectKeywordDetailsRequestSchema = z
  .strictObject({
    label: CreateProjectKeywordRequestSchema.shape.label,
    description: z.string().trim().max(1_000).nullable(),
    expectedKeywordVersion: z.number().int().positive(),
    aliases: z
      .array(
        z.union([
          z.strictObject({
            ...keywordDetailsAliasFields,
            id: IdSchema,
            expectedAliasVersion: z.number().int().positive(),
          }),
          z.strictObject(keywordDetailsAliasFields),
        ]),
      )
      .min(1)
      .max(100),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .superRefine((command, context) => {
    const ids = new Set<string>();
    let additions = 0;
    for (const alias of command.aliases) {
      if ("id" in alias) {
        if (ids.has(alias.id))
          context.addIssue({
            code: "custom",
            message: "Duplicate saved alias ID.",
          });
        ids.add(alias.id);
      } else {
        additions++;
        if (!alias.enabled)
          context.addIssue({
            code: "custom",
            message: "New aliases must be enabled.",
          });
      }
    }
    if (additions > 20)
      context.addIssue({
        code: "custom",
        message: "Add at most 20 phrases per save.",
      });
  });

export const UpdateProjectKeywordResponseSchema = z
  .object({
    projectId: IdSchema,
    keywordSetVersion: z.number().int().positive(),
    keyword: ProjectKeywordSchema,
  })
  .strict();

export const UpdateProjectKeywordAliasRequestSchema = z
  .object({
    language: LanguageTagSchema.optional(),
    phrase: z.string().trim().min(1).max(160).optional(),
    enabled: z.boolean().optional(),
    expectedAliasVersion: z.number().int().positive(),
    expectedKeywordSetVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict()
  .refine(
    (command) =>
      command.language !== undefined ||
      command.phrase !== undefined ||
      command.enabled !== undefined,
    { message: "An alias update must change at least one editable field." },
  );

export const UpdateProjectKeywordAliasResponseSchema = z
  .object({
    projectId: IdSchema,
    keywordSetVersion: z.number().int().positive(),
    keyword: ProjectKeywordSchema,
    alias: ProjectKeywordAliasSchema,
  })
  .strict();

export const ProjectKeywordScannerSchemaVersion = 1 as const;

export function normalizeBookmarkSearch(value: string): string {
  return value
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase("en-US");
}

export const ProjectBookmarkStateSchema = z.enum(["active", "archived"]);
export const ProjectBookmarkActorSchema = ProjectVideoReviewActorSchema;
export const ProjectBookmarkSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    videoId: IdSchema,
    sourceTimeMs: z.number().int().nonnegative(),
    title: z.string().trim().min(1).max(120).optional(),
    note: z.string().trim().min(1).max(4_000).optional(),
    state: ProjectBookmarkStateSchema,
    version: z.number().int().positive(),
    createdBy: ProjectBookmarkActorSchema,
    updatedBy: ProjectBookmarkActorSchema,
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
    source: z
      .object({
        youtubeVideoId: z.string().min(1),
        canonicalUrl: z.url(),
        title: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

export const ProjectBookmarkQuerySchema = z
  .object({
    scope: z.enum(["video", "project"]).default("video"),
    videoId: IdSchema.optional(),
    state: z.enum(["active", "archived", "all"]).default("active"),
    search: z.string().trim().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(2_048).optional(),
  })
  .strict()
  .superRefine((query, context) => {
    if (query.scope === "video" && !query.videoId) {
      context.addIssue({
        code: "custom",
        path: ["videoId"],
        message: "Video scope requires a video ID.",
      });
    }
  });

export const ProjectBookmarkPageSchema = z.object({
  projectId: IdSchema,
  items: z.array(ProjectBookmarkSchema).max(100),
  nextCursor: z.string().optional(),
});

export const CreateProjectBookmarkRequestSchema = z
  .object({
    videoId: IdSchema,
    sourceTimeMs: z.number().int().nonnegative(),
    title: z.string().trim().min(1).max(120).optional(),
    note: z.string().trim().min(1).max(4_000).optional(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const UpdateProjectBookmarkRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(120).nullable().optional(),
    note: z.string().trim().min(1).max(4_000).nullable().optional(),
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict()
  .refine((value) => value.title !== undefined || value.note !== undefined, {
    message: "A bookmark update must change title or note.",
  });

export const ChangeProjectBookmarkStateRequestSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const ProjectBookmarkMutationResponseSchema = z.object({
  bookmark: ProjectBookmarkSchema,
});

export const TranscriptionItemStateSchema = z.enum([
  "draft",
  "preflight",
  "needs_language_confirmation",
  "queued",
  "resolving",
  "acquiring",
  "transcribing",
  "translating",
  "aligning",
  "uploading",
  "canceling",
  "ready_for_review",
  "blocked",
  "failed",
  "canceled",
]);

// Waiting (including language/remediation gates) and running work can be canceled.
export const cancelableTranscriptionItemStates = [
  "needs_language_confirmation",
  "blocked",
  "queued",
  "resolving",
  "acquiring",
  "transcribing",
  "translating",
  "aligning",
  "uploading",
] as const satisfies readonly z.infer<typeof TranscriptionItemStateSchema>[];

export function isTranscriptionItemCancelable(
  state: z.infer<typeof TranscriptionItemStateSchema>,
): boolean {
  return cancelableTranscriptionItemStates.some(
    (eligible) => eligible === state,
  );
}

export const OfflineProjectBookmarkCommandTypeSchema = z.enum([
  "bookmark.create.v1",
  "bookmark.update.v1",
  "bookmark.archive.v1",
  "bookmark.restore.v1",
]);

export const OfflineProjectBookmarkCommandSchema = z
  .object({
    outboxId: IdSchema,
    commandType: OfflineProjectBookmarkCommandTypeSchema,
    bookmarkId: IdSchema.optional(),
    videoId: IdSchema.optional(),
    sourceTimeMs: z.number().int().nonnegative().optional(),
    title: z.string().trim().min(1).max(120).nullable().optional(),
    note: z.string().trim().min(1).max(4_000).nullable().optional(),
    expectedVersion: z.number().int().positive().optional(),
    state: z.enum(["queued", "conflict"]),
    code: z.string().trim().min(1).max(160).optional(),
    createdAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((command, context) => {
    if (command.state === "conflict" && !command.code) {
      context.addIssue({
        code: "custom",
        path: ["code"],
        message: "A bookmark conflict requires a bounded conflict code.",
      });
    }
    if (command.state === "queued" && command.code) {
      context.addIssue({
        code: "custom",
        path: ["code"],
        message: "A queued bookmark command cannot carry a conflict code.",
      });
    }
  });

export const LocalProjectBookmarkPageSchema = ProjectBookmarkPageSchema.extend({
  freshness: z.enum(["fresh", "stale"]),
  cachedAt: UtcTimestampSchema,
  outbox: z.array(OfflineProjectBookmarkCommandSchema).max(100),
}).strict();

export const OfflineProjectBookmarkMutationResultSchema = z.discriminatedUnion(
  "state",
  [
    z
      .object({
        state: z.literal("applied"),
        outboxId: IdSchema,
        bookmark: ProjectBookmarkSchema,
      })
      .strict(),
    z
      .object({
        state: z.literal("queued"),
        outboxId: IdSchema,
        command: OfflineProjectBookmarkCommandSchema,
      })
      .strict(),
    z
      .object({
        state: z.literal("conflict"),
        outboxId: IdSchema,
        command: OfflineProjectBookmarkCommandSchema,
      })
      .strict(),
  ],
);

export const OfflineProjectBookmarkReplayResultSchema = z
  .object({
    applied: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    conflicts: z.number().int().nonnegative(),
  })
  .strict();

export const ProjectKeywordScanAliasInputSchema = z
  .object({
    keywordId: IdSchema,
    aliasId: IdSchema,
    language: LanguageTagSchema,
    phrase: z.string().trim().min(1).max(160),
  })
  .strict();

export const ProjectKeywordMatchEvidenceSchema = z
  .object({
    keywordId: IdSchema,
    aliasId: IdSchema,
    trackId: IdSchema,
    language: LanguageTagSchema,
    segmentIds: z.array(IdSchema).min(1).max(20),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    timingPrecision: z.enum(["word", "cue", "estimated"]),
    context: z.string().trim().min(1).max(500),
  })
  .strict()
  .refine((evidence) => evidence.endMs > evidence.startMs, {
    message: "Keyword evidence end must be after its start.",
  });

export const ProjectKeywordOccurrenceSchema = z
  .object({
    id: IdSchema,
    keywordId: IdSchema,
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    timingPrecision: z.enum(["word", "cue", "estimated"]),
    evidence: z.array(ProjectKeywordMatchEvidenceSchema).min(1).max(50),
  })
  .strict()
  .refine((occurrence) => occurrence.endMs > occurrence.startMs, {
    message: "Keyword occurrence end must be after its start.",
  });

export const ProjectKeywordOccurrenceCountSchema = z
  .object({
    keywordId: IdSchema,
    occurrenceCount: z.number().int().positive().max(50_000),
  })
  .strict();

export const ProjectKeywordMatchArtifactSchema = z
  .object({
    schemaVersion: z.literal(ProjectKeywordScannerSchemaVersion),
    projectId: IdSchema,
    projectVideoId: IdSchema,
    transcriptVersionId: IdSchema,
    keywordSetVersion: z.number().int().positive(),
    scannerSchemaVersion: z.literal(ProjectKeywordScannerSchemaVersion),
    occurrences: z.array(ProjectKeywordOccurrenceSchema).max(50_000),
  })
  .strict();

export const ProjectKeywordMatchArtifactDescriptorSchema = z
  .object({
    objectKey: z.string().trim().min(1).max(1_024),
    objectVersionId: z.string().trim().min(1).max(1_024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    sizeBytes: z.number().int().nonnegative().max(50_000_000),
    schemaVersion: z.literal(ProjectKeywordScannerSchemaVersion),
  })
  .strict();

export const ProjectKeywordScanStatusSchema = z.enum([
  "not_scanned",
  "waiting_for_transcript",
  "queued",
  "scanning",
  "current",
  "stale",
  "failed",
]);

export const ProjectKeywordScanCompletedResultSchema = z
  .object({
    scanId: IdSchema,
    transcriptVersionId: IdSchema,
    keywordSetVersion: z.number().int().positive(),
    scannerSchemaVersion: z.literal(ProjectKeywordScannerSchemaVersion),
    occurrenceCount: z.number().int().nonnegative().max(50_000),
    matchedKeywordCount: z.number().int().nonnegative().max(200),
    keywordCounts: z
      .array(ProjectKeywordOccurrenceCountSchema)
      .max(200)
      .optional(),
    approvedKeywordCount: z.number().int().nonnegative().max(200),
    durationMs: z.number().int().positive().optional(),
    matchesPerMinute: z.number().nonnegative().finite().optional(),
    artifact: ProjectKeywordMatchArtifactDescriptorSchema,
    completedAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((result, context) => {
    if (
      result.keywordCounts &&
      (new Set(result.keywordCounts.map((entry) => entry.keywordId)).size !==
        result.keywordCounts.length ||
        result.keywordCounts.length !== result.matchedKeywordCount ||
        result.keywordCounts.reduce(
          (total, entry) => total + entry.occurrenceCount,
          0,
        ) !== result.occurrenceCount)
    ) {
      context.addIssue({
        code: "custom",
        path: ["keywordCounts"],
        message: "Keyword counts must exactly match the scan aggregates.",
      });
    }
  });

export const ProjectKeywordScanSummarySchema = z
  .object({
    projectId: IdSchema,
    projectVideoId: IdSchema,
    scanId: IdSchema.optional(),
    status: ProjectKeywordScanStatusSchema,
    transcriptVersionId: IdSchema.optional(),
    keywordSetVersion: z.number().int().positive(),
    scannerSchemaVersion: z.literal(ProjectKeywordScannerSchemaVersion),
    occurrenceCount: z.number().int().nonnegative().max(50_000).optional(),
    matchedKeywordCount: z.number().int().nonnegative().max(200).optional(),
    keywordCounts: z
      .array(ProjectKeywordOccurrenceCountSchema)
      .max(200)
      .optional(),
    approvedKeywordCount: z.number().int().nonnegative().max(200),
    durationMs: z.number().int().positive().optional(),
    matchesPerMinute: z.number().nonnegative().finite().optional(),
    artifact: ProjectKeywordMatchArtifactDescriptorSchema.optional(),
    completedAt: UtcTimestampSchema.optional(),
    error: z
      .object({
        code: z.string().trim().min(1).max(120),
        message: z.string().trim().min(1).max(500),
      })
      .strict()
      .optional(),
    priorResult: ProjectKeywordScanCompletedResultSchema.optional(),
  })
  .strict()
  .superRefine((summary, context) => {
    const completed =
      summary.status === "current" || summary.status === "stale";
    const completedFields =
      summary.occurrenceCount !== undefined &&
      summary.matchedKeywordCount !== undefined &&
      summary.artifact !== undefined &&
      summary.completedAt !== undefined;
    const anyCompletedField =
      summary.occurrenceCount !== undefined ||
      summary.matchedKeywordCount !== undefined ||
      summary.keywordCounts !== undefined ||
      summary.artifact !== undefined ||
      summary.completedAt !== undefined;
    if ((completed && !completedFields) || (!completed && anyCompletedField)) {
      context.addIssue({
        code: "custom",
        message:
          "Current or stale keyword scans require complete artifact evidence.",
      });
    }
    if ((summary.status === "failed") !== (summary.error !== undefined)) {
      context.addIssue({
        code: "custom",
        message: "Only failed keyword scans carry bounded error evidence.",
      });
    }
    if (
      summary.keywordCounts &&
      (new Set(summary.keywordCounts.map((entry) => entry.keywordId)).size !==
        summary.keywordCounts.length ||
        summary.keywordCounts.length !== summary.matchedKeywordCount ||
        summary.keywordCounts.reduce(
          (total, entry) => total + entry.occurrenceCount,
          0,
        ) !== summary.occurrenceCount)
    ) {
      context.addIssue({
        code: "custom",
        path: ["keywordCounts"],
        message: "Keyword counts must exactly match the scan aggregates.",
      });
    }
    if (
      summary.priorResult &&
      !["queued", "scanning", "failed"].includes(summary.status)
    ) {
      context.addIssue({
        code: "custom",
        path: ["priorResult"],
        message:
          "Prior keyword evidence is exposed only while a replacement is queued, scanning, or failed.",
      });
    }
    const hasPersistedScan = ![
      "not_scanned",
      "waiting_for_transcript",
    ].includes(summary.status);
    if (hasPersistedScan !== (summary.scanId !== undefined)) {
      context.addIssue({
        code: "custom",
        path: ["scanId"],
        message: "Persisted keyword scan states require their stable scan ID.",
      });
    }
  });

export const ProjectKeywordScanJobSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    projectVideoId: IdSchema,
    transcriptVersionId: IdSchema,
    keywordSetVersion: z.number().int().positive(),
    scannerSchemaVersion: z.literal(ProjectKeywordScannerSchemaVersion),
    state: z.enum(["queued", "scanning", "completed", "failed"]),
    attempt: z.number().int().nonnegative(),
    approvedKeywordCount: z.number().int().nonnegative().max(200),
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
  })
  .strict();

export const ClaimProjectKeywordScanRequestSchema = z
  .object({
    leaseSeconds: z.number().int().min(30).max(3_600),
  })
  .strict();

export const ProjectKeywordScanClaimSchema = z
  .object({
    job: ProjectKeywordScanJobSchema,
    workerId: IdSchema,
    attempt: z.number().int().positive(),
    claimedAt: UtcTimestampSchema,
    heartbeatAt: UtcTimestampSchema,
    expiresAt: UtcTimestampSchema,
  })
  .strict();

export const HeartbeatProjectKeywordScanRequestSchema = z
  .object({
    attempt: z.number().int().positive(),
    leaseSeconds: z.number().int().min(30).max(3_600),
  })
  .strict();

export const GetProjectKeywordScanInputRequestSchema = z
  .object({
    attempt: z.number().int().positive(),
  })
  .strict();

export const FinalizeProjectKeywordScanRequestSchema = z
  .object({
    attempt: z.number().int().positive(),
    artifact: ProjectKeywordMatchArtifactDescriptorSchema,
    occurrenceCount: z.number().int().nonnegative().max(50_000),
    matchedKeywordCount: z.number().int().nonnegative().max(200),
    keywordCounts: z.array(ProjectKeywordOccurrenceCountSchema).max(200),
    durationMs: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine((result, context) => {
    if (
      new Set(result.keywordCounts.map((entry) => entry.keywordId)).size !==
        result.keywordCounts.length ||
      result.keywordCounts.length !== result.matchedKeywordCount ||
      result.keywordCounts.reduce(
        (total, entry) => total + entry.occurrenceCount,
        0,
      ) !== result.occurrenceCount
    ) {
      context.addIssue({
        code: "custom",
        path: ["keywordCounts"],
        message: "Keyword counts must exactly match the scan aggregates.",
      });
    }
  });

export const FailProjectKeywordScanRequestSchema = z
  .object({
    attempt: z.number().int().positive(),
    error: z
      .object({
        code: z.string().trim().min(1).max(120),
        message: z.string().trim().min(1).max(500),
      })
      .strict(),
  })
  .strict();

export const CreateProjectKeywordScanArtifactUploadRequestSchema = z
  .object({
    attempt: z.number().int().positive(),
  })
  .strict();

export const ProjectKeywordScanArtifactUploadGrantSchema = z
  .object({
    scanId: IdSchema,
    objectKey: z.string().trim().min(1).max(1_024),
    uploadUrl: z.url(),
    expiresAt: UtcTimestampSchema,
  })
  .strict();

export const ProjectKeywordScanArtifactDownloadTargetSchema = z
  .object({
    scanId: IdSchema,
    artifact: ProjectKeywordMatchArtifactDescriptorSchema,
    downloadUrl: z.url(),
    expiresAt: UtcTimestampSchema,
  })
  .strict();

export const UpdateProjectLocalProcessingRequestSchema = z
  .object({
    state: ProjectLocalProcessingStateSchema,
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const UpdateProjectLocalProcessingResponseSchema =
  ProjectLocalProcessingStatusSchema.extend({
    enqueuedCount: z.number().int().min(0).max(50),
    remainingUnprocessedCount: z.number().int().nonnegative(),
  }).strict();

/** The legal basis one project uses its sources under. */
export const RightsBasisSchema = z.enum([
  "fair_use",
  "licensed_or_public_domain",
  "permission_on_file",
]);

/** The one sentence a person sees when the rights basis gate refuses. */
export const rightsBasisRequiredMessage =
  "A Producer must confirm this project's rights basis before paid online work or media export.";

/** Version 0 is not confirmed. Each confirmation or change adds a version. */
export const ProjectRightsBasisSchema = z
  .object({
    projectId: IdSchema,
    version: z.number().int().nonnegative(),
    state: z.enum(["not_confirmed", "confirmed"]),
    basis: RightsBasisSchema.optional(),
    confirmedBy: ProjectVideoReviewActorSchema.optional(),
    confirmedAt: UtcTimestampSchema.optional(),
    /** Exports requested under the current version. Retries are not counted. */
    exportsCovered: z.number().int().nonnegative(),
  })
  .strict()
  .refine(
    (value) => {
      const confirmed = value.state === "confirmed";
      return (
        value.version > 0 === confirmed &&
        [value.basis, value.confirmedBy, value.confirmedAt].every(
          (evidence) => (evidence !== undefined) === confirmed,
        )
      );
    },
    { message: "Rights basis evidence is present exactly when confirmed." },
  );

export const UpdateProjectRightsBasisRequestSchema = z
  .object({
    basis: RightsBasisSchema,
    expectedVersion: z.number().int().nonnegative(),
    expectedExportsCovered: z.number().int().nonnegative().optional(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const UpdateProjectRightsBasisResponseSchema =
  ProjectRightsBasisSchema.safeExtend({
    /** Exports covered by the previous basis when the command was saved. */
    previousExportsCovered: z.number().int().nonnegative(),
  });

export const UpdateOwnProjectVideoFlagRequestSchema = z
  .object({
    active: z.boolean(),
    expectedVersion: z.number().int().nonnegative(),
  })
  .strict();

export const ProjectVideoOwnFlagResponseSchema = z.object({
  projectId: IdSchema,
  videoId: IdSchema,
  flag: ProjectVideoOwnFlagSchema,
});

export const UpdateProjectVideoClaimRequestSchema = z
  .object({
    action: z.enum(["claim", "renew", "release"]),
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedClaimVersion: z.number().int().nonnegative(),
    leaseSeconds: z.number().int().min(60).max(900).optional(),
    takeoverConfirmed: z.boolean().optional(),
  })
  .strict()
  .superRefine((command, context) => {
    if (
      (command.action === "release" && command.leaseSeconds !== undefined) ||
      (command.action !== "claim" && command.takeoverConfirmed !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        message: "Claim command fields do not match the requested action.",
      });
    }
    if (command.action !== "release" && command.leaseSeconds === undefined) {
      context.addIssue({
        code: "custom",
        path: ["leaseSeconds"],
        message: "Claim and renew commands require a bounded lease.",
      });
    }
  });

export const ProjectVideoClaimResponseSchema = z.object({
  projectId: IdSchema,
  videoId: IdSchema,
  claim: ProjectVideoClaimSchema.optional(),
});

export const UpdateProjectVideoGovernanceRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedProjectVideoVersion: z.number().int().positive(),
    priority: ProjectVideoPrioritySchema.optional(),
    completionPolicy: ProjectVideoReviewCompletionPolicySchema.optional(),
  })
  .strict()
  .refine(
    (command) =>
      command.priority !== undefined || command.completionPolicy !== undefined,
    { message: "A priority or completion policy change is required." },
  );

export const ProjectVideoGovernanceResponseSchema = z.object({
  projectId: IdSchema,
  videoId: IdSchema,
  priority: ProjectVideoPrioritySchema,
  completionPolicy: ProjectVideoReviewCompletionPolicySchema,
  projectVideoVersion: z.number().int().positive(),
  updatedAt: UtcTimestampSchema,
});

export const BulkUpdateProjectVideoPriorityRequestSchema = z
  .object({
    priority: ProjectVideoPrioritySchema,
    items: z
      .array(
        z
          .object({
            videoId: IdSchema,
            expectedProjectVideoVersion: z.number().int().positive(),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict()
  .refine(
    (command) =>
      new Set(command.items.map((item) => item.videoId)).size ===
      command.items.length,
    { message: "A bulk priority command cannot repeat a video." },
  );

export const BulkUpdateProjectVideoPriorityResponseSchema = z.object({
  projectId: IdSchema,
  priority: ProjectVideoPrioritySchema,
  items: z.array(ProjectVideoGovernanceResponseSchema).min(1).max(50),
});

export const UpdateProjectVideoReviewRequestSchema = z
  .object({
    action: z.enum(["complete", "reopen"]),
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedCycleId: IdSchema,
    expectedCycleVersion: z.number().int().positive(),
    acknowledgeTranscriptUnavailable: z.boolean().optional(),
    reason: z.string().trim().min(1).max(1_000).optional(),
  })
  .strict()
  .superRefine((command, context) => {
    if (
      (command.action === "complete" && command.reason !== undefined) ||
      (command.action === "reopen" &&
        (command.reason === undefined ||
          command.acknowledgeTranscriptUnavailable !== undefined))
    ) {
      context.addIssue({
        code: "custom",
        message: "Review command fields do not match the requested action.",
      });
    }
  });

export const ProjectVideoReviewResponseSchema = z.object({
  projectId: IdSchema,
  videoId: IdSchema,
  review: ProjectVideoReviewCycleSchema,
});

export const UpdateProjectVideoTriageRequestSchema = z
  .object({
    action: z.enum(["dismiss", "restore"]),
    idempotencyKey: z.string().trim().min(1).max(512),
    items: z
      .array(
        z
          .object({
            videoId: IdSchema,
            expectedProjectVideoVersion: z.number().int().positive(),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    reason: z.string().trim().min(1).max(1_000).optional(),
  })
  .strict()
  .superRefine((command, context) => {
    if (
      new Set(command.items.map((item) => item.videoId)).size !==
      command.items.length
    ) {
      context.addIssue({
        code: "custom",
        path: ["items"],
        message: "A bulk triage command cannot repeat a video.",
      });
    }
    if (command.action === "restore" && command.reason !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["reason"],
        message: "Restore commands do not accept a dismissal reason.",
      });
    }
  });

export const ProjectVideoTriageResultSchema = z.object({
  videoId: IdSchema,
  projectVideoVersion: z.number().int().positive(),
  triage: ProjectVideoTriageSchema,
});

export const ProjectVideoTriageResponseSchema = z.object({
  projectId: IdSchema,
  items: z.array(ProjectVideoTriageResultSchema).min(1).max(50),
  cancellation: z.object({
    queuedJobsCanceled: z.number().int().nonnegative(),
    activeJobsRequested: z.number().int().nonnegative(),
    requestsRevoked: z.number().int().nonnegative(),
  }),
});

export const ProjectVideoActivityEventTypeSchema = z.enum([
  "review_completed",
  "review_reopened",
  "video_dismissed",
  "video_restored",
  "keyword_scan_completed",
]);

export const ProjectVideoActivityReceiptSchema = z.object({
  eventId: IdSchema,
  projectId: IdSchema,
  videoId: IdSchema,
  videoTitle: z.string().trim().min(1).max(500),
  eventType: ProjectVideoActivityEventTypeSchema,
  actor: ProjectVideoReviewActorSchema,
  reason: z.string().trim().min(1).max(1_000).optional(),
  state: z.enum(["unread", "seen"]),
  version: z.number().int().positive(),
  createdAt: UtcTimestampSchema,
  seenAt: UtcTimestampSchema.optional(),
});

export const ProjectVideoActivityQuerySchema = z
  .object({
    cursor: z.string().min(1).max(2_048).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
    state: z.enum(["all", "unread", "seen"]).default("all"),
  })
  .strict();

export const ProjectVideoActivityPageSchema = z.object({
  items: z.array(ProjectVideoActivityReceiptSchema).max(50),
  unreadCount: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).max(2_048).optional(),
});

export const MarkProjectVideoActivitySeenRequestSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            eventId: IdSchema,
            expectedVersion: z.number().int().positive(),
          })
          .strict(),
      )
      .min(1)
      .max(50),
  })
  .strict()
  .refine(
    (command) =>
      new Set(command.items.map((item) => item.eventId)).size ===
      command.items.length,
    { message: "A mark-seen command cannot repeat an event." },
  );

export const MarkProjectVideoActivitySeenResponseSchema = z.object({
  projectId: IdSchema,
  items: z.array(ProjectVideoActivityReceiptSchema).min(1).max(50),
});

/**
 * A closed, renderer-safe statement of the current language evidence state.
 * Provider claims remain distinct from an authorized resolution.
 */
export const LanguageDecisionStatusSchema = z.enum([
  "unverified",
  "confirmed",
  "conflict",
  "unknown",
  "mixed",
]);

export const LanguageDecisionBasisSchema = z.enum([
  "provider_metadata",
  "creator_metadata",
  "user_confirmation",
  "speech_detection",
  "manual_transcript",
]);

const LanguageEvidenceSourceSchema = z.enum([
  "creator_metadata",
  "caption",
  "speech_detection",
  "manual_transcript",
]);

const BoundedProviderSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(
    /^[a-z0-9](?:[a-z0-9.-]{0,158}[a-z0-9])?$/,
    "Provider identifiers must be bounded lowercase names, not paths or URLs.",
  );
export const ProviderLanguageEvidenceSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    videoId: IdSchema,
    source: LanguageEvidenceSourceSchema,
    provider: BoundedProviderSchema,
    reportedLanguage: LanguageTagSchema.optional(),
    trackFingerprint: Sha256Schema.optional(),
    captionKind: z.enum(["manual", "automatic"]).optional(),
    jobId: IdSchema.optional(),
    attempt: z.number().int().positive().optional(),
    createdAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((evidence, context) => {
    if ((evidence.jobId === undefined) !== (evidence.attempt === undefined)) {
      context.addIssue({
        code: "custom",
        path: [evidence.jobId === undefined ? "attempt" : "jobId"],
        message:
          "Worker language evidence must include both job ID and attempt.",
      });
    }
    if (evidence.source === "caption" && evidence.captionKind === undefined) {
      context.addIssue({
        code: "custom",
        path: ["captionKind"],
        message:
          "Caption evidence must identify whether it is manual or automatic.",
      });
    }
    if (evidence.source !== "caption" && evidence.captionKind !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["captionKind"],
        message: "Only caption evidence can include a caption kind.",
      });
    }
  });

export const ProjectVideoLanguageDecisionSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    videoId: IdSchema,
    decisionVersion: z.number().int().positive(),
    status: LanguageDecisionStatusSchema,
    basis: LanguageDecisionBasisSchema,
    resolvedLanguage: LanguageTagSchema.optional(),
    evidenceId: IdSchema.optional(),
    actorId: IdSchema,
    createdAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((decision, context) => {
    if (
      decision.status === "confirmed" &&
      decision.resolvedLanguage === undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["resolvedLanguage"],
        message: "A confirmed language decision must resolve a language.",
      });
    }
  });

/** Immutable decision identity carried by queued work and manifests. */
export const LanguageDecisionSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    decisionId: IdSchema,
    decisionVersion: z.number().int().positive(),
    status: LanguageDecisionStatusSchema,
    basis: LanguageDecisionBasisSchema,
    resolvedLanguage: LanguageTagSchema.optional(),
    evidenceId: IdSchema.optional(),
  })
  .strict()
  .superRefine((snapshot, context) => {
    if (
      snapshot.status === "confirmed" &&
      snapshot.resolvedLanguage === undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["resolvedLanguage"],
        message: "A confirmed language snapshot must resolve a language.",
      });
    }
  });

export const LanguageCapabilityReasonSchema = z.enum([
  "provider_not_configured",
  "language_not_supported",
  "capability_not_advertised",
  "provider_unavailable",
  "configuration_unknown",
]);

const LanguageCapabilityBaseSchema = z
  .object({
    provider: BoundedProviderSchema,
    operation: z.enum(["speech_to_text", "translation"]),
    sourceLanguage: LanguageTagSchema.optional(),
    targetLanguage: LanguageTagSchema.optional(),
    version: BoundedProviderSchema.optional(),
  })
  .strict();

export const LanguageCapabilityResultSchema = z.discriminatedUnion("state", [
  LanguageCapabilityBaseSchema.extend({ state: z.literal("supported") }),
  LanguageCapabilityBaseSchema.extend({
    state: z.literal("unsupported"),
    reason: LanguageCapabilityReasonSchema,
  }),
  LanguageCapabilityBaseSchema.extend({
    state: z.literal("unknown"),
    reason: LanguageCapabilityReasonSchema,
  }),
]);

export const LanguageGateRemediationReasonSchema = z.enum([
  "confirm_language",
  "resolve_conflict",
  "select_supported_provider",
  "none",
]);

export const LanguageGateStateSchema = z.enum([
  "ready",
  "needs_language_confirmation",
  "needs_transcript",
  "needs_translation",
]);

export const LanguageGateSchema = z
  .object({
    state: LanguageGateStateSchema,
    status: LanguageDecisionStatusSchema,
    creatorReportedLanguage: LanguageTagSchema.optional(),
    providerEvidence: ProviderLanguageEvidenceSchema.optional(),
    decision: ProjectVideoLanguageDecisionSchema.optional(),
    speechCapability: LanguageCapabilityResultSchema.optional(),
    translationCapability: LanguageCapabilityResultSchema.optional(),
    remediationReason: LanguageGateRemediationReasonSchema,
  })
  .strict()
  .superRefine((gate, context) => {
    if (gate.state === "ready" && gate.status === "conflict") {
      context.addIssue({
        code: "custom",
        path: ["status"],
        message: "A conflicting language decision cannot pass the gate.",
      });
    }
    if (gate.state === "ready" && gate.remediationReason !== "none") {
      context.addIssue({
        code: "custom",
        path: ["remediationReason"],
        message: "A ready language gate cannot require remediation.",
      });
    }
    if (gate.state !== "ready" && gate.remediationReason === "none") {
      context.addIssue({
        code: "custom",
        path: ["remediationReason"],
        message: "An actionable language gate must provide remediation.",
      });
    }
  });

export const CreateProjectVideoLanguageDecisionRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedDecisionVersion: z.number().int().nonnegative(),
    resolvedLanguage: LanguageTagSchema,
    basis: z.literal("user_confirmation"),
    evidenceId: IdSchema.optional(),
    batchItemId: IdSchema.optional(),
    expectedBatchItemVersion: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine((command, context) => {
    if (
      (command.batchItemId === undefined) !==
      (command.expectedBatchItemVersion === undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: [
          command.batchItemId === undefined
            ? "expectedBatchItemVersion"
            : "batchItemId",
        ],
        message:
          "Batch-item language confirmation requires both item ID and expected version.",
      });
    }
  });

export const ProjectVideoLanguageDecisionResponseSchema = z
  .object({
    decision: ProjectVideoLanguageDecisionSchema,
    gate: LanguageGateSchema,
  })
  .strict();

export const WorkerObserveLanguageEvidenceRequestSchema = z
  .object({
    attempt: z.number().int().positive(),
    evidence: ProviderLanguageEvidenceSchema,
    speechCapability: LanguageCapabilityResultSchema.optional(),
    translationCapability: LanguageCapabilityResultSchema.optional(),
  })
  .strict()
  .superRefine((request, context) => {
    if (request.evidence.attempt !== request.attempt) {
      context.addIssue({
        code: "custom",
        path: ["evidence", "attempt"],
        message: "Observed evidence attempt must match the worker request.",
      });
    }
  });

export const WorkerObserveLanguageEvidenceResponseSchema = z
  .object({
    evidence: ProviderLanguageEvidenceSchema,
    gate: LanguageGateSchema,
  })
  .strict();

export const TranscriptSegmentSchema = z
  .object({
    id: IdSchema,
    trackId: IdSchema,
    ordinal: z.number().int().nonnegative(),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    text: z.string().trim().min(1),
  })
  .refine((segment) => segment.endMs > segment.startMs, {
    message: "Transcript segment end must be after its start.",
  });

export const TranscriptTokenSchema = z
  .object({
    id: IdSchema,
    segmentId: IdSchema,
    ordinal: z.number().int().nonnegative(),
    text: z.string().min(1),
    startMs: z.number().int().nonnegative().optional(),
    endMs: z.number().int().positive().optional(),
    /** Caption start is source-reported; only the end was derived. */
    endTiming: z.literal("derived").optional(),
    timingConfidence: z.number().min(0).max(1).optional(),
    alignmentStatus: z.enum(["acoustic", "unaligned"]).optional(),
  })
  .refine(
    (token) =>
      token.startMs === undefined ||
      token.endMs === undefined ||
      token.endMs > token.startMs,
    { message: "Transcript token end must be after its start." },
  )
  .refine(
    (token) =>
      token.endTiming !== "derived" ||
      (token.startMs !== undefined && token.endMs !== undefined),
    { message: "Derived token ends require a start and end." },
  )
  .refine(
    (token) =>
      token.alignmentStatus !== "acoustic" ||
      (token.startMs !== undefined &&
        token.endMs !== undefined &&
        token.endTiming === undefined),
    { message: "Acoustic alignment requires measured token bounds." },
  )
  .refine(
    (token) =>
      token.alignmentStatus !== "unaligned" ||
      (token.startMs === undefined &&
        token.endMs === undefined &&
        token.endTiming === undefined),
    { message: "Unaligned tokens cannot carry timing bounds." },
  );

const TokenIdPattern = z.regexes.uuid();
const optionalTime = (value: unknown, least: number) =>
  value === undefined ||
  (Number.isSafeInteger(value) && Number(value) >= least);

/** True only for a word `TranscriptTokenSchema` accepts unchanged, checked some
 * twenty times faster (#777). A word it does not recognise is not an error: it
 * goes to the schema, which alone refuses. A randomized test compares the two,
 * so a rule added to the schema must be added here. */
export function isKnownValidToken(token: Record<string, unknown>): boolean {
  const { id, segmentId, ordinal, text, startMs, endMs } = token;
  const { endTiming, timingConfidence, alignmentStatus } = token;
  const timed = startMs !== undefined && endMs !== undefined;
  return (
    typeof id === "string" &&
    TokenIdPattern.test(id) &&
    typeof segmentId === "string" &&
    TokenIdPattern.test(segmentId) &&
    Number.isSafeInteger(ordinal) &&
    Number(ordinal) >= 0 &&
    typeof text === "string" &&
    text.length > 0 &&
    optionalTime(startMs, 0) &&
    optionalTime(endMs, 1) &&
    (!timed || Number(endMs) > Number(startMs)) &&
    (endTiming === undefined || (endTiming === "derived" && timed)) &&
    (timingConfidence === undefined ||
      (typeof timingConfidence === "number" &&
        timingConfidence >= 0 &&
        timingConfidence <= 1)) &&
    (alignmentStatus === undefined ||
      (alignmentStatus === "acoustic" && timed && endTiming === undefined) ||
      (alignmentStatus === "unaligned" &&
        startMs === undefined &&
        endMs === undefined &&
        endTiming === undefined))
  );
}

export const NormalizedTranscriptSchema = z.object({
  track: TranscriptTrackSchema,
  segments: z.array(TranscriptSegmentSchema),
  tokens: z.array(TranscriptTokenSchema).default([]),
});

const SpeechTranscriptFields = {
  language: LanguageTagSchema,
  model: z.string().trim().min(1).max(160),
  segments: z
    .array(
      z.strictObject({
        startMs: z.number().int().nonnegative().max(MaxAudioDurationMs),
        endMs: z.number().int().positive().max(MaxAudioDurationMs),
        text: z.string().trim().min(1).max(100_000),
      }),
    )
    .min(1)
    .max(10_000),
};

function hasValidSpeechSegments({
  segments,
}: {
  segments: z.infer<typeof SpeechTranscriptFields.segments>;
}) {
  let characters = 0;
  return segments.every((segment, index) => {
    characters += segment.text.length;
    return (
      characters <= 100_000 &&
      !segment.text.includes("\0") &&
      segment.endMs > segment.startMs &&
      segment.startMs >= (segments[index - 1]?.startMs ?? 0)
    );
  });
}

const speechTimingError =
  "Speech transcript is too large or has invalid timing.";
export const AudioSpeechTranscriptSchema = z
  .strictObject({
    audioSha256: Sha256Schema,
    ...SpeechTranscriptFields,
  })
  .refine(hasValidSpeechSegments, speechTimingError);

export type AudioSpeechTranscript = z.infer<typeof AudioSpeechTranscriptSchema>;

// Recognition leases are opaque capabilities returned only to the claimant.
// Renew every 30 seconds; the catalog's lease is valid for two minutes.
export const AudioTranscriptRenewIntervalMs = 30_000;
/** A refusal ends the claim; a passing outage does not until it could lapse. */
export function audioLeaseLost(error: unknown, renewedAt: number) {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return (
    (typeof status === "number" && [401, 403, 404, 409].includes(status)) ||
    Date.now() - renewedAt >= 120_000 - AudioTranscriptRenewIntervalMs
  );
}

export const AudioTranscriptIdentitySchema = z.strictObject({
  origin: z.enum(["file", "url"]),
  audioSha256: Sha256Schema,
  durationMs: z.number().int().positive().max(MaxAudioDurationMs),
});
export type AudioTranscriptIdentity = z.infer<
  typeof AudioTranscriptIdentitySchema
>;

export const AudioTranscriptStatusSchema = z.strictObject({
  state: z.enum(["pending", "ready", "no_speech", "unavailable"]),
  attempt: z.number().int().nonnegative(),
  active: z.boolean(),
});
export type AudioTranscriptStatus = z.infer<typeof AudioTranscriptStatusSchema>;

export const AudioTranscriptClaimRequestSchema =
  AudioTranscriptIdentitySchema.extend({
    retry: z.boolean().default(false),
  });
export const AudioTranscriptLeaseSchema = AudioTranscriptIdentitySchema.extend({
  token: z.uuid(),
});
export type AudioTranscriptLease = z.infer<typeof AudioTranscriptLeaseSchema>;
export const AudioTranscriptClaimSchema = z.strictObject({
  status: AudioTranscriptStatusSchema,
  lease: AudioTranscriptLeaseSchema.nullable(),
});
export type AudioTranscriptClaim = z.infer<typeof AudioTranscriptClaimSchema>;

export const AudioTranscriptCompletionSchema = z.discriminatedUnion("outcome", [
  AudioTranscriptLeaseSchema.extend({
    outcome: z.literal("ready"),
    transcript: AudioSpeechTranscriptSchema,
  }),
  AudioTranscriptLeaseSchema.extend({ outcome: z.literal("no_speech") }),
  AudioTranscriptLeaseSchema.extend({ outcome: z.literal("unavailable") }),
  AudioTranscriptLeaseSchema.extend({ outcome: z.literal("deferred") }),
]);
export type AudioTranscriptCompletion = z.infer<
  typeof AudioTranscriptCompletionSchema
>;

export const LocalVideoTranscriptSchema = z
  .strictObject({
    original: LocalFileIdentitySchema,
    timingPrecision: z.literal("cue"),
    ...SpeechTranscriptFields,
  })
  .refine(hasValidSpeechSegments, speechTimingError);
export type LocalVideoTranscript = z.infer<typeof LocalVideoTranscriptSchema>;

export const PublishedEnglishTranscriptSchema = z.object({
  transcriptVersionId: IdSchema,
  transcript: NormalizedTranscriptSchema,
});

// A read-only publication snapshot; omitted tracks are unavailable for logging.
export const PublishedClipEvidenceTracksSchema = z
  .strictObject({
    transcriptVersionId: IdSchema,
    preferredLanguage: LanguageTagSchema,
    english: NormalizedTranscriptSchema,
    original: NormalizedTranscriptSchema.optional(),
    preferred: NormalizedTranscriptSchema.optional(),
    preferredTranslationVersionId: IdSchema.optional(),
  })
  .refine(
    (value) =>
      (value.preferred === undefined) ===
      (value.preferredTranslationVersionId === undefined),
    "Preferred evidence must name its publication.",
  );

export type PublishedClipEvidenceTracks = z.infer<
  typeof PublishedClipEvidenceTracksSchema
>;

/** The same publication for `?form=compact` (#777): an English video's words
 * once, and every track's words as columns instead of one object each. */
const CompactColumnSchema = z.custom<unknown[]>(Array.isArray);
const CompactWordsSchema = z.object({
  /** The caption of each run of words, by position in `segments` or, when it
   * is not there, by ID; and how many words follow. */
  runs: z.array(
    z.tuple([
      z.union([z.number().int().nonnegative(), IdSchema]),
      z.number().int().positive(),
    ]),
  ),
  id: CompactColumnSchema,
  ordinal: CompactColumnSchema,
  text: CompactColumnSchema,
  startMs: CompactColumnSchema,
  endMs: CompactColumnSchema,
  endTiming: CompactColumnSchema.optional(),
  timingConfidence: CompactColumnSchema.optional(),
  alignmentStatus: CompactColumnSchema.optional(),
});
const CompactTrackSchema = z.object({
  track: z.unknown(),
  segments: z.array(z.unknown()),
  words: CompactWordsSchema,
});
const compactOptionalColumns = [
  "endTiming",
  "timingConfidence",
  "alignmentStatus",
] as const;

function compactTrack({ track, segments, tokens }: NormalizedTranscript) {
  const positions = new Map(segments.map(({ id }, index) => [id, index]));
  const runs: [number | string, number][] = [];
  let previous: string | undefined;
  for (const { segmentId } of tokens) {
    if (segmentId === previous) runs[runs.length - 1]![1] += 1;
    else runs.push([positions.get(segmentId) ?? segmentId, 1]);
    previous = segmentId;
  }
  return {
    track,
    segments,
    words: {
      runs,
      id: tokens.map((token) => token.id),
      ordinal: tokens.map((token) => token.ordinal),
      text: tokens.map((token) => token.text),
      startMs: tokens.map((token) => token.startMs ?? null),
      endMs: tokens.map((token) => token.endMs ?? null),
      ...Object.fromEntries(
        compactOptionalColumns
          .filter((name) => tokens.some((token) => token[name] !== undefined))
          .map((name) => [name, tokens.map((token) => token[name] ?? null)]),
      ),
    },
  };
}

/** Validates a publication as it is read today, then encodes it. The original
 * is sent as "english" only when the caller holds one track for both. */
export function encodeCompactClipEvidence(input: PublishedClipEvidenceTracks) {
  const { original, ...withoutOriginal } = input;
  const shared = original !== undefined && original === input.english;
  const published = PublishedClipEvidenceTracksSchema.parse(
    shared ? withoutOriginal : input,
  );
  return {
    ...published,
    form: "compact" as const,
    english: compactTrack(published.english),
    ...(shared
      ? { original: "english" as const }
      : published.original
        ? { original: compactTrack(published.original) }
        : {}),
    ...(published.preferred
      ? { preferred: compactTrack(published.preferred) }
      : {}),
  };
}

/** The normal form of a compact track, not yet validated. */
const ExpandedTrackSchema = CompactTrackSchema.transform(
  ({ track, segments, words }, context) => {
    const { runs, ...columns } = words;
    const count = columns.id.length;
    // Checked first, so what is built is bounded by what was received.
    let named = 0;
    for (const [, length] of runs) named += length;
    if (
      named !== count ||
      Object.values(columns).some((column) => column && column.length !== count)
    ) {
      context.addIssue({
        code: "custom",
        path: ["words"],
        message: "Transcript word columns do not match.",
      });
      return z.NEVER;
    }
    const { id, ordinal, text, startMs, endMs } = columns;
    const optional = compactOptionalColumns.flatMap((name) => {
      const column = columns[name];
      return column ? [{ name, column }] : [];
    });
    const tokens: Record<string, unknown>[] = [];
    let known = true;
    for (const [caption, length] of runs) {
      const segmentId =
        typeof caption === "string"
          ? caption
          : (segments[caption] as { id?: unknown } | null | undefined)?.id;
      for (let end = tokens.length + length; tokens.length < end;) {
        const i = tokens.length;
        const token: Record<string, unknown> = {
          id: id[i],
          segmentId,
          ordinal: ordinal[i],
          text: text[i],
        };
        // Null is never a value of its own: the word has none.
        if (startMs[i] !== null) token.startMs = startMs[i];
        if (endMs[i] !== null) token.endMs = endMs[i];
        for (const { name, column } of optional)
          if (column[i] !== null) token[name] = column[i];
        known &&= isKnownValidToken(token);
        tokens.push(token);
      }
    }
    return { track, segments, tokens, known };
  },
);
const ExpandedClipEvidenceSchema = z
  .looseObject({
    form: z.literal("compact"),
    english: ExpandedTrackSchema,
    original: z.union([z.literal("english"), ExpandedTrackSchema]).optional(),
    preferred: ExpandedTrackSchema.optional(),
  })
  .transform(({ form: _form, ...publication }) => publication);

/** Words already known to be valid are put back after the rest is validated.
 * If any is not, the schema checks them all and says what is wrong. */
function setKnownTokensAside(value: unknown) {
  const { known, ...track } = value as z.infer<typeof ExpandedTrackSchema>;
  return known
    ? { track: { ...track, tokens: [] }, tokens: track.tokens }
    : { track, tokens: undefined };
}

/** Reads either form. Every distinct track passes the same full validation,
 * once; a track sent once is then the same object in both places. */
export const ClipEvidenceTracksResponseSchema = z
  .unknown()
  .transform((input, context): PublishedClipEvidenceTracks => {
    const fail = (error: z.ZodError) => {
      for (const issue of error.issues)
        context.addIssue({
          code: "custom",
          path: [...issue.path],
          message: issue.message,
        });
      return z.NEVER;
    };
    if (
      typeof input !== "object" ||
      input === null ||
      !("form" in input) ||
      input.form !== "compact"
    ) {
      const full = PublishedClipEvidenceTracksSchema.safeParse(input);
      return full.success ? full.data : fail(full.error);
    }
    const expanded = ExpandedClipEvidenceSchema.safeParse(input);
    if (!expanded.success) return fail(expanded.error);
    const { english, original, preferred, ...rest } = expanded.data;
    const parts = {
      english: setKnownTokensAside(english),
      ...(original && original !== "english"
        ? { original: setKnownTokensAside(original) }
        : {}),
      ...(preferred ? { preferred: setKnownTokensAside(preferred) } : {}),
    };
    const parsed = PublishedClipEvidenceTracksSchema.safeParse({
      ...rest,
      ...Object.fromEntries(
        Object.entries(parts).map(([name, { track }]) => [name, track]),
      ),
    });
    if (!parsed.success) return fail(parsed.error);
    const published = parsed.data;
    for (const [name, { tokens }] of Object.entries(parts))
      if (tokens)
        published[name as keyof typeof parts]!.tokens =
          tokens as TranscriptToken[];
    return original === "english"
      ? { ...published, original: published.english }
      : published;
  });

/** What identifies a clip-evidence publication, without its transcripts. */
export const ClipEvidenceVersionSchema = z.strictObject({
  transcriptVersionId: IdSchema,
  preferredLanguage: LanguageTagSchema,
  /** Active translations of that version into the preferred language. */
  translationVersionIds: z.array(IdSchema),
});
export type ClipEvidenceVersion = z.infer<typeof ClipEvidenceVersionSchema>;

/** Versions are immutable, so a match means a new download would be the same.
 * A publication without its original may since have become complete. */
export function isCurrentClipEvidence(
  published: PublishedClipEvidenceTracks,
  version: ClipEvidenceVersion,
): boolean {
  const translation = published.preferredTranslationVersionId;
  return (
    published.original !== undefined &&
    published.transcriptVersionId === version.transcriptVersionId &&
    published.preferredLanguage === version.preferredLanguage &&
    version.translationVersionIds.length === (translation ? 1 : 0) &&
    version.translationVersionIds[0] === translation
  );
}

export const TranscriptSelectionSchema = z
  .object({
    // Missing only for historical payload compatibility; every new producer
    // emits the explicit discriminant.
    selectionType: z.literal("transcript_range").optional(),
    trackId: IdSchema,
    transcriptVersion: z.number().int().positive(),
    firstSegmentId: IdSchema,
    lastSegmentId: IdSchema,
    firstTokenId: IdSchema.optional(),
    lastTokenId: IdSchema.optional(),
    transcriptStartMs: z.number().int().nonnegative(),
    transcriptEndMs: z.number().int().positive(),
    exportStartMs: z.number().int().nonnegative(),
    exportEndMs: z.number().int().positive(),
    text: z.string().trim().min(1),
    timingPrecision: TimingPrecisionSchema,
    endTiming: z.literal("derived").optional(),
  })
  .refine(
    (selection) => selection.transcriptEndMs > selection.transcriptStartMs,
    {
      message: "Transcript selection end must be after its start.",
    },
  )
  .refine(
    (selection) => selection.exportStartMs <= selection.transcriptStartMs,
    {
      message: "Export start must include the transcript selection.",
    },
  )
  .refine((selection) => selection.exportEndMs >= selection.transcriptEndMs, {
    message: "Export end must include the transcript selection.",
  })
  .refine(
    (selection) =>
      selection.endTiming !== "derived" ||
      (selection.timingPrecision === "estimated" &&
        selection.firstTokenId !== undefined &&
        selection.lastTokenId !== undefined),
    {
      message: "Derived selection ends require estimated token bounds.",
    },
  );

export const NoSpeechAttestationSchema = z
  .object({
    schemaVersion: z.literal(1),
    actor: z
      .object({
        id: IdSchema,
        handle: UserHandleSchema,
        displayName: z.string().trim().min(1).max(160),
      })
      .strict(),
    attestedAt: UtcTimestampSchema,
  })
  .strict();

export const PlayerTimeRangeSelectionSchema = z
  .object({
    selectionType: z.literal("player_time_range"),
    sourceStartMs: z.number().int().nonnegative(),
    sourceEndMs: z.number().int().positive(),
    exportStartMs: z.number().int().nonnegative(),
    exportEndMs: z.number().int().positive(),
    origin: z.literal("manual_player"),
    speechStatus: z.enum(["speech", "no_speech", "transcript_unavailable"]),
    transcriptAttachment: TranscriptSelectionSchema.optional(),
    noSpeechAttestation: NoSpeechAttestationSchema.optional(),
    // Explicitly absent transcript-only fields keep generic read code honest
    // without fabricating values.
    trackId: z.never().optional(),
    transcriptVersion: z.never().optional(),
    firstSegmentId: z.never().optional(),
    lastSegmentId: z.never().optional(),
    firstTokenId: z.never().optional(),
    lastTokenId: z.never().optional(),
    transcriptStartMs: z.never().optional(),
    transcriptEndMs: z.never().optional(),
    text: z.never().optional(),
    timingPrecision: z.never().optional(),
  })
  .strict()
  .superRefine((selection, context) => {
    if (selection.sourceEndMs <= selection.sourceStartMs) {
      context.addIssue({
        code: "custom",
        path: ["sourceEndMs"],
        message: "Player range end must be after its start.",
      });
    }
    if (selection.exportStartMs > selection.sourceStartMs) {
      context.addIssue({
        code: "custom",
        path: ["exportStartMs"],
        message: "Export start must include the player source range.",
      });
    }
    if (selection.exportEndMs < selection.sourceEndMs) {
      context.addIssue({
        code: "custom",
        path: ["exportEndMs"],
        message: "Export end must include the player source range.",
      });
    }
    if (selection.exportEndMs <= selection.exportStartMs) {
      context.addIssue({
        code: "custom",
        path: ["exportEndMs"],
        message: "Player export bounds must be nonempty.",
      });
    }
    const attested = selection.speechStatus === "no_speech";
    if (attested !== Boolean(selection.noSpeechAttestation)) {
      context.addIssue({
        code: "custom",
        path: ["noSpeechAttestation"],
        message:
          "Only an explicit no-speech range requires actor and time attestation.",
      });
    }
    if (selection.speechStatus !== "speech" && selection.transcriptAttachment) {
      context.addIssue({
        code: "custom",
        path: ["transcriptAttachment"],
        message: "Only a speech range can attach transcript evidence.",
      });
    }
    const attachment = selection.transcriptAttachment;
    if (
      attachment &&
      (attachment.transcriptStartMs < selection.sourceStartMs ||
        attachment.transcriptEndMs > selection.sourceEndMs ||
        attachment.exportStartMs !== selection.exportStartMs ||
        attachment.exportEndMs !== selection.exportEndMs)
    ) {
      context.addIssue({
        code: "custom",
        path: ["transcriptAttachment"],
        message:
          "Attached transcript evidence must be clipped to the player source range and preserve its exact export bounds.",
      });
    }
  });

export const ClipSelectionSchema = z.union([
  TranscriptSelectionSchema,
  PlayerTimeRangeSelectionSchema,
]);

export const ClipResearchStatusSchema = z.enum([
  "candidate",
  "approved",
  "rejected",
]);
export const ClipVideoSnapshotSchema = z.object({
  youtubeVideoId: z.string().min(1).max(64),
  canonicalUrl: z.url(),
  sourceIdentity: SourceIdentityV1Schema.optional(),
  title: z.string().trim().min(1).max(500),
  channel: z.string().trim().min(1).max(300).optional(),
  sourceLanguage: LanguageTagSchema.optional(),
});

/** Builds the legacy YouTube clip video snapshot from provider-neutral input so
 * new modules need not name the legacy identity field themselves. */
export function youTubeClipVideoSnapshot(input: {
  providerMediaId: string;
  canonicalUrl: string;
  title: string;
  sourceLanguage?: string;
}): z.infer<typeof ClipVideoSnapshotSchema> {
  return ClipVideoSnapshotSchema.parse({
    youtubeVideoId: input.providerMediaId,
    canonicalUrl: input.canonicalUrl,
    title: input.title,
    ...(input.sourceLanguage ? { sourceLanguage: input.sourceLanguage } : {}),
  });
}

export const ClipLanguageSnapshotSchema = z.object({
  role: z.enum(["native", "english", "preferred"]),
  language: LanguageTagSchema,
  text: z.string().trim().min(1).max(100_000),
  trackId: IdSchema,
  trackVersion: z.number().int().positive(),
  sourceTrackId: IdSchema.optional(),
  timingPrecision: TimingPrecisionSchema,
});

export const ClipLanguageEvidenceV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    native: ClipLanguageSnapshotSchema.extend({ role: z.literal("native") }),
    english: ClipLanguageSnapshotSchema.extend({
      role: z.literal("english"),
    }),
    preferred: ClipLanguageSnapshotSchema.extend({
      role: z.literal("preferred"),
      sourceTrackId: IdSchema,
    }).optional(),
  })
  .superRefine((evidence, context) => {
    if (!languagesEquivalent(evidence.english.language, "en")) {
      context.addIssue({
        code: "custom",
        path: ["english", "language"],
        message: "The English evidence role must contain English text.",
      });
    }
    if (
      evidence.english.trackId !== evidence.native.trackId &&
      evidence.english.sourceTrackId !== evidence.native.trackId
    ) {
      context.addIssue({
        code: "custom",
        path: ["english", "sourceTrackId"],
        message: "A distinct English track must be linked to the native track.",
      });
    }
    if (!evidence.preferred) return;
    if (languagesEquivalent(evidence.preferred.language, "en")) {
      context.addIssue({
        code: "custom",
        path: ["preferred", "language"],
        message: "Preferred evidence must be a distinct non-English language.",
      });
    }
    if (
      languagesEquivalent(evidence.preferred.language, evidence.native.language)
    ) {
      context.addIssue({
        code: "custom",
        path: ["preferred", "language"],
        message: "Preferred evidence cannot duplicate the native language.",
      });
    }
    if (evidence.preferred.sourceTrackId !== evidence.native.trackId) {
      context.addIssue({
        code: "custom",
        path: ["preferred", "sourceTrackId"],
        message: "Preferred evidence must be derived from the native track.",
      });
    }
  });

export const LegacyClipLanguageEvidenceSchema = z.object({
  schemaVersion: z.literal(1),
  englishText: z.string().min(1),
  originalText: z.string().min(1).optional(),
});

export const UnavailableClipLanguageEvidenceSchema = z
  .object({
    schemaVersion: z.literal(3),
    state: z.literal("unavailable"),
    reason: z.enum(["speech", "no_speech", "transcript_unavailable"]),
  })
  .strict();

export const ClipLanguageEvidenceSchema = z.union([
  ClipLanguageEvidenceV2Schema,
  LegacyClipLanguageEvidenceSchema,
  UnavailableClipLanguageEvidenceSchema,
]);

export const ClipCommentAuthorSnapshotSchema = z
  .object({
    id: IdSchema,
    handle: UserHandleSchema,
    displayName: z.string().trim().min(1).max(160),
  })
  .strict();
const ClipCommentBaseSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  clipId: IdSchema,
  author: ClipCommentAuthorSnapshotSchema,
  sourceTimeMs: z.number().int().nonnegative().optional(),
  version: z.number().int().positive(),
  createdAt: UtcTimestampSchema,
  updatedAt: UtcTimestampSchema,
  mentions: z.array(ClipCommentAuthorSnapshotSchema).max(50).optional(),
});
export const ActiveClipCommentSchema = ClipCommentBaseSchema.extend({
  status: z.literal("active"),
  body: z.string().trim().min(1).max(20_000),
}).strict();
export const DeletedClipCommentSchema = ClipCommentBaseSchema.extend({
  status: z.literal("deleted"),
  deletionKind: z.enum(["author", "moderation"]),
  deletedBy: ClipCommentAuthorSnapshotSchema,
  deletedAt: UtcTimestampSchema,
}).strict();
export const ClipCommentSchema = z.discriminatedUnion("status", [
  ActiveClipCommentSchema,
  DeletedClipCommentSchema,
]);
export const InitialClipCommentSchema = z
  .object({
    body: z.string().trim().min(1).max(20_000),
    sourceTimeMs: z.number().int().nonnegative().optional(),
  })
  .strict();
export const CreateClipCommentRequestSchema = InitialClipCommentSchema.extend({
  idempotencyKey: z.string().trim().min(1).max(512),
}).strict();
export const UpdateClipCommentRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedVersion: z.number().int().positive(),
    body: z.string().trim().min(1).max(20_000),
    sourceTimeMs: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();
export const DeleteClipCommentRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedVersion: z.number().int().positive(),
  })
  .strict();
export const ModerateClipCommentRequestSchema = DeleteClipCommentRequestSchema;
export const ClipCommentListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(25),
    cursor: z
      .string()
      .regex(/^[A-Za-z0-9_-]{10,1024}$/)
      .optional(),
  })
  .strict();
export const ClipCommentPageSchema = z
  .object({
    projectId: IdSchema,
    clipId: IdSchema,
    comments: z.array(ClipCommentSchema).max(50),
    nextCursor: z.string().optional(),
    fetchedAt: UtcTimestampSchema,
  })
  .strict();

export const OfflineClipCommentCommandTypeSchema = z.enum([
  "clip_comment.create.v1",
  "clip_comment.update.v1",
  "clip_comment.delete.v1",
]);
export const OfflineClipCommentMutationResultSchema = z.discriminatedUnion(
  "state",
  [
    z
      .object({
        state: z.literal("applied"),
        outboxId: IdSchema,
        comment: ClipCommentSchema,
      })
      .strict(),
    z
      .object({
        state: z.literal("queued"),
        outboxId: IdSchema,
        commandType: OfflineClipCommentCommandTypeSchema,
      })
      .strict(),
    z
      .object({
        state: z.literal("conflict"),
        outboxId: IdSchema,
        commandType: OfflineClipCommentCommandTypeSchema,
        code: z.string().trim().min(1).max(160),
      })
      .strict(),
  ],
);
export const OfflineClipCommentReplayResultSchema = z
  .object({
    applied: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    conflicts: z.number().int().nonnegative(),
  })
  .strict();

export const ClipFollowSchema = z
  .object({
    projectId: IdSchema,
    clipId: IdSchema,
    userId: IdSchema,
    following: z.boolean(),
    version: z.number().int().positive(),
    updatedAt: UtcTimestampSchema,
  })
  .strict();
export const UpdateClipFollowRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    following: z.boolean(),
  })
  .strict();
export const ClipCommentNoticeSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    clipId: IdSchema,
    commentId: IdSchema,
    commentVersion: z.number().int().positive(),
    reason: z.enum(["mention", "followed_comment"]),
    actor: ClipCommentAuthorSnapshotSchema,
    sourceTimeMs: z.number().int().nonnegative().optional(),
    state: z.enum(["unread", "seen"]),
    version: z.number().int().positive(),
    createdAt: UtcTimestampSchema,
    seenAt: UtcTimestampSchema.optional(),
  })
  .strict();
export const ClipCommentNoticePageSchema = z
  .object({
    notices: z.array(ClipCommentNoticeSchema).max(50),
    unreadCount: z.number().int().nonnegative(),
    fetchedAt: UtcTimestampSchema,
  })
  .strict();
export const MarkClipCommentNoticeSeenRequestSchema = z
  .object({ expectedVersion: z.number().int().positive() })
  .strict();

const TranscriptionNotificationNavigationTargetSchema = z
  .object({
    kind: z.literal("transcription"),
    projectId: IdSchema,
    batchId: IdSchema,
    videoId: IdSchema.optional(),
  })
  .strict();
const LoggedExportNotificationNavigationTargetSchema = z
  .object({
    kind: z.literal("logged_export"),
    projectId: IdSchema,
    clipId: IdSchema,
    requestId: IdSchema,
  })
  .strict();
const LocalExportNotificationNavigationTargetSchema = z
  .object({
    kind: z.literal("local_export"),
    requestId: IdSchema,
  })
  .strict();
const MentionNotificationNavigationTargetSchema = z
  .object({
    kind: z.literal("mention"),
    projectId: IdSchema,
    clipId: IdSchema,
    commentId: IdSchema,
    sourceTimeMs: z.number().int().nonnegative().optional(),
  })
  .strict();
export const DesktopNotificationNavigationTargetSchema = z.discriminatedUnion(
  "kind",
  [
    TranscriptionNotificationNavigationTargetSchema,
    LoggedExportNotificationNavigationTargetSchema,
    LocalExportNotificationNavigationTargetSchema,
    MentionNotificationNavigationTargetSchema,
  ],
);

const NotificationSafeLabelSchema = z.string().trim().min(1).max(160);
export function sanitizeNotificationLabel(value: unknown): string {
  const normalized = String(value ?? "")
    .normalize("NFKC")
    .replaceAll(/https?:\/\/[^\s'"<>]+/giu, "<url>")
    .replaceAll(/file:\/\/[^\s'"<>]+/giu, "<path>")
    .replaceAll(/\\\\[^\s'"]+/gu, "<path>")
    .replaceAll(/\b[A-Za-z]:\\[^\s'"]+/gu, "<path>")
    .replaceAll(/(^|\s)\/(?:[^\s'"]+)/gu, "$1<path>")
    .replaceAll(/\bBearer\s+[A-Za-z0-9._~+\/-]+={0,2}/giu, "Bearer <redacted>")
    .replaceAll(
      /\b(token|secret|credential|authorization)=\S+/giu,
      "$1=<redacted>",
    )
    .replaceAll(/[\u0000-\u001f\u007f]+/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();
  return (normalized || "Untitled").slice(0, 160);
}
const NotificationEventBaseSchema = z.object({
  id: IdSchema,
  createdAt: UtcTimestampSchema,
  projectLabel: NotificationSafeLabelSchema.optional(),
  sourceLabel: NotificationSafeLabelSchema.optional(),
  clipLabel: NotificationSafeLabelSchema.optional(),
});

export const NotificationEventSchema = z.discriminatedUnion("kind", [
  NotificationEventBaseSchema.extend({
    kind: z.literal("transcription_batch_terminal"),
    status: z.enum(["ready", "action_needed"]),
    batchLabel: NotificationSafeLabelSchema,
    navigation: TranscriptionNotificationNavigationTargetSchema,
  }).strict(),
  NotificationEventBaseSchema.extend({
    kind: z.literal("transcription_action_needed"),
    status: z.enum(["blocked", "failed", "action_needed"]),
    batchLabel: NotificationSafeLabelSchema,
    navigation: TranscriptionNotificationNavigationTargetSchema,
  }).strict(),
  NotificationEventBaseSchema.extend({
    kind: z.literal("logged_export_terminal"),
    status: z.enum(["completed", "action_needed"]),
    navigation: LoggedExportNotificationNavigationTargetSchema,
  }).strict(),
  NotificationEventBaseSchema.extend({
    kind: z.literal("local_export_terminal"),
    status: z.enum(["completed", "action_needed"]),
    navigation: LocalExportNotificationNavigationTargetSchema,
  }).strict(),
  NotificationEventBaseSchema.extend({
    kind: z.literal("mention"),
    status: z.literal("mentioned"),
    actorLabel: NotificationSafeLabelSchema,
    navigation: MentionNotificationNavigationTargetSchema,
  }).strict(),
]);

export const NotificationFeedQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(25),
    cursor: z
      .string()
      .regex(/^[A-Za-z0-9_-]{10,1024}$/)
      .optional(),
    since: UtcTimestampSchema.optional(),
  })
  .strict();

export const NotificationFeedPageSchema = z
  .object({
    events: z.array(NotificationEventSchema).max(50),
    nextCursor: z.string().optional(),
    fetchedAt: UtcTimestampSchema,
  })
  .strict();

export const DesktopNotificationPreferencesSchema = z
  .object({
    enabled: z.boolean(),
    enabledAt: UtcTimestampSchema.optional(),
    updatedAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((preferences, context) => {
    if (preferences.enabled !== Boolean(preferences.enabledAt)) {
      context.addIssue({
        code: "custom",
        path: ["enabledAt"],
        message: "Enabled desktop notifications require an activation time.",
      });
    }
  });

export const UpdateDesktopNotificationPreferencesSchema = z
  .object({ enabled: z.boolean() })
  .strict();

export const DesktopNotificationSupportStatusSchema = z
  .object({
    available: z.boolean(),
    reason: z.enum(["available", "browser_runtime", "unsupported_platform"]),
  })
  .strict();

export const AuthoringPromotedCommentSchema = z
  .object({
    commentId: IdSchema,
    version: z.number().int().positive(),
    text: z.string().trim().min(1).max(20_000),
    author: ClipCommentAuthorSnapshotSchema,
    sourceTimeMs: z.number().int().nonnegative().optional(),
  })
  .strict();
export const CreateAuthoringBuildSnapshotRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    clips: z
      .array(
        z
          .object({
            clipId: IdSchema,
            expectedClipVersion: z.number().int().positive(),
            promotedComments: z
              .array(
                z
                  .object({
                    commentId: IdSchema,
                    expectedVersion: z.number().int().positive(),
                  })
                  .strict(),
              )
              .max(50)
              .default([]),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();
export const AuthoringBuildClipSnapshotSchema = z
  .object({
    clipId: IdSchema,
    clipVersion: z.number().int().positive(),
    topics: z.array(ClipTagNameSchema).max(50),
    promotedComments: z.array(AuthoringPromotedCommentSchema).max(50),
  })
  .strict();
export const AuthoringBuildSnapshotSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    createdBy: IdSchema,
    clips: z.array(AuthoringBuildClipSnapshotSchema).min(1).max(100),
    createdAt: UtcTimestampSchema,
  })
  .strict();

export const CreateClipCandidateRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    video: ClipVideoSnapshotSchema,
    selection: ClipSelectionSchema,
    languageEvidence: ClipLanguageEvidenceV2Schema.optional(),
    notes: z.string().trim().max(20_000).default(""),
    tags: z.array(ClipTagNameSchema).max(50).default([]),
    firstComment: InitialClipCommentSchema.optional(),
  })
  .strict()
  .superRefine((request, context) => {
    const transcriptSelection =
      request.selection.selectionType !== "player_time_range";
    const attached =
      request.selection.selectionType === "player_time_range" &&
      Boolean(request.selection.transcriptAttachment);
    if (
      (transcriptSelection || attached) !== Boolean(request.languageEvidence)
    ) {
      context.addIssue({
        code: "custom",
        path: ["languageEvidence"],
        message:
          "Exact language evidence is required exactly when transcript evidence is selected or attached.",
      });
    }
    if (
      request.selection.selectionType === "player_time_range" &&
      request.selection.speechStatus !== "speech" &&
      !request.notes.trim() &&
      !request.firstComment?.body.trim()
    ) {
      context.addIssue({
        code: "custom",
        path: ["notes"],
        message:
          "No-speech and transcript-unavailable clips require a description or first comment.",
      });
    }
  });
export const CreateHostedClipCandidateRequestSchema = z.strictObject({
  clip: CreateClipCandidateRequestSchema,
  transcriptVersionId: IdSchema,
  preferredTranslationVersionId: IdSchema.optional(),
});
export type CreateHostedClipCandidateRequest = z.infer<
  typeof CreateHostedClipCandidateRequestSchema
>;
export const CreateTranscriptClipItemRequestSchema = z.strictObject({
  kind: z.literal("clip"),
  sourceId: IdSchema,
  clip: CreateClipCandidateRequestSchema,
  publication: CreateHostedClipCandidateRequestSchema.omit({
    clip: true,
  }).optional(),
});
/** `settled` is final for the range, whether or not its words were found. */
export const ClipWordTimingSchema = z.enum(["waiting", "running", "settled"]);
export type ClipWordTiming = z.infer<typeof ClipWordTimingSchema>;
export const ClipCandidateSchema = z.object({
  id: IdSchema,
  projectId: IdSchema,
  catalogVideoId: IdSchema,
  video: ClipVideoSnapshotSchema,
  selection: ClipSelectionSchema,
  languageEvidence: ClipLanguageEvidenceSchema.optional(),
  englishText: z.string().min(1).optional(),
  originalText: z.string().min(1).optional(),
  notes: z.string(),
  tags: z.array(ClipTagNameSchema),
  researchStatus: ClipResearchStatusSchema,
  exportStatus: ClipExportStatusSchema,
  createdBy: IdSchema,
  version: z.number().int().positive(),
  /** Saved-range counter; absent on pre-revision payloads (read as 1). */
  rangeRevision: z.number().int().positive().optional(),
  /** Where timing the words of this saved range stands, on the single-clip
   * read. Absent until a night has looked at it. */
  wordTiming: ClipWordTimingSchema.optional(),
  createdAt: UtcTimestampSchema,
  updatedAt: UtcTimestampSchema,
});
/** Compact, authorized Authoring read; immutable detail is fetched separately. */
export const AuthoringClipCatalogRowSchema = ClipCandidateSchema.omit({
  languageEvidence: true,
  wordTiming: true,
}).strict();
const AuthoringClipCatalogCursorSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{10,1024}$/);
export const AuthoringClipCatalogQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(50),
    cursor: AuthoringClipCatalogCursorSchema.optional(),
    /** Also list clips stored only as Library items. Older apps never ask. */
    includeLibraryClips: z.literal("true").optional(),
  })
  .strict();
const authoringClipCatalogPage = <Row extends z.ZodType<{ projectId: string }>>(
  row: Row,
) =>
  z
    .object({
      projectId: IdSchema,
      clips: z.array(row).max(50),
      nextCursor: AuthoringClipCatalogCursorSchema.nullable(),
      syncCursor: z.string().regex(/^(0|[1-9][0-9]*)$/),
    })
    .strict()
    .superRefine((page, ctx) => {
      if (page.clips.some((clip) => clip.projectId !== page.projectId)) {
        ctx.addIssue({
          code: "custom",
          path: ["clips"],
          message:
            "Authoring catalog clips must belong to the requested project",
        });
      }
      if (page.nextCursor !== null && page.clips.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["nextCursor"],
          message: "Empty continuing page",
        });
      }
    });
export const AuthoringClipCatalogPageSchema = authoringClipCatalogPage(
  AuthoringClipCatalogRowSchema,
);
/** The page an opted-in reader gets: both forms, newest first. */
export const AuthoringClipCatalogWithLibraryPageSchema =
  authoringClipCatalogPage(
    z.union([AuthoringLibraryClipSchema, AuthoringClipCatalogRowSchema]),
  );
export type AuthoringClipCatalogWithLibraryPage = z.infer<
  typeof AuthoringClipCatalogWithLibraryPageSchema
>;
export type AuthoringClipCatalogRow = z.infer<
  typeof AuthoringClipCatalogRowSchema
>;
export type AuthoringClipCatalogQuery = z.infer<
  typeof AuthoringClipCatalogQuerySchema
>;
export type AuthoringClipCatalogPage = z.infer<
  typeof AuthoringClipCatalogPageSchema
>;

export const CreateClipCandidateResponseSchema = ClipCandidateSchema.extend({
  languageEvidence: ClipLanguageEvidenceSchema,
  firstComment: ClipCommentSchema.optional(),
});
export const UpdateClipCandidateRequestSchema = z.object({
  expectedVersion: z.number().int().positive(),
  notes: z.string().trim().max(20_000),
  tags: z.array(ClipTagNameSchema).max(50),
});
/**
 * One explicit save of a new in/out range for an existing logged clip. The
 * clip id, source identity, notes, topics and comments are untouched; only the
 * selection and its language evidence are replaced, behind the clip version
 * guard. The superseded range stays readable as its own revision.
 */
export const ReviseClipRangeRequestSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    selection: ClipSelectionSchema,
    languageEvidence: ClipLanguageEvidenceV2Schema.optional(),
  })
  .strict()
  .superRefine((request, context) => {
    const transcriptSelection =
      request.selection.selectionType !== "player_time_range";
    const attached =
      request.selection.selectionType === "player_time_range" &&
      Boolean(request.selection.transcriptAttachment);
    if (
      (transcriptSelection || attached) !== Boolean(request.languageEvidence)
    ) {
      context.addIssue({
        code: "custom",
        path: ["languageEvidence"],
        message:
          "Exact language evidence is required exactly when transcript evidence is selected or attached.",
      });
    }
  });
export const ClipRangeRevisionSchema = z.object({
  clipId: IdSchema,
  projectId: IdSchema,
  rangeRevision: z.number().int().positive(),
  /** Clip versions for which this revision was the saved range. */
  firstClipVersion: z.number().int().positive(),
  /** Absent for the current revision, which is still open-ended. */
  lastClipVersion: z.number().int().positive().optional(),
  current: z.boolean(),
  video: ClipVideoSnapshotSchema,
  selection: ClipSelectionSchema,
  languageEvidence: ClipLanguageEvidenceSchema,
  englishText: z.string().min(1).optional(),
  originalText: z.string().min(1).optional(),
  createdBy: IdSchema,
  createdAt: UtcTimestampSchema,
  supersededBy: IdSchema.optional(),
  supersededAt: UtcTimestampSchema.optional(),
});
export const ClipRangeRevisionListSchema = z.object({
  projectId: IdSchema,
  clipId: IdSchema,
  /** Oldest first; the last entry is the current saved range. */
  revisions: z.array(ClipRangeRevisionSchema).min(1),
  /**
   * The clip's version in the same snapshot as the revisions. A pin above it,
   * or below 1, names a version that never existed.
   */
  currentClipVersion: z.number().int().positive(),
  fetchedAt: UtcTimestampSchema,
});

export const ExportSourceLanguageClassSchema = z.enum([
  "confirmed_english",
  "foreign",
  "mixed",
  "unknown",
]);
export const ExportSubtitleTrackReferenceSchema = z.object({
  trackId: IdSchema,
  trackVersion: z.number().int().positive(),
});
export const ExportSubtitleTrackSnapshotsSchema = z.object({
  original: ExportSubtitleTrackReferenceSchema,
  english: ExportSubtitleTrackReferenceSchema,
});
export const ExportVideoRateControlSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("crf"), value: z.number().int().min(0).max(51) }),
  z.object({
    mode: z.literal("bitrate"),
    kilobitsPerSecond: z.number().int().min(500).max(200_000),
  }),
  z.object({ mode: z.literal("codec_default") }),
]);
export const ExportSettingsSchema = z
  .object({
    container: z.enum(["mp4", "mov", "mkv"]),
    videoCodec: z.enum(["h264", "hevc", "prores"]),
    videoRateControl: ExportVideoRateControlSchema,
    maxWidth: z.number().int().min(320).max(7_680).optional(),
    frameRate: z.enum(["source", "23.976", "24", "25", "29.97", "30"]),
    audioCodec: z.enum(["aac", "pcm_s16le"]),
    audioKilobitsPerSecond: z.number().int().min(64).max(1_536).optional(),
    audioSampleRate: z.enum(["source", "44100", "48000"]).optional(),
    audioChannels: z.enum(["source", "1", "2"]).optional(),
    omitSubtitleFilesForConfirmedEnglish: z.boolean(),
    embedEnglishSubtitleTrack: z.boolean(),
  })
  .strict()
  .superRefine((settings, context) => {
    if (settings.container === "mp4" && settings.videoCodec === "prores") {
      context.addIssue({
        code: "custom",
        message: "ProRes export requires MOV or MKV.",
        path: ["videoCodec"],
      });
    }
    if (settings.container === "mp4" && settings.audioCodec === "pcm_s16le") {
      context.addIssue({
        code: "custom",
        message: "PCM audio export requires MOV or MKV.",
        path: ["audioCodec"],
      });
    }
  });
export const ExportPresetSnapshotSchema = z.object({
  presetId: IdSchema.optional(),
  presetVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(160),
  settings: ExportSettingsSchema,
});
export const ExportPresetScopeSchema = z.enum(["personal", "project"]);
export const ExportPresetDescriptionSchema = z.string().trim().max(2_000);
export const ExportPresetVersionSchema = z
  .object({
    presetId: IdSchema,
    presetVersion: z.number().int().positive(),
    name: z.string().trim().min(1).max(160),
    description: ExportPresetDescriptionSchema,
    settings: ExportSettingsSchema,
    createdBy: IdSchema,
    createdAt: UtcTimestampSchema,
  })
  .strict();
export const ExportPresetCatalogEntrySchema = z
  .object({
    id: IdSchema,
    scope: ExportPresetScopeSchema,
    projectId: IdSchema.optional(),
    currentVersion: z.number().int().positive(),
    entityVersion: z.number().int().positive(),
    current: ExportPresetVersionSchema,
    createdBy: IdSchema,
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((preset, context) => {
    if (preset.current.presetId !== preset.id) {
      context.addIssue({
        code: "custom",
        path: ["current", "presetId"],
        message: "The current revision must belong to this preset.",
      });
    }
    if (preset.current.presetVersion !== preset.currentVersion) {
      context.addIssue({
        code: "custom",
        path: ["current", "presetVersion"],
        message: "The current revision must match the current-version pointer.",
      });
    }
    if (preset.scope === "project" && !preset.projectId) {
      context.addIssue({
        code: "custom",
        path: ["projectId"],
        message: "Project presets require their project identity.",
      });
    }
    if (preset.scope === "personal" && preset.projectId) {
      context.addIssue({
        code: "custom",
        path: ["projectId"],
        message: "Personal presets cannot carry a project identity.",
      });
    }
  });
export const ExportPresetDefaultSchema = z
  .object({
    scope: ExportPresetScopeSchema,
    projectId: IdSchema.optional(),
    presetId: IdSchema,
    presetVersion: z.number().int().positive(),
    entityVersion: z.number().int().positive(),
    snapshot: ExportPresetSnapshotSchema.extend({ presetId: IdSchema }),
    description: ExportPresetDescriptionSchema,
    updatedBy: IdSchema,
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((record, context) => {
    if (
      record.snapshot.presetId !== record.presetId ||
      record.snapshot.presetVersion !== record.presetVersion
    ) {
      context.addIssue({
        code: "custom",
        path: ["snapshot"],
        message: "The default snapshot must match its fixed preset version.",
      });
    }
    if (record.scope === "project" && !record.projectId) {
      context.addIssue({
        code: "custom",
        path: ["projectId"],
        message: "Project defaults require their project identity.",
      });
    }
    if (record.scope === "personal" && record.projectId) {
      context.addIssue({
        code: "custom",
        path: ["projectId"],
        message: "Personal defaults cannot carry a project identity.",
      });
    }
  });
export const CreateExportPresetRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    name: z.string().trim().min(1).max(160),
    description: ExportPresetDescriptionSchema.default(""),
    settings: ExportSettingsSchema,
  })
  .strict();
export const ReviseExportPresetRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    presetId: IdSchema,
    expectedEntityVersion: z.number().int().positive(),
    name: z.string().trim().min(1).max(160),
    description: ExportPresetDescriptionSchema,
    settings: ExportSettingsSchema,
  })
  .strict();
export const SetExportPresetDefaultRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedEntityVersion: z.number().int().nonnegative(),
    presetId: IdSchema,
    presetVersion: z.number().int().positive(),
  })
  .strict();
export const PersonalExportPresetCatalogSchema = z
  .object({
    presets: z.array(ExportPresetCatalogEntrySchema),
    default: ExportPresetDefaultSchema.optional(),
  })
  .strict();
export const ProjectExportPresetCatalogSchema = z
  .object({
    projectPresets: z.array(ExportPresetCatalogEntrySchema),
    projectDefault: ExportPresetDefaultSchema.optional(),
    personalPresets: z.array(ExportPresetCatalogEntrySchema),
    personalDefault: ExportPresetDefaultSchema.optional(),
  })
  .strict();
export const ExportPresetDefaultResponseSchema = z
  .object({ default: ExportPresetDefaultSchema.optional() })
  .strict();
export const ExportSettingsOverrideSchema = z
  .object({
    container: z.enum(["mp4", "mov", "mkv"]).optional(),
    videoCodec: z.enum(["h264", "hevc", "prores"]).optional(),
    videoRateControl: ExportVideoRateControlSchema.optional(),
    maxWidth: z.number().int().min(320).max(7_680).nullable().optional(),
    frameRate: z
      .enum(["source", "23.976", "24", "25", "29.97", "30"])
      .optional(),
    audioCodec: z.enum(["aac", "pcm_s16le"]).optional(),
    audioKilobitsPerSecond: z
      .number()
      .int()
      .min(64)
      .max(1_536)
      .nullable()
      .optional(),
    audioSampleRate: z.enum(["source", "44100", "48000"]).nullable().optional(),
    audioChannels: z.enum(["source", "1", "2"]).nullable().optional(),
    omitSubtitleFilesForConfirmedEnglish: z.boolean().optional(),
    embedEnglishSubtitleTrack: z.boolean().optional(),
  })
  .strict();
export const ExportPresetReferenceSchema = z
  .object({
    scope: ExportPresetScopeSchema,
    presetId: IdSchema,
    presetVersion: z.number().int().positive(),
  })
  .strict();
export const ExportSettingsSelectionSchema = z
  .object({
    base: z.enum(["context_default", "application_default"]),
    selectedPreset: ExportPresetReferenceSchema.optional(),
    overrides: ExportSettingsOverrideSchema.default({}),
  })
  .strict()
  .superRefine((selection, context) => {
    if (selection.base === "application_default" && selection.selectedPreset) {
      context.addIssue({
        code: "custom",
        path: ["selectedPreset"],
        message:
          "An explicit preset cannot be combined with the application-default base.",
      });
    }
  });
export const ExportCapabilityIssueSchema = z
  .object({
    field: z.string().min(1),
    code: z.string().min(1),
    message: z.string().min(1),
  })
  .strict();
export const ExportWorkerCapabilityReferenceSchema = z
  .object({
    profileId: z.string().min(1),
    profileVersion: z.number().int().positive(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    validation: z.enum(["validated", "legacy_unvalidated"]),
  })
  .strict();
export const ExportRendererCapabilityIdSchema = z.enum([
  "h264_mp4",
  "hevc_mkv",
  "prores_mov",
]);
const ExportRendererCapabilityIds = ExportRendererCapabilityIdSchema.options;

export const ExportWorkerAvailabilitySchema = z
  .object({
    discovery: z.enum(["canonical_only", "installed"]),
    availableRendererIds: z.array(ExportRendererCapabilityIdSchema).max(3),
    unavailableRendererIds: z.array(ExportRendererCapabilityIdSchema).max(3),
    ffmpegVersion: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

/** Safe, normalized result of the local fixed FFmpeg capability discovery. */
export const InstalledExportWorkerCapabilitySummarySchema = z
  .object({
    schemaVersion: z.literal(1),
    availableRendererIds: z.array(ExportRendererCapabilityIdSchema).max(3),
    unavailableRendererIds: z.array(ExportRendererCapabilityIdSchema).max(3),
    ffmpegVersion: z
      .string()
      .regex(/^[0-9]+(?:\.[0-9]+){0,3}(?:[-+][A-Za-z0-9._-]+)?$/)
      .optional(),
  })
  .strict()
  .superRefine((summary, context) => {
    const available = new Set(summary.availableRendererIds);
    const unavailable = new Set(summary.unavailableRendererIds);
    if (available.size !== summary.availableRendererIds.length) {
      context.addIssue({
        code: "custom",
        path: ["availableRendererIds"],
        message: "Available renderer IDs must be unique.",
      });
    }
    if (unavailable.size !== summary.unavailableRendererIds.length) {
      context.addIssue({
        code: "custom",
        path: ["unavailableRendererIds"],
        message: "Unavailable renderer IDs must be unique.",
      });
    }
    if ([...available].some((id) => unavailable.has(id))) {
      context.addIssue({
        code: "custom",
        message: "Renderer IDs cannot be both available and unavailable.",
      });
    }
    const expectedAvailable = ExportRendererCapabilityIds.filter((id) =>
      available.has(id),
    );
    const expectedUnavailable = ExportRendererCapabilityIds.filter((id) =>
      unavailable.has(id),
    );
    if (
      available.size + unavailable.size !==
      ExportRendererCapabilityIds.length
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Renderer availability must partition every known renderer ID.",
      });
    }
    if (
      summary.availableRendererIds.join("|") !== expectedAvailable.join("|") ||
      summary.unavailableRendererIds.join("|") !== expectedUnavailable.join("|")
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Renderer availability arrays must use the canonical renderer order.",
      });
    }
  });
export const RegisteredExportWorkerSchema = z
  .object({
    id: IdSchema,
    epoch: z.number().int().positive(),
    capability: ExportWorkerCapabilityReferenceSchema,
    installedCapabilities: InstalledExportWorkerCapabilitySummarySchema,
    advertisementFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    heartbeatAt: UtcTimestampSchema,
    expiresAt: UtcTimestampSchema,
  })
  .strict();
export const RegisterExportWorkerRequestSchema = z
  .object({
    workerId: IdSchema,
    epoch: z.number().int().positive(),
    capability: ExportWorkerCapabilityReferenceSchema,
    installedCapabilities: InstalledExportWorkerCapabilitySummarySchema,
    advertisementFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export const HeartbeatExportWorkerRequestSchema = z
  .object({
    workerId: IdSchema,
    epoch: z.number().int().positive(),
  })
  .strict();
export const RevokeExportWorkerRequestSchema =
  HeartbeatExportWorkerRequestSchema;
export const ExportWorkerCompatibilityRequestSchema = z
  .object({
    capability: ExportWorkerCapabilityReferenceSchema,
    rendererId: ExportRendererCapabilityIdSchema,
  })
  .strict();
export const ExportWorkerAvailabilityResponseSchema = z
  .object({
    compatible: z.boolean(),
    availableWorkerCount: z.number().int().nonnegative().max(100),
  })
  .strict();
export const ResolvedExportSettingsSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    resolutionKind: z.enum(["catalog", "legacy_inline"]),
    context: z.enum(["logged", "export_only"]),
    base: z.enum(["application_default", "context_default", "legacy_inline"]),
    applicationDefaultVersion: z.literal(1),
    contextDefault: ExportPresetSnapshotSchema.optional(),
    selectedPreset: ExportPresetSnapshotSchema.optional(),
    selectedPresetScope: ExportPresetScopeSchema.optional(),
    legacyPreset: ExportPresetSnapshotSchema.optional(),
    overrides: ExportSettingsOverrideSchema,
    overrideFields: z.array(z.string().min(1)),
    settings: ExportSettingsSchema,
    capability: ExportWorkerCapabilityReferenceSchema,
    resolutionFingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    resolvedAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((snapshot, context) => {
    const legacy = snapshot.resolutionKind === "legacy_inline";
    if (
      legacy !==
      (snapshot.base === "legacy_inline" &&
        Boolean(snapshot.legacyPreset) &&
        snapshot.capability.validation === "legacy_unvalidated")
    ) {
      context.addIssue({
        code: "custom",
        path: ["resolutionKind"],
        message: "Legacy resolution provenance is inconsistent.",
      });
    }
    if (
      (legacy &&
        (snapshot.contextDefault ||
          snapshot.selectedPreset ||
          snapshot.selectedPresetScope ||
          snapshot.overrideFields.length > 0)) ||
      (snapshot.base === "application_default" && snapshot.contextDefault)
    ) {
      context.addIssue({
        code: "custom",
        path: ["base"],
        message: "Resolved base-layer provenance is inconsistent.",
      });
    }
    if (
      !legacy &&
      (snapshot.base === "legacy_inline" ||
        snapshot.legacyPreset ||
        snapshot.capability.validation !== "validated" ||
        !snapshot.resolutionFingerprint)
    ) {
      context.addIssue({
        code: "custom",
        path: ["resolutionKind"],
        message: "Catalog resolution provenance is inconsistent.",
      });
    }
    if (
      Boolean(snapshot.selectedPreset) !== Boolean(snapshot.selectedPresetScope)
    ) {
      context.addIssue({
        code: "custom",
        path: ["selectedPresetScope"],
        message:
          "Selected preset scope must accompany selected preset provenance.",
      });
    }
    const overrideFields = Object.keys(snapshot.overrides).sort();
    if (
      overrideFields.length !== snapshot.overrideFields.length ||
      overrideFields.some(
        (field, index) => field !== snapshot.overrideFields[index],
      )
    ) {
      context.addIssue({
        code: "custom",
        path: ["overrideFields"],
        message:
          "Override fields must exactly name the sorted override payload fields.",
      });
    }
  });
export const ExportSettingsPreviewRequestSchema = z
  .object({
    sourceLanguageClass: ExportSourceLanguageClassSchema,
    selection: ExportSettingsSelectionSchema,
  })
  .strict();
export const ExportSettingsPreviewSchema = z
  .object({
    snapshot: ResolvedExportSettingsSnapshotSchema,
    issues: z.array(ExportCapabilityIssueSchema),
    workerAvailability: ExportWorkerAvailabilitySchema.optional(),
    effectiveSubtitlePolicy: z.object({
      requiredSidecars: z.array(z.enum(["original", "english"])).max(2),
      subtitleSidecarsOmittedReason: z
        .literal("confirmed_english_user_setting")
        .optional(),
    }),
  })
  .strict();
export const ExportRequestOriginSchema = z.enum([
  "selection_action",
  "clip_library",
  "authoring_build",
]);
/**
 * Immutable, exact-source confirmation captured when a user creates a new
 * logged export command. This is deliberately content-free: it records the
 * authorization assertion, not a URL, filesystem path, credential, or media.
 */
export const ExportSourceRightsSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    source: z.literal("youtube"),
    youtubeVideoId: z.string().trim().min(1).max(64),
    confirmation: z.literal("authorized_to_process"),
    disclosureVersion: z.number().int().positive().max(1_000_000),
  })
  .strict();

/** The legacy clip export wire contract remains YouTube-only. Expose its
 * exact media identity without spreading legacy fields into generic callers. */
export type ClipExportSourceVideo = Pick<
  z.infer<typeof ClipVideoSnapshotSchema>,
  "youtubeVideoId"
>;

export function clipExportProviderMediaId(
  video: ClipExportSourceVideo,
): string {
  return video.youtubeVideoId;
}

/** Build the existing v1 wire snapshot only after the caller has confirmed
 * rights for this exact source. The request schema still validates it. */
export function confirmedClipExportSourceRights(video: ClipExportSourceVideo) {
  return ExportSourceRightsSnapshotSchema.parse({
    schemaVersion: 1,
    source: "youtube",
    youtubeVideoId: clipExportProviderMediaId(video),
    confirmation: "authorized_to_process",
    disclosureVersion: 1,
  });
}

/** Provider-neutral rights evidence for future qualified source adapters.
 * Existing export commands and immutable packages continue to use the legacy
 * YouTube snapshot above until their full workflows are qualified. */
export const SourceRightsSnapshotV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    sourceIdentity: SourceIdentityV1Schema,
    confirmation: z.literal("authorized_to_process"),
    disclosureVersion: z.number().int().positive().max(1_000_000),
  })
  .strict();

export const SourceRightsSnapshotSchema = z.union([
  ExportSourceRightsSnapshotSchema,
  SourceRightsSnapshotV2Schema,
]);
const createExportRequestBaseSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    requestOrigin: ExportRequestOriginSchema.optional(),
    sourceLanguageClass: ExportSourceLanguageClassSchema,
    subtitleTracks: ExportSubtitleTrackSnapshotsSchema.optional(),
    noSpeechAttestation: NoSpeechAttestationSchema.optional(),
    preset: ExportPresetSnapshotSchema.optional(),
    settingsSelection: ExportSettingsSelectionSchema.optional(),
    expectedResolutionFingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    // Every new logged command requires this; it remains optional in this base
    // shape so historical persisted ExportRequest reads stay compatible.
    sourceRights: ExportSourceRightsSnapshotSchema.optional(),
  })
  .strict()
  .superRefine((request, context) => {
    if (Boolean(request.preset) === Boolean(request.settingsSelection)) {
      context.addIssue({
        code: "custom",
        path: ["settingsSelection"],
        message:
          "Provide exactly one legacy preset or catalog settings selection.",
      });
    }
    if (request.settingsSelection && !request.expectedResolutionFingerprint) {
      context.addIssue({
        code: "custom",
        path: ["expectedResolutionFingerprint"],
        message: "Catalog settings creation requires the preview fingerprint.",
      });
    }
    if (request.preset && request.expectedResolutionFingerprint) {
      context.addIssue({
        code: "custom",
        path: ["expectedResolutionFingerprint"],
        message: "Legacy inline presets do not accept a preview fingerprint.",
      });
    }
    if (request.noSpeechAttestation && request.subtitleTracks) {
      context.addIssue({
        code: "custom",
        path: ["subtitleTracks"],
        message:
          "An attested no-speech export uses empty sidecars instead of transcript tracks.",
      });
    }
  });

function requireBilingualSubtitleTrackSnapshots(
  request: {
    sourceLanguageClass: z.infer<typeof ExportSourceLanguageClassSchema>;
    subtitleTracks?:
      z.infer<typeof ExportSubtitleTrackSnapshotsSchema> | undefined;
    noSpeechAttestation?: z.infer<typeof NoSpeechAttestationSchema> | undefined;
  },
  context: z.RefinementCtx,
) {
  if (
    request.sourceLanguageClass !== "confirmed_english" &&
    !request.subtitleTracks &&
    !request.noSpeechAttestation
  ) {
    context.addIssue({
      code: "custom",
      path: ["subtitleTracks"],
      message:
        "Foreign, mixed, and unknown exports require immutable original and English subtitle track snapshots.",
    });
  }
}

function requireNoSpeechSelectionConsistency(
  request: {
    selection: z.infer<typeof ClipSelectionSchema>;
    noSpeechAttestation?: z.infer<typeof NoSpeechAttestationSchema> | undefined;
    subtitleTracks?:
      z.infer<typeof ExportSubtitleTrackSnapshotsSchema> | undefined;
  },
  context: z.RefinementCtx,
) {
  if (
    request.selection.selectionType === "player_time_range" &&
    request.selection.speechStatus !== "no_speech" &&
    !request.selection.transcriptAttachment
  ) {
    context.addIssue({
      code: "custom",
      path: ["selection", "transcriptAttachment"],
      message:
        request.selection.speechStatus === "transcript_unavailable"
          ? "Transcript-unavailable ranges can be logged but cannot be exported."
          : "A player speech range requires exact attached transcript evidence before export.",
    });
  }
  const selectionAttestation =
    request.selection.selectionType === "player_time_range"
      ? request.selection.noSpeechAttestation
      : undefined;
  if (
    JSON.stringify(selectionAttestation ?? null) !==
    JSON.stringify(request.noSpeechAttestation ?? null)
  ) {
    context.addIssue({
      code: "custom",
      path: ["noSpeechAttestation"],
      message:
        "Export no-speech attestation must exactly match the immutable player selection.",
    });
  }
  if (selectionAttestation && request.subtitleTracks) {
    context.addIssue({
      code: "custom",
      path: ["subtitleTracks"],
      message:
        "An attested no-speech export uses explicit empty sidecars, not transcript track snapshots.",
    });
  }
}

function requireSourceRightsMatchVideo(
  request: {
    video: z.infer<typeof ClipVideoSnapshotSchema>;
    sourceRights?: z.infer<typeof ExportSourceRightsSnapshotSchema> | undefined;
  },
  context: z.RefinementCtx,
) {
  if (
    request.sourceRights &&
    request.sourceRights.youtubeVideoId !== request.video.youtubeVideoId
  ) {
    context.addIssue({
      code: "custom",
      path: ["sourceRights", "youtubeVideoId"],
      message:
        "The source-rights confirmation must name the exact export request video.",
    });
  }
}

function requireSourceRightsSnapshot(
  request: {
    sourceRights?: z.infer<typeof ExportSourceRightsSnapshotSchema> | undefined;
  },
  context: z.RefinementCtx,
) {
  if (!request.sourceRights) {
    context.addIssue({
      code: "custom",
      path: ["sourceRights"],
      message:
        "A new export command requires an exact source-rights confirmation snapshot.",
    });
  }
}

export const CreateClipExportRequestSchema = createExportRequestBaseSchema
  .safeExtend({
    sourceRights: ExportSourceRightsSnapshotSchema,
    targetWorkerId: IdSchema.optional(),
  })
  .superRefine(requireBilingualSubtitleTrackSnapshots)
  .superRefine(requireSourceRightsSnapshot);
export const ReexportArtifactVersionRequestSchema =
  CreateClipExportRequestSchema.safeExtend({
    requestOrigin: z
      .enum(["clip_library", "authoring_build"])
      .default("clip_library"),
  });
export const CreateLoggedExportBatchRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    items: z
      .array(
        z
          .object({
            clipId: IdSchema,
            export: CreateClipExportRequestSchema,
          })
          .strict(),
      )
      .min(2)
      .max(25),
  })
  .strict()
  .superRefine((request, context) => {
    const seen = new Set<string>();
    request.items.forEach((item, index) => {
      if (seen.has(item.clipId)) {
        context.addIssue({
          code: "custom",
          path: ["items", index, "clipId"],
          message: "A clip can appear only once in an export batch.",
        });
      }
      seen.add(item.clipId);
    });
  });
export const CreateExportOnlyRequestSchema = createExportRequestBaseSchema
  .safeExtend({
    video: ClipVideoSnapshotSchema,
    selection: ClipSelectionSchema,
    sourceRights: ExportSourceRightsSnapshotSchema,
  })
  .superRefine(requireBilingualSubtitleTrackSnapshots)
  .superRefine(requireSourceRightsSnapshot)
  .superRefine(requireSourceRightsMatchVideo)
  .superRefine(requireNoSpeechSelectionConsistency);
export const TranscriptArtifactSchema = z.object({
  type: z.enum([
    "manifest",
    "provider-response",
    "original-normalized",
    "english-normalized",
    "original-srt",
    "english-srt",
  ]),
  objectKey: z.string().min(1),
  objectVersionId: z.string().min(1).optional(),
  byteSize: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export const TranscriptManifestSchema = z
  .object({
    schemaVersion: z.number().int().positive(),
    id: IdSchema,
    projectId: IdSchema,
    catalogVideoId: IdSchema,
    videoId: z.string().min(1).max(64),
    lineageId: IdSchema,
    version: z.number().int().positive(),
    sourceLanguage: z.string().min(2).max(35),
    targetLanguage: z.string().min(2).max(35),
    timingPrecision: TimingPrecisionSchema,
    provider: z.string().min(1),
    model: z.string().min(1).optional(),
    normalizationSchemaVersion: z.number().int().positive(),
    jobId: IdSchema.optional(),
    manualImportId: IdSchema.optional(),
    createdBy: IdSchema,
    createdAt: UtcTimestampSchema,
    /** Absent only on immutable manifests created before language gating. */
    languageDecision: LanguageDecisionSnapshotSchema.optional(),
    artifacts: z.array(TranscriptArtifactSchema).min(1),
  })
  .strict()
  .superRefine((manifest, context) => {
    if (
      (manifest.jobId === undefined) ===
      (manifest.manualImportId === undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["jobId"],
        message:
          "A transcript manifest requires exactly one worker job or manual import identity.",
      });
    }
  });

export const DerivedTranslationIdentitySchema = z
  .object({
    projectId: IdSchema,
    catalogVideoId: IdSchema,
    baseTranscriptVersionId: IdSchema,
    originalTrackId: IdSchema,
    originalContentSha256: z.string().regex(/^[a-f0-9]{64}$/),
    targetLanguage: LanguageTagSchema,
    provider: z.string().trim().min(1).max(160),
    model: z.string().trim().min(1).max(160).optional(),
    normalizationSchemaVersion: z.number().int().positive(),
  })
  .superRefine((identity, context) => {
    if (languagesEquivalent(identity.targetLanguage, "en")) {
      context.addIssue({
        code: "custom",
        path: ["targetLanguage"],
        message:
          "Supplemental derived translations must target a non-English language.",
      });
    }
  });

export const DerivedTranslationArtifactSchema = z.object({
  type: z.enum(["manifest", "translated-normalized"]),
  objectKey: z.string().min(1),
  objectVersionId: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export const DerivedTranslationManifestSchema = z.object({
  schemaVersion: z.literal(1),
  id: IdSchema,
  lineageId: IdSchema,
  version: z.number().int().positive(),
  identity: DerivedTranslationIdentitySchema,
  translatedTrackId: IdSchema,
  translatedTrackVersion: z.number().int().positive(),
  sourceTrackId: IdSchema,
  timingPrecision: TimingPrecisionSchema,
  idempotencyKey: z.string().trim().min(1).max(512),
  createdBy: IdSchema,
  createdAt: UtcTimestampSchema,
  artifacts: z.array(DerivedTranslationArtifactSchema).min(1),
});

export const PublishDerivedTranslationRequestSchema = z
  .object({
    identity: DerivedTranslationIdentitySchema,
    idempotencyKey: z.string().trim().min(1).max(512),
    transcript: NormalizedTranscriptSchema,
  })
  .superRefine((request, context) => {
    const track = request.transcript.track;
    if (track.kind !== "translation") {
      context.addIssue({
        code: "custom",
        path: ["transcript", "track", "kind"],
        message: "A supplemental translation must use the translation kind.",
      });
    }
    if (!languagesEquivalent(track.language, request.identity.targetLanguage)) {
      context.addIssue({
        code: "custom",
        path: ["transcript", "track", "language"],
        message:
          "Translated track language does not match the requested target.",
      });
    }
    if (track.sourceTrackId !== request.identity.originalTrackId) {
      context.addIssue({
        code: "custom",
        path: ["transcript", "track", "sourceTrackId"],
        message: "Translated track must link directly to the original track.",
      });
    }
  });

export const RequestDerivedTranslationSchema = z.object({
  identity: DerivedTranslationIdentitySchema,
  idempotencyKey: z.string().trim().min(1).max(512),
});

/** Read-only project-authorized lookup; it never creates translation work. */
export const LookupDerivedTranslationSchema = z
  .object({ identity: DerivedTranslationIdentitySchema })
  .strict();

export const DerivedTranslationJobSchema = z.object({
  id: IdSchema,
  lineageId: IdSchema,
  state: z.enum([
    "queued",
    "processing",
    "complete",
    "failed",
    "canceled",
    "superseded",
  ]),
  attempt: z.number().int().nonnegative(),
  createdAt: UtcTimestampSchema,
  updatedAt: UtcTimestampSchema,
});

export const DerivedTranslationSchema = z.object({
  manifest: DerivedTranslationManifestSchema,
  transcript: NormalizedTranscriptSchema,
});

export const PreferredTranscriptResolutionSchema = z.discriminatedUnion(
  "state",
  [
    z.object({
      state: z.literal("ready"),
      source: z.enum(["original", "english", "local", "shared", "generated"]),
      transcript: NormalizedTranscriptSchema,
    }),
    z.object({
      state: z.literal("needs_translation"),
      targetLanguage: LanguageTagSchema,
    }),
    z.object({
      state: z.literal("preferred_translation_unavailable"),
      targetLanguage: LanguageTagSchema,
      reason: z.string().trim().min(1).max(2_000),
    }),
  ],
);

/**
 * The renderer-safe transcript workspace projection. This deliberately
 * contains normalized track data and provenance only: cache locations,
 * object keys, presigned URLs, and credentials remain behind the local-agent
 * boundary.
 */
export const TranscriptWorkspaceResponseSchema = z
  .object({
    schemaVersion: z.literal(1),
    projectId: IdSchema,
    catalogVideoId: IdSchema,
    youtubeVideoId: z.string().min(1).max(64),
    sourceIdentity: SourceIdentityV1Schema.optional(),
    transcriptVersionId: IdSchema,
    source: z.enum(["verified-local-cache", "shared-store"]),
    /** Whether the active catalog version was checked in this login session. */
    catalogState: z.enum(["active_verified", "offline_cached"]),
    original: NormalizedTranscriptSchema,
    english: NormalizedTranscriptSchema,
    preferred: PreferredTranscriptResolutionSchema,
  })
  .strict()
  .superRefine((workspace, context) => {
    if (
      workspace.sourceIdentity?.provider === "youtube" &&
      workspace.sourceIdentity.providerMediaId !== workspace.youtubeVideoId
    ) {
      context.addIssue({
        code: "custom",
        path: ["sourceIdentity", "providerMediaId"],
        message:
          "The workspace source identity must match its legacy YouTube ID.",
      });
    }
    const original = workspace.original.track;
    const english = workspace.english.track;
    const directEnglish = languagesEquivalent(original.language, "en");
    const sameTrack =
      original.id === english.id &&
      original.version === english.version &&
      original.contentSha256 === english.contentSha256;

    if (
      workspace.catalogState === "offline_cached" &&
      workspace.source !== "verified-local-cache"
    ) {
      context.addIssue({
        code: "custom",
        path: ["catalogState"],
        message:
          "Offline transcript review must use an exact verified local cache.",
      });
    }

    for (const [name, transcript] of [
      ["original", workspace.original],
      ["english", workspace.english],
    ] as const) {
      if (transcript.track.videoId !== workspace.youtubeVideoId) {
        context.addIssue({
          code: "custom",
          path: [name, "track", "videoId"],
          message: "Workspace tracks must identify the workspace video.",
        });
      }
    }
    if (
      english.kind !== "english" ||
      !languagesEquivalent(english.language, "en")
    ) {
      context.addIssue({
        code: "custom",
        path: ["english", "track"],
        message: "The workspace English track must be canonical English.",
      });
    }
    if (directEnglish) {
      if (
        !sameTrack ||
        JSON.stringify(workspace.original) !== JSON.stringify(workspace.english)
      ) {
        context.addIssue({
          code: "custom",
          path: ["original"],
          message:
            "A direct-English workspace must alias the exact canonical English track.",
        });
      }
    } else if (
      original.kind !== "original" ||
      english.sourceTrackId !== original.id
    ) {
      context.addIssue({
        code: "custom",
        path: ["english", "track"],
        message:
          "A foreign-language workspace English track must be time-linked directly to its original track.",
      });
    }

    if (workspace.preferred.state !== "ready") {
      if (
        languagesEquivalent(workspace.preferred.targetLanguage, "en") ||
        languagesEquivalent(
          workspace.preferred.targetLanguage,
          original.language,
        )
      ) {
        context.addIssue({
          code: "custom",
          path: ["preferred", "targetLanguage"],
          message:
            "A non-ready preferred resolution must not request an already available base track.",
        });
      }
      return;
    }

    const preferred = workspace.preferred.transcript;
    if (preferred.track.videoId !== workspace.youtubeVideoId) {
      context.addIssue({
        code: "custom",
        path: ["preferred", "transcript", "track", "videoId"],
        message: "The preferred track must identify the workspace video.",
      });
    }
    if (workspace.preferred.source === "original") {
      if (JSON.stringify(preferred) !== JSON.stringify(workspace.original)) {
        context.addIssue({
          code: "custom",
          path: ["preferred", "transcript"],
          message:
            "The preferred original track must match the exact original track.",
        });
      }
    } else if (workspace.preferred.source === "english") {
      if (JSON.stringify(preferred) !== JSON.stringify(workspace.english)) {
        context.addIssue({
          code: "custom",
          path: ["preferred", "transcript"],
          message:
            "The preferred English track must match the exact English track.",
        });
      }
    } else if (
      preferred.track.kind !== "translation" ||
      preferred.track.sourceTrackId !== original.id ||
      preferred.track.timingPrecision !== original.timingPrecision
    ) {
      context.addIssue({
        code: "custom",
        path: ["preferred", "transcript", "track"],
        message:
          "A preferred translation must be time-linked directly to the exact original track.",
      });
    }
  });

export const FinalizedObjectSchema = TranscriptArtifactSchema.extend({
  objectVersionId: z.string().min(1),
});

export const TranscriptUploadTargetSchema = z.object({
  type: TranscriptArtifactSchema.shape.type,
  objectKey: z.string().min(1),
  uploadUrl: z.string().min(1),
});

export const TranscriptUploadGrantSchema = z.object({
  uploadId: IdSchema,
  jobId: IdSchema,
  projectId: IdSchema,
  catalogVideoId: IdSchema,
  lineageId: IdSchema,
  version: z.number().int().positive(),
  expiresAt: UtcTimestampSchema,
  targets: z.array(TranscriptUploadTargetSchema).min(2),
});

export const TranscriptDownloadTargetSchema = FinalizedObjectSchema.extend({
  downloadUrl: z.string().min(1),
});

export const FinalizeTranscriptRequestSchema = z.object({
  uploadId: IdSchema,
  idempotencyKey: z.string().min(1).max(512),
  manifest: FinalizedObjectSchema.extend({ type: z.literal("manifest") }),
});

const WordTimingTokenSchema = z.discriminatedUnion("status", [
  z.strictObject({
    tokenId: IdSchema,
    status: z.literal("acoustic"),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
  }),
  z.strictObject({
    tokenId: IdSchema,
    status: z.literal("unaligned"),
    startMs: z.null(),
    endMs: z.null(),
  }),
]);

/** Only measured times travel back. The catalog applies them to its own copy of
 * the transcript, so word timing can never change published text. */
export const CompleteWordTimingRequestSchema = z.strictObject({
  attempt: z.number().int().positive(),
  artifactId: z.string().trim().min(1).max(512),
  audio: TranscriptAlignmentAudioEvidenceSchema.optional(),
  tokens: z.array(WordTimingTokenSchema).min(1).max(500_000),
});

export const FailWordTimingRequestSchema = z.strictObject({
  attempt: z.number().int().positive(),
  code: z.string().trim().min(1).max(160),
  retryable: z.boolean(),
});

const WordTimingLeaseSecondsSchema = z.number().int().min(15).max(900);

export const ClaimWordTimingRequestSchema = z.strictObject({
  leaseSeconds: WordTimingLeaseSecondsSchema,
  /** Only clips last saved by then: the worker times yesterday's at night. */
  savedBefore: UtcTimestampSchema.optional(),
});

export const HeartbeatWordTimingRequestSchema = z.strictObject({
  leaseSeconds: WordTimingLeaseSecondsSchema,
  attempt: z.number().int().positive(),
});

export const ClaimedWordTimingJobSchema = z.strictObject({
  jobId: IdSchema,
  attempt: z.number().int().positive(),
  providerMediaId: z.string().min(1).max(64),
  transcript: NormalizedTranscriptSchema,
  /** The lines logged clips use. Only their words are measured. */
  segmentIds: z.array(IdSchema).min(1),
});

export const WordTimingOutcomeSchema = z.strictObject({
  /** `superseded`: the job was dropped before its result came in. */
  outcome: z.enum(["published", "superseded"]),
});

/** A foreign video's own transcript, saved before anyone asks for English. */
export const KeepOriginalTranscriptRequestSchema = z.strictObject({
  attempt: z.number().int().positive(),
  /** Whether this worker could translate the video if someone asked. */
  translatable: z.boolean(),
  transcript: NormalizedTranscriptSchema,
});

/** Cheap enough to poll: it never carries the transcript itself. */
/** How much of the speech an attempt has worked through, measured not guessed. */
export const SpeechProgressSchema = z.strictObject({
  percent: z.number().int().min(1).max(100),
  /** From the start of listening until `percent` was reached. */
  reachedMs: z.number().int().nonnegative(),
  /** From the start of listening until now. */
  elapsedMs: z.number().int().nonnegative(),
});
export type SpeechProgress = z.infer<typeof SpeechProgressSchema>;

export const VideoTranslationStatusSchema = z.strictObject({
  language: LanguageTagSchema,
  /** Sent because browsers can't name every language YouTube reports. */
  languageName: z.string().min(1),
  state: z.enum([
    "offered",
    "waiting",
    "translating",
    /** Translation requested, but no current worker can report progress. */
    "paused",
    /** Asked to stop; the worker still has the job. */
    "canceling",
    "failed",
    "unsupported",
    /** English is published. */
    "ready",
  ]),
  /** Absent until the current attempt has finished a part. */
  progress: SpeechProgressSchema.optional(),
});

export const AddEnglishSubtitlesRequestSchema = z.strictObject({
  format: z.enum(["srt", "vtt"]),
  text: z
    .string()
    .min(1)
    .max(20 * 1024 * 1024),
});

export const ActiveTranscriptBundleSchema = z
  .object({
    transcriptVersionId: IdSchema,
    // Only a target-owned imported catalog version carries publication identity.
    // The immutable manifest still names the original publication.
    publication: z
      .object({
        projectId: IdSchema,
        transcriptVersionId: IdSchema,
        catalogProjectId: IdSchema,
      })
      .strict()
      .optional(),
    manifest: TranscriptManifestSchema,
    manifestObject: FinalizedObjectSchema.extend({
      type: z.literal("manifest"),
    }),
    downloads: z.array(TranscriptDownloadTargetSchema).min(2),
  })
  .superRefine((bundle, context) => {
    if (
      bundle.publication &&
      (bundle.publication.projectId !== bundle.manifest.projectId ||
        bundle.publication.transcriptVersionId !== bundle.manifest.id ||
        bundle.publication.transcriptVersionId === bundle.transcriptVersionId)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Imported transcript publication identity does not match its manifest.",
      });
    }
  });

export const ProjectKeywordScanInputSnapshotSchema = z
  .object({
    job: ProjectKeywordScanJobSchema,
    attempt: z.number().int().positive(),
    aliases: z.array(ProjectKeywordScanAliasInputSchema).max(20_000),
    transcript: ActiveTranscriptBundleSchema,
    durationMs: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine((snapshot, context) => {
    if (
      snapshot.job.state !== "scanning" ||
      snapshot.job.attempt !== snapshot.attempt ||
      snapshot.transcript.transcriptVersionId !==
        snapshot.job.transcriptVersionId ||
      snapshot.transcript.manifest.id !==
        (snapshot.transcript.publication?.transcriptVersionId ??
          snapshot.job.transcriptVersionId) ||
      (snapshot.transcript.publication?.catalogProjectId ??
        snapshot.transcript.manifest.projectId) !== snapshot.job.projectId ||
      snapshot.transcript.manifest.catalogVideoId !==
        snapshot.job.projectVideoId
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Keyword scan input must bind one active lease to its exact transcript bundle.",
      });
    }
    if (
      new Set(snapshot.aliases.map((alias) => alias.aliasId)).size !==
      snapshot.aliases.length
    ) {
      context.addIssue({
        code: "custom",
        path: ["aliases"],
        message: "Keyword scan aliases must be unique by stable alias ID.",
      });
    }
  });

export const ManualTimedTranscriptFormatSchema = z.enum(["srt", "vtt"]);

export const ManualTimedTranscriptFileDescriptorSchema = z
  .object({
    format: ManualTimedTranscriptFormatSchema,
    byteSize: z
      .number()
      .int()
      .positive()
      .max(20 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export const CreateManualTimedTranscriptImportRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    languageDecisionId: IdSchema,
    expectedDecisionVersion: z.number().int().positive(),
    batchItemId: IdSchema,
    expectedBatchItemVersion: z.number().int().positive(),
    original: ManualTimedTranscriptFileDescriptorSchema,
    english: ManualTimedTranscriptFileDescriptorSchema,
  })
  .strict();

export const ManualTimedTranscriptUploadTargetSchema = z
  .object({
    role: z.enum(["original", "english"]),
    format: ManualTimedTranscriptFormatSchema,
    objectKey: z.string().min(1).max(2_048),
    uploadUrl: z.string().min(1).max(8_192),
  })
  .strict();

export const ManualTimedTranscriptImportUploadGrantSchema = z
  .object({
    importId: IdSchema,
    projectId: IdSchema,
    catalogVideoId: IdSchema,
    batchItemId: IdSchema,
    sourceLanguage: LanguageTagSchema,
    languageDecisionId: IdSchema,
    languageDecisionVersion: z.number().int().positive(),
    expiresAt: UtcTimestampSchema,
    targets: z.array(ManualTimedTranscriptUploadTargetSchema).length(2),
  })
  .strict()
  .superRefine((grant, context) => {
    const roles = new Set(grant.targets.map((target) => target.role));
    if (roles.size !== 2 || !roles.has("original") || !roles.has("english")) {
      context.addIssue({
        code: "custom",
        path: ["targets"],
        message:
          "A timed transcript import requires one target per track role.",
      });
    }
  });

export const ManualTimedTranscriptUploadReceiptSchema = z
  .object({
    objectVersionId: z.string().min(1).max(1_024),
    byteSize: z
      .number()
      .int()
      .positive()
      .max(20 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export const FinalizeManualTimedTranscriptImportRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    original: ManualTimedTranscriptUploadReceiptSchema,
    english: ManualTimedTranscriptUploadReceiptSchema,
  })
  .strict();

export const ManualTimedTranscriptCandidateSchema = z
  .object({
    candidateId: IdSchema,
    transcriptVersionId: IdSchema,
    timingPrecision: z.literal("cue"),
    finalizedAt: UtcTimestampSchema,
  })
  .strict();

export const ManualTimedTranscriptImportStatusSchema = z
  .object({
    importId: IdSchema,
    projectId: IdSchema,
    catalogVideoId: IdSchema,
    batchItemId: IdSchema,
    state: z.enum(["staged", "finalizing", "finalized", "expired"]),
    version: z.number().int().positive(),
    sourceLanguage: LanguageTagSchema,
    targetLanguage: z.literal("en"),
    languageDecisionId: IdSchema,
    languageDecisionVersion: z.number().int().positive(),
    createdAt: UtcTimestampSchema,
    expiresAt: UtcTimestampSchema,
    candidate: ManualTimedTranscriptCandidateSchema.optional(),
  })
  .strict()
  .superRefine((status, context) => {
    if ((status.state === "finalized") !== (status.candidate !== undefined)) {
      context.addIssue({
        code: "custom",
        path: ["candidate"],
        message: "Only a finalized import may expose its candidate identity.",
      });
    }
  });

export const ManualTimedTranscriptImportStatusQuerySchema = z
  .object({ batchItemId: IdSchema })
  .strict();

export const ManualTimedTranscriptCandidateReviewQuerySchema = z
  .object({
    offset: z.coerce.number().int().nonnegative().default(0),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();

export const ManualTimedTranscriptReviewCueSchema = z
  .object({
    id: IdSchema,
    ordinal: z.number().int().nonnegative(),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    text: z.string().trim().min(1).max(20_000),
  })
  .strict()
  .refine((cue) => cue.endMs > cue.startMs, {
    message: "Transcript review cue end must be after its start.",
  });

export const ManualTimedTranscriptReviewTrackSchema = z
  .object({
    trackId: IdSchema,
    trackVersion: z.number().int().positive(),
    language: LanguageTagSchema,
    kind: z.enum(["original", "english"]),
    source: z.literal("manual-import"),
    provider: z.string().min(1).max(160),
    sourceTrackId: IdSchema.optional(),
    timingPrecision: z.literal("cue"),
    contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
    totalCues: z.number().int().nonnegative(),
    cues: z.array(ManualTimedTranscriptReviewCueSchema).max(100),
  })
  .strict();

export const ManualTimedTranscriptCandidateReviewPageSchema = z
  .object({
    candidateId: IdSchema,
    importId: IdSchema,
    transcriptVersionId: IdSchema,
    projectId: IdSchema,
    catalogVideoId: IdSchema,
    projectVideoVersion: z.number().int().positive(),
    languageDecisionId: IdSchema,
    languageDecisionVersion: z.number().int().positive(),
    finalizedAt: UtcTimestampSchema,
    offset: z.number().int().nonnegative(),
    limit: z.number().int().min(1).max(100),
    hasMore: z.boolean(),
    original: ManualTimedTranscriptReviewTrackSchema.extend({
      kind: z.literal("original"),
      sourceTrackId: z.undefined().optional(),
    }).strict(),
    english: ManualTimedTranscriptReviewTrackSchema.extend({
      kind: z.literal("english"),
      language: z.literal("en"),
      sourceTrackId: IdSchema,
    }).strict(),
  })
  .strict()
  .superRefine((page, context) => {
    if (page.english.sourceTrackId !== page.original.trackId) {
      context.addIssue({
        code: "custom",
        path: ["english", "sourceTrackId"],
        message:
          "The reviewed English track must link directly to the reviewed original track.",
      });
    }
    for (const [role, track] of [
      ["original", page.original],
      ["english", page.english],
    ] as const) {
      if (track.cues.length > page.limit) {
        context.addIssue({
          code: "custom",
          path: [role, "cues"],
          message: "Transcript review pages must remain within their limit.",
        });
      }
    }
  });

export const ActivateManualTimedTranscriptCandidateRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    importId: IdSchema,
    candidateId: IdSchema,
    transcriptVersionId: IdSchema,
    expectedProjectVideoVersion: z.number().int().positive(),
    languageDecisionId: IdSchema,
    expectedLanguageDecisionVersion: z.number().int().positive(),
  })
  .strict();

export const ManualTimedTranscriptActivationStatusSchema = z
  .object({
    activationId: IdSchema,
    state: z.enum(["activated", "superseded"]),
    projectId: IdSchema,
    catalogVideoId: IdSchema,
    importId: IdSchema,
    candidateId: IdSchema,
    transcriptVersionId: IdSchema,
    languageDecisionId: IdSchema,
    languageDecisionVersion: z.number().int().positive(),
    projectVideoVersion: z.number().int().positive(),
    activatedAt: UtcTimestampSchema,
  })
  .strict();

export const BatchSourcePolicySchema = z.enum([
  "prefer-existing",
  "captions-then-generate",
  "force-generate",
]);

export const BatchPrioritySchema = z.enum(["low", "normal", "high"]);

export const CaptionTrackCandidateSchema = z.object({
  id: z.string().min(1).max(512),
  language: z.string().min(2).max(35),
  kind: z.enum(["manual", "automatic"]),
  translatable: z.boolean(),
  downloadAccess: z.enum([
    "available",
    "authorization-required",
    "unavailable",
  ]),
  /** What the platform says is spoken in the video, which can differ from the
   * language of an uploaded track. Absent when the platform does not say. */
  spokenLanguage: z.string().min(2).max(35).optional(),
});

export const TranscriptSourcePlanSchema = z.discriminatedUnion("strategy", [
  z.object({
    strategy: z.literal("caption"),
    track: CaptionTrackCandidateSchema,
    sourceLanguage: z.string().min(2).max(35),
    targetLanguage: z.string().min(2).max(35),
    requiresTranslation: z.boolean(),
    reason: z.enum([
      "manual-target-language",
      "automatic-target-language",
      "manual-original-language",
      "automatic-original-language",
    ]),
  }),
  z.object({
    strategy: z.literal("speech-to-text"),
    targetLanguage: z.string().min(2).max(35),
    requiresLanguageDetection: z.literal(true),
    reason: z.enum([
      "forced-generation",
      "no-caption-tracks",
      "no-downloadable-caption-tracks",
      "caption-acquisition-failed",
    ]),
  }),
]);

export const BatchPreflightStatusSchema = z.enum([
  "ready",
  "existing-transcript",
  "duplicate",
  "unsupported",
  "metadata-failed",
]);

export const BatchProcessingNeedSchema = z.enum([
  "transcription",
  "reuse-shared",
  "none",
]);

export const BatchInputListSchema = z
  .array(z.string().trim().min(1).max(2_000))
  .min(1)
  .max(500);

/** Opaque registry identity; never a closed vendor enum. */
export const ProviderIdSchema = z
  .string()
  .trim()
  .min(3)
  .max(160)
  .regex(
    /^[a-z0-9](?:[a-z0-9.-]{1,158}[a-z0-9])?$/,
    "Provider IDs must be stable lowercase identifiers, not paths or URLs.",
  );

export const LanguageServiceKindSchema = z.enum([
  "translation",
  "transcription",
]);
export const CloudProviderStateSchema = z.enum([
  "draft",
  "enabled",
  "draining",
  "disabled",
  "suspended",
]);
export const ProviderInputModeSchema = z.enum([
  "text_segments",
  "object_uri",
  "direct_upload",
  "byte_stream",
  "source_url",
]);

export const ProviderLanguageCapabilitySchema = z
  .object({
    language: LanguageTagSchema,
    roles: z
      .array(z.enum(["source", "target", "detected"]))
      .min(1)
      .max(3),
    supportsAutoDetection: z.boolean().default(false),
  })
  .strict();

export const ProviderDisclosureSchema = z
  .object({
    version: z.number().int().positive(),
    title: z.string().trim().min(1).max(160),
    summary: z.string().trim().min(1).max(4_000),
    dataCategories: z
      .array(z.enum(["transcript_text", "audio_media", "metadata"]))
      .min(1)
      .max(3),
    publishedAt: UtcTimestampSchema,
  })
  .strict();

export const ProviderPricingUnitSchema = z.enum([
  "characters",
  "audio_seconds",
  "requests",
  "compound",
]);

export const ProviderPricingScheduleSchema = z
  .object({
    currency: z
      .string()
      .trim()
      .regex(/^[A-Z]{3}$/),
    unit: ProviderPricingUnitSchema,
    amountMicros: z.number().int().nonnegative(),
    quantity: z.number().positive(),
    effectiveAt: UtcTimestampSchema,
    description: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

/**
 * An opaque server-side handle to a credential kept in a protected secret
 * store. It deliberately cannot be an API key, password, or serialized
 * credential value.
 */
export const ProtectedCredentialReferenceSchema = z
  .string()
  .trim()
  .min(8)
  .max(512)
  .regex(
    /^(?:credential|keychain|kms|secret|vault):[A-Za-z0-9._:/-]+$/,
    "Credential configuration must be a protected-store reference.",
  );

/** Renderer-safe descriptor. Credential values are never represented here. */
export const CloudProviderDescriptorSchema = z
  .object({
    id: ProviderIdSchema,
    service: LanguageServiceKindSchema,
    displayName: z.string().trim().min(1).max(160),
    adapterContractVersion: z.number().int().positive(),
    configurationRevision: z.string().trim().min(1).max(160),
    capabilityRevision: z.string().trim().min(1).max(160),
    supportedLanguages: z.array(ProviderLanguageCapabilitySchema).max(1_000),
    inputModes: z.array(ProviderInputModeSchema).min(1).max(5),
    disclosure: ProviderDisclosureSchema,
    pricing: ProviderPricingScheduleSchema,
    state: CloudProviderStateSchema,
  })
  .strict()
  .superRefine((descriptor, context) => {
    if (
      new Set(descriptor.supportedLanguages.map((item) => item.language))
        .size !== descriptor.supportedLanguages.length
    ) {
      context.addIssue({
        code: "custom",
        path: ["supportedLanguages"],
        message: "A provider can describe each normalized language only once.",
      });
    }
  });

export const PaidServiceSchema = z.enum([
  "transcription",
  "translation",
  "narration",
]);
export const PaidServicePolicySchema = z.enum([
  "off",
  "approval_required",
  "producers",
  "producers_and_editors",
  "everyone_except_viewers",
]);
export const PaidServiceDenialSchema = z.enum([
  "approval_required",
  "off",
  "not_set_up",
  "not_for_viewers",
]);
export const PaidServiceDecisionSchema = z.enum([
  "allowed",
  ...PaidServiceDenialSchema.options,
]);
const PaidServiceVersionSchema = z.number().int().min(0).max(2147483647);
export const PaidServiceEntrySchema = z
  .object({
    service: PaidServiceSchema,
    policy: PaidServicePolicySchema,
    version: PaidServiceVersionSchema,
    provider: CloudProviderDescriptorSchema.nullable(),
    forYou: PaidServiceDecisionSchema,
  })
  .strict()
  .refine(
    (entry) =>
      entry.provider === null || entry.provider.service === entry.service,
    { path: ["provider"], message: "Provider must match the paid service." },
  );
export const UpdatePaidServicePolicySchema = z
  .object({
    policy: PaidServicePolicySchema,
    expectedVersion: PaidServiceVersionSchema,
  })
  .strict();
const PaidMicrosSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const RemainingPaidMicrosSchema = z
  .number()
  .int()
  .min(Number.MIN_SAFE_INTEGER)
  .max(Number.MAX_SAFE_INTEGER);
export const UpdatePaidServiceLimitSchema = z
  .object({
    limitMicros: PaidMicrosSchema.nullable(),
    expectedVersion: PaidServiceVersionSchema,
  })
  .strict();
export const MonthlyPaidServiceLimitSchema = z
  .object({
    limitMicros: PaidMicrosSchema.nullable(),
    currency: z.literal("USD"),
    version: PaidServiceVersionSchema,
    canEdit: z.boolean(),
  })
  .strict();
const PaidServiceAmountsSchema = z
  .object({
    spentMicros: PaidMicrosSchema,
    heldMicros: PaidMicrosSchema,
  })
  .strict();
export const PaidServiceSpendingSchema = PaidServiceAmountsSchema.extend({
  limitMicros: PaidMicrosSchema.nullable(),
  remainingMicros: RemainingPaidMicrosSchema.nullable(),
  warning: z.boolean(),
  byService: z
    .object({
      transcription: PaidServiceAmountsSchema,
      translation: PaidServiceAmountsSchema,
      narration: PaidServiceAmountsSchema,
    })
    .strict()
    .optional(),
}).strict();
export const PaidServiceEstimateSchema = z
  .object({
    currency: z.literal("USD"),
    estimateMicros: PaidMicrosSchema.nullable(),
    fits: z.boolean(),
    // Aggregate warning is Producer-only.
    warning: z.boolean().optional(),
  })
  .strict();
export const PaidServiceBudgetDenialDetailsSchema = z
  .object({
    freeRoute: z.literal("local"),
    estimateMicros: PaidMicrosSchema.nullable(),
    fits: z.literal(false),
    remainingMicros: RemainingPaidMicrosSchema.optional(),
  })
  .strict();

/** One paid job a person asks a Producer to approve. */
export const PaidServiceRequestStateSchema = z.enum([
  "pending",
  "withdrawn",
  "declined",
  "approved",
  "expired",
  "released",
  "revoked",
  "estimate_rose",
  "started",
]);
/** What leaves VERA for the provider. */
export const PaidServiceSentSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("audio"), seconds: z.number().int().positive() })
    .strict(),
  z
    .object({
      kind: z.literal("transcript_text"),
      estimatedCharacters: z.number().int().positive(),
    })
    .strict(),
]);
export const EstimatePaidServiceRequestSchema = z
  .object({
    sourceId: IdSchema,
    service: LanguageServiceKindSchema,
    providerId: ProviderIdSchema,
  })
  .strict();
const PaidRequestProviderSchema = z
  .object({ id: ProviderIdSchema, displayName: z.string().min(1) })
  .strict();
/** Nulls mean no estimate is possible, so nothing can be asked or started. */
export const PaidServiceRequestEstimateSchema = z
  .object({
    provider: PaidRequestProviderSchema,
    disclosureVersion: z.number().int().positive(),
    sent: PaidServiceSentSchema.nullable(),
    currency: z.literal("USD"),
    estimateMicros: PaidMicrosSchema.nullable(),
    maximumMicros: PaidMicrosSchema.nullable(),
    fits: z.boolean(),
    freeRoute: z.literal("local"),
  })
  .strict();
const PaidRequestMessageSchema = z.string().trim().min(1).max(500);
export const CreatePaidServiceRequestSchema =
  EstimatePaidServiceRequestSchema.extend({
    disclosureVersion: z.number().int().positive(),
    targetLanguage: LanguageTagSchema.default("en"),
    fallback: z.enum(["local", "none"]).default("local"),
    /** The amounts the person was shown. */
    estimateMicros: PaidMicrosSchema,
    maximumMicros: PaidMicrosSchema,
    message: PaidRequestMessageSchema.optional(),
    idempotencyKey: z.string().trim().min(1).max(512),
  }).strict();
export const PaidServiceRequestCommandSchema = z
  .object({ expectedVersion: z.number().int().positive() })
  .strict();
export const DecidePaidServiceRequestSchema = z.discriminatedUnion("action", [
  PaidServiceRequestCommandSchema.extend({
    action: z.literal("approve"),
  }).strict(),
  PaidServiceRequestCommandSchema.extend({
    action: z.literal("decline"),
    message: PaidRequestMessageSchema.optional(),
  }).strict(),
  PaidServiceRequestCommandSchema.extend({
    action: z.literal("revoke"),
  }).strict(),
]);
export const StartPaidServiceRequestSchema =
  PaidServiceRequestCommandSchema.extend({
    /** The estimate shown beside Start. */
    estimateMicros: PaidMicrosSchema,
    /** Older clients may replay an already started request, but new work
     * requires explicit consent to the disclosure shown beside Start. */
    disclosureVersion: z.number().int().positive().optional(),
    consentAccepted: z.literal(true).optional(),
  }).strict();
const PaidRequestPersonSchema = z
  .object({ userId: IdSchema, displayName: z.string() })
  .strict();
export const PaidServiceRequestSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    source: z.object({ id: IdSchema, title: z.string() }).strict(),
    service: LanguageServiceKindSchema,
    provider: PaidRequestProviderSchema,
    disclosureVersion: z.number().int().positive(),
    targetLanguage: z.string(),
    fallback: z.enum(["local", "none"]),
    sent: PaidServiceSentSchema,
    currency: z.literal("USD"),
    estimateMicros: PaidMicrosSchema,
    maximumMicros: PaidMicrosSchema,
    requestedBy: PaidRequestPersonSchema,
    message: z.string().nullable(),
    state: PaidServiceRequestStateSchema,
    decidedBy: PaidRequestPersonSchema.nullable(),
    decidedAt: UtcTimestampSchema.nullable(),
    decisionMessage: z.string().nullable(),
    /** An approval not started by this moment has ended. */
    expiresAt: UtcTimestampSchema.nullable(),
    batchId: IdSchema.nullable(),
    version: z.number().int().positive(),
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
  })
  .strict();
export const PaidServiceRequestListSchema = z
  .object({
    requests: z.array(PaidServiceRequestSchema),
    /** Producers only: requests waiting for a decision. */
    pendingRequestCount: z.number().int().nonnegative().optional(),
  })
  .strict();

export const ProjectPaidServicesSchema = z
  .object({
    services: z
      .array(PaidServiceEntrySchema)
      .length(3)
      .refine(
        (entries) => new Set(entries.map((entry) => entry.service)).size === 3,
      ),
    canEdit: z.boolean(),
    monthlyLimit: MonthlyPaidServiceLimitSchema.optional(),
    spending: PaidServiceSpendingSchema.optional(),
    /** Producers only: the count for the settings gear. */
    pendingRequestCount: z.number().int().nonnegative().optional(),
  })
  .strict();
export const AccountPaidServiceProjectSchema = z
  .object({
    projectId: IdSchema,
    name: z.string(),
    role: ProjectRoleSchema,
    services: z
      .array(
        z
          .object({
            service: PaidServiceSchema,
            forYou: PaidServiceDecisionSchema,
          })
          .strict(),
      )
      .length(3)
      .refine(
        (entries) => new Set(entries.map((entry) => entry.service)).size === 3,
      ),
  })
  .strict();
export const AccountPaidServicesSchema = z.array(
  AccountPaidServiceProjectSchema,
);

/** Server-only configuration: it intentionally contains a protected reference,
 * never a credential value, and is never nested in a public descriptor. */
export const CloudProviderServerConfigurationSchema = z
  .object({
    providerId: ProviderIdSchema,
    region: z.string().trim().min(1).max(160).optional(),
    protectedCredentialReference: ProtectedCredentialReferenceSchema,
    version: z.number().int().positive(),
    updatedAt: UtcTimestampSchema,
  })
  .strict();

export const CloudProviderConfigurationAuditSchema = z
  .object({
    id: IdSchema,
    providerId: ProviderIdSchema,
    actorId: IdSchema,
    priorVersion: z.number().int().nonnegative(),
    nextVersion: z.number().int().positive(),
    changedFields: z
      .array(
        z.enum([
          "region",
          "protected_credential_reference",
          "pricing",
          "disclosure",
        ]),
      )
      .min(1)
      .max(4),
    changedAt: UtcTimestampSchema,
    reason: z.string().trim().min(1).max(1_000),
  })
  .strict()
  .superRefine((audit, context) => {
    if (new Set(audit.changedFields).size !== audit.changedFields.length) {
      context.addIssue({
        code: "custom",
        path: ["changedFields"],
        message: "Configuration audit fields must be unique.",
      });
    }
  });

const CloudExecutionPolicyBaseSchema = z
  .object({
    schemaVersion: z.literal(1),
    execution: z.enum(["local", "cloud"]),
    providerId: ProviderIdSchema.optional(),
    /** Cloud work can fall back only to its corresponding local implementation. */
    fallback: z.enum(["none", "local"]).default("local"),
  })
  .strict()
  .superRefine((policy, context) => {
    if ((policy.execution === "cloud") !== (policy.providerId !== undefined)) {
      context.addIssue({
        code: "custom",
        path: [policy.execution === "cloud" ? "providerId" : "execution"],
        message: "Cloud execution requires exactly one provider ID.",
      });
    }
  });

export const TranslationExecutionPolicySchema = CloudExecutionPolicyBaseSchema;
export const TranscriptionExecutionPolicySchema =
  CloudExecutionPolicyBaseSchema;

export const CloudProviderAccessStateSchema = z.enum([
  "requested",
  "approved",
  "denied",
  "withdrawn",
  "revoked",
]);

export const CloudProviderAccessRequestSchema = z
  .object({
    id: IdSchema,
    providerId: ProviderIdSchema,
    service: LanguageServiceKindSchema,
    accountId: IdSchema,
    disclosureVersion: z.number().int().positive(),
    consentAcceptedAt: UtcTimestampSchema,
    state: CloudProviderAccessStateSchema,
    decisionBy: IdSchema.optional(),
    decisionAt: UtcTimestampSchema.optional(),
    decisionReason: z.string().trim().min(1).max(500).optional(),
    version: z.number().int().positive(),
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((request, context) => {
    const decided = ["approved", "denied", "revoked"].includes(request.state);
    if (
      decided !==
      (request.decisionBy !== undefined && request.decisionAt !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        message: "Provider access decision evidence must match its state.",
      });
    }
  });

export const CloudProviderAccessDecisionSchema = z
  .object({
    action: z.enum(["approve", "deny", "revoke"]),
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const CloudProviderPreferenceSchema = z
  .object({
    service: LanguageServiceKindSchema,
    providerId: ProviderIdSchema,
    accessRequestId: IdSchema,
    version: z.number().int().positive(),
    updatedAt: UtcTimestampSchema,
  })
  .strict();

export const UpdateCloudProviderPreferenceRequestSchema = z
  .object({
    providerId: ProviderIdSchema,
    accessRequestId: IdSchema,
    expectedVersion: z.number().int().nonnegative(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();
export const ClearCloudProviderPreferenceRequestSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const CreateCloudProviderAccessRequestSchema = z
  .object({
    providerId: ProviderIdSchema,
    service: LanguageServiceKindSchema,
    disclosureVersion: z.number().int().positive(),
    consentAccepted: z.literal(true),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const WithdrawCloudProviderAccessRequestSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const IssueCloudProviderLaunchGrantRequestSchema = z
  .object({
    providerId: ProviderIdSchema,
    service: LanguageServiceKindSchema,
    accessRequestId: IdSchema,
    expectedAccessVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const RevokeCloudProviderLaunchGrantRequestSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const UpdateCloudProviderStateRequestSchema = z
  .object({
    state: CloudProviderStateSchema,
    recommended: z.boolean().optional(),
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const UpdateCloudProviderConfigurationRequestSchema = z
  .object({
    region: z.string().trim().min(1).max(160).optional(),
    protectedCredentialReference: ProtectedCredentialReferenceSchema.optional(),
    pricing: ProviderPricingScheduleSchema.optional(),
    disclosure: ProviderDisclosureSchema.optional(),
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
    reason: z.string().trim().min(1).max(1_000),
  })
  .strict()
  .refine(
    (request) =>
      request.region !== undefined ||
      request.protectedCredentialReference !== undefined ||
      request.pricing !== undefined ||
      request.disclosure !== undefined,
    {
      message: "Provider configuration update must change at least one field.",
    },
  );

export const CloudProviderLaunchGrantSchema = z
  .object({
    id: IdSchema,
    providerId: ProviderIdSchema,
    service: LanguageServiceKindSchema,
    accessRequestId: IdSchema,
    expiresAt: UtcTimestampSchema,
    /** Opaque reference only; the grant secret stays in the desktop main process. */
    grantReference: z.string().trim().min(1).max(512),
    version: z.number().int().positive(),
    issuedAt: UtcTimestampSchema,
  })
  .strict();

/** Explicit consent for a selected provider at a project Start boundary. */
export const ProjectProviderConsentSchema = z
  .object({
    providerId: ProviderIdSchema,
    service: LanguageServiceKindSchema,
    disclosureVersion: z.number().int().positive(),
    consentAccepted: z.literal(true),
  })
  .strict();

/** Server-side evidence, not a renderer-facing grant or permission token. */
export const ProjectProviderConsentEvidenceSchema = z
  .object({
    projectId: IdSchema,
    accountId: IdSchema,
    providerId: ProviderIdSchema,
    service: LanguageServiceKindSchema,
    disclosureVersion: z.number().int().positive(),
    consentAcceptedAt: UtcTimestampSchema,
  })
  .strict();

export const ProjectProviderLaunchAuthoritySchema =
  ProjectProviderConsentEvidenceSchema.extend({
    id: IdSchema,
    issuedAt: UtcTimestampSchema,
    expiresAt: UtcTimestampSchema,
    version: z.number().int().positive(),
  })
    .strict()
    .refine(
      (grant) =>
        Date.parse(grant.consentAcceptedAt) <= Date.parse(grant.issuedAt) &&
        Date.parse(grant.issuedAt) < Date.parse(grant.expiresAt),
      { message: "Project provider authority timestamps are inconsistent." },
    );

/** A saved provider choice conveys neither consent nor spending authority. */
export const CloudProviderSelectionPreferenceSchema =
  CloudProviderPreferenceSchema.omit({ accessRequestId: true }).strict();

export const UpdateCloudProviderSelectionPreferenceRequestSchema =
  UpdateCloudProviderPreferenceRequestSchema.omit({
    accessRequestId: true,
  }).strict();

export const CloudProviderUsageSchema = z
  .object({
    id: IdSchema,
    providerId: ProviderIdSchema,
    service: LanguageServiceKindSchema,
    accountId: IdSchema,
    operationId: IdSchema.optional(),
    pricing: ProviderPricingScheduleSchema,
    quantity: z.number().nonnegative(),
    estimatedCostMicros: z.number().int().nonnegative(),
    recordedAt: UtcTimestampSchema,
  })
  .strict();

export const CloudProviderOperationStateSchema = z.enum([
  "staging",
  "submitted",
  "running",
  "succeeded",
  "failed",
  "canceled",
]);
export const CloudProviderCleanupStateSchema = z.enum([
  "not_required",
  "pending",
  "completed",
  "failed",
]);

export const CloudProviderOperationAttemptSchema = z
  .object({
    attempt: z.number().int().positive(),
    externalOperationReference: z.string().trim().min(1).max(1_024).optional(),
    state: CloudProviderOperationStateSchema,
    progressPercent: z.number().int().min(0).max(100).optional(),
    startedAt: UtcTimestampSchema,
    finishedAt: UtcTimestampSchema.optional(),
    sanitizedFailureCode: z.string().trim().min(1).max(160).optional(),
  })
  .strict();

export const CloudProviderCleanupEvidenceSchema = z
  .object({
    state: CloudProviderCleanupStateSchema,
    completedAt: UtcTimestampSchema.optional(),
    sanitizedFailureCode: z.string().trim().min(1).max(160).optional(),
  })
  .strict()
  .superRefine((cleanup, context) => {
    if (cleanup.state === "completed" && cleanup.completedAt === undefined) {
      context.addIssue({
        code: "custom",
        path: ["completedAt"],
        message: "Completed cleanup needs a timestamp.",
      });
    }
    if (
      (cleanup.state === "failed") !==
      (cleanup.sanitizedFailureCode !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["sanitizedFailureCode"],
        message: "Only failed cleanup carries a sanitized failure code.",
      });
    }
  });

export const CloudProviderOperationSchema = z
  .object({
    id: IdSchema,
    providerId: ProviderIdSchema,
    service: LanguageServiceKindSchema,
    accountId: IdSchema,
    policySnapshot: CloudExecutionPolicyBaseSchema,
    configurationRevision: z.string().trim().min(1).max(160),
    capabilityRevision: z.string().trim().min(1).max(160),
    inputMode: ProviderInputModeSchema,
    state: CloudProviderOperationStateSchema,
    attempts: z.array(CloudProviderOperationAttemptSchema).max(100),
    cleanup: CloudProviderCleanupEvidenceSchema,
    terminalAt: UtcTimestampSchema.optional(),
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((operation, context) => {
    if (
      operation.policySnapshot.execution !== "cloud" ||
      operation.policySnapshot.providerId !== operation.providerId
    ) {
      context.addIssue({
        code: "custom",
        path: ["policySnapshot"],
        message:
          "A cloud operation must retain its exact cloud-provider policy.",
      });
    }
    if (
      new Set(operation.attempts.map((attempt) => attempt.attempt)).size !==
      operation.attempts.length
    ) {
      context.addIssue({
        code: "custom",
        path: ["attempts"],
        message: "Provider operation attempts must be unique.",
      });
    }
    const terminal = ["succeeded", "failed", "canceled"].includes(
      operation.state,
    );
    if (terminal !== (operation.terminalAt !== undefined)) {
      context.addIssue({
        code: "custom",
        path: ["terminalAt"],
        message: "Terminal provider operations require terminal evidence only.",
      });
    }
  });

export const LocalModelSourceStateSchema = z.enum(["enabled", "disabled"]);
export const LocalModelCandidateStateSchema = z.enum([
  "discovered",
  "evaluating",
  "evaluated",
  "rejected",
]);
export const LocalModelAvailabilityStateSchema = z.enum([
  "enabled",
  "enabled_by_override",
  "disabled",
  "revoked",
]);
export const LocalModelFindingClassSchema = z.enum([
  "hard_safety",
  "recommendation",
]);
export const LocalModelFindingStateSchema = z.enum([
  "pass",
  "fail",
  "not_recommended",
]);

export const LocalModelSourceSchema = z
  .object({
    id: ProviderIdSchema,
    adapter: z.literal("argos-package-index"),
    sourceUrl: z.url(),
    state: LocalModelSourceStateSchema,
    refreshIntervalHours: z
      .number()
      .int()
      .min(1)
      .max(24 * 31),
    version: z.number().int().positive(),
  })
  .strict();

export const LocalModelFeedSnapshotSchema = z
  .object({
    id: IdSchema,
    sourceId: ProviderIdSchema,
    sourceUrl: z.url(),
    feedSha256: Sha256Schema,
    rawFeedArtifactId: z.string().trim().min(1).max(512),
    rawFeedByteSize: z.number().int().positive(),
    fetchedAt: UtcTimestampSchema,
    additions: z.number().int().nonnegative(),
    changes: z.number().int().nonnegative(),
    removals: z.number().int().nonnegative(),
  })
  .strict();

export const LocalModelEvaluationFindingSchema = z
  .object({
    code: z.string().trim().min(1).max(160),
    class: LocalModelFindingClassSchema,
    state: LocalModelFindingStateSchema,
    message: z.string().trim().min(1).max(1_000),
  })
  .strict()
  .superRefine((finding, context) => {
    if (
      finding.class === "hard_safety" &&
      finding.state === "not_recommended"
    ) {
      context.addIssue({
        code: "custom",
        path: ["state"],
        message: "Hard-safety findings must pass or fail.",
      });
    }
    if (finding.class === "recommendation" && finding.state === "fail") {
      context.addIssue({
        code: "custom",
        path: ["state"],
        message: "Recommendation findings cannot be hard failures.",
      });
    }
  });

export const LocalModelCandidateSchema = z
  .object({
    id: IdSchema,
    sourceId: ProviderIdSchema,
    feedSnapshotId: IdSchema,
    sourceLanguage: LanguageTagSchema,
    targetLanguage: LanguageTagSchema,
    packageVersion: z.string().trim().min(1).max(160),
    runtimeFamily: z.string().trim().min(1).max(160),
    runtimeVersion: z.string().trim().min(1).max(160),
    artifactUrl: z.url(),
    rawEntry: z.record(z.string(), z.unknown()),
    rawEntrySha256: Sha256Schema,
    rawEntryArtifactId: z.string().trim().min(1).max(512),
    version: z.number().int().positive(),
    state: LocalModelCandidateStateSchema,
    discoveredAt: UtcTimestampSchema,
  })
  .strict();

export const LocalModelEvaluationSchema = z
  .object({
    id: IdSchema,
    candidateId: IdSchema,
    revision: z.number().int().positive(),
    evaluationSchemaVersion: z.literal(1),
    evaluatedBy: IdSchema,
    rawEvidenceArtifactIds: z
      .array(z.string().trim().min(1).max(512))
      .min(1)
      .max(100),
    byteSize: z.number().int().positive(),
    sha256: Sha256Schema,
    archiveFormat: z.string().trim().min(1).max(80),
    archiveManifest: z.record(z.string(), z.unknown()),
    tokenizerFormat: z.string().trim().min(1).max(160).optional(),
    modelFormat: z.string().trim().min(1).max(160).optional(),
    licenseEvidence: z
      .array(z.string().trim().min(1).max(2_048))
      .min(1)
      .max(100),
    attributionEvidence: z
      .array(z.string().trim().min(1).max(2_048))
      .min(1)
      .max(100),
    trainingProvenanceEvidence: z
      .array(z.string().trim().min(1).max(2_048))
      .min(1)
      .max(100),
    qualityResults: z
      .record(z.string(), z.unknown())
      .refine(
        (value) => Object.keys(value).length > 0,
        "Quality results must contain evaluated evidence.",
      ),
    compatibleRuntimeVersions: z
      .array(z.string().trim().min(1).max(160))
      .min(1)
      .max(100),
    compatiblePlatforms: z
      .array(z.string().trim().min(1).max(160))
      .min(1)
      .max(100),
    findings: z.array(LocalModelEvaluationFindingSchema).min(1).max(100),
    evaluatedAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((evaluation, context) => {
    if (
      !evaluation.findings.some((finding) => finding.class === "hard_safety")
    ) {
      context.addIssue({
        code: "custom",
        path: ["findings"],
        message: "Every evaluation must record hard-safety evidence.",
      });
    }
  });

export const LocalModelOperationKindSchema = z.enum([
  "refresh_source",
  "evaluate_candidate",
  "mirror_artifact",
  "publish_catalog_release",
]);
export const LocalModelOperationStateSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "canceled",
]);
export const LocalModelOperationSchema = z
  .object({
    id: IdSchema,
    kind: LocalModelOperationKindSchema,
    sourceId: ProviderIdSchema.optional(),
    candidateId: IdSchema.optional(),
    catalogReleaseId: IdSchema.optional(),
    state: LocalModelOperationStateSchema,
    version: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
    progressPercent: z.number().int().min(0).max(100),
    sanitizedFailureCode: z.string().trim().min(1).max(160).optional(),
    createdBy: IdSchema,
    createdAt: UtcTimestampSchema,
    startedAt: UtcTimestampSchema.optional(),
    heartbeatAt: UtcTimestampSchema.optional(),
    leaseOwner: z.string().trim().min(1).max(160).optional(),
    leaseExpiresAt: UtcTimestampSchema.optional(),
    finishedAt: UtcTimestampSchema.optional(),
  })
  .strict()
  .superRefine((operation, context) => {
    const requiresSource = operation.kind === "refresh_source";
    const requiresCandidate = [
      "evaluate_candidate",
      "mirror_artifact",
    ].includes(operation.kind);
    const publish = operation.kind === "publish_catalog_release";
    if (
      (requiresSource &&
        (operation.sourceId === undefined ||
          operation.candidateId !== undefined ||
          operation.catalogReleaseId !== undefined)) ||
      (requiresCandidate &&
        (operation.candidateId === undefined ||
          operation.sourceId !== undefined ||
          operation.catalogReleaseId !== undefined)) ||
      (publish &&
        (operation.sourceId !== undefined ||
          operation.candidateId !== undefined ||
          operation.catalogReleaseId === undefined))
    ) {
      context.addIssue({
        code: "custom",
        message: "Model operation references must match the operation kind.",
      });
    }
    if (
      operation.state === "failed" &&
      operation.sanitizedFailureCode === undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["sanitizedFailureCode"],
        message: "A failed model operation needs a sanitized failure code.",
      });
    }
    const leased =
      operation.leaseOwner !== undefined ||
      operation.leaseExpiresAt !== undefined;
    if (
      leased !==
      (operation.leaseOwner !== undefined &&
        operation.leaseExpiresAt !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["leaseOwner"],
        message: "Operation lease owner and expiry must be recorded together.",
      });
    }
    if (
      operation.state === "running" &&
      (operation.startedAt === undefined ||
        !leased ||
        operation.heartbeatAt === undefined)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Running model operations require start, lease, and heartbeat evidence.",
      });
    }
    if (
      ["succeeded", "failed", "canceled"].includes(operation.state) &&
      operation.finishedAt === undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["finishedAt"],
        message: "Terminal model operations require completion evidence.",
      });
    }
  });

/** Durable desktop-side lifecycle record; no credential or grant secret is present. */
export const LocalModelRuntimeOperationKindSchema = z.enum([
  "download",
  "verify",
  "activate",
  "delete",
]);
export const LocalModelRuntimeOperationSchema = z
  .object({
    id: IdSchema,
    localModelVersionId: IdSchema,
    kind: LocalModelRuntimeOperationKindSchema,
    idempotencyKey: z.string().trim().min(1).max(512),
    state: LocalModelOperationStateSchema,
    version: z.number().int().positive(),
    progressPercent: z.number().int().min(0).max(100),
    sanitizedFailureCode: z.string().trim().min(1).max(160).optional(),
    leaseId: z.string().trim().min(1).max(160).optional(),
    leaseExpiresAt: UtcTimestampSchema.optional(),
    heartbeatAt: UtcTimestampSchema.optional(),
    createdAt: UtcTimestampSchema,
    startedAt: UtcTimestampSchema.optional(),
    finishedAt: UtcTimestampSchema.optional(),
  })
  .strict()
  .superRefine((operation, context) => {
    const leased =
      operation.leaseId !== undefined || operation.leaseExpiresAt !== undefined;
    if (
      leased !==
      (operation.leaseId !== undefined &&
        operation.leaseExpiresAt !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["leaseId"],
        message:
          "Runtime operation lease ID and expiry must be recorded together.",
      });
    }
    if (
      operation.state === "running" &&
      (operation.startedAt === undefined ||
        operation.heartbeatAt === undefined ||
        !leased)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Running runtime operations require start, lease, and heartbeat evidence.",
      });
    }
    if (
      ["succeeded", "failed", "canceled"].includes(operation.state) &&
      operation.finishedAt === undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["finishedAt"],
        message: "Terminal runtime operations require completion evidence.",
      });
    }
    if (
      (operation.state === "failed") !==
      (operation.sanitizedFailureCode !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["sanitizedFailureCode"],
        message:
          "Only failed runtime operations carry a sanitized failure code.",
      });
    }
  });

export const UpdateLocalModelRuntimeOperationRequestSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const LocalModelAvailabilityAuditSchema = z
  .object({
    id: IdSchema,
    localModelVersionId: IdSchema,
    actorId: IdSchema,
    priorVersion: z.number().int().nonnegative(),
    nextVersion: z.number().int().positive(),
    state: LocalModelAvailabilityStateSchema,
    reason: z.string().trim().min(1).max(1_000),
    changedAt: UtcTimestampSchema,
  })
  .strict();

const IdempotentModelMutationBaseSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(512),
});

export const RefreshLocalModelSourceRequestSchema =
  IdempotentModelMutationBaseSchema.extend({
    expectedVersion: z.number().int().positive(),
  }).strict();
export const UpdateLocalModelSourceRequestSchema =
  IdempotentModelMutationBaseSchema.extend({
    state: LocalModelSourceStateSchema,
    refreshIntervalHours: z
      .number()
      .int()
      .min(1)
      .max(24 * 31)
      .optional(),
    expectedVersion: z.number().int().positive(),
  }).strict();
export const EvaluateLocalModelCandidateRequestSchema =
  IdempotentModelMutationBaseSchema.extend({
    expectedVersion: z.number().int().positive(),
    expectedState: z.literal("discovered"),
  }).strict();
export const UpdateLocalModelVersionAvailabilityRequestSchema =
  IdempotentModelMutationBaseSchema.extend({
    state: LocalModelAvailabilityStateSchema,
    expectedVersion: z.number().int().positive(),
    reason: z.string().trim().min(1).max(1_000),
    overrideReason: z.string().trim().min(1).max(1_000).optional(),
  })
    .strict()
    .superRefine((request, context) => {
      if (
        (request.state === "enabled_by_override") !==
        (request.overrideReason !== undefined)
      ) {
        context.addIssue({
          code: "custom",
          message:
            "Only an override enablement accepts a required override reason.",
        });
      }
    });

export const LocalModelAvailabilitySchema = z
  .object({
    state: LocalModelAvailabilityStateSchema,
    version: z.number().int().positive(),
    changedAt: UtcTimestampSchema,
    changedBy: IdSchema.optional(),
    overrideReason: z.string().trim().min(1).max(1_000).optional(),
  })
  .strict()
  .superRefine((availability, context) => {
    const isOverride = availability.state === "enabled_by_override";
    if (
      isOverride !==
      (availability.changedBy !== undefined &&
        availability.overrideReason !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "An override availability state requires actor and reason; non-overrides must omit both.",
      });
    }
  });

export const LocalModelVersionSchema = z
  .object({
    id: IdSchema,
    candidateId: IdSchema,
    evaluationId: IdSchema,
    sourceLanguage: LanguageTagSchema,
    targetLanguage: LanguageTagSchema,
    packageVersion: z.string().trim().min(1).max(160),
    runtimeFamily: z.string().trim().min(1).max(160),
    runtimeVersion: z.string().trim().min(1).max(160),
    artifactSha256: Sha256Schema,
    artifactByteSize: z.number().int().positive(),
    mirroredArtifactId: z.string().trim().min(1).max(512),
    availability: LocalModelAvailabilitySchema,
  })
  .strict();

export const SignedLocalModelCatalogReleaseSchema = z
  .object({
    contractVersion: z.literal(1),
    id: IdSchema,
    sequence: z.number().int().positive(),
    catalogSha256: Sha256Schema,
    signingKeyId: z.string().trim().min(1).max(160),
    signatureBase64: z
      .string()
      .trim()
      .min(1)
      .max(16_384)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
    publishedAt: UtcTimestampSchema,
    expiresAt: UtcTimestampSchema,
    canonicalPayload: z.string().trim().min(2).max(20_000_000),
    versions: z.array(LocalModelVersionSchema).max(10_000),
    /** Explicit deletion instruction; omitted/disabled versions remain retainable for rollback or offline use. */
    revokedVersionIds: z.array(IdSchema).max(10_000).default([]),
  })
  .strict()
  .superRefine((release, context) => {
    if (release.expiresAt <= release.publishedAt) {
      context.addIssue({
        code: "custom",
        path: ["expiresAt"],
        message: "A signed catalog release must expire after publication.",
      });
    }
    const versionIds = new Set(release.versions.map((version) => version.id));
    if (
      new Set(release.revokedVersionIds).size !==
      release.revokedVersionIds.length
    ) {
      context.addIssue({
        code: "custom",
        path: ["revokedVersionIds"],
        message: "Release revocations must be unique.",
      });
    }
    if (release.revokedVersionIds.some((id) => versionIds.has(id))) {
      context.addIssue({
        code: "custom",
        path: ["revokedVersionIds"],
        message: "A release cannot publish and revoke the same model version.",
      });
    }
  });

export const LocalModelArtifactDownloadSchema = z
  .object({
    catalogReleaseId: IdSchema,
    versionId: IdSchema,
    artifactSha256: Sha256Schema,
    artifactByteSize: z.number().int().positive(),
    downloadUrl: z.string().trim().min(1).max(16_384),
    expiresAt: UtcTimestampSchema,
  })
  .strict();

export const CloudTranslationConsentSchema = z
  .object({
    provider: ProviderIdSchema,
    disclosureVersion: z.number().int().positive(),
    transcriptTextTransferAccepted: z.literal(true),
  })
  .strict();

export const BatchOptionsSchema = z.object({
  targetLanguage: z.string().min(2).max(35).default("en"),
  transcriptionProfile: z.string().trim().min(1).max(160).default("default"),
  sourcePolicy: BatchSourcePolicySchema.default("prefer-existing"),
  executionLocation: z.enum(["local", "hosted"]).default("local"),
  priority: BatchPrioritySchema.default("normal"),
  /** Absence is compatibility-only and is interpreted as local Whisper. */
  transcriptionExecutionPolicy: TranscriptionExecutionPolicySchema.optional(),
  transcriptionConsent: ProjectProviderConsentSchema.optional(),
  translationConsent: CloudTranslationConsentSchema.optional(),
});

export const BatchPreflightRequestSchema = BatchOptionsSchema.extend({
  // Only requests may omit policy; the server resolves it from the project.
  sourcePolicy: BatchSourcePolicySchema.optional(),
  inputs: BatchInputListSchema,
});

export const BatchPreflightItemSchema = z.object({
  inputIndex: z.number().int().nonnegative(),
  input: z.string().min(1),
  status: BatchPreflightStatusSchema,
  processingNeed: BatchProcessingNeedSchema,
  youtubeVideoId: z.string().min(1).max(64).optional(),
  canonicalUrl: z.url().optional(),
  sourceIdentity: SourceIdentityV1Schema.optional(),
  title: z.string().trim().min(1).max(500).optional(),
  channel: z.string().trim().min(1).max(300).optional(),
  durationMs: z.number().int().nonnegative().optional(),
  sourceLanguage: z.string().min(2).max(35).optional(),
  catalogVideoId: IdSchema.optional(),
  activeTranscriptVersionId: IdSchema.optional(),
  duplicateOfInputIndex: z.number().int().nonnegative().optional(),
  error: z
    .object({
      code: z.string().min(1),
      message: z.string().min(1),
    })
    .optional(),
});

/** Map the old batch wire fields at the contract compatibility boundary. */
export function batchReceiptProviderIdentity(
  item: Pick<
    z.infer<typeof BatchPreflightItemSchema>,
    "youtubeVideoId" | "canonicalUrl"
  >,
): { providerMediaId: string | undefined; canonicalUrl: string | undefined } {
  return {
    providerMediaId: item.youtubeVideoId,
    canonicalUrl: item.canonicalUrl,
  };
}

export const BatchPreflightSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  ready: z.number().int().nonnegative(),
  existingTranscripts: z.number().int().nonnegative(),
  duplicates: z.number().int().nonnegative(),
  unsupported: z.number().int().nonnegative(),
  metadataFailed: z.number().int().nonnegative(),
});

export const BatchPreflightResponseSchema = z.object({
  projectId: IdSchema,
  reviewId: IdSchema.optional(),
  options: BatchOptionsSchema,
  items: z.array(BatchPreflightItemSchema),
  summary: BatchPreflightSummarySchema,
  paidEstimate: PaidServiceEstimateSchema.nullable().optional(),
  limitMicros: PaidMicrosSchema.nullable().optional(),
  spending: PaidServiceSpendingSchema.optional(),
});

/** Official YouTube search.list parameters, not arbitrary query parameters. */
export const YouTubeSearchFiltersSchema = z
  .object({
    publishedAfter: UtcTimestampSchema.max(40).optional(),
    publishedBefore: UtcTimestampSchema.max(40).optional(),
    videoDuration: z.enum(["short", "medium", "long"]).optional(),
    order: z
      .enum(["relevance", "date", "rating", "title", "viewCount"])
      .optional(),
    channelId: z
      .string()
      .regex(/^UC[A-Za-z0-9_-]{22}$/u)
      .optional(),
    videoCaption: z.literal("closedCaption").optional(),
    videoDefinition: z.literal("high").optional(),
    relevanceLanguage: z
      .string()
      .regex(/^[a-z]{2}$/u)
      .optional(),
    videoLicense: z.literal("creativeCommon").optional(),
    eventType: z.literal("completed").optional(),
  })
  .strict()
  .refine(
    (filters) =>
      !filters.publishedAfter ||
      !filters.publishedBefore ||
      Date.parse(filters.publishedAfter) <= Date.parse(filters.publishedBefore),
    {
      path: ["publishedBefore"],
      message: "Upload date bounds must be in order.",
    },
  );

export const SourceSearchRequestSchema = z
  .object({
    query: z.string().trim().min(1).max(500),
    providers: z.array(SourceProviderSchema).min(1).max(4),
    pageSize: z.number().int().min(1).max(25).default(12),
    youtubeFilters: YouTubeSearchFiltersSchema.optional(),
    cursors: z
      .partialRecord(SourceProviderSchema, z.string().trim().min(1).max(2_048))
      .optional(),
  })
  .strict()
  .superRefine((request, context) => {
    if (new Set(request.providers).size !== request.providers.length) {
      context.addIssue({
        code: "custom",
        path: ["providers"],
        message: "Search providers must be unique.",
      });
    }
    if (request.youtubeFilters && !request.providers.includes("youtube")) {
      context.addIssue({
        code: "custom",
        path: ["youtubeFilters"],
        message: "YouTube filters require YouTube as a requested provider.",
      });
    }
    for (const provider of Object.keys(request.cursors ?? {})) {
      if (!request.providers.includes(provider as never)) {
        context.addIssue({
          code: "custom",
          path: ["cursors", provider],
          message: "A cursor may only be supplied for a requested provider.",
        });
      }
    }
  });

export const SourceSearchCandidateSchema = z
  .object({
    sourceIdentity: SourceIdentityV1Schema,
    title: z.string().trim().min(1).max(500),
    creator: z.string().trim().min(1).max(300).optional(),
    channelId: z
      .string()
      .regex(/^UC[A-Za-z0-9_-]{22}$/u)
      .optional(),
    thumbnailUrl: z.url().optional(),
    durationMs: z.number().int().nonnegative().optional(),
    publishedAt: UtcTimestampSchema.optional(),
    viewCount: z.number().int().nonnegative().optional(),
    hasCaptions: z.literal(true).optional(),
    inProject: z.boolean().optional(),
    availability: SourceCapabilityStateSchema,
    provenance: z
      .object({
        provider: SourceProviderSchema,
        resultPosition: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict()
  .superRefine((candidate, context) => {
    if (candidate.provenance.provider !== candidate.sourceIdentity.provider) {
      context.addIssue({
        code: "custom",
        path: ["provenance", "provider"],
        message: "Search provenance must match the candidate source provider.",
      });
    }
  });

export const SourceSearchProviderOutcomeSchema = z
  .object({
    provider: SourceProviderSchema,
    state: z.enum([
      "success",
      "unavailable",
      "unsupported",
      "auth-required",
      "quota-limited",
      "failed",
    ]),
    candidates: z.array(SourceSearchCandidateSchema).max(25),
    nextCursor: z.string().trim().min(1).max(2_048).optional(),
    explanation: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .superRefine((outcome, context) => {
    outcome.candidates.forEach((candidate, index) => {
      if (candidate.sourceIdentity.provider !== outcome.provider) {
        context.addIssue({
          code: "custom",
          path: ["candidates", index, "sourceIdentity", "provider"],
          message: "Every search result must belong to the outcome provider.",
        });
      }
    });
  });

export const SourceSearchResponseSchema = z
  .object({
    outcomes: z.array(SourceSearchProviderOutcomeSchema).min(1).max(4),
    youtubeSearchBudget: YouTubeSearchBudgetSchema.optional(),
  })
  .strict()
  .superRefine((response, context) => {
    const providers = response.outcomes.map((outcome) => outcome.provider);
    if (new Set(providers).size !== providers.length) {
      context.addIssue({
        code: "custom",
        path: ["outcomes"],
        message: "Search outcomes must contain each provider at most once.",
      });
    }
  });

export const CreateTranscriptionBatchRequestSchema =
  BatchPreflightRequestSchema.extend({
    name: z.string().trim().min(1).max(160),
    reviewId: IdSchema.optional(),
    /** The resolved policy shown in preflight, independent of an override. */
    reviewedSourcePolicy: BatchSourcePolicySchema.optional(),
    /** Stable for retries of one explicit batch submission. */
    submissionId: IdSchema.optional(),
    /** The estimate the person was shown. Paid work needs it to start. */
    acceptedEstimateMicros: PaidMicrosSchema.optional(),
    /** Explicit ordinary Link admission, not a named batch. */
    directAdd: z.literal(true).optional(),
  }).refine((body) => body.directAdd !== true || body.inputs.length === 1, {
    path: ["inputs"],
    message: "A direct add requires exactly one video.",
  });

export const HostedTranscriptionApprovalSchema = z
  .object({
    state: z.enum(["pending", "approved", "revoked"]),
    version: z.number().int().positive(),
    decidedBy: ProjectVideoReviewActorSchema.optional(),
    decidedAt: UtcTimestampSchema.optional(),
  })
  .strict()
  .superRefine((approval, context) => {
    if (
      (approval.state === "pending" &&
        (approval.decidedBy !== undefined ||
          approval.decidedAt !== undefined)) ||
      (approval.state !== "pending" &&
        (approval.decidedBy === undefined || approval.decidedAt === undefined))
    ) {
      context.addIssue({
        code: "custom",
        message: "Hosted approval evidence must match its state.",
      });
    }
  });

export const UpdateHostedTranscriptionApprovalRequestSchema = z
  .object({
    action: z.enum(["approve", "revoke"]),
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedVersion: z.number().int().positive(),
  })
  .strict();

export const HostedTranscriptionApprovalResponseSchema = z
  .object({
    projectId: IdSchema,
    batchId: IdSchema,
    approval: HostedTranscriptionApprovalSchema,
  })
  .strict();

export const TranscriptionBatchSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    name: z.string().trim().min(1).max(160),
    targetLanguage: z.string().min(2).max(35).default("en"),
    transcriptionProfile: z.string().trim().min(1).max(160),
    sourcePolicy: BatchSourcePolicySchema,
    executionLocation: z.enum(["local", "hosted"]),
    priority: BatchPrioritySchema,
    transcriptionExecutionPolicy: TranscriptionExecutionPolicySchema,
    hostedApproval: HostedTranscriptionApprovalSchema.optional(),
    translationConsent: CloudTranslationConsentSchema.optional(),
    dispatchStatus: z.enum(["active", "paused", "canceled"]),
    createdBy: IdSchema,
    archivedBy: IdSchema.optional(),
    archivedAt: UtcTimestampSchema.optional(),
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
    version: z.number().int().positive(),
  })
  .strict()
  .superRefine((batch, context) => {
    if ((batch.archivedAt === undefined) !== (batch.archivedBy === undefined)) {
      context.addIssue({
        code: "custom",
        path: ["archivedAt"],
        message: "Batch archive actor and timestamp must be present together.",
      });
    }
  });

export const VideoCommentSchema = z.object({
  id: IdSchema,
  sourceId: IdSchema,
  text: z.string().min(1).max(2000).nullable(),
  // Elapsed milliseconds from the start of this source. Zero is a valid marker position.
  timecodeMs: z.int().nonnegative().nullable(),
  authorId: IdSchema,
  authorName: z.string(),
  createdAt: UtcTimestampSchema,
});
export type VideoComment = z.infer<typeof VideoCommentSchema>;

export const TranscriptionBatchItemSchema = BatchPreflightItemSchema.extend({
  sourceDisposition: z.enum(["created", "reused"]).optional(),
  videoCommentCount: z.int().nonnegative().optional(),
  videoComments: VideoCommentSchema.array().max(3).optional(),
  id: IdSchema,
  batchId: IdSchema,
  state: TranscriptionItemStateSchema,
  reviewStatus: z.enum(["unreviewed", "reviewing", "reviewed", "skipped"]),
  jobId: IdSchema.optional(),
  idempotencyKey: z.string().min(1).max(512).optional(),
  languageGate: LanguageGateSchema.optional(),
  sourcePlan: TranscriptSourcePlanSchema.optional(),
  sourceResolvedAt: UtcTimestampSchema.optional(),
  attempt: z.number().int().nonnegative(),
  version: z.number().int().positive(),
  createdAt: UtcTimestampSchema,
  updatedAt: UtcTimestampSchema,
  error: z
    .object({
      code: z.string().min(1),
      message: z.string().min(1),
      retryable: z.boolean().optional(),
    })
    .optional(),
});

export const TranscriptionBatchProgressSchema = z.object({
  total: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  active: z.number().int().nonnegative(),
  readyForReview: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  retryableFailed: z.number().int().nonnegative(),
  canceled: z.number().int().nonnegative(),
  unreviewed: z.number().int().nonnegative(),
  reviewing: z.number().int().nonnegative(),
  reviewed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});

export const CreateTranscriptionBatchResponseSchema = z.object({
  captureReceipt: z
    .strictObject({
      sourceId: IdSchema,
      sourceDisposition: z.enum(["created", "reused"]).optional(),
    })
    .optional(),
  batch: TranscriptionBatchSchema,
  items: z.array(TranscriptionBatchItemSchema),
  summary: BatchPreflightSummarySchema,
  progress: TranscriptionBatchProgressSchema,
});

export const TranscriptionBatchControlRequestSchema = z.object({
  action: z.enum([
    "pause_pending",
    "resume",
    "cancel_unstarted",
    "cancel_all",
    "retry_failed",
  ]),
  expectedVersion: z.number().int().positive(),
});

export const CancelTranscriptionBatchItemRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedVersion: z.number().int().positive(),
  })
  .strict();

export const CancelTranscriptionBatchItemResponseSchema = z
  .object({
    projectId: IdSchema,
    batchId: IdSchema,
    item: TranscriptionBatchItemSchema,
    outcome: z.enum(["canceled", "canceling", "already_canceled"]),
    jobCancellationRequested: z.boolean(),
  })
  .strict();

export const RetryTranscriptionBatchItemRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedVersion: z.number().int().positive(),
  })
  .strict();

export const RetryTranscriptionBatchItemResponseSchema = z
  .object({
    projectId: IdSchema,
    batchId: IdSchema,
    item: TranscriptionBatchItemSchema,
    outcome: z.enum(["queued", "already_queued"]),
  })
  .strict();

export const ArchiveTranscriptionBatchRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
    expectedVersion: z.number().int().positive(),
  })
  .strict();

export const ArchiveTranscriptionBatchResponseSchema = z
  .object({
    projectId: IdSchema,
    batch: TranscriptionBatchSchema,
    outcome: z.enum(["archived", "already_archived"]),
  })
  .strict();

export const TranscriptionBatchListItemSchema = z.object({
  batch: TranscriptionBatchSchema,
  progress: TranscriptionBatchProgressSchema,
});

export const TranscriptionBatchListResponseSchema = z.object({
  batches: z.array(TranscriptionBatchListItemSchema).max(200),
});

export const ReviewInboxItemSchema = TranscriptionBatchItemSchema.extend({
  batchName: z.string().trim().min(1).max(160),
});

export const ReviewInboxResponseSchema = z.object({
  items: z.array(ReviewInboxItemSchema).max(500),
});

export const UpdateReviewStatusRequestSchema = z.object({
  reviewStatus: z.enum(["unreviewed", "reviewing", "reviewed", "skipped"]),
  expectedVersion: z.number().int().positive(),
});

export const JobKindSchema = z.enum(["transcription", "export", "sync"]);
export const JobStateSchema = z.enum([
  "queued",
  "claimed",
  "processing",
  "needs_user_action",
  "complete",
  "failed",
  "canceled",
]);

export const ExportMediaProvenanceSchema = z.object({
  durationMs: z.number().int().positive(),
  containerFormat: z.string().trim().min(1).max(240).optional(),
  videoCodec: z.string().trim().min(1).max(120).optional(),
  audioCodec: z.string().trim().min(1).max(120).optional(),
  ffprobeVersion: z.string().trim().min(1).max(120).optional(),
});

export const ResolvedExportBoundsSchema = z
  .object({
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    sourceAttempt: z.number().int().positive(),
    resolvedAt: UtcTimestampSchema,
  })
  .refine((bounds) => bounds.endMs > bounds.startMs, {
    message: "Resolved export end must be after its start.",
  });

export const ExportMediaRationalSchema = z
  .object({
    numerator: z.number().int().nonnegative(),
    denominator: z.number().int().positive(),
  })
  .strict();

export const ExportObservedMediaPropertiesSchema = z
  .object({
    schemaVersion: z.literal(1),
    container: z
      .object({
        formatNames: z.array(z.string().trim().min(1).max(64)).min(1).max(16),
        majorBrand: z.string().trim().min(1).max(64).optional(),
      })
      .strict(),
    streamCounts: z
      .object({
        total: z.number().int().nonnegative(),
        video: z.number().int().nonnegative(),
        audio: z.number().int().nonnegative(),
        subtitle: z.number().int().nonnegative(),
        data: z.number().int().nonnegative(),
        other: z.number().int().nonnegative(),
      })
      .strict(),
    video: z
      .object({
        codec: z.string().trim().min(1).max(120),
        profile: z.string().trim().min(1).max(120),
        pixelFormat: z.string().trim().min(1).max(120),
        width: z.number().int().positive().max(7_680),
        height: z.number().int().positive().max(4_320),
        sampleAspectRatio: ExportMediaRationalSchema,
        displayAspectRatio: ExportMediaRationalSchema,
        averageFrameRate: ExportMediaRationalSchema,
      })
      .strict(),
    audio: z
      .object({
        codec: z.string().trim().min(1).max(120),
        sampleRate: z.number().int().positive().max(384_000),
        channels: z.number().int().positive().max(32),
        channelLayout: z.string().trim().min(1).max(120),
        reportedBitRate: z.number().int().positive().optional(),
      })
      .strict(),
    subtitle: z
      .object({
        codec: z.string().trim().min(1).max(120),
        language: z.string().trim().min(2).max(35),
        title: z.string().trim().min(1).max(120).optional(),
        default: z.boolean(),
        forced: z.boolean(),
      })
      .strict()
      .optional(),
    durationMs: z.number().int().positive(),
    ffprobeVersion: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export const RenderedExportMediaProvenanceSchema =
  ExportMediaProvenanceSchema.extend({
    ffmpegVersion: z.string().trim().min(1).max(120).optional(),
    verificationSchemaVersion: z.literal(1).optional(),
    settingsSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    observedProperties: ExportObservedMediaPropertiesSchema.optional(),
    sourceAttempt: z.number().int().positive(),
    validatedAt: UtcTimestampSchema,
  });

export const ExportThumbnailProvenanceSchema = z
  .object({
    extractionTimeMs: z.number().int().nonnegative(),
    width: z.number().int().positive().max(1_280),
    height: z.number().int().positive().max(720),
    sourceAttempt: z.number().int().positive(),
    validatedAt: UtcTimestampSchema,
  })
  .refine(
    (thumbnail) => thumbnail.width % 2 === 0 && thumbnail.height % 2 === 0,
    {
      message: "Thumbnail dimensions must be even.",
    },
  );

const ExportClipManifestThumbnailSchema = z
  .object({
    extractionTimeMs: z.number().int().nonnegative(),
    width: z.number().int().positive().max(1_280),
    height: z.number().int().positive().max(720),
    jpegQuality: z.literal(3),
  })
  .refine(
    (thumbnail) => thumbnail.width % 2 === 0 && thumbnail.height % 2 === 0,
    { message: "Thumbnail dimensions must be even." },
  );

export const SubtitleOmissionProvenanceSchema = z.object({
  policy: z.literal("confirmed_english_user_setting"),
  sourceAttempt: z.number().int().positive(),
  validatedAt: UtcTimestampSchema,
});

export const EnglishSubtitleSidecarProvenanceSchema = z
  .object({
    trackId: IdSchema,
    trackVersion: z.number().int().positive(),
    cueCount: z.number().int().positive(),
    byteSize: z.number().int().positive(),
    contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    sourceAttempt: z.number().int().positive(),
    validatedAt: UtcTimestampSchema,
  })
  .refine((sidecar) => sidecar.endMs > sidecar.startMs, {
    message: "English subtitle timing bounds must be nonempty.",
  });

export const TranscriptSubtitleSidecarProvenanceSchema = z
  .object({
    role: z.enum(["original", "english"]),
    language: z.string().trim().min(2).max(35),
    trackId: IdSchema,
    trackVersion: z.number().int().positive(),
    cueCount: z.number().int().positive(),
    byteSize: z.number().int().positive(),
    contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    sourceAttempt: z.number().int().positive(),
    validatedAt: UtcTimestampSchema,
  })
  .refine((sidecar) => sidecar.endMs > sidecar.startMs, {
    message: "Subtitle timing bounds must be nonempty.",
  });

export const EmptySubtitleSidecarProvenanceSchema = z
  .object({
    role: z.enum(["original", "english"]),
    language: z.string().trim().min(2).max(35),
    emptyReason: z.literal("attested_no_speech"),
    noSpeechAttestation: NoSpeechAttestationSchema,
    trackId: z.never().optional(),
    trackVersion: z.never().optional(),
    cueCount: z.literal(0),
    byteSize: z.number().int().positive(),
    contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
    startMs: z.literal(0),
    endMs: z.literal(0),
    sourceAttempt: z.number().int().positive(),
    validatedAt: UtcTimestampSchema,
  })
  .strict();

export const SubtitleSidecarProvenanceSchema = z.union([
  TranscriptSubtitleSidecarProvenanceSchema,
  EmptySubtitleSidecarProvenanceSchema,
]);

export const FinalArtifactRoleSchema = z.enum([
  "video_mp4",
  "video_mkv",
  "video_mov",
  "english_srt",
  "original_srt",
  "clip_metadata_json",
  "thumbnail_jpg",
  "manifest_json",
]);

export const FinalArtifactProvenanceSchema = z.object({
  role: FinalArtifactRoleSchema,
  packageIdentity: z.string().regex(/^clip-[a-f0-9-]{36}$/),
  byteSize: z.number().int().positive(),
  contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  sourceAttempt: z.number().int().positive(),
  validatedAt: UtcTimestampSchema,
});

export const ExportClipManifestV1SchemaVersion = 1;
export const ExportClipManifestSchemaVersion = 2;
export const ExportClipMetadataV1SchemaVersion = 1;
export const ExportClipMetadataSchemaVersion = 2;

const PackageVideoSnapshotSchema = ClipVideoSnapshotSchema.superRefine(
  (video, context) => {
    const url = new URL(video.canonicalUrl);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "www.youtube.com" ||
      url.pathname !== "/watch" ||
      url.searchParams.get("v") !== video.youtubeVideoId
    ) {
      context.addIssue({
        code: "custom",
        path: ["canonicalUrl"],
        message:
          "Package video identity must use the canonical public YouTube watch URL.",
      });
    }
  },
);

export const ExportResolvedSubtitlePolicySchema = z.object({
  requiredSidecars: z.array(z.enum(["original", "english"])).max(2),
  subtitleSidecarsOmittedReason: z
    .literal("confirmed_english_user_setting")
    .optional(),
  noSpeechAttestation: NoSpeechAttestationSchema.optional(),
});

/**
 * The descriptive clip sidecar is derived only from immutable request snapshot
 * values and persisted validation provenance. `canonicalUrl` is deliberately
 * limited to the canonical public YouTube watch URL in the video snapshot;
 * acquisition, presigned, provider, local-file, and command-derived URLs are
 * never package metadata.
 */
const ExportClipMetadataBaseSchema = z.object({
  exportRequestId: IdSchema,
  jobId: IdSchema,
  mode: z.enum(["logged", "export_only"]),
  packageIdentity: z.string().regex(/^clip-[a-f0-9-]{36}$/),
  sourceAttempt: z.number().int().positive(),
  validatedAt: UtcTimestampSchema,
  video: PackageVideoSnapshotSchema,
  sourceLanguageClass: ExportSourceLanguageClassSchema,
  selection: ClipSelectionSchema,
  noSpeechAttestation: NoSpeechAttestationSchema.optional(),
  resolvedExportBounds: z.object({
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    sourceAttempt: z.number().int().positive(),
  }),
  renderedDurationMs: z.number().int().positive(),
  preset: ExportPresetSnapshotSchema,
  subtitlePolicy: ExportResolvedSubtitlePolicySchema,
  subtitleTracks: ExportSubtitleTrackSnapshotsSchema.optional(),
});

export const ExportClipMetadataV1Schema = ExportClipMetadataBaseSchema.extend({
  schemaVersion: z.literal(ExportClipMetadataV1SchemaVersion),
});

export const ExportClipConversionSummarySchema = z
  .object({
    rendererCapabilityId: ExportRendererCapabilityIdSchema,
    videoRole: z.enum(["video_mp4", "video_mkv", "video_mov"]),
    videoFilename: z.string().regex(/^clip-[a-f0-9-]{36}\.(?:mp4|mkv|mov)$/),
    container: z.enum(["mp4", "mkv", "mov"]),
    videoCodec: z.enum(["h264", "hevc", "prores"]),
    videoProfile: z.string().trim().min(1).max(120),
    pixelFormat: z.string().trim().min(1).max(120),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    frameRate: ExportMediaRationalSchema,
    audioCodec: z.enum(["aac", "pcm_s16le"]),
    audioSampleRate: z.number().int().positive(),
    audioChannels: z.number().int().positive(),
    embeddedEnglishSubtitle: z
      .object({
        codec: z.enum(["mov_text", "subrip"]),
        language: z.literal("eng"),
        title: z.literal("English").optional(),
        default: z.literal(false),
        forced: z.literal(false),
      })
      .strict()
      .optional(),
  })
  .strict();

export const ExportClipMetadataV2Schema = ExportClipMetadataBaseSchema.extend({
  schemaVersion: z.literal(ExportClipMetadataSchemaVersion),
  conversion: ExportClipConversionSummarySchema,
});

export const ExportClipMetadataSchema = z.union([
  ExportClipMetadataV1Schema,
  ExportClipMetadataV2Schema,
]);

export const ExportClipManifestArtifactSchema = z.object({
  role: z.enum([
    "video_mp4",
    "video_mkv",
    "video_mov",
    "english_srt",
    "original_srt",
    "clip_metadata_json",
    "thumbnail_jpg",
  ]),
  filename: z.string().trim().min(1).max(255),
  byteSize: z.number().int().positive(),
  contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  subtitle: z
    .union([
      z
        .object({
          language: z.string().trim().min(2).max(35),
          trackId: IdSchema,
          trackVersion: z.number().int().positive(),
          timingPrecision: TimingPrecisionSchema,
          cueCount: z.number().int().positive(),
          startMs: z.number().int().nonnegative(),
          endMs: z.number().int().positive(),
        })
        .strict(),
      z
        .object({
          language: z.string().trim().min(2).max(35),
          emptyReason: z.literal("attested_no_speech"),
          noSpeechAttestation: NoSpeechAttestationSchema,
          trackId: z.never().optional(),
          trackVersion: z.never().optional(),
          timingPrecision: z.never().optional(),
          cueCount: z.literal(0),
          startMs: z.literal(0),
          endMs: z.literal(0),
        })
        .strict(),
    ])
    .optional(),
  thumbnail: ExportClipManifestThumbnailSchema.optional(),
});

export const ExportClipManifestArtifactV1Schema =
  ExportClipManifestArtifactSchema.extend({
    role: z.enum([
      "video_mp4",
      "english_srt",
      "original_srt",
      "clip_metadata_json",
      "thumbnail_jpg",
    ]),
  });

/**
 * The auditable provenance record promoted beside a verified clip package. It
 * is derived only from the immutable request snapshot, persisted validation
 * provenance, and the staged bytes it names, so replaying one request
 * reproduces it exactly. It never contains its own hash, a filesystem path, a
 * command line, or subtitle text. Its canonical URL, when present, is only
 * the immutable public YouTube watch URL from the request video snapshot.
 */
const ExportClipManifestBaseSchema = z.object({
  exportRequestId: IdSchema,
  jobId: IdSchema,
  mode: z.enum(["logged", "export_only"]),
  packageIdentity: z.string().regex(/^clip-[a-f0-9-]{36}$/),
  sourceAttempt: z.number().int().positive(),
  validatedAt: UtcTimestampSchema,
  video: PackageVideoSnapshotSchema,
  sourceLanguageClass: ExportSourceLanguageClassSchema,
  resolvedExportBounds: z.object({
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    sourceAttempt: z.number().int().positive(),
  }),
  renderedDurationMs: z.number().int().positive(),
  subtitlePolicy: ExportResolvedSubtitlePolicySchema,
  toolVersions: z.object({
    ffprobeVersion: z.string().trim().min(1).max(120).optional(),
    ffmpegVersion: z.string().trim().min(1).max(120).optional(),
  }),
  artifacts: z.array(ExportClipManifestArtifactSchema).min(1).max(5),
});

export const ExportClipManifestV1Schema = ExportClipManifestBaseSchema.extend({
  schemaVersion: z.literal(ExportClipManifestV1SchemaVersion),
  artifacts: z.array(ExportClipManifestArtifactV1Schema).min(1).max(5),
});

export const ExportClipManifestV2Schema = ExportClipManifestBaseSchema.extend({
  schemaVersion: z.literal(ExportClipManifestSchemaVersion),
  verificationSchemaVersion: z.literal(1),
  settingsSha256: z.string().regex(/^[a-f0-9]{64}$/),
  resolvedSettingsSnapshot: ResolvedExportSettingsSnapshotSchema,
  rendererCapabilityId: ExportRendererCapabilityIdSchema,
  observedMedia: ExportObservedMediaPropertiesSchema,
  toolVersions: z
    .object({
      ffprobeVersion: z.string().trim().min(1).max(120),
      ffmpegVersion: z.string().trim().min(1).max(120).optional(),
    })
    .strict(),
  videoArtifact: z
    .object({
      role: z.enum(["video_mp4", "video_mkv", "video_mov"]),
      filename: z.string().regex(/^clip-[a-f0-9-]{36}\.(?:mp4|mkv|mov)$/),
    })
    .strict(),
}).superRefine((manifest, context) => {
  const videos = manifest.artifacts.filter((artifact) =>
    ["video_mp4", "video_mkv", "video_mov"].includes(artifact.role),
  );
  if (
    videos.length !== 1 ||
    videos[0]?.role !== manifest.videoArtifact.role ||
    videos[0]?.filename !== manifest.videoArtifact.filename
  ) {
    context.addIssue({
      code: "custom",
      path: ["videoArtifact"],
      message:
        "The dynamic video artifact must identify the manifest's one packaged video.",
    });
  }
  const expectedExtension = {
    video_mp4: ".mp4",
    video_mkv: ".mkv",
    video_mov: ".mov",
  }[manifest.videoArtifact.role];
  if (!manifest.videoArtifact.filename.endsWith(expectedExtension)) {
    context.addIssue({
      code: "custom",
      path: ["videoArtifact", "filename"],
      message: "The packaged video role and extension must agree.",
    });
  }
  const expectedFamily = {
    h264_mp4: {
      container: "mp4",
      videoCodec: "h264",
      audioCodec: "aac",
      videoRole: "video_mp4",
      observedVideoCodec: "h264",
      pixelFormat: "yuv420p",
    },
    hevc_mkv: {
      container: "mkv",
      videoCodec: "hevc",
      audioCodec: "aac",
      videoRole: "video_mkv",
      observedVideoCodec: "hevc",
      pixelFormat: "yuv420p",
    },
    prores_mov: {
      container: "mov",
      videoCodec: "prores",
      audioCodec: "pcm_s16le",
      videoRole: "video_mov",
      observedVideoCodec: "prores",
      pixelFormat: "yuv422p10le",
    },
  }[manifest.rendererCapabilityId];
  const settings = manifest.resolvedSettingsSnapshot.settings;
  if (
    settings.container !== expectedFamily.container ||
    settings.videoCodec !== expectedFamily.videoCodec ||
    settings.audioCodec !== expectedFamily.audioCodec ||
    manifest.videoArtifact.role !== expectedFamily.videoRole ||
    manifest.observedMedia.video.codec !== expectedFamily.observedVideoCodec ||
    manifest.observedMedia.video.pixelFormat !== expectedFamily.pixelFormat ||
    manifest.observedMedia.audio.codec !== expectedFamily.audioCodec
  ) {
    context.addIssue({
      code: "custom",
      path: ["rendererCapabilityId"],
      message:
        "Renderer capability, resolved settings, observed codecs, and video role must identify one family.",
    });
  }
  if (
    manifest.observedMedia.durationMs !== manifest.renderedDurationMs ||
    manifest.observedMedia.ffprobeVersion !==
      manifest.toolVersions.ffprobeVersion
  ) {
    context.addIssue({
      code: "custom",
      path: ["observedMedia"],
      message:
        "Observed duration and FFprobe version must match manifest provenance.",
    });
  }
});

export const ExportClipManifestSchema = z.union([
  ExportClipManifestV1Schema,
  ExportClipManifestV2Schema,
]);

export const ExportRequestSchema = z
  .object({
    id: IdSchema,
    jobId: IdSchema,
    mode: z.enum(["logged", "export_only"]),
    requestOrigin: ExportRequestOriginSchema.optional(),
    projectId: IdSchema.optional(),
    clipId: IdSchema.optional(),
    retryOfRequestId: IdSchema.optional(),
    retryOrdinal: z.number().int().positive().optional(),
    batchItemId: IdSchema.optional(),
    video: ClipVideoSnapshotSchema,
    selection: ClipSelectionSchema,
    sourceLanguageClass: ExportSourceLanguageClassSchema,
    sourceRights: ExportSourceRightsSnapshotSchema.optional(),
    /** The project basis it was requested under. Absent on older exports. */
    rightsBasis: z
      .object({
        version: z.number().int().positive(),
        basis: RightsBasisSchema,
      })
      .strict()
      .optional(),
    subtitleTracks: ExportSubtitleTrackSnapshotsSchema.optional(),
    noSpeechAttestation: NoSpeechAttestationSchema.optional(),
    preset: ExportPresetSnapshotSchema,
    resolvedSettingsSnapshot: ResolvedExportSettingsSnapshotSchema.optional(),
    mediaProvenance: ExportMediaProvenanceSchema.optional(),
    resolvedExportBounds: ResolvedExportBoundsSchema.optional(),
    renderedMediaProvenance: RenderedExportMediaProvenanceSchema.optional(),
    thumbnailProvenance: ExportThumbnailProvenanceSchema.optional(),
    subtitleOmissionProvenance: SubtitleOmissionProvenanceSchema.optional(),
    englishSubtitleProvenance:
      EnglishSubtitleSidecarProvenanceSchema.optional(),
    subtitleSidecars: z
      .array(SubtitleSidecarProvenanceSchema)
      .max(2)
      .optional(),
    finalArtifacts: z
      .array(FinalArtifactProvenanceSchema)
      .min(1)
      .max(6)
      .optional(),
    state: JobStateSchema,
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
  })
  .superRefine((request, context) => {
    requireNoSpeechSelectionConsistency(request, context);
    if (
      request.sourceRights &&
      request.sourceRights.youtubeVideoId !== request.video.youtubeVideoId
    ) {
      context.addIssue({
        code: "custom",
        path: ["sourceRights", "youtubeVideoId"],
        message:
          "The source-rights confirmation must name the exact export request video.",
      });
    }
    if (
      Boolean(request.retryOfRequestId) !== Boolean(request.retryOrdinal) ||
      (request.retryOfRequestId && request.mode !== "logged")
    ) {
      context.addIssue({
        code: "custom",
        path: ["retryOfRequestId"],
        message:
          "Retry provenance is an all-or-none positive lineage available only to logged exports.",
      });
    }
  });

export const RetryLoggedExportRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(512),
  })
  .strict();

export const RetryLoggedExportResponseSchema = z
  .object({ request: ExportRequestSchema })
  .strict()
  .superRefine((response, context) => {
    if (
      response.request.mode !== "logged" ||
      !response.request.retryOfRequestId ||
      !response.request.retryOrdinal
    ) {
      context.addIssue({
        code: "custom",
        path: ["request", "retryOfRequestId"],
        message: "A retry response must contain one logged retry child.",
      });
    }
  });

export const ClaimLoggedExportDeliveryRequestSchema = z
  .object({
    workerId: IdSchema,
    workerEpoch: z.number().int().positive(),
  })
  .strict();

export const LoggedExportDeliverySchema = z
  .object({
    deliveryId: IdSchema,
    generation: z.number().int().positive(),
    reservationToken: IdSchema,
    workerId: IdSchema,
    workerEpoch: z.number().int().positive(),
    status: z.enum(["reserved", "accepted"]),
    reservedAt: UtcTimestampSchema,
    reservationExpiresAt: UtcTimestampSchema,
    acceptedAt: UtcTimestampSchema.optional(),
    sourceGroup: z
      .object({
        batchId: IdSchema,
        batchItemId: IdSchema,
      })
      .strict()
      .optional(),
    request: ExportRequestSchema,
  })
  .strict()
  .superRefine((delivery, context) => {
    if (
      delivery.request.mode !== "logged" ||
      !delivery.request.projectId ||
      !delivery.request.clipId ||
      !delivery.request.resolvedSettingsSnapshot
    ) {
      context.addIssue({
        code: "custom",
        path: ["request", "mode"],
        message:
          "A cloud delivery must contain one project-owned logged export request.",
      });
    }
    if (
      Boolean(delivery.sourceGroup) !== Boolean(delivery.request.batchItemId) ||
      (delivery.sourceGroup &&
        delivery.sourceGroup.batchItemId !== delivery.request.batchItemId)
    ) {
      context.addIssue({
        code: "custom",
        path: ["sourceGroup"],
        message:
          "Delivery-only source grouping must exactly identify one immutable batch item.",
      });
    }
    const sourceUrl = new URL(delivery.request.video.canonicalUrl);
    if (
      sourceUrl.protocol !== "https:" ||
      sourceUrl.hostname !== "www.youtube.com" ||
      sourceUrl.username !== "" ||
      sourceUrl.password !== "" ||
      sourceUrl.port !== "" ||
      sourceUrl.pathname !== "/watch" ||
      sourceUrl.searchParams.get("v") !==
        delivery.request.video.youtubeVideoId ||
      [...sourceUrl.searchParams.keys()].length !== 1 ||
      sourceUrl.hash !== ""
    ) {
      context.addIssue({
        code: "custom",
        path: ["request", "video", "canonicalUrl"],
        message:
          "A cloud delivery may contain only the canonical public YouTube watch URL, never a private acquisition URL.",
      });
    }
    if ((delivery.status === "accepted") !== Boolean(delivery.acceptedAt)) {
      context.addIssue({
        code: "custom",
        path: ["acceptedAt"],
        message: "Accepted delivery provenance is inconsistent.",
      });
    }
    const reservedAt = Date.parse(delivery.reservedAt);
    const expiresAt = Date.parse(delivery.reservationExpiresAt);
    const acceptedAt = delivery.acceptedAt
      ? Date.parse(delivery.acceptedAt)
      : undefined;
    if (expiresAt <= reservedAt) {
      context.addIssue({
        code: "custom",
        path: ["reservationExpiresAt"],
        message: "A delivery reservation must expire after it begins.",
      });
    }
    if (
      acceptedAt !== undefined &&
      (acceptedAt < reservedAt || acceptedAt >= expiresAt)
    ) {
      context.addIssue({
        code: "custom",
        path: ["acceptedAt"],
        message:
          "A delivery must be accepted during its exact reservation window.",
      });
    }
  });

export const ClaimLoggedExportDeliveryResponseSchema = z
  .object({ delivery: LoggedExportDeliverySchema.optional() })
  .strict();

export const AcceptLoggedExportDeliveryRequestSchema = z
  .object({
    workerId: IdSchema,
    workerEpoch: z.number().int().positive(),
    deliveryId: IdSchema,
    generation: z.number().int().positive(),
    reservationToken: IdSchema,
  })
  .strict();

const LoggedExportExecutionCredentialSchema = z
  .object({
    workerId: IdSchema,
    workerEpoch: z.number().int().positive(),
    deliveryId: IdSchema,
    generation: z.number().int().positive(),
    reservationToken: IdSchema,
  })
  .strict();

export const StartLoggedExportExecutionRequestSchema =
  LoggedExportExecutionCredentialSchema;

export const LoggedExportProgressStageSchema = z.enum([
  "preparing",
  "acquiring_source",
  "inspecting_source",
  "rendering",
  "validating_media",
  "building_thumbnail",
  "building_subtitles",
  "packaging",
  "cleaning_source",
  "local_complete",
]);

export const LoggedExportProgressSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    executionId: IdSchema,
    requestId: IdSchema,
    attempt: z.number().int().positive(),
    sequence: z.number().int().positive(),
    stage: LoggedExportProgressStageSchema,
    basisPoints: z.number().int().min(0).max(10_000),
    updatedAt: UtcTimestampSchema,
  })
  .strict();

export const LoggedExportExecutionSchema = z
  .object({
    executionId: IdSchema,
    requestId: IdSchema,
    attempt: z.number().int().positive(),
    workerId: IdSchema,
    workerEpoch: z.number().int().positive(),
    leaseToken: IdSchema,
    startedAt: UtcTimestampSchema,
    heartbeatAt: UtcTimestampSchema,
    expiresAt: UtcTimestampSchema,
    cancelRequestedAt: UtcTimestampSchema.optional(),
  })
  .strict()
  .superRefine((execution, context) => {
    const startedAt = Date.parse(execution.startedAt);
    const heartbeatAt = Date.parse(execution.heartbeatAt);
    const expiresAt = Date.parse(execution.expiresAt);
    if (heartbeatAt < startedAt || expiresAt <= heartbeatAt) {
      context.addIssue({
        code: "custom",
        path: ["expiresAt"],
        message: "Execution heartbeat chronology is invalid.",
      });
    }
    if (
      execution.cancelRequestedAt &&
      Date.parse(execution.cancelRequestedAt) > heartbeatAt
    ) {
      context.addIssue({
        code: "custom",
        path: ["cancelRequestedAt"],
        message: "Cancellation cannot be observed after the heartbeat.",
      });
    }
  });

export const StartLoggedExportExecutionResponseSchema = z.discriminatedUnion(
  "status",
  [
    z
      .object({
        status: z.literal("started"),
        execution: LoggedExportExecutionSchema,
        progress: LoggedExportProgressSnapshotSchema.optional(),
      })
      .strict(),
    z
      .object({
        status: z.literal("cancel_requested"),
        cancelRequestedAt: UtcTimestampSchema,
      })
      .strict(),
  ],
);

export const HeartbeatLoggedExportExecutionRequestSchema =
  LoggedExportExecutionCredentialSchema.extend({
    executionId: IdSchema,
    attempt: z.number().int().positive(),
    leaseToken: IdSchema,
    progress: LoggedExportProgressSnapshotSchema.optional(),
  }).strict();

export const HeartbeatLoggedExportExecutionResponseSchema = z
  .object({
    execution: LoggedExportExecutionSchema,
    progress: LoggedExportProgressSnapshotSchema.optional(),
  })
  .strict();

export const GetLoggedExportProgressResponseSchema = z
  .object({
    requestId: IdSchema,
    jobId: IdSchema,
    state: JobStateSchema,
    progress: LoggedExportProgressSnapshotSchema.optional(),
  })
  .strict();

export const LoggedExportBatchSummarySchema = z
  .object({
    total: z.number().int().min(2).max(25),
    queued: z.number().int().nonnegative(),
    claimed: z.number().int().nonnegative(),
    processing: z.number().int().nonnegative(),
    needsUserAction: z.number().int().nonnegative(),
    complete: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    canceled: z.number().int().nonnegative(),
    status: z.enum(["active", "complete", "mixed_terminal"]),
  })
  .strict()
  .superRefine((summary, context) => {
    const count =
      summary.queued +
      summary.claimed +
      summary.processing +
      summary.needsUserAction +
      summary.complete +
      summary.failed +
      summary.canceled;
    if (count !== summary.total) {
      context.addIssue({
        code: "custom",
        path: ["total"],
        message: "Batch summary counts must equal its total.",
      });
    }
    const terminal = summary.complete + summary.failed + summary.canceled;
    const consistent =
      (summary.status === "complete" && summary.complete === summary.total) ||
      (summary.status === "mixed_terminal" &&
        terminal === summary.total &&
        summary.complete < summary.total) ||
      (summary.status === "active" && terminal < summary.total);
    if (!consistent) {
      context.addIssue({
        code: "custom",
        path: ["status"],
        message: "Batch summary status must agree with its terminal counts.",
      });
    }
  });

export const LoggedExportBatchItemSchema = z
  .object({
    id: IdSchema,
    batchId: IdSchema,
    ordinal: z.number().int().nonnegative(),
    clipId: IdSchema,
    rootRequestId: IdSchema,
    currentRequest: z
      .object({
        id: IdSchema,
        jobId: IdSchema,
        state: JobStateSchema,
        retryOfRequestId: IdSchema.optional(),
        retryOrdinal: z.number().int().positive().optional(),
      })
      .strict(),
    progress: LoggedExportProgressSnapshotSchema.optional(),
  })
  .strict();

export const LoggedExportBatchSchema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    createdAt: UtcTimestampSchema,
    summary: LoggedExportBatchSummarySchema,
    items: z.array(LoggedExportBatchItemSchema).min(2).max(25),
  })
  .strict();

export const LoggedExportBatchListResponseSchema = z
  .object({ batches: z.array(LoggedExportBatchSchema).max(100) })
  .strict();

export const CancelLoggedExportRequestSchema = z
  .object({ idempotencyKey: z.string().trim().min(1).max(512) })
  .strict();

export const CancelLoggedExportResponseSchema = z
  .object({
    outcome: z.enum(["cancel_requested", "canceled", "already_terminal"]),
    request: ExportRequestSchema,
    cancelRequestedAt: UtcTimestampSchema.optional(),
  })
  .strict();

export const LoggedExportSuccessResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    requestId: IdSchema,
    jobId: IdSchema,
    projectId: IdSchema,
    clipId: IdSchema,
    sourceLanguageClass: ExportSourceLanguageClassSchema,
    noSpeechAttestation: NoSpeechAttestationSchema.optional(),
    resolvedExportBounds: ResolvedExportBoundsSchema,
    renderedMediaProvenance: RenderedExportMediaProvenanceSchema,
    thumbnailProvenance: ExportThumbnailProvenanceSchema,
    subtitleOmissionProvenance: SubtitleOmissionProvenanceSchema.optional(),
    englishSubtitleProvenance:
      EnglishSubtitleSidecarProvenanceSchema.optional(),
    subtitleSidecars: z
      .array(SubtitleSidecarProvenanceSchema)
      .max(2)
      .optional(),
    artifacts: z.array(FinalArtifactProvenanceSchema).min(4).max(6),
  })
  .strict()
  .superRefine((result, context) => {
    const attempts = [
      result.resolvedExportBounds.sourceAttempt,
      result.renderedMediaProvenance.sourceAttempt,
      result.thumbnailProvenance.sourceAttempt,
      ...(result.subtitleOmissionProvenance
        ? [result.subtitleOmissionProvenance.sourceAttempt]
        : []),
      ...(result.englishSubtitleProvenance
        ? [result.englishSubtitleProvenance.sourceAttempt]
        : []),
      ...(result.subtitleSidecars ?? []).map(
        (sidecar) => sidecar.sourceAttempt,
      ),
      ...result.artifacts.map((artifact) => artifact.sourceAttempt),
    ];
    if (attempts.some((attempt) => attempt !== attempts[0])) {
      context.addIssue({
        code: "custom",
        path: ["artifacts"],
        message:
          "A reconciled export result must come from one exact local source attempt.",
      });
    }
    if (
      !result.renderedMediaProvenance.settingsSha256 ||
      result.renderedMediaProvenance.verificationSchemaVersion !== 1 ||
      !result.renderedMediaProvenance.observedProperties
    ) {
      context.addIssue({
        code: "custom",
        path: ["renderedMediaProvenance"],
        message:
          "A reconciled export requires normalized settings and media-conformance provenance.",
      });
    }

    const roles = result.artifacts.map((artifact) => artifact.role);
    const sortedRoles = [...roles].sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    if (
      new Set(roles).size !== roles.length ||
      roles.some((role, index) => role !== sortedRoles[index])
    ) {
      context.addIssue({
        code: "custom",
        path: ["artifacts"],
        message:
          "Reconciled artifact roles must be unique and canonically sorted.",
      });
    }
    const requiredCore = [
      "clip_metadata_json",
      "manifest_json",
      "thumbnail_jpg",
    ] as const;
    const videoRoles = roles.filter((role) =>
      ["video_mp4", "video_mkv", "video_mov"].includes(role),
    );
    if (
      videoRoles.length !== 1 ||
      requiredCore.some((role) => !roles.includes(role))
    ) {
      context.addIssue({
        code: "custom",
        path: ["artifacts"],
        message:
          "A reconciled export requires one video, metadata, thumbnail, and manifest artifact.",
      });
    }
    const packageIdentity = `clip-${result.requestId}`;
    if (
      result.artifacts.some(
        (artifact) => artifact.packageIdentity !== packageIdentity,
      )
    ) {
      context.addIssue({
        code: "custom",
        path: ["artifacts"],
        message:
          "Reconciled artifact identity must match the exact export request.",
      });
    }

    const sidecars = result.subtitleSidecars ?? [];
    const sidecarRolesInOrder = sidecars.map((sidecar) => sidecar.role);
    if (
      sidecarRolesInOrder.some(
        (role, index) =>
          role !==
          [...sidecarRolesInOrder].sort((left, right) =>
            left < right ? -1 : left > right ? 1 : 0,
          )[index],
      )
    ) {
      context.addIssue({
        code: "custom",
        path: ["subtitleSidecars"],
        message: "Subtitle result roles must be canonically sorted.",
      });
    }
    if (result.noSpeechAttestation) {
      const expectedRoles =
        result.sourceLanguageClass === "confirmed_english"
          ? ["english"]
          : ["english", "original"];
      const sidecarRoles = sidecars.map((sidecar) => sidecar.role).sort();
      if (
        result.subtitleOmissionProvenance ||
        result.englishSubtitleProvenance ||
        sidecars.length !== expectedRoles.length ||
        sidecars.some(
          (sidecar) =>
            sidecar.cueCount !== 0 ||
            !("emptyReason" in sidecar) ||
            JSON.stringify(sidecar.noSpeechAttestation) !==
              JSON.stringify(result.noSpeechAttestation),
        ) ||
        expectedRoles.some((role, index) => sidecarRoles[index] !== role) ||
        !roles.includes("english_srt") ||
        expectedRoles.includes("original") !== roles.includes("original_srt")
      ) {
        context.addIssue({
          code: "custom",
          path: ["subtitleSidecars"],
          message:
            "Attested no-speech results require the exact policy sidecar roles with zero-cue provenance.",
        });
      }
    } else if (result.sourceLanguageClass === "confirmed_english") {
      const omitted = Boolean(result.subtitleOmissionProvenance);
      if (
        sidecars.length > 0 ||
        (omitted &&
          (result.englishSubtitleProvenance ||
            roles.includes("english_srt"))) ||
        (!omitted &&
          (!result.englishSubtitleProvenance ||
            !roles.includes("english_srt"))) ||
        roles.includes("original_srt")
      ) {
        context.addIssue({
          code: "custom",
          path: ["artifacts"],
          message:
            "Confirmed-English result artifacts do not match the recorded sidecar policy.",
        });
      }
    } else {
      const sidecarRoles = sidecars.map((sidecar) => sidecar.role).sort();
      if (
        result.subtitleOmissionProvenance ||
        result.englishSubtitleProvenance ||
        sidecars.length !== 2 ||
        sidecarRoles[0] !== "english" ||
        sidecarRoles[1] !== "original" ||
        !roles.includes("english_srt") ||
        !roles.includes("original_srt")
      ) {
        context.addIssue({
          code: "custom",
          path: ["artifacts"],
          message:
            "Foreign or uncertain-language results require exact original and English sidecar provenance.",
        });
      }
    }
  });

export const ReconcileLoggedExportSuccessRequestSchema = z
  .object({
    workerId: IdSchema,
    workerEpoch: z.number().int().positive(),
    deliveryId: IdSchema,
    generation: z.number().int().positive(),
    reservationToken: IdSchema,
    result: LoggedExportSuccessResultSchema,
  })
  .strict();

export const LoggedExportSuccessSchema = z
  .object({
    id: IdSchema,
    deliveryId: IdSchema,
    generation: z.number().int().positive(),
    workerId: IdSchema,
    workerEpoch: z.number().int().positive(),
    result: LoggedExportSuccessResultSchema,
    resultFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    reconciledAt: UtcTimestampSchema,
  })
  .strict();

export const ArtifactVersionSummarySchema = z
  .object({
    artifactVersionId: IdSchema,
    requestId: IdSchema,
    jobId: IdSchema,
    projectId: IdSchema,
    clipId: IdSchema,
    requestOrigin: ExportRequestOriginSchema.nullable(),
    retryOfRequestId: IdSchema.optional(),
    retryOrdinal: z.number().int().positive().optional(),
    batchItemId: IdSchema.optional(),
    packageIdentity: z.string().regex(/^clip-[a-f0-9-]{36}$/),
    video: ClipVideoSnapshotSchema,
    selection: ClipSelectionSchema,
    sourceLanguageClass: ExportSourceLanguageClassSchema,
    sourceRights: ExportSourceRightsSnapshotSchema.optional(),
    subtitleTracks: ExportSubtitleTrackSnapshotsSchema.optional(),
    noSpeechAttestation: NoSpeechAttestationSchema.optional(),
    preset: ExportPresetSnapshotSchema,
    resolvedSettingsSnapshot: ResolvedExportSettingsSnapshotSchema,
    resolvedExportBounds: ResolvedExportBoundsSchema,
    renderedMediaProvenance: RenderedExportMediaProvenanceSchema,
    thumbnailProvenance: ExportThumbnailProvenanceSchema,
    subtitleOmissionProvenance: SubtitleOmissionProvenanceSchema.optional(),
    englishSubtitleProvenance:
      EnglishSubtitleSidecarProvenanceSchema.optional(),
    subtitleSidecars: z
      .array(SubtitleSidecarProvenanceSchema)
      .max(2)
      .optional(),
    artifacts: z.array(FinalArtifactProvenanceSchema).min(4).max(6),
    manifest: z
      .object({
        contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
        schemaVersion: z.union([
          z.literal(1),
          z.literal(2),
          z.literal("unknown"),
        ]),
      })
      .strict(),
    resultFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    completedAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((summary, context) => {
    if (
      summary.sourceRights &&
      summary.sourceRights.youtubeVideoId !== summary.video.youtubeVideoId
    ) {
      context.addIssue({
        code: "custom",
        path: ["sourceRights", "youtubeVideoId"],
        message:
          "Artifact history source-rights confirmation must match its exact export video.",
      });
    }
    if (summary.packageIdentity !== `clip-${summary.requestId}`) {
      context.addIssue({
        code: "custom",
        path: ["packageIdentity"],
        message:
          "Artifact package identity must name the immutable export request.",
      });
    }
    const manifest = summary.artifacts.find(
      (artifact) => artifact.role === "manifest_json",
    );
    if (
      !manifest ||
      manifest.contentSha256 !== summary.manifest.contentSha256
    ) {
      context.addIssue({
        code: "custom",
        path: ["manifest", "contentSha256"],
        message:
          "Artifact history manifest identity must match its manifest role.",
      });
    }
  });

export const ArtifactVersionHistoryQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: IdSchema.optional(),
  })
  .strict();

export const ArtifactVersionHistoryResponseSchema = z
  .object({
    versions: z.array(ArtifactVersionSummarySchema).max(100),
    nextCursor: IdSchema.optional(),
  })
  .strict();

export const ArtifactStoragePlatformSchema = z.enum(["posix", "windows"]);
export const ArtifactAvailabilityStateSchema = z.enum([
  "verified",
  "missing",
  "invalid",
]);
export const ArtifactVerificationFailureClassSchema = z.enum([
  "root_unavailable",
  "root_changed",
  "package_missing",
  "unsafe_path",
  "unsupported_schema",
  "manifest_invalid",
  "identity_mismatch",
  "snapshot_mismatch",
  "artifact_mismatch",
  "filesystem_untrusted",
  "io_error",
]);

export const ArtifactRootSummarySchema = z
  .object({
    id: IdSchema,
    label: z.string().trim().min(1).max(120),
    platform: ArtifactStoragePlatformSchema,
    enabled: z.boolean(),
    createdAt: UtcTimestampSchema,
    updatedAt: UtcTimestampSchema,
  })
  .strict();

export const ConfigureLocalArtifactRootRequestSchema = z
  .object({
    label: z.string().trim().min(1).max(120),
    platform: ArtifactStoragePlatformSchema,
    // This command is local-agent-only. The path is never present in a root
    // summary, cloud request, project event, diagnostic, or support record.
    absolutePath: z.string().min(1).max(4_096),
  })
  .strict();

export const ArtifactRootListResponseSchema = z
  .object({ roots: z.array(ArtifactRootSummarySchema).max(100) })
  .strict();

export const VerifyLocalArtifactVersionRequestSchema = z
  .object({
    projectId: IdSchema,
    clipId: IdSchema,
    artifactVersionId: IdSchema,
    rootId: IdSchema,
  })
  .strict();

export const ArtifactLocatorSummarySchema = z
  .object({
    id: IdSchema,
    artifactVersionId: IdSchema,
    rootId: IdSchema,
    platform: ArtifactStoragePlatformSchema,
    availability: ArtifactAvailabilityStateSchema,
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    manifestSchemaVersion: z.union([z.literal(1), z.literal(2)]).nullable(),
    checkedAt: UtcTimestampSchema,
    lastVerifiedAt: UtcTimestampSchema.optional(),
    failureClass: ArtifactVerificationFailureClassSchema.optional(),
  })
  .strict()
  .superRefine((locator, context) => {
    if (
      (locator.availability === "verified") ===
      Boolean(locator.failureClass)
    ) {
      context.addIssue({
        code: "custom",
        path: ["failureClass"],
        message:
          "Verified locators cannot carry a failure, and unavailable locators require one.",
      });
    }
    if (
      locator.availability === "verified" &&
      (locator.manifestSchemaVersion === null || !locator.lastVerifiedAt)
    ) {
      context.addIssue({
        code: "custom",
        path: ["lastVerifiedAt"],
        message:
          "Verified locators require a verified manifest schema and timestamp.",
      });
    }
  });

export const ArtifactLocatorListResponseSchema = z
  .object({ locators: z.array(ArtifactLocatorSummarySchema).max(100) })
  .strict();

export const ArtifactCompatibilitySelectionSchema = z
  .object({
    trackId: IdSchema,
    transcriptVersion: z.number().int().positive(),
    firstSegmentId: IdSchema,
    lastSegmentId: IdSchema,
    firstTokenId: IdSchema.optional(),
    lastTokenId: IdSchema.optional(),
    transcriptStartMs: z.number().int().nonnegative(),
    transcriptEndMs: z.number().int().positive(),
    exportStartMs: z.number().int().nonnegative(),
    exportEndMs: z.number().int().positive(),
    timingPrecision: TimingPrecisionSchema,
  })
  .strict();

export const ArtifactCompatibilityRequirementsSchema = z
  .object({
    clipId: IdSchema,
    selection: ArtifactCompatibilitySelectionSchema,
    resolvedBounds: z
      .object({
        startMs: z.number().int().nonnegative(),
        endMs: z.number().int().positive(),
      })
      .strict(),
    sourceLanguageClass: ExportSourceLanguageClassSchema,
    subtitleTracks: ExportSubtitleTrackSnapshotsSchema.optional(),
    subtitlePolicy: z
      .object({
        requiredSidecars: z.array(z.enum(["original", "english"])).max(2),
        omittedReason: z.literal("confirmed_english_user_setting").optional(),
      })
      .strict()
      .superRefine((policy, context) => {
        if (
          Boolean(policy.omittedReason) !==
          (policy.requiredSidecars.length === 0)
        ) {
          context.addIssue({
            code: "custom",
            message:
              "An omitted subtitle policy requires its bounded omission reason.",
          });
        }
        if (
          new Set(policy.requiredSidecars).size !==
          policy.requiredSidecars.length
        ) {
          context.addIssue({
            code: "custom",
            path: ["requiredSidecars"],
            message: "Required subtitle sidecars must be unique.",
          });
        }
      }),
    requiredArtifactRoles: z.array(FinalArtifactRoleSchema).min(1).max(8),
    acceptedManifestSchemas: z
      .array(z.union([z.literal(1), z.literal(2)]))
      .min(1)
      .max(2),
    settings: z.discriminatedUnion("mode", [
      z
        .object({
          mode: z.literal("exact_fingerprint"),
          resolutionFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict(),
      z
        .object({
          mode: z.literal("accepted_renderer_profiles"),
          rendererCapabilityIds: z
            .array(ExportRendererCapabilityIdSchema)
            .min(1)
            .max(3),
        })
        .strict(),
    ]),
  })
  .strict()
  .superRefine((requirements, context) => {
    if (
      requirements.resolvedBounds.endMs <= requirements.resolvedBounds.startMs
    ) {
      context.addIssue({
        code: "custom",
        path: ["resolvedBounds", "endMs"],
        message: "Compatible artifact bounds must be nonempty.",
      });
    }
    const duplicateChecks: Array<[string, ReadonlyArray<string | number>]> = [
      ["requiredArtifactRoles", requirements.requiredArtifactRoles],
      ["acceptedManifestSchemas", requirements.acceptedManifestSchemas],
      [
        "settings.rendererCapabilityIds",
        requirements.settings.mode === "accepted_renderer_profiles"
          ? requirements.settings.rendererCapabilityIds
          : [],
      ],
    ];
    for (const [path, values] of duplicateChecks) {
      if (new Set<string | number>(values).size !== values.length) {
        context.addIssue({
          code: "custom",
          path: path.split("."),
          message: "Compatibility requirements must not contain duplicates.",
        });
      }
    }
  });

export const ResolveArtifactCompatibilityRequestSchema = z
  .object({ requirements: ArtifactCompatibilityRequirementsSchema })
  .strict();
export const ArtifactCompatibilityResolutionSchema = z.discriminatedUnion(
  "state",
  [
    z
      .object({
        state: z.literal("candidate"),
        version: ArtifactVersionSummarySchema,
      })
      .strict(),
    z
      .object({
        state: z.literal("incompatible"),
        artifactVersionId: IdSchema,
      })
      .strict(),
  ],
);

export const ArtifactResolutionFreshnessSchema = z.enum(["fresh", "stale"]);
const ArtifactResolutionLocatorSchema = ArtifactLocatorSummarySchema;
export const ArtifactResolutionResultSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("reusable_local"),
      artifactVersionId: IdSchema,
      locator: ArtifactResolutionLocatorSchema,
      freshness: ArtifactResolutionFreshnessSchema,
    })
    .strict(),
  z
    .object({
      state: z.literal("missing"),
      artifactVersionId: IdSchema,
      locators: z.array(ArtifactResolutionLocatorSchema).max(100),
      freshness: ArtifactResolutionFreshnessSchema,
    })
    .strict(),
  z
    .object({
      state: z.literal("invalid"),
      artifactVersionId: IdSchema,
      locators: z.array(ArtifactResolutionLocatorSchema).min(1).max(100),
      freshness: ArtifactResolutionFreshnessSchema,
    })
    .strict(),
  z
    .object({
      state: z.literal("incompatible"),
      artifactVersionId: IdSchema.optional(),
      freshness: ArtifactResolutionFreshnessSchema,
    })
    .strict(),
  z
    .object({
      state: z.literal("remote_only"),
      artifactVersionId: IdSchema,
      freshness: ArtifactResolutionFreshnessSchema,
    })
    .strict(),
  z
    .object({
      state: z.literal("needs_export"),
      freshness: ArtifactResolutionFreshnessSchema,
    })
    .strict(),
]);

export const ResolveLocalArtifactRequestSchema = z
  .object({ requirements: ArtifactCompatibilityRequirementsSchema })
  .strict();
export const ArtifactLocatorActionRequestSchema = z
  .object({ locatorId: IdSchema })
  .strict();
export const RelinkArtifactLocatorRequestSchema = z
  .object({ locatorId: IdSchema, targetRootId: IdSchema })
  .strict();
export const ArtifactLocatorActionResultSchema = z
  .object({
    locator: ArtifactResolutionLocatorSchema,
    freshness: ArtifactResolutionFreshnessSchema,
  })
  .strict();

// Local-agent-only. Absolute paths from this descriptor must never be sent to
// the cloud catalog, events, telemetry, diagnostics, or browser Clip Library.
const LocalAbsoluteArtifactPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !value.includes("\0") &&
      value === value.normalize("NFC") &&
      canonicalLocalAbsolutePath(value) !== undefined,
    "Authoring artifact paths must be absolute local paths.",
  );
export const AuthoringArtifactDescriptorRequestSchema = z
  .object({
    artifactVersionId: IdSchema,
    locatorId: IdSchema,
    requirements: ArtifactCompatibilityRequirementsSchema,
  })
  .strict();
export const AuthoringSourceReferenceSchema = z
  .object({
    schemaVersion: z.literal(1),
    sourceIdentity: SourceIdentityV1Schema,
  })
  .strict();
export const LocalAuthoringArtifactDescriptorSchema = z
  .object({
    schemaVersion: z.literal(1),
    projectId: IdSchema,
    clipId: IdSchema,
    artifactVersionId: IdSchema,
    requestId: IdSchema,
    locatorId: IdSchema,
    packageIdentity: z.string().regex(/^clip-[a-f0-9-]{36}$/),
    resultFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    // Optional so every historical YouTube-only descriptor remains readable.
    sourceReference: AuthoringSourceReferenceSchema.optional(),
    manifest: z
      .object({
        schemaVersion: z.union([z.literal(1), z.literal(2)]),
        contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
    packagePath: LocalAbsoluteArtifactPathSchema,
    artifacts: z
      .array(
        z
          .object({
            role: FinalArtifactRoleSchema,
            absolutePath: LocalAbsoluteArtifactPathSchema,
            byteSize: z.number().int().nonnegative(),
            contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .min(4)
      .max(6),
  })
  .strict()
  .superRefine((descriptor, context) => {
    if (descriptor.packageIdentity !== `clip-${descriptor.requestId}`) {
      context.addIssue({
        code: "custom",
        path: ["packageIdentity"],
        message: "Authoring package identity must name its export request.",
      });
    }
    const roles = descriptor.artifacts.map((artifact) => artifact.role);
    if (new Set(roles).size !== roles.length) {
      context.addIssue({
        code: "custom",
        path: ["artifacts"],
        message: "Authoring descriptor artifact roles must be unique.",
      });
    }
    const canonicalPackagePath = canonicalLocalAbsolutePath(
      descriptor.packagePath,
    )!;
    if (
      descriptor.artifacts.some((artifact) => {
        const canonicalArtifactPath = canonicalLocalAbsolutePath(
          artifact.absolutePath,
        );
        return (
          !canonicalArtifactPath ||
          !canonicalArtifactPath.startsWith(`${canonicalPackagePath}/`)
        );
      })
    ) {
      context.addIssue({
        code: "custom",
        path: ["artifacts"],
        message: "Authoring artifact paths must stay inside the package.",
      });
    }
    const manifest = descriptor.artifacts.find(
      (artifact) => artifact.role === "manifest_json",
    );
    if (
      !manifest ||
      manifest.contentSha256 !== descriptor.manifest.contentSha256
    ) {
      context.addIssue({
        code: "custom",
        path: ["manifest", "contentSha256"],
        message: "Authoring descriptor manifest identity must match its role.",
      });
    }
  });

function canonicalLocalAbsolutePath(value: string): string | undefined {
  const windows = /^([A-Za-z]):[\\/]/u.exec(value);
  if (windows) {
    const segments = value.slice(3).split(/[\\/]/u);
    if (
      segments.length === 0 ||
      segments.some(
        (segment) => !segment || segment === "." || segment === "..",
      )
    ) {
      return undefined;
    }
    return `${windows[1]!.toLocaleLowerCase("en-US")}:/${segments
      .map((segment) => segment.toLocaleLowerCase("en-US"))
      .join("/")}`;
  }
  if (!value.startsWith("/") || value.startsWith("//")) return undefined;
  const segments = value.slice(1).split("/");
  if (
    segments.length === 0 ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    return undefined;
  }
  return `/${segments.join("/")}`;
}

const ClipLibraryTopicsQuerySchema = z.preprocess((value) => {
  if (typeof value === "string") {
    return value
      .split(",")
      .map((topic) => topic.trim())
      .filter(Boolean);
  }
  return value;
}, z.array(ClipTagNameSchema).max(20).optional());

export const ClipLibraryQuerySchema = z
  .object({
    clipId: IdSchema.optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
    cursor: z
      .string()
      .regex(/^[A-Za-z0-9_-]{10,1024}$/)
      .optional(),
    query: z.string().trim().max(200).optional(),
    /** Legacy single-value compatibility; new clients use topics. */
    tag: ClipTagNameSchema.optional(),
    topics: ClipLibraryTopicsQuerySchema,
    topicMatch: z.enum(["any", "all"]).optional(),
    researchStatus: ClipResearchStatusSchema.optional(),
    exportStatus: ClipExportStatusSchema.optional(),
    completed: z.enum(["any", "yes", "no"]).default("any"),
  })
  .strict();

export const ClipLibraryExportLeafSchema = z
  .object({
    requestId: IdSchema,
    jobId: IdSchema,
    state: JobStateSchema,
    requestOrigin: ExportRequestOriginSchema.nullable(),
    retryOfRequestId: IdSchema.optional(),
    retryOrdinal: z.number().int().positive().optional(),
    batchId: IdSchema.optional(),
    batchItemId: IdSchema.optional(),
    resolvedSettingsSnapshot: ResolvedExportSettingsSnapshotSchema.optional(),
    progress: LoggedExportProgressSnapshotSchema.optional(),
    updatedAt: UtcTimestampSchema,
  })
  .strict();

export const ClipLibraryEntrySchema = z
  .object({
    clip: ClipCandidateSchema,
    commentCount: z.number().int().nonnegative().optional(),
    latestCommentAt: UtcTimestampSchema.optional(),
    matchingComment: z
      .object({
        commentId: IdSchema,
        version: z.number().int().positive(),
        author: ClipCommentAuthorSnapshotSchema,
        sourceTimeMs: z.number().int().nonnegative().optional(),
        excerpt: z.string().min(1).max(500),
      })
      .strict()
      .optional(),
    currentLeaves: z.array(ClipLibraryExportLeafSchema).max(10),
    hasMoreLeaves: z.boolean(),
    completedVersionCount: z.number().int().nonnegative(),
    recentArtifactVersions: z.array(ArtifactVersionSummarySchema).max(5),
  })
  .strict()
  .superRefine((entry, context) => {
    if (
      entry.recentArtifactVersions.some(
        (version) =>
          version.projectId !== entry.clip.projectId ||
          version.clipId !== entry.clip.id,
      )
    ) {
      context.addIssue({
        code: "custom",
        path: ["recentArtifactVersions"],
        message: "Clip Library history must belong to the exact clip entry.",
      });
    }
    if (entry.completedVersionCount < entry.recentArtifactVersions.length) {
      context.addIssue({
        code: "custom",
        path: ["completedVersionCount"],
        message: "Recent history cannot exceed the completed-version count.",
      });
    }
  });

export const ClipLibraryPageSchema = z
  .object({
    projectId: IdSchema,
    entries: z.array(ClipLibraryEntrySchema).max(50),
    nextCursor: z
      .string()
      .regex(/^[A-Za-z0-9_-]{10,1024}$/)
      .optional(),
    syncCursor: z.string().regex(/^\d+$/),
    fetchedAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((page, context) => {
    if (page.entries.some((entry) => entry.clip.projectId !== page.projectId)) {
      context.addIssue({
        code: "custom",
        path: ["entries"],
        message: "Clip Library entries must belong to the requested project.",
      });
    }
  });

export const LocalClipLibraryAvailabilitySchema = z
  .object({
    artifactVersionId: IdSchema,
    locators: z.array(ArtifactLocatorSummarySchema).max(100),
  })
  .strict()
  .superRefine((availability, context) => {
    if (
      availability.locators.some(
        (locator) =>
          locator.artifactVersionId !== availability.artifactVersionId,
      )
    ) {
      context.addIssue({
        code: "custom",
        path: ["locators"],
        message: "Local availability must match one artifact version.",
      });
    }
  });

export const LocalClipLibraryPageSchema = ClipLibraryPageSchema.extend({
  query: ClipLibraryQuerySchema,
  freshness: z.enum(["fresh", "stale"]),
  cachedAt: UtcTimestampSchema,
  cacheCoverage: z.literal("cached_subset"),
  selectedClipIds: z.array(IdSchema).max(50),
  localAvailability: z.array(LocalClipLibraryAvailabilitySchema).max(250),
}).superRefine((page, context) => {
  const clipIds = new Set(page.entries.map((entry) => entry.clip.id));
  if (page.selectedClipIds.some((clipId) => !clipIds.has(clipId))) {
    context.addIssue({
      code: "custom",
      path: ["selectedClipIds"],
      message: "Restored Clip Library selection must exist on this page.",
    });
  }
  const artifactVersionIds = new Set(
    page.entries.flatMap((entry) =>
      entry.recentArtifactVersions.map((version) => version.artifactVersionId),
    ),
  );
  if (
    page.localAvailability.some(
      (availability) => !artifactVersionIds.has(availability.artifactVersionId),
    )
  ) {
    context.addIssue({
      code: "custom",
      path: ["localAvailability"],
      message:
        "Local availability may include only authorized versions on this page.",
    });
  }
});

export const LocalClipLibrarySelectionSchema = z
  .object({ selectedClipIds: z.array(IdSchema).max(50) })
  .strict();

export const UpdateLocalClipLibrarySelectionSchema = z
  .object({
    pageClipIds: z.array(IdSchema).max(50),
    selectedClipIds: z.array(IdSchema).max(50),
  })
  .strict()
  .superRefine((command, context) => {
    const pageClipIds = new Set(command.pageClipIds);
    if (command.selectedClipIds.some((clipId) => !pageClipIds.has(clipId))) {
      context.addIssue({
        code: "custom",
        path: ["selectedClipIds"],
        message: "Selected clips must occur in the visible Clip Library page.",
      });
    }
  });

const StorageByteCountSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);
export const ExportStorageSafetyReserveBytes = 2 * 1024 * 1024 * 1024;

export const PrepareClipLibraryExportRequestSchema = z
  .object({
    clipIds: z.array(IdSchema).min(1).max(25),
    settingsSelection: ExportSettingsSelectionSchema,
    reexportArtifactVersionId: IdSchema.optional(),
  })
  .strict()
  .superRefine((request, context) => {
    if (new Set(request.clipIds).size !== request.clipIds.length) {
      context.addIssue({
        code: "custom",
        path: ["clipIds"],
        message: "A Clip Library export can include each clip only once.",
      });
    }
    if (request.reexportArtifactVersionId && request.clipIds.length !== 1) {
      context.addIssue({
        code: "custom",
        path: ["reexportArtifactVersionId"],
        message: "An explicit re-export must target exactly one clip.",
      });
    }
  });

export const ExportStoragePreflightItemSchema = z
  .object({
    clipId: IdSchema,
    sourceLanguageClass: ExportSourceLanguageClassSchema,
    resolvedSettingsSnapshot: ResolvedExportSettingsSnapshotSchema,
    outputEstimatedBytes: StorageByteCountSchema,
  })
  .strict();

export const ExportStoragePreflightSchema = z
  .object({
    schemaVersion: z.literal(1),
    projectId: IdSchema,
    preflightFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    checkedAt: UtcTimestampSchema,
    availableBytes: StorageByteCountSchema,
    uniqueSourceCount: z.number().int().min(1).max(25),
    sourceSharingAssurance: z.literal("same_worker_profile_only"),
    knownSourceBytes: StorageByteCountSchema,
    unknownSourceCount: z.number().int().nonnegative().max(25),
    outputEstimatedBytes: StorageByteCountSchema,
    promotionReserveBytes: StorageByteCountSchema,
    activeCheckpointReserveBytes: StorageByteCountSchema,
    safetyReserveBytes: z.literal(ExportStorageSafetyReserveBytes),
    knownRequiredBytes: StorageByteCountSchema,
    decision: z.enum(["ready", "confirmation_required", "insufficient"]),
    items: z.array(ExportStoragePreflightItemSchema).min(1).max(25),
  })
  .strict()
  .superRefine((preflight, context) => {
    const outputTotal = preflight.items.reduce(
      (sum, item) => sum + item.outputEstimatedBytes,
      0,
    );
    const requiredTotal =
      preflight.knownSourceBytes +
      preflight.outputEstimatedBytes +
      preflight.promotionReserveBytes +
      preflight.activeCheckpointReserveBytes +
      preflight.safetyReserveBytes;
    if (
      !Number.isSafeInteger(outputTotal) ||
      !Number.isSafeInteger(requiredTotal)
    ) {
      context.addIssue({
        code: "custom",
        path: ["knownRequiredBytes"],
        message: "Storage component totals must remain safe integers.",
      });
    }
    if (
      preflight.unknownSourceCount > preflight.uniqueSourceCount ||
      preflight.uniqueSourceCount > preflight.items.length
    ) {
      context.addIssue({
        code: "custom",
        path: ["unknownSourceCount"],
        message: "Source counts must fit the selected export items.",
      });
    }
    if (
      new Set(preflight.items.map((item) => item.clipId)).size !==
      preflight.items.length
    ) {
      context.addIssue({
        code: "custom",
        path: ["items"],
        message: "Storage evidence can include each clip only once.",
      });
    }
    if (outputTotal !== preflight.outputEstimatedBytes) {
      context.addIssue({
        code: "custom",
        path: ["outputEstimatedBytes"],
        message: "Output storage must equal the sum of per-clip estimates.",
      });
    }
    if (preflight.promotionReserveBytes !== preflight.outputEstimatedBytes) {
      context.addIssue({
        code: "custom",
        path: ["promotionReserveBytes"],
        message:
          "Promotion storage must reserve a second copy of every estimated output package.",
      });
    }
    if (requiredTotal !== preflight.knownRequiredBytes) {
      context.addIssue({
        code: "custom",
        path: ["knownRequiredBytes"],
        message:
          "Known storage must include sources, staged outputs, promotion copies, active reserve, and safety reserve.",
      });
    }
    const expectedDecision =
      preflight.availableBytes < preflight.knownRequiredBytes
        ? "insufficient"
        : preflight.unknownSourceCount > 0
          ? "confirmation_required"
          : "ready";
    if (preflight.decision !== expectedDecision) {
      context.addIssue({
        code: "custom",
        path: ["decision"],
        message:
          "Storage decision does not match the available and required byte evidence.",
      });
    }
  });

export const SubmitClipLibraryExportRequestSchema =
  PrepareClipLibraryExportRequestSchema.safeExtend({
    expectedPreflightFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    confirmUnknownSourceSizes: z.boolean().default(false),
    sourceRights: z
      .array(
        z
          .object({
            clipId: IdSchema,
            sourceRights: ExportSourceRightsSnapshotSchema,
          })
          .strict(),
      )
      .min(1)
      .max(25),
  }).superRefine((request, context) => {
    const selected = new Set(request.clipIds);
    const confirmed = request.sourceRights.map((entry) => entry.clipId);
    if (
      confirmed.length !== request.clipIds.length ||
      new Set(confirmed).size !== confirmed.length ||
      confirmed.some((clipId) => !selected.has(clipId))
    ) {
      context.addIssue({
        code: "custom",
        path: ["sourceRights"],
        message:
          "Source-rights confirmations must name each selected Clip Library clip exactly once.",
      });
    }
  });

export const ClipLibraryExportSubmissionSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("individual"), request: ExportRequestSchema })
    .strict(),
  z
    .object({ kind: z.literal("batch"), batch: LoggedExportBatchSchema })
    .strict(),
]);

export function sanitizeLoggedExportFailureCode(value: string): string {
  const sanitized = value
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_]+/gu, "_")
    .replaceAll(/^_+|_+$/gu, "")
    .slice(0, 120);
  return /^[a-z][a-z0-9_]*$/u.test(sanitized)
    ? sanitized
    : "export_runtime_failed";
}

export function sanitizeLoggedExportFailureMessage(value: string): string {
  const sanitized = value
    .replaceAll(/https?:\/\/[^\s'"<>]+/giu, "<url>")
    .replaceAll(/file:\/\/[^\s'"<>]+/giu, "<path>")
    .replaceAll(/\\\\[^\s'"]+/gu, "<path>")
    .replaceAll(/\b[A-Za-z]:\\[^\s'"]+/gu, "<path>")
    .replaceAll(/(?:[A-Za-z]:)?\/(?:[^\s'"]+)/gu, "<path>")
    .replaceAll(/\bBearer\s+[A-Za-z0-9._~+\/-]+={0,2}/giu, "Bearer <redacted>")
    .replaceAll(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/giu,
      "<id>",
    )
    .replaceAll(/\b[a-f0-9]{64}\b/giu, "<digest>")
    .replaceAll(
      /\b(token|secret|credential|authorization)=\S+/giu,
      "$1=<redacted>",
    )
    .replaceAll(/[\u0000-\u001f\u007f]+/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, 500);
  return sanitized || "Local export processing failed.";
}

const LoggedExportFailureCodeSchema = z
  .string()
  .min(1)
  .max(240)
  .transform(sanitizeLoggedExportFailureCode)
  .pipe(z.string().regex(/^[a-z][a-z0-9_]{0,119}$/u));

const LoggedExportFailureMessageSchema = z
  .string()
  .min(1)
  .max(2_000)
  .transform(sanitizeLoggedExportFailureMessage)
  .pipe(z.string().min(1).max(500));

const LoggedExportTerminalSourceCleanupSchema = z.discriminatedUnion(
  "lifecycle",
  [
    z.object({ lifecycle: z.literal("not_started") }).strict(),
    z
      .object({
        lifecycle: z.literal("deleted"),
        deletedAt: UtcTimestampSchema,
      })
      .strict(),
  ],
);

export const LoggedExportFailureResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    requestId: IdSchema,
    jobId: IdSchema,
    projectId: IdSchema,
    clipId: IdSchema,
    error: z
      .object({
        code: LoggedExportFailureCodeSchema,
        message: LoggedExportFailureMessageSchema,
      })
      .strict(),
    attempt: z.number().int().nonnegative(),
    sourceCleanup: LoggedExportTerminalSourceCleanupSchema,
  })
  .strict()
  .superRefine((result, context) => {
    if (
      (result.attempt === 0) !==
      (result.sourceCleanup.lifecycle === "not_started")
    ) {
      context.addIssue({
        code: "custom",
        path: ["sourceCleanup"],
        message:
          "A not-started failure has attempt zero; an attempted failure requires verified deletion.",
      });
    }
  });

export const ReconcileLoggedExportFailureRequestSchema = z
  .object({
    workerId: IdSchema,
    workerEpoch: z.number().int().positive(),
    deliveryId: IdSchema,
    generation: z.number().int().positive(),
    reservationToken: IdSchema,
    result: LoggedExportFailureResultSchema,
  })
  .strict();

export const LoggedExportFailureSchema = z
  .object({
    id: IdSchema,
    deliveryId: IdSchema,
    generation: z.number().int().positive(),
    workerId: IdSchema,
    workerEpoch: z.number().int().positive(),
    result: LoggedExportFailureResultSchema,
    resultFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    reconciledAt: UtcTimestampSchema,
  })
  .strict();

export const LoggedExportCanceledResultSchema = z
  .object({
    schemaVersion: z.literal(1),
    requestId: IdSchema,
    jobId: IdSchema,
    projectId: IdSchema,
    clipId: IdSchema,
    reason: z.enum(["user_requested", "execution_lease_lost"]),
    attempt: z.number().int().nonnegative(),
    sourceCleanup: LoggedExportTerminalSourceCleanupSchema,
    executionId: IdSchema.optional(),
    executionAttempt: z.number().int().positive().optional(),
  })
  .strict()
  .superRefine((result, context) => {
    if (
      (result.attempt === 0) !==
        (result.sourceCleanup.lifecycle === "not_started") ||
      Boolean(result.executionId) !== Boolean(result.executionAttempt)
    ) {
      context.addIssue({
        code: "custom",
        path: ["sourceCleanup"],
        message:
          "Cancellation execution provenance is all-or-none; source attempt zero is not-started.",
      });
    }
    if (
      result.attempt > 0 &&
      (!result.executionId || result.executionAttempt !== result.attempt)
    ) {
      context.addIssue({
        code: "custom",
        path: ["executionAttempt"],
        message:
          "A started cancellation must match its exact execution attempt.",
      });
    }
  });

export const ReconcileLoggedExportCanceledRequestSchema =
  LoggedExportExecutionCredentialSchema.extend({
    executionId: IdSchema.optional(),
    leaseToken: IdSchema.optional(),
    result: LoggedExportCanceledResultSchema,
  })
    .strict()
    .superRefine((request, context) => {
      if (
        Boolean(request.executionId) !== Boolean(request.leaseToken) ||
        Boolean(request.executionId) !== Boolean(request.result.executionId) ||
        (request.executionId &&
          request.executionId !== request.result.executionId)
      ) {
        context.addIssue({
          code: "custom",
          path: ["executionId"],
          message: "Canceled execution credentials must be complete and exact.",
        });
      }
    });

export const LoggedExportCanceledSchema = z
  .object({
    id: IdSchema,
    deliveryId: IdSchema.optional(),
    generation: z.number().int().positive().optional(),
    workerId: IdSchema.optional(),
    workerEpoch: z.number().int().positive().optional(),
    result: LoggedExportCanceledResultSchema,
    resultFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    reconciledAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((result, context) => {
    const deliveryFields = [
      result.deliveryId,
      result.generation,
      result.workerId,
      result.workerEpoch,
    ];
    if (
      deliveryFields.some(Boolean) &&
      !deliveryFields.every((value) => value !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["deliveryId"],
        message: "Canceled delivery provenance is all-or-none.",
      });
    }
  });

/** The refusal code for an export whose project this person can no longer reach. */
export const LoggedExportAccessEndedCode = "logged_export_access_ended";

export const ProcessAcceptedLoggedExportRequestSchema = z
  .object({
    requestId: IdSchema,
    authorizationConfirmed: z.literal(true),
  })
  .strict();

export const ProcessAcceptedLoggedExportResponseSchema = z.union([
  z
    .object({
      execution: z.enum(["complete", "already_complete"]),
      reconciliation: LoggedExportSuccessSchema,
    })
    .strict(),
  z
    .object({
      execution: z.literal("failed"),
      failure: LoggedExportFailureSchema,
    })
    .strict(),
  z
    .object({
      execution: z.literal("canceled"),
      canceled: LoggedExportCanceledSchema,
    })
    .strict(),
]);

export const LocalOperationClassSchema = z.enum([
  "clip_library",
  "artifact",
  "authoring",
  "transcript",
  "export",
  "runtime",
]);

export const LocalOperationFailureClassSchema = z.enum([
  "authentication_required",
  "authorization_denied",
  "invalid_request",
  "conflict",
  "runtime_draining",
  "storage_insufficient",
  "verification_failed",
  "provider_unavailable",
  "execution_lost",
  "cleanup_required",
  "internal",
]);

export const LocalOperationCorrelationSchema = z
  .object({
    operation: LocalOperationClassSchema,
    correlationId: IdSchema,
  })
  .strict();

export const LocalOperationFailureSchema =
  LocalOperationCorrelationSchema.extend({
    failureClass: LocalOperationFailureClassSchema,
    retryable: z.boolean(),
  }).strict();

const LocalRuntimeCountSchema = z.number().int().nonnegative().max(1_000_000);

export const LocalRuntimeDurableWorkSchema = z
  .object({
    pendingAcceptance: LocalRuntimeCountSchema,
    accepted: LocalRuntimeCountSchema,
    executing: LocalRuntimeCountSchema,
    complete: LocalRuntimeCountSchema,
    failed: LocalRuntimeCountSchema,
    canceled: LocalRuntimeCountSchema,
    needsAttention: LocalRuntimeCountSchema,
    recoveryRequired: LocalRuntimeCountSchema,
  })
  .strict();

export const LocalRuntimeQuiescenceSchema = z
  .object({
    schemaVersion: z.literal(1),
    draining: z.boolean(),
    safeToStop: z.boolean(),
    activeOperationCount: LocalRuntimeCountSchema,
    activeOperations: z
      .object({
        clipLibrary: LocalRuntimeCountSchema,
        artifact: LocalRuntimeCountSchema,
        authoring: LocalRuntimeCountSchema,
        transcript: LocalRuntimeCountSchema,
        export: LocalRuntimeCountSchema,
        runtime: LocalRuntimeCountSchema,
      })
      .strict(),
    activeChildProcessCount: LocalRuntimeCountSchema,
    activeSourceLifecycleCount: LocalRuntimeCountSchema,
    durableWork: LocalRuntimeDurableWorkSchema,
    checkedAt: UtcTimestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const operationCount = Object.values(value.activeOperations).reduce(
      (sum, count) => sum + count,
      0,
    );
    if (operationCount !== value.activeOperationCount) {
      context.addIssue({
        code: "custom",
        path: ["activeOperationCount"],
        message: "Active operation totals must match their bounded classes.",
      });
    }
    const derivedSafe =
      value.draining &&
      value.activeOperationCount === 0 &&
      value.activeChildProcessCount === 0 &&
      value.activeSourceLifecycleCount === 0;
    if (value.safeToStop !== derivedSafe) {
      context.addIssue({
        code: "custom",
        path: ["safeToStop"],
        message: "safeToStop must be derived from the complete runtime state.",
      });
    }
  });

export const LocalRuntimeDrainResultSchema = z
  .object({
    operation: LocalOperationCorrelationSchema,
    quiescence: LocalRuntimeQuiescenceSchema,
  })
  .strict();

export const JobSchema = z.object({
  id: IdSchema,
  kind: JobKindSchema,
  state: JobStateSchema,
  projectId: IdSchema.optional(),
  idempotencyKey: z.string().min(1).max(512),
  attempt: z.number().int().nonnegative(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: UtcTimestampSchema,
  updatedAt: UtcTimestampSchema,
});

export const WorkerProgressStageSchema = z.enum([
  "resolving",
  "acquiring",
  "transcribing",
  "translating",
  "aligning",
  "uploading",
]);

export const WorkerClaimRequestSchema = z.object({
  executionLocation: z.enum(["local", "hosted"]),
  leaseSeconds: z.number().int().min(15).max(900).default(120),
});

export const WorkerHeartbeatRequestSchema = z.object({
  attempt: z.number().int().positive(),
  leaseSeconds: z.number().int().min(15).max(900).default(120),
  stage: WorkerProgressStageSchema,
  progress: SpeechProgressSchema.optional(),
});

export const WorkerSourcePlanRequestSchema = z.object({
  attempt: z.number().int().positive(),
  plan: TranscriptSourcePlanSchema,
});

const WorkerTranscriptArtifactTypeSchema = z.enum([
  "provider-response",
  "original-normalized",
  "english-normalized",
  "original-srt",
  "english-srt",
]);

export const WorkerCreateTranscriptUploadRequestSchema = z.object({
  attempt: z.number().int().positive(),
  lineageId: IdSchema,
  version: z.number().int().positive(),
  artifactTypes: z.array(WorkerTranscriptArtifactTypeSchema).min(1),
});

export const WorkerUploadTranscriptArtifactRequestSchema = z
  .object({
    attempt: z.number().int().positive(),
    type: TranscriptArtifactSchema.shape.type,
    objectKey: z.string().min(1).max(2_048),
    contentType: z.enum(["application/json", "application/x-subrip"]),
    bytesBase64: z
      .string()
      .min(1)
      .max(16_000_000)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

/** Why the free translator made this English although paid translation was
 * chosen. */
export const PaidTranslationMissedSchema = z.enum([
  "monthly_limit_reached",
  "paid_estimate_unavailable",
  "paid_terms_changed",
  "paid_approval_used",
  "paid_translation_failed",
]);

export const WorkerFinalizeTranscriptRequestSchema =
  FinalizeTranscriptRequestSchema.extend({
    attempt: z.number().int().positive(),
    paidTranslationMissed: PaidTranslationMissedSchema.optional(),
  });

export const WorkerTranslateTranscriptRequestSchema = z
  .object({
    attempt: z.number().int().positive(),
    consent: CloudTranslationConsentSchema,
    uploadId: IdSchema,
    sourceArtifact: FinalizedObjectSchema.extend({
      type: z.literal("original-normalized"),
    }),
    targetLanguage: LanguageTagSchema,
  })
  .strict();

export const WorkerTranslateTranscriptResponseSchema = z
  .object({
    transcript: NormalizedTranscriptSchema,
    normalizedArtifact: FinalizedObjectSchema.extend({
      type: z.literal("english-normalized"),
    }),
    subtitleArtifact: FinalizedObjectSchema.extend({
      type: z.literal("english-srt"),
    }),
  })
  .strict();

export const TranscriptionJobPayloadSchema = z
  .object({
    batchId: IdSchema,
    catalogVideoId: IdSchema,
    youtubeVideoId: z.string().min(1).max(64),
    sourceIdentity: SourceIdentityV1Schema.optional(),
    targetLanguage: z.string().min(2).max(35),
    transcriptionProfile: z.string().trim().min(1).max(160),
    sourcePolicy: BatchSourcePolicySchema,
    executionLocation: z.enum(["local", "hosted"]),
    priority: BatchPrioritySchema,
    transcriptionExecutionPolicy: TranscriptionExecutionPolicySchema.optional(),
    /** Internal durable authority references; never provider secrets. */
    transcriptionGrantId: IdSchema.optional(),
    translationGrantId: IdSchema.optional(),
    /** The approved one-job request this work was started from. */
    paidRequestId: IdSchema.optional(),
    translationConsent: CloudTranslationConsentSchema.optional(),
    creatorReportedLanguage: LanguageTagSchema.optional(),
    /** Someone asked for this foreign video to be put into English. */
    translateToEnglish: z.literal(true).optional(),
    /** The batch has not been paused since they asked, so a pause made before
     * that does not hold it. */
    startWhilePaused: z.literal(true).optional(),
    /** Absent only for legacy queued work created before language gating. */
    languageDecision: LanguageDecisionSnapshotSchema.optional(),
    sourcePlan: TranscriptSourcePlanSchema.optional(),
  })
  .superRefine((payload, context) => {
    if (
      payload.sourceIdentity?.provider === "youtube" &&
      payload.sourceIdentity.providerMediaId !== payload.youtubeVideoId
    ) {
      context.addIssue({
        code: "custom",
        path: ["sourceIdentity", "providerMediaId"],
        message: "The job source identity must match its legacy YouTube ID.",
      });
    }
  });

export const WorkerFailureRequestSchema = z.object({
  attempt: z.number().int().positive(),
  code: z.string().trim().min(1).max(160),
  message: z.string().trim().min(1).max(2_000),
  retryable: z.boolean(),
});

export const WorkerLeaseSchema = z.object({
  jobId: IdSchema,
  workerId: IdSchema,
  attempt: z.number().int().positive(),
  claimedAt: UtcTimestampSchema,
  heartbeatAt: UtcTimestampSchema,
  expiresAt: UtcTimestampSchema,
});

export const WorkerHeartbeatResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("active"), lease: WorkerLeaseSchema }),
  z.object({
    status: z.literal("cancellation_requested"),
    requestedAt: UtcTimestampSchema,
  }),
]);

export const ClaimedTranscriptionJobSchema = z.object({
  job: JobSchema,
  lease: WorkerLeaseSchema,
});

export const ApiErrorSchema = z.object({
  error: z
    .object({
      code: z.string().min(1),
      message: z.string().min(1),
      retryable: z.boolean(),
      details: z.record(z.string(), z.unknown()).optional(),
      decision: PaidServiceDenialSchema.optional(),
      current: z.unknown().optional(),
    })
    .refine(
      (error) =>
        error.code === "paid_service_not_allowed"
          ? error.decision !== undefined
          : error.decision === undefined,
      {
        path: ["decision"],
        message: "Decision is required only for paid service denial.",
      },
    ),
});

export const HealthResponseSchema = z.object({
  service: z.enum(["local-agent", "cloud-api", "worker"]),
  status: z.literal("ok"),
  version: z.string().min(1),
  timestamp: UtcTimestampSchema,
});

export type Project = z.infer<typeof ProjectSchema>;
export type ProjectRole = z.infer<typeof ProjectRoleSchema>;
export type AssignableProjectRole = z.infer<typeof AssignableProjectRoleSchema>;
export type CreateProjectInvitationByEmailRequest = z.infer<
  typeof CreateProjectInvitationByEmailRequestSchema
>;
export type ChangeProjectMemberRoleRequest = z.infer<
  typeof ChangeProjectMemberRoleRequestSchema
>;
export type ProjectKind = z.infer<typeof ProjectKindSchema>;
export type ProjectVisibility = z.infer<typeof ProjectVisibilitySchema>;
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
export type AuthenticatedActor = z.infer<typeof AuthenticatedActorSchema>;
export type PlatformCapabilityGuard = z.infer<
  typeof PlatformCapabilityGuardSchema
>;
export type User = z.infer<typeof UserSchema>;
export type SessionProfile = z.infer<typeof SessionProfileSchema>;
export type UpdateSessionProfileRequest = z.infer<
  typeof UpdateSessionProfileRequestSchema
>;
export type ProjectMember = z.infer<typeof ProjectMemberSchema>;
export type OwnProjectMembership = z.infer<typeof OwnProjectMembershipSchema>;
export type OwnProjectAccess = z.infer<typeof OwnProjectAccessSchema>;
export type ResearchProjectAccess = z.infer<typeof ResearchProjectAccessSchema>;
export type VeraAdministrator = z.infer<typeof VeraAdministratorSchema>;
export type ProjectMemberConflictCurrent = z.infer<
  typeof ProjectMemberConflictCurrentSchema
>;
export type ProjectMemberSummary = z.infer<typeof ProjectMemberSummarySchema>;
export type ProjectMemberRosterEntry = z.infer<
  typeof ProjectMemberRosterEntrySchema
>;
export type ProjectInvitation = z.infer<typeof ProjectInvitationSchema>;
export type CreateProjectInvitationRequest = z.infer<
  typeof CreateProjectInvitationRequestSchema
>;
export type DecideProjectInvitationRequest = z.infer<
  typeof DecideProjectInvitationRequestSchema
>;
export type RevokeProjectInvitationRequest = z.infer<
  typeof RevokeProjectInvitationRequestSchema
>;
export type OpenProjectDiscovery = z.infer<typeof OpenProjectDiscoverySchema>;
export type JoinOpenProjectRequest = z.infer<
  typeof JoinOpenProjectRequestSchema
>;
export type UpdateProjectGovernanceRequest = z.infer<
  typeof UpdateProjectGovernanceRequestSchema
>;
export type ChangeProjectStateRequest = z.infer<
  typeof ChangeProjectStateRequestSchema
>;
export type ProjectStateCommand = z.infer<typeof ProjectStateCommandSchema>;
export type RenameProjectRequest = z.infer<typeof RenameProjectRequestSchema>;
export type UpdateProjectDescriptionRequest = z.infer<
  typeof UpdateProjectDescriptionRequestSchema
>;
export type ProjectGovernanceEvent = z.infer<
  typeof ProjectGovernanceEventSchema
>;
export type SourceProvider = z.infer<typeof SourceProviderSchema>;
export type SourceIdentityV1 = z.infer<typeof SourceIdentityV1Schema>;
export type SourceFingerprintEvidence = z.infer<
  typeof SourceFingerprintEvidenceSchema
>;
export type SourceRightsSnapshotV2 = z.infer<
  typeof SourceRightsSnapshotV2Schema
>;
export type SourceRightsSnapshot = z.infer<typeof SourceRightsSnapshotSchema>;
export type SourceOperation = z.infer<typeof SourceOperationSchema>;
export type SourceCapabilityState = z.infer<typeof SourceCapabilityStateSchema>;
export type SourceOperationCapability = z.infer<
  typeof SourceOperationCapabilitySchema
>;
export type SourceProviderCapability = z.infer<
  typeof SourceProviderCapabilitySchema
>;
export type SourceProviderCapabilitiesResponse = z.infer<
  typeof SourceProviderCapabilitiesResponseSchema
>;
export type YouTubeSearchFilters = z.infer<typeof YouTubeSearchFiltersSchema>;
export type YouTubeSearchBudget = z.infer<typeof YouTubeSearchBudgetSchema>;
export type SourceSearchRequest = z.infer<typeof SourceSearchRequestSchema>;
export type SourceSearchCandidate = z.infer<typeof SourceSearchCandidateSchema>;
export type SourceSearchProviderOutcome = z.infer<
  typeof SourceSearchProviderOutcomeSchema
>;
export type SourceSearchResponse = z.infer<typeof SourceSearchResponseSchema>;
export type Video = z.infer<typeof VideoSchema>;
export type ProjectVideo = z.infer<typeof ProjectVideoSchema>;
export type LanguageDecisionStatus = z.infer<
  typeof LanguageDecisionStatusSchema
>;
export type LanguageDecisionBasis = z.infer<typeof LanguageDecisionBasisSchema>;
export type ProviderLanguageEvidence = z.infer<
  typeof ProviderLanguageEvidenceSchema
>;
export type ProjectVideoLanguageDecision = z.infer<
  typeof ProjectVideoLanguageDecisionSchema
>;
export type LanguageDecisionSnapshot = z.infer<
  typeof LanguageDecisionSnapshotSchema
>;
export type LanguageCapabilityReason = z.infer<
  typeof LanguageCapabilityReasonSchema
>;
export type LanguageCapabilityResult = z.infer<
  typeof LanguageCapabilityResultSchema
>;
export type LanguageGateRemediationReason = z.infer<
  typeof LanguageGateRemediationReasonSchema
>;
export type LanguageGateState = z.infer<typeof LanguageGateStateSchema>;
export type LanguageGate = z.infer<typeof LanguageGateSchema>;
export type CreateProjectVideoLanguageDecisionRequest = z.infer<
  typeof CreateProjectVideoLanguageDecisionRequestSchema
>;
export type ProjectVideoLanguageDecisionResponse = z.infer<
  typeof ProjectVideoLanguageDecisionResponseSchema
>;
export type WorkerObserveLanguageEvidenceRequest = z.infer<
  typeof WorkerObserveLanguageEvidenceRequestSchema
>;
export type WorkerObserveLanguageEvidenceResponse = z.infer<
  typeof WorkerObserveLanguageEvidenceResponseSchema
>;
export type TranscriptTrack = z.infer<typeof TranscriptTrackSchema>;
export type TranscriptAlignmentProvenance = z.infer<
  typeof TranscriptAlignmentProvenanceSchema
>;
export type TranscriptSegment = z.infer<typeof TranscriptSegmentSchema>;
export type TranscriptToken = z.infer<typeof TranscriptTokenSchema>;
export type NormalizedTranscript = z.infer<typeof NormalizedTranscriptSchema>;
export type TranscriptSelection = z.infer<typeof TranscriptSelectionSchema>;
export type PlayerTimeRangeSelection = z.infer<
  typeof PlayerTimeRangeSelectionSchema
>;
export type ClipSelection = z.infer<typeof ClipSelectionSchema>;
export type NoSpeechAttestation = z.infer<typeof NoSpeechAttestationSchema>;
export type ClipLanguageSnapshot = z.infer<typeof ClipLanguageSnapshotSchema>;
export type ClipLanguageEvidenceV2 = z.infer<
  typeof ClipLanguageEvidenceV2Schema
>;
export type UnavailableClipLanguageEvidence = z.infer<
  typeof UnavailableClipLanguageEvidenceSchema
>;
export type ClipLanguageEvidence = z.infer<typeof ClipLanguageEvidenceSchema>;
export type ClipCandidate = z.infer<typeof ClipCandidateSchema>;
export type ClipCommentAuthorSnapshot = z.infer<
  typeof ClipCommentAuthorSnapshotSchema
>;
export type ClipComment = z.infer<typeof ClipCommentSchema>;
export type InitialClipComment = z.infer<typeof InitialClipCommentSchema>;
export type CreateClipCommentRequest = z.infer<
  typeof CreateClipCommentRequestSchema
>;
export type UpdateClipCommentRequest = z.infer<
  typeof UpdateClipCommentRequestSchema
>;
export type DeleteClipCommentRequest = z.infer<
  typeof DeleteClipCommentRequestSchema
>;
export type ModerateClipCommentRequest = z.infer<
  typeof ModerateClipCommentRequestSchema
>;
export type ClipCommentListQuery = z.infer<typeof ClipCommentListQuerySchema>;
export type ClipCommentPage = z.infer<typeof ClipCommentPageSchema>;
export type OfflineClipCommentCommandType = z.infer<
  typeof OfflineClipCommentCommandTypeSchema
>;
export type OfflineClipCommentMutationResult = z.infer<
  typeof OfflineClipCommentMutationResultSchema
>;
export type OfflineClipCommentReplayResult = z.infer<
  typeof OfflineClipCommentReplayResultSchema
>;
export type ClipFollow = z.infer<typeof ClipFollowSchema>;
export type UpdateClipFollowRequest = z.infer<
  typeof UpdateClipFollowRequestSchema
>;
export type ClipCommentNotice = z.infer<typeof ClipCommentNoticeSchema>;
export type ClipCommentNoticePage = z.infer<typeof ClipCommentNoticePageSchema>;
export type MarkClipCommentNoticeSeenRequest = z.infer<
  typeof MarkClipCommentNoticeSeenRequestSchema
>;
export type CreateAuthoringBuildSnapshotRequest = z.infer<
  typeof CreateAuthoringBuildSnapshotRequestSchema
>;
export type AuthoringBuildSnapshot = z.infer<
  typeof AuthoringBuildSnapshotSchema
>;
export type CreateClipCandidateRequest = z.infer<
  typeof CreateClipCandidateRequestSchema
>;
export type CreateTranscriptClipItemRequest = z.infer<
  typeof CreateTranscriptClipItemRequestSchema
>;
export type CreateClipCandidateResponse = z.infer<
  typeof CreateClipCandidateResponseSchema
>;
export type UpdateClipCandidateRequest = z.infer<
  typeof UpdateClipCandidateRequestSchema
>;
export type ReviseClipRangeRequest = z.infer<
  typeof ReviseClipRangeRequestSchema
>;
export type ClipRangeRevision = z.infer<typeof ClipRangeRevisionSchema>;
export type ClipRangeRevisionList = z.infer<typeof ClipRangeRevisionListSchema>;

export type ExportSettings = z.infer<typeof ExportSettingsSchema>;
export type ExportSourceLanguageClass = z.infer<
  typeof ExportSourceLanguageClassSchema
>;
export type ExportSettingsOverride = z.infer<
  typeof ExportSettingsOverrideSchema
>;
export type ExportPresetReference = z.infer<typeof ExportPresetReferenceSchema>;
export type ExportSettingsSelection = z.infer<
  typeof ExportSettingsSelectionSchema
>;
export type ExportCapabilityIssue = z.infer<typeof ExportCapabilityIssueSchema>;
export type ExportWorkerCapabilityReference = z.infer<
  typeof ExportWorkerCapabilityReferenceSchema
>;
export type ExportRendererCapabilityId = z.infer<
  typeof ExportRendererCapabilityIdSchema
>;
export type ExportWorkerAvailability = z.infer<
  typeof ExportWorkerAvailabilitySchema
>;
export type InstalledExportWorkerCapabilitySummary = z.infer<
  typeof InstalledExportWorkerCapabilitySummarySchema
>;
export type ExportWorkerCompatibilityRequest = z.infer<
  typeof ExportWorkerCompatibilityRequestSchema
>;
export type ResolvedExportSettingsSnapshot = z.infer<
  typeof ResolvedExportSettingsSnapshotSchema
>;
export type ExportSettingsPreviewRequest = z.infer<
  typeof ExportSettingsPreviewRequestSchema
>;
export type ExportSettingsPreview = z.infer<typeof ExportSettingsPreviewSchema>;
export type ExportRequestOrigin = z.infer<typeof ExportRequestOriginSchema>;
export type ExportPresetSnapshot = z.infer<typeof ExportPresetSnapshotSchema>;
export type ExportPresetScope = z.infer<typeof ExportPresetScopeSchema>;
export type ExportPresetVersion = z.infer<typeof ExportPresetVersionSchema>;
export type ExportPresetCatalogEntry = z.infer<
  typeof ExportPresetCatalogEntrySchema
>;
export type ExportPresetDefault = z.infer<typeof ExportPresetDefaultSchema>;
export type CreateExportPresetRequest = z.infer<
  typeof CreateExportPresetRequestSchema
>;
export type ReviseExportPresetRequest = z.infer<
  typeof ReviseExportPresetRequestSchema
>;
export type SetExportPresetDefaultRequest = z.infer<
  typeof SetExportPresetDefaultRequestSchema
>;
export type PersonalExportPresetCatalog = z.infer<
  typeof PersonalExportPresetCatalogSchema
>;
export type ProjectExportPresetCatalog = z.infer<
  typeof ProjectExportPresetCatalogSchema
>;
export type ExportSubtitleTrackSnapshots = z.infer<
  typeof ExportSubtitleTrackSnapshotsSchema
>;
export type SubtitleSidecarProvenance = z.infer<
  typeof SubtitleSidecarProvenanceSchema
>;
export type EmptySubtitleSidecarProvenance = z.infer<
  typeof EmptySubtitleSidecarProvenanceSchema
>;
export type CreateClipExportRequest = z.infer<
  typeof CreateClipExportRequestSchema
>;
export type ReexportArtifactVersionRequest = z.infer<
  typeof ReexportArtifactVersionRequestSchema
>;
export type CreateLoggedExportBatchRequest = z.infer<
  typeof CreateLoggedExportBatchRequestSchema
>;
export type CreateExportOnlyRequest = z.infer<
  typeof CreateExportOnlyRequestSchema
>;
export type ExportMediaProvenance = z.infer<typeof ExportMediaProvenanceSchema>;
export type ExportObservedMediaProperties = z.infer<
  typeof ExportObservedMediaPropertiesSchema
>;
export type RenderedExportMediaProvenance = z.infer<
  typeof RenderedExportMediaProvenanceSchema
>;
export type ExportThumbnailProvenance = z.infer<
  typeof ExportThumbnailProvenanceSchema
>;
export type ResolvedExportBounds = z.infer<typeof ResolvedExportBoundsSchema>;
export type FinalArtifactRole = z.infer<typeof FinalArtifactRoleSchema>;
export type FinalArtifactProvenance = z.infer<
  typeof FinalArtifactProvenanceSchema
>;
export type ExportClipManifestArtifact = z.infer<
  typeof ExportClipManifestArtifactSchema
>;
export type ExportClipManifest = z.infer<typeof ExportClipManifestSchema>;
export type ExportResolvedSubtitlePolicy = z.infer<
  typeof ExportResolvedSubtitlePolicySchema
>;
export type ExportClipMetadata = z.infer<typeof ExportClipMetadataSchema>;
export type ExportRequest = z.infer<typeof ExportRequestSchema>;
export type RetryLoggedExportRequest = z.infer<
  typeof RetryLoggedExportRequestSchema
>;
export type RetryLoggedExportResponse = z.infer<
  typeof RetryLoggedExportResponseSchema
>;
export type ClaimLoggedExportDeliveryRequest = z.infer<
  typeof ClaimLoggedExportDeliveryRequestSchema
>;
export type LoggedExportDelivery = z.infer<typeof LoggedExportDeliverySchema>;
export type ClaimLoggedExportDeliveryResponse = z.infer<
  typeof ClaimLoggedExportDeliveryResponseSchema
>;
export type AcceptLoggedExportDeliveryRequest = z.infer<
  typeof AcceptLoggedExportDeliveryRequestSchema
>;
export type StartLoggedExportExecutionRequest = z.infer<
  typeof StartLoggedExportExecutionRequestSchema
>;
export type LoggedExportExecution = z.infer<typeof LoggedExportExecutionSchema>;
export type StartLoggedExportExecutionResponse = z.infer<
  typeof StartLoggedExportExecutionResponseSchema
>;
export type LoggedExportProgressStage = z.infer<
  typeof LoggedExportProgressStageSchema
>;
export type LoggedExportProgressSnapshot = z.infer<
  typeof LoggedExportProgressSnapshotSchema
>;
export type HeartbeatLoggedExportExecutionRequest = z.infer<
  typeof HeartbeatLoggedExportExecutionRequestSchema
>;
export type HeartbeatLoggedExportExecutionResponse = z.infer<
  typeof HeartbeatLoggedExportExecutionResponseSchema
>;
export type GetLoggedExportProgressResponse = z.infer<
  typeof GetLoggedExportProgressResponseSchema
>;
export type LoggedExportBatchSummary = z.infer<
  typeof LoggedExportBatchSummarySchema
>;
export type LoggedExportBatchItem = z.infer<typeof LoggedExportBatchItemSchema>;
export type LoggedExportBatch = z.infer<typeof LoggedExportBatchSchema>;
export type LoggedExportBatchListResponse = z.infer<
  typeof LoggedExportBatchListResponseSchema
>;
export type CancelLoggedExportRequest = z.infer<
  typeof CancelLoggedExportRequestSchema
>;
export type CancelLoggedExportResponse = z.infer<
  typeof CancelLoggedExportResponseSchema
>;
export type LoggedExportSuccessResult = z.infer<
  typeof LoggedExportSuccessResultSchema
>;
export type ReconcileLoggedExportSuccessRequest = z.infer<
  typeof ReconcileLoggedExportSuccessRequestSchema
>;
export type LoggedExportSuccess = z.infer<typeof LoggedExportSuccessSchema>;
export type ArtifactVersionSummary = z.infer<
  typeof ArtifactVersionSummarySchema
>;
export type ArtifactVersionHistoryQuery = z.infer<
  typeof ArtifactVersionHistoryQuerySchema
>;
export type ArtifactVersionHistoryResponse = z.infer<
  typeof ArtifactVersionHistoryResponseSchema
>;
export type ArtifactStoragePlatform = z.infer<
  typeof ArtifactStoragePlatformSchema
>;
export type ArtifactAvailabilityState = z.infer<
  typeof ArtifactAvailabilityStateSchema
>;
export type ArtifactVerificationFailureClass = z.infer<
  typeof ArtifactVerificationFailureClassSchema
>;
export type ArtifactRootSummary = z.infer<typeof ArtifactRootSummarySchema>;
export type ConfigureLocalArtifactRootRequest = z.infer<
  typeof ConfigureLocalArtifactRootRequestSchema
>;
export type VerifyLocalArtifactVersionRequest = z.infer<
  typeof VerifyLocalArtifactVersionRequestSchema
>;
export type ArtifactLocatorSummary = z.infer<
  typeof ArtifactLocatorSummarySchema
>;
export type ArtifactCompatibilitySelection = z.infer<
  typeof ArtifactCompatibilitySelectionSchema
>;
export type ArtifactCompatibilityRequirements = z.infer<
  typeof ArtifactCompatibilityRequirementsSchema
>;
export type ResolveArtifactCompatibilityRequest = z.infer<
  typeof ResolveArtifactCompatibilityRequestSchema
>;
export type ArtifactCompatibilityResolution = z.infer<
  typeof ArtifactCompatibilityResolutionSchema
>;
export type ArtifactResolutionFreshness = z.infer<
  typeof ArtifactResolutionFreshnessSchema
>;
export type ArtifactResolutionResult = z.infer<
  typeof ArtifactResolutionResultSchema
>;
export type ResolveLocalArtifactRequest = z.infer<
  typeof ResolveLocalArtifactRequestSchema
>;
export type ArtifactLocatorActionRequest = z.infer<
  typeof ArtifactLocatorActionRequestSchema
>;
export type RelinkArtifactLocatorRequest = z.infer<
  typeof RelinkArtifactLocatorRequestSchema
>;
export type ArtifactLocatorActionResult = z.infer<
  typeof ArtifactLocatorActionResultSchema
>;
export type AuthoringArtifactDescriptorRequest = z.infer<
  typeof AuthoringArtifactDescriptorRequestSchema
>;
export type AuthoringSourceReference = z.infer<
  typeof AuthoringSourceReferenceSchema
>;
export type LocalAuthoringArtifactDescriptor = z.infer<
  typeof LocalAuthoringArtifactDescriptorSchema
>;
export type ClipLibraryQuery = z.infer<typeof ClipLibraryQuerySchema>;
export type ClipLibraryExportLeaf = z.infer<typeof ClipLibraryExportLeafSchema>;
export type ClipLibraryEntry = z.infer<typeof ClipLibraryEntrySchema>;
export type ClipLibraryPage = z.infer<typeof ClipLibraryPageSchema>;
export type LocalClipLibraryAvailability = z.infer<
  typeof LocalClipLibraryAvailabilitySchema
>;
export type LocalClipLibraryPage = z.infer<typeof LocalClipLibraryPageSchema>;
export type LocalClipLibrarySelection = z.infer<
  typeof LocalClipLibrarySelectionSchema
>;
export type UpdateLocalClipLibrarySelection = z.infer<
  typeof UpdateLocalClipLibrarySelectionSchema
>;
export type PrepareClipLibraryExportRequest = z.infer<
  typeof PrepareClipLibraryExportRequestSchema
>;
export type ExportStoragePreflightItem = z.infer<
  typeof ExportStoragePreflightItemSchema
>;
export type ExportStoragePreflight = z.infer<
  typeof ExportStoragePreflightSchema
>;
export type SubmitClipLibraryExportRequest = z.infer<
  typeof SubmitClipLibraryExportRequestSchema
>;
export type ClipLibraryExportSubmission = z.infer<
  typeof ClipLibraryExportSubmissionSchema
>;
export type LoggedExportFailureResult = z.infer<
  typeof LoggedExportFailureResultSchema
>;
export type ReconcileLoggedExportFailureRequest = z.infer<
  typeof ReconcileLoggedExportFailureRequestSchema
>;
export type LoggedExportFailure = z.infer<typeof LoggedExportFailureSchema>;
export type LoggedExportCanceledResult = z.infer<
  typeof LoggedExportCanceledResultSchema
>;
export type ReconcileLoggedExportCanceledRequest = z.infer<
  typeof ReconcileLoggedExportCanceledRequestSchema
>;
export type LoggedExportCanceled = z.infer<typeof LoggedExportCanceledSchema>;
export type ProcessAcceptedLoggedExportRequest = z.infer<
  typeof ProcessAcceptedLoggedExportRequestSchema
>;
export type ProcessAcceptedLoggedExportResponse = z.infer<
  typeof ProcessAcceptedLoggedExportResponseSchema
>;
export type LocalOperationClass = z.infer<typeof LocalOperationClassSchema>;
export type LocalOperationFailureClass = z.infer<
  typeof LocalOperationFailureClassSchema
>;
export type LocalOperationCorrelation = z.infer<
  typeof LocalOperationCorrelationSchema
>;
export type LocalOperationFailure = z.infer<typeof LocalOperationFailureSchema>;
export type LocalRuntimeDurableWork = z.infer<
  typeof LocalRuntimeDurableWorkSchema
>;
export type LocalRuntimeQuiescence = z.infer<
  typeof LocalRuntimeQuiescenceSchema
>;
export type LocalRuntimeDrainResult = z.infer<
  typeof LocalRuntimeDrainResultSchema
>;
export type TranscriptArtifact = z.infer<typeof TranscriptArtifactSchema>;
export type TranscriptManifest = z.infer<typeof TranscriptManifestSchema>;
export type DerivedTranslationIdentity = z.infer<
  typeof DerivedTranslationIdentitySchema
>;
export type DerivedTranslationManifest = z.infer<
  typeof DerivedTranslationManifestSchema
>;
export type PublishDerivedTranslationRequest = z.infer<
  typeof PublishDerivedTranslationRequestSchema
>;
export type RequestDerivedTranslation = z.infer<
  typeof RequestDerivedTranslationSchema
>;
export type DerivedTranslationJob = z.infer<typeof DerivedTranslationJobSchema>;
export type DerivedTranslation = z.infer<typeof DerivedTranslationSchema>;
export type LookupDerivedTranslation = z.infer<
  typeof LookupDerivedTranslationSchema
>;
export type PreferredTranscriptResolution = z.infer<
  typeof PreferredTranscriptResolutionSchema
>;
export type TranscriptWorkspaceResponse = z.infer<
  typeof TranscriptWorkspaceResponseSchema
>;
export type FinalizedObject = z.infer<typeof FinalizedObjectSchema>;
export type TranscriptUploadGrant = z.infer<typeof TranscriptUploadGrantSchema>;
export type TranscriptDownloadTarget = z.infer<
  typeof TranscriptDownloadTargetSchema
>;
export type CompleteWordTimingRequest = z.infer<
  typeof CompleteWordTimingRequestSchema
>;
export type FailWordTimingRequest = z.infer<typeof FailWordTimingRequestSchema>;
export type ClaimedWordTimingJob = z.infer<typeof ClaimedWordTimingJobSchema>;
export type WordTimingOutcome = z.infer<typeof WordTimingOutcomeSchema>;
export type KeepOriginalTranscriptRequest = z.infer<
  typeof KeepOriginalTranscriptRequestSchema
>;
export type VideoTranslationStatus = z.infer<
  typeof VideoTranslationStatusSchema
>;
export type AddEnglishSubtitlesRequest = z.infer<
  typeof AddEnglishSubtitlesRequestSchema
>;
export type FinalizeTranscriptRequest = z.infer<
  typeof FinalizeTranscriptRequestSchema
>;
export type ActiveTranscriptBundle = z.infer<
  typeof ActiveTranscriptBundleSchema
>;
export type ManualTimedTranscriptFormat = z.infer<
  typeof ManualTimedTranscriptFormatSchema
>;
export type ManualTimedTranscriptFileDescriptor = z.infer<
  typeof ManualTimedTranscriptFileDescriptorSchema
>;
export type CreateManualTimedTranscriptImportRequest = z.infer<
  typeof CreateManualTimedTranscriptImportRequestSchema
>;
export type ManualTimedTranscriptUploadTarget = z.infer<
  typeof ManualTimedTranscriptUploadTargetSchema
>;
export type ManualTimedTranscriptImportUploadGrant = z.infer<
  typeof ManualTimedTranscriptImportUploadGrantSchema
>;
export type ManualTimedTranscriptUploadReceipt = z.infer<
  typeof ManualTimedTranscriptUploadReceiptSchema
>;
export type FinalizeManualTimedTranscriptImportRequest = z.infer<
  typeof FinalizeManualTimedTranscriptImportRequestSchema
>;
export type ManualTimedTranscriptCandidate = z.infer<
  typeof ManualTimedTranscriptCandidateSchema
>;
export type ManualTimedTranscriptImportStatus = z.infer<
  typeof ManualTimedTranscriptImportStatusSchema
>;
export type ManualTimedTranscriptCandidateReviewQuery = z.infer<
  typeof ManualTimedTranscriptCandidateReviewQuerySchema
>;
export type ManualTimedTranscriptCandidateReviewPage = z.infer<
  typeof ManualTimedTranscriptCandidateReviewPageSchema
>;
export type ActivateManualTimedTranscriptCandidateRequest = z.infer<
  typeof ActivateManualTimedTranscriptCandidateRequestSchema
>;
export type ManualTimedTranscriptActivationStatus = z.infer<
  typeof ManualTimedTranscriptActivationStatusSchema
>;
export type TranscriptionBatch = z.infer<typeof TranscriptionBatchSchema>;
export type UpdateHostedTranscriptionApprovalRequest = z.infer<
  typeof UpdateHostedTranscriptionApprovalRequestSchema
>;
export type HostedTranscriptionApprovalResponse = z.infer<
  typeof HostedTranscriptionApprovalResponseSchema
>;
export type ProjectVideoWorklistQuery = z.infer<
  typeof ProjectVideoWorklistQuerySchema
>;
export type ProjectVideoWorklistProcessingState = z.infer<
  typeof ProjectVideoWorklistProcessingStateSchema
>;
export type ProjectVideoWorklistProcessing = z.infer<
  typeof ProjectVideoWorklistProcessingSchema
>;
export type ProjectVideoFlaggerSummary = z.infer<
  typeof ProjectVideoFlaggerSummarySchema
>;
export type ProjectVideoOwnFlag = z.infer<typeof ProjectVideoOwnFlagSchema>;
export type ProjectVideoWorklistItem = z.infer<
  typeof ProjectVideoWorklistItemSchema
>;
export type ProjectVideoWorklistPage = z.infer<
  typeof ProjectVideoWorklistPageSchema
>;
export type ProjectLocalProcessingState = z.infer<
  typeof ProjectLocalProcessingStateSchema
>;
export type ProjectLocalProcessingPolicy = z.infer<
  typeof ProjectLocalProcessingPolicySchema
>;
export type ProjectLocalProcessingWorkload = z.infer<
  typeof ProjectLocalProcessingWorkloadSchema
>;
export type ProjectLocalProcessingStatus = z.infer<
  typeof ProjectLocalProcessingStatusSchema
>;
export type ProjectKeywordAlias = z.infer<typeof ProjectKeywordAliasSchema>;
export type ProjectKeyword = z.infer<typeof ProjectKeywordSchema>;
export type ProjectKeywordSuggestion = z.infer<
  typeof ProjectKeywordSuggestionSchema
>;
export type ProjectKeywordCatalog = z.infer<typeof ProjectKeywordCatalogSchema>;
export type CreateProjectKeywordRequest = z.infer<
  typeof CreateProjectKeywordRequestSchema
>;
export type CreateProjectKeywordResponse = z.infer<
  typeof CreateProjectKeywordResponseSchema
>;
export type RescanProjectKeywordsRequest = z.infer<
  typeof RescanProjectKeywordsRequestSchema
>;
export type RescanProjectKeywordsResponse = z.infer<
  typeof RescanProjectKeywordsResponseSchema
>;
export type SuggestProjectKeywordRequest = z.infer<
  typeof SuggestProjectKeywordRequestSchema
>;
export type SuggestProjectKeywordResponse = z.infer<
  typeof SuggestProjectKeywordResponseSchema
>;
export type ReviewProjectKeywordSuggestionRequest = z.infer<
  typeof ReviewProjectKeywordSuggestionRequestSchema
>;
export type ReviewProjectKeywordSuggestionResponse = z.infer<
  typeof ReviewProjectKeywordSuggestionResponseSchema
>;
export type WithdrawProjectKeywordSuggestionRequest = z.infer<
  typeof WithdrawProjectKeywordSuggestionRequestSchema
>;
export type WithdrawProjectKeywordSuggestionResponse = z.infer<
  typeof WithdrawProjectKeywordSuggestionResponseSchema
>;
export type UpdateProjectKeywordDetailsRequest = z.infer<
  typeof UpdateProjectKeywordDetailsRequestSchema
>;
export type UpdateProjectKeywordRequest = z.infer<
  typeof UpdateProjectKeywordRequestSchema
>;
export type UpdateProjectKeywordResponse = z.infer<
  typeof UpdateProjectKeywordResponseSchema
>;
export type UpdateProjectKeywordAliasRequest = z.infer<
  typeof UpdateProjectKeywordAliasRequestSchema
>;
export type UpdateProjectKeywordAliasResponse = z.infer<
  typeof UpdateProjectKeywordAliasResponseSchema
>;
export type ProjectBookmark = z.infer<typeof ProjectBookmarkSchema>;
export type ProjectBookmarkQuery = z.infer<typeof ProjectBookmarkQuerySchema>;
export type ProjectBookmarkPage = z.infer<typeof ProjectBookmarkPageSchema>;
export type CreateProjectBookmarkRequest = z.infer<
  typeof CreateProjectBookmarkRequestSchema
>;
export type UpdateProjectBookmarkRequest = z.infer<
  typeof UpdateProjectBookmarkRequestSchema
>;
export type ChangeProjectBookmarkStateRequest = z.infer<
  typeof ChangeProjectBookmarkStateRequestSchema
>;
export type ProjectBookmarkMutationResponse = z.infer<
  typeof ProjectBookmarkMutationResponseSchema
>;
export type OfflineProjectBookmarkCommandType = z.infer<
  typeof OfflineProjectBookmarkCommandTypeSchema
>;
export type OfflineProjectBookmarkCommand = z.infer<
  typeof OfflineProjectBookmarkCommandSchema
>;
export type LocalProjectBookmarkPage = z.infer<
  typeof LocalProjectBookmarkPageSchema
>;
export type OfflineProjectBookmarkMutationResult = z.infer<
  typeof OfflineProjectBookmarkMutationResultSchema
>;
export type OfflineProjectBookmarkReplayResult = z.infer<
  typeof OfflineProjectBookmarkReplayResultSchema
>;
export type ProjectKeywordScanAliasInput = z.infer<
  typeof ProjectKeywordScanAliasInputSchema
>;
export type ProjectKeywordMatchEvidence = z.infer<
  typeof ProjectKeywordMatchEvidenceSchema
>;
export type ProjectKeywordOccurrence = z.infer<
  typeof ProjectKeywordOccurrenceSchema
>;
export type ProjectKeywordMatchArtifact = z.infer<
  typeof ProjectKeywordMatchArtifactSchema
>;
export type ProjectKeywordMatchArtifactDescriptor = z.infer<
  typeof ProjectKeywordMatchArtifactDescriptorSchema
>;
export type ProjectKeywordScanStatus = z.infer<
  typeof ProjectKeywordScanStatusSchema
>;
export type ProjectKeywordScanCompletedResult = z.infer<
  typeof ProjectKeywordScanCompletedResultSchema
>;
export type ProjectKeywordScanSummary = z.infer<
  typeof ProjectKeywordScanSummarySchema
>;
export type ProjectKeywordScanJob = z.infer<typeof ProjectKeywordScanJobSchema>;
export type ClaimProjectKeywordScanRequest = z.infer<
  typeof ClaimProjectKeywordScanRequestSchema
>;
export type ProjectKeywordScanClaim = z.infer<
  typeof ProjectKeywordScanClaimSchema
>;
export type HeartbeatProjectKeywordScanRequest = z.infer<
  typeof HeartbeatProjectKeywordScanRequestSchema
>;
export type GetProjectKeywordScanInputRequest = z.infer<
  typeof GetProjectKeywordScanInputRequestSchema
>;
export type ProjectKeywordScanInputSnapshot = z.infer<
  typeof ProjectKeywordScanInputSnapshotSchema
>;
export type FinalizeProjectKeywordScanRequest = z.infer<
  typeof FinalizeProjectKeywordScanRequestSchema
>;
export type FailProjectKeywordScanRequest = z.infer<
  typeof FailProjectKeywordScanRequestSchema
>;
export type CreateProjectKeywordScanArtifactUploadRequest = z.infer<
  typeof CreateProjectKeywordScanArtifactUploadRequestSchema
>;
export type ProjectKeywordScanArtifactUploadGrant = z.infer<
  typeof ProjectKeywordScanArtifactUploadGrantSchema
>;
export type ProjectKeywordScanArtifactDownloadTarget = z.infer<
  typeof ProjectKeywordScanArtifactDownloadTargetSchema
>;
export type ProjectRightsBasis = z.infer<typeof ProjectRightsBasisSchema>;
export type UpdateProjectRightsBasisRequest = z.infer<
  typeof UpdateProjectRightsBasisRequestSchema
>;
export type UpdateProjectLocalProcessingRequest = z.infer<
  typeof UpdateProjectLocalProcessingRequestSchema
>;
export type UpdateProjectLocalProcessingResponse = z.infer<
  typeof UpdateProjectLocalProcessingResponseSchema
>;
export type UpdateOwnProjectVideoFlagRequest = z.infer<
  typeof UpdateOwnProjectVideoFlagRequestSchema
>;
export type ProjectVideoOwnFlagResponse = z.infer<
  typeof ProjectVideoOwnFlagResponseSchema
>;
export type ProjectVideoPriority = z.infer<typeof ProjectVideoPrioritySchema>;
export type ProjectVideoReviewCompletionPolicy = z.infer<
  typeof ProjectVideoReviewCompletionPolicySchema
>;
export type ProjectVideoClaim = z.infer<typeof ProjectVideoClaimSchema>;
export type UpdateProjectVideoClaimRequest = z.infer<
  typeof UpdateProjectVideoClaimRequestSchema
>;
export type ProjectVideoClaimResponse = z.infer<
  typeof ProjectVideoClaimResponseSchema
>;
export type ProjectVideoReviewActor = z.infer<
  typeof ProjectVideoReviewActorSchema
>;
export type ProjectVideoReviewCycle = z.infer<
  typeof ProjectVideoReviewCycleSchema
>;
export type UpdateProjectVideoGovernanceRequest = z.infer<
  typeof UpdateProjectVideoGovernanceRequestSchema
>;
export type ProjectVideoGovernanceResponse = z.infer<
  typeof ProjectVideoGovernanceResponseSchema
>;
export type UpdateProjectVideoReviewRequest = z.infer<
  typeof UpdateProjectVideoReviewRequestSchema
>;
export type ProjectVideoReviewResponse = z.infer<
  typeof ProjectVideoReviewResponseSchema
>;
export type ProjectVideoTriage = z.infer<typeof ProjectVideoTriageSchema>;
export type UpdateProjectVideoTriageRequest = z.infer<
  typeof UpdateProjectVideoTriageRequestSchema
>;
export type ProjectVideoTriageResponse = z.infer<
  typeof ProjectVideoTriageResponseSchema
>;
export type BulkUpdateProjectVideoPriorityRequest = z.infer<
  typeof BulkUpdateProjectVideoPriorityRequestSchema
>;
export type BulkUpdateProjectVideoPriorityResponse = z.infer<
  typeof BulkUpdateProjectVideoPriorityResponseSchema
>;
export type ProjectVideoActivityReceipt = z.infer<
  typeof ProjectVideoActivityReceiptSchema
>;
export type ProjectVideoActivityQuery = z.infer<
  typeof ProjectVideoActivityQuerySchema
>;
export type ProjectVideoActivityPage = z.infer<
  typeof ProjectVideoActivityPageSchema
>;
export type MarkProjectVideoActivitySeenRequest = z.infer<
  typeof MarkProjectVideoActivitySeenRequestSchema
>;
export type MarkProjectVideoActivitySeenResponse = z.infer<
  typeof MarkProjectVideoActivitySeenResponseSchema
>;
export type BatchOptions = z.infer<typeof BatchOptionsSchema>;
export type CloudTranslationConsent = z.infer<
  typeof CloudTranslationConsentSchema
>;
export type ProviderId = z.infer<typeof ProviderIdSchema>;
export type LanguageServiceKind = z.infer<typeof LanguageServiceKindSchema>;
export type CloudProviderState = z.infer<typeof CloudProviderStateSchema>;
export type ProviderInputMode = z.infer<typeof ProviderInputModeSchema>;
export type ProviderLanguageCapability = z.infer<
  typeof ProviderLanguageCapabilitySchema
>;
export type ProviderDisclosure = z.infer<typeof ProviderDisclosureSchema>;
export type ProviderPricingSchedule = z.infer<
  typeof ProviderPricingScheduleSchema
>;
export type ProtectedCredentialReference = z.infer<
  typeof ProtectedCredentialReferenceSchema
>;
export type CloudProviderDescriptor = z.infer<
  typeof CloudProviderDescriptorSchema
>;
export type PaidService = z.infer<typeof PaidServiceSchema>;
export type PaidServicePolicy = z.infer<typeof PaidServicePolicySchema>;
export type PaidServiceDenial = z.infer<typeof PaidServiceDenialSchema>;
export type PaidServiceDecision = z.infer<typeof PaidServiceDecisionSchema>;
export type PaidServiceEntry = z.infer<typeof PaidServiceEntrySchema>;
export type ProjectPaidServices = z.infer<typeof ProjectPaidServicesSchema>;
export type UpdatePaidServicePolicy = z.infer<
  typeof UpdatePaidServicePolicySchema
>;
export type UpdatePaidServiceLimit = z.infer<
  typeof UpdatePaidServiceLimitSchema
>;
export type MonthlyPaidServiceLimit = z.infer<
  typeof MonthlyPaidServiceLimitSchema
>;
export type PaidServiceSpending = z.infer<typeof PaidServiceSpendingSchema>;
export type PaidServiceEstimate = z.infer<typeof PaidServiceEstimateSchema>;
export type PaidServiceBudgetDenialDetails = z.infer<
  typeof PaidServiceBudgetDenialDetailsSchema
>;
export type PaidServiceRequest = z.infer<typeof PaidServiceRequestSchema>;
export type PaidServiceRequestState = z.infer<
  typeof PaidServiceRequestStateSchema
>;
export type PaidServiceRequestEstimate = z.infer<
  typeof PaidServiceRequestEstimateSchema
>;
export type PaidServiceRequestList = z.infer<
  typeof PaidServiceRequestListSchema
>;
export type EstimatePaidServiceRequest = z.infer<
  typeof EstimatePaidServiceRequestSchema
>;
export type CreatePaidServiceRequest = z.infer<
  typeof CreatePaidServiceRequestSchema
>;
export type DecidePaidServiceRequest = z.infer<
  typeof DecidePaidServiceRequestSchema
>;
export type StartPaidServiceRequest = z.infer<
  typeof StartPaidServiceRequestSchema
>;
export type AccountPaidServiceProject = z.infer<
  typeof AccountPaidServiceProjectSchema
>;
export type AccountPaidServices = z.infer<typeof AccountPaidServicesSchema>;
export type CloudProviderServerConfiguration = z.infer<
  typeof CloudProviderServerConfigurationSchema
>;
export type CloudProviderConfigurationAudit = z.infer<
  typeof CloudProviderConfigurationAuditSchema
>;
export type TranslationExecutionPolicy = z.infer<
  typeof TranslationExecutionPolicySchema
>;
export type TranscriptionExecutionPolicy = z.infer<
  typeof TranscriptionExecutionPolicySchema
>;
export type CloudProviderAccessRequest = z.infer<
  typeof CloudProviderAccessRequestSchema
>;
export type CloudProviderPreference = z.infer<
  typeof CloudProviderPreferenceSchema
>;
export type UpdateCloudProviderPreferenceRequest = z.infer<
  typeof UpdateCloudProviderPreferenceRequestSchema
>;
export type ClearCloudProviderPreferenceRequest = z.infer<
  typeof ClearCloudProviderPreferenceRequestSchema
>;
export type CloudProviderAccessDecision = z.infer<
  typeof CloudProviderAccessDecisionSchema
>;
export type CreateCloudProviderAccessRequest = z.infer<
  typeof CreateCloudProviderAccessRequestSchema
>;
export type WithdrawCloudProviderAccessRequest = z.infer<
  typeof WithdrawCloudProviderAccessRequestSchema
>;
export type IssueCloudProviderLaunchGrantRequest = z.infer<
  typeof IssueCloudProviderLaunchGrantRequestSchema
>;
export type RevokeCloudProviderLaunchGrantRequest = z.infer<
  typeof RevokeCloudProviderLaunchGrantRequestSchema
>;
export type UpdateCloudProviderStateRequest = z.infer<
  typeof UpdateCloudProviderStateRequestSchema
>;
export type UpdateCloudProviderConfigurationRequest = z.infer<
  typeof UpdateCloudProviderConfigurationRequestSchema
>;
export type CloudProviderLaunchGrant = z.infer<
  typeof CloudProviderLaunchGrantSchema
>;
export type ProjectProviderConsent = z.infer<
  typeof ProjectProviderConsentSchema
>;
export type ProjectProviderConsentEvidence = z.infer<
  typeof ProjectProviderConsentEvidenceSchema
>;
export type ProjectProviderLaunchAuthority = z.infer<
  typeof ProjectProviderLaunchAuthoritySchema
>;
export type CloudProviderSelectionPreference = z.infer<
  typeof CloudProviderSelectionPreferenceSchema
>;
export type UpdateCloudProviderSelectionPreferenceRequest = z.infer<
  typeof UpdateCloudProviderSelectionPreferenceRequestSchema
>;
export type CloudProviderUsage = z.infer<typeof CloudProviderUsageSchema>;
export type CloudProviderOperation = z.infer<
  typeof CloudProviderOperationSchema
>;
export type CloudProviderOperationAttempt = z.infer<
  typeof CloudProviderOperationAttemptSchema
>;
export type CloudProviderCleanupEvidence = z.infer<
  typeof CloudProviderCleanupEvidenceSchema
>;
export type LocalModelSource = z.infer<typeof LocalModelSourceSchema>;
export type LocalModelFeedSnapshot = z.infer<
  typeof LocalModelFeedSnapshotSchema
>;
export type LocalModelCandidate = z.infer<typeof LocalModelCandidateSchema>;
export type LocalModelEvaluation = z.infer<typeof LocalModelEvaluationSchema>;
export type LocalModelOperation = z.infer<typeof LocalModelOperationSchema>;
export type LocalModelRuntimeOperation = z.infer<
  typeof LocalModelRuntimeOperationSchema
>;
export type UpdateLocalModelRuntimeOperationRequest = z.infer<
  typeof UpdateLocalModelRuntimeOperationRequestSchema
>;
export type RefreshLocalModelSourceRequest = z.infer<
  typeof RefreshLocalModelSourceRequestSchema
>;
export type UpdateLocalModelSourceRequest = z.infer<
  typeof UpdateLocalModelSourceRequestSchema
>;
export type EvaluateLocalModelCandidateRequest = z.infer<
  typeof EvaluateLocalModelCandidateRequestSchema
>;
export type UpdateLocalModelVersionAvailabilityRequest = z.infer<
  typeof UpdateLocalModelVersionAvailabilityRequestSchema
>;
export type LocalModelAvailability = z.infer<
  typeof LocalModelAvailabilitySchema
>;
export type LocalModelAvailabilityAudit = z.infer<
  typeof LocalModelAvailabilityAuditSchema
>;
export type LocalModelVersion = z.infer<typeof LocalModelVersionSchema>;
export type SignedLocalModelCatalogRelease = z.infer<
  typeof SignedLocalModelCatalogReleaseSchema
>;
export type LocalModelArtifactDownload = z.infer<
  typeof LocalModelArtifactDownloadSchema
>;
export type BatchSourcePolicy = z.infer<typeof BatchSourcePolicySchema>;
export type CaptionTrackCandidate = z.infer<typeof CaptionTrackCandidateSchema>;
export type TranscriptSourcePlan = z.infer<typeof TranscriptSourcePlanSchema>;
export type BatchPreflightItem = z.infer<typeof BatchPreflightItemSchema>;
export type BatchPreflightResponse = z.infer<
  typeof BatchPreflightResponseSchema
>;
export type CreateTranscriptionBatchRequest = z.infer<
  typeof CreateTranscriptionBatchRequestSchema
>;
export type CreateTranscriptionBatchResponse = z.infer<
  typeof CreateTranscriptionBatchResponseSchema
>;
export type TranscriptionBatchItem = z.infer<
  typeof TranscriptionBatchItemSchema
>;
export type TranscriptionBatchProgress = z.infer<
  typeof TranscriptionBatchProgressSchema
>;
export type TranscriptionBatchControlRequest = z.infer<
  typeof TranscriptionBatchControlRequestSchema
>;
export type CancelTranscriptionBatchItemRequest = z.infer<
  typeof CancelTranscriptionBatchItemRequestSchema
>;
export type CancelTranscriptionBatchItemResponse = z.infer<
  typeof CancelTranscriptionBatchItemResponseSchema
>;
export type RetryTranscriptionBatchItemRequest = z.infer<
  typeof RetryTranscriptionBatchItemRequestSchema
>;
export type RetryTranscriptionBatchItemResponse = z.infer<
  typeof RetryTranscriptionBatchItemResponseSchema
>;
export type ArchiveTranscriptionBatchRequest = z.infer<
  typeof ArchiveTranscriptionBatchRequestSchema
>;
export type ArchiveTranscriptionBatchResponse = z.infer<
  typeof ArchiveTranscriptionBatchResponseSchema
>;
export type TranscriptionBatchListResponse = z.infer<
  typeof TranscriptionBatchListResponseSchema
>;
export type ReviewInboxItem = z.infer<typeof ReviewInboxItemSchema>;
export type ReviewInboxResponse = z.infer<typeof ReviewInboxResponseSchema>;
export type UpdateReviewStatusRequest = z.infer<
  typeof UpdateReviewStatusRequestSchema
>;
export type Job = z.infer<typeof JobSchema>;
export type WorkerLease = z.infer<typeof WorkerLeaseSchema>;
export type WorkerHeartbeatResponse = z.infer<
  typeof WorkerHeartbeatResponseSchema
>;
export type ClaimedTranscriptionJob = z.infer<
  typeof ClaimedTranscriptionJobSchema
>;
export type WorkerProgressStage = z.infer<typeof WorkerProgressStageSchema>;
export type WorkerFailureRequest = z.infer<typeof WorkerFailureRequestSchema>;
export type WorkerCreateTranscriptUploadRequest = z.infer<
  typeof WorkerCreateTranscriptUploadRequestSchema
>;
export type WorkerUploadTranscriptArtifactRequest = z.infer<
  typeof WorkerUploadTranscriptArtifactRequestSchema
>;
export type PaidTranslationMissed = z.infer<typeof PaidTranslationMissedSchema>;
export type WorkerFinalizeTranscriptRequest = z.infer<
  typeof WorkerFinalizeTranscriptRequestSchema
>;
export type WorkerTranslateTranscriptRequest = z.infer<
  typeof WorkerTranslateTranscriptRequestSchema
>;
export type WorkerTranslateTranscriptResponse = z.infer<
  typeof WorkerTranslateTranscriptResponseSchema
>;
export type TranscriptionJobPayload = z.infer<
  typeof TranscriptionJobPayloadSchema
>;
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
export type SetupSelectionTarget = z.infer<typeof SetupSelectionTargetSchema>;
export type ComponentKind = z.infer<typeof ComponentKindSchema>;
export type ComponentHealthState = z.infer<typeof ComponentHealthStateSchema>;
export type ComponentHealthReason = z.infer<typeof ComponentHealthReasonSchema>;
export type ComponentHealthRemediation = z.infer<
  typeof ComponentHealthRemediationSchema
>;
export type ComponentHealth = z.infer<typeof ComponentHealthSchema>;
export type ReadinessOperationKind = z.infer<
  typeof ReadinessOperationKindSchema
>;
export type ReadinessOperationState = z.infer<
  typeof ReadinessOperationStateSchema
>;
export type ReadinessOperation = z.infer<typeof ReadinessOperationSchema>;
export type ReadinessRequirements = z.infer<typeof ReadinessRequirementsSchema>;
export type ReadinessReport = z.infer<typeof ReadinessReportSchema>;
export type CaptionProviderSetup = z.infer<typeof CaptionProviderSetupSchema>;
export type MediaProviderSetup = z.infer<typeof MediaProviderSetupSchema>;
export type ExportSourceProviderSetup = z.infer<
  typeof ExportSourceProviderSetupSchema
>;
export type SpeechToTextProviderSetup = z.infer<
  typeof SpeechToTextProviderSetupSchema
>;
export type TranslationProviderSetup = z.infer<
  typeof TranslationProviderSetupSchema
>;
export type DesktopSetup = z.infer<typeof DesktopSetupSchema>;
export type SetupAction = z.infer<typeof SetupActionSchema>;
export type LocalComponentReference = z.infer<
  typeof LocalComponentReferenceSchema
>;
export type SetupSnapshot = z.infer<typeof SetupSnapshotSchema>;
export type RecommendedSetupPlan = z.infer<typeof RecommendedSetupPlanSchema>;
export type ModelDownloadProgress = z.infer<typeof ModelDownloadProgressSchema>;
export type DesktopAuthStatus = z.infer<typeof DesktopAuthStatusSchema>;
export type DesktopServiceStatus = z.infer<typeof DesktopServiceStatusSchema>;
export type DesktopStatus = z.infer<typeof DesktopStatusSchema>;
export type DesktopApiRequest = z.infer<typeof DesktopApiRequestSchema>;
export type DesktopApiResponse = z.infer<typeof DesktopApiResponseSchema>;
export type DesktopTimedTranscriptUploadRequest = z.infer<
  typeof DesktopTimedTranscriptUploadRequestSchema
>;
export type DesktopTimedTranscriptUploadResponse = z.infer<
  typeof DesktopTimedTranscriptUploadResponseSchema
>;
export type DesktopNotificationNavigationTarget = z.infer<
  typeof DesktopNotificationNavigationTargetSchema
>;
export type NotificationEvent = z.infer<typeof NotificationEventSchema>;
export type NotificationFeedQuery = z.infer<typeof NotificationFeedQuerySchema>;
export type NotificationFeedPage = z.infer<typeof NotificationFeedPageSchema>;
export type DesktopNotificationPreferences = z.infer<
  typeof DesktopNotificationPreferencesSchema
>;
export type UpdateDesktopNotificationPreferences = z.infer<
  typeof UpdateDesktopNotificationPreferencesSchema
>;
export type DesktopNotificationSupportStatus = z.infer<
  typeof DesktopNotificationSupportStatusSchema
>;
export type RegisteredExportWorker = z.infer<
  typeof RegisteredExportWorkerSchema
>;
export type RegisterExportWorkerRequest = z.infer<
  typeof RegisterExportWorkerRequestSchema
>;
export type HeartbeatExportWorkerRequest = z.infer<
  typeof HeartbeatExportWorkerRequestSchema
>;
export type RevokeExportWorkerRequest = z.infer<
  typeof RevokeExportWorkerRequestSchema
>;

export * from "./youtube-comments.ts";
