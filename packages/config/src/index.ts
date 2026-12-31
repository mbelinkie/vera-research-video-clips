import { isAbsolute, join, resolve } from "node:path";

import { z } from "zod";

/** The Cognito refresh token lasts 30 days, so no sign-in can outlive it. */
const BROWSER_SESSION_MAX_MS = 30 * 86_400_000;
const LoopbackHostSchema = z
  .string()
  .refine(
    (host) => host === "127.0.0.1" || host === "localhost" || host === "::1",
    {
      message: "Local services must bind to a loopback address",
    },
  );

const PortSchema = z.coerce.number().int().min(1).max(65_535);
const LocalAgentPortSchema = z.coerce.number().int().min(0).max(65_535);
const PilotQueueLimitSchema = z.coerce.number().int().min(1).max(10_000);
const PilotInvitedTranscriptionSchema = z
  .enum(["true", "false"])
  .transform((value) => value === "true");

const MillisecondsSchema = z.coerce.number().int().min(1).max(60_000);

const AuthoringPeopleSchema = z
  .array(z.uuid())
  .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))]);

/** Server-only startup configuration. Never include the supplied IDs in errors. */
export function parseAuthoringPeople(value: string | undefined): string[] {
  const result = AuthoringPeopleSchema.safeParse(
    value?.trim() ? value.split(",").map((id) => id.trim()) : [],
  );
  if (!result.success)
    throw new Error("AUTHORING_PEOPLE must contain only VERA account UUIDs");
  return result.data;
}

export const AppConfigSchema = z
  .object({
    nodeEnv: z.enum(["development", "test", "production"]),
    runtimeRole: z.enum(["cloud-api", "desktop-local", "desktop-worker"]),
    localAgentHost: LoopbackHostSchema,
    localAgentPort: LocalAgentPortSchema,
    cloudApiHost: z.string().min(1),
    cloudAuthMode: z.enum(["development", "browser", "cognito"]),
    cognitoUserPoolId: z.string().trim().min(1).optional(),
    browserPublicOrigin: z.string().optional(),
    browserCallbackUrl: z.string().optional(),
    browserLogoutUrl: z.string().optional(),
    cognitoRedirectUri: z
      .literal("research-video-clips://oauth/callback")
      .optional(),
    cognitoLogoutUri: z
      .literal("research-video-clips://oauth/logout")
      .optional(),
    cognitoIssuer: z.string().optional(),
    cognitoDomain: z.url().optional(),
    cognitoClientId: z.string().trim().min(1).optional(),
    cognitoClientSecret: z.string().min(1).optional(),
    // #1047: server-only, opt-in; no deployment or route changes here.
    discordSignInEnabled: z.boolean().default(false),
    discordClientId: z.string().optional(),
    discordClientSecret: z.string().optional(),
    discordCallbackUrl: z.string().optional(),
    trustedProxyPeers: z.array(LoopbackHostSchema),
    pilotPublicAuthMode: z.literal("vera").optional(),
    cloudflareAccessTeamDomain: z.string().optional(),
    cloudflareAccessAud: z.string().optional(),
    operatorPort: PortSchema,
    diskPauseBelowMb: z.coerce.number().int().min(256).max(1_048_576),
    pilotInvitedTranscriptionEnabled: PilotInvitedTranscriptionSchema,
    pilotQueueLimits: z.object({
      personOutstanding: PilotQueueLimitSchema,
      projectOutstanding: PilotQueueLimitSchema,
      personDaily: PilotQueueLimitSchema,
      projectDaily: PilotQueueLimitSchema,
    }),
    browserSessionIdleMs: z.coerce
      .number()
      .int()
      .min(60_000)
      .max(BROWSER_SESSION_MAX_MS),
    browserSessionAbsoluteMs: z.coerce
      .number()
      .int()
      .min(300_000)
      .max(BROWSER_SESSION_MAX_MS),
    cloudApiPort: PortSchema,
    /** #287: Authoring's loopback port. Absent, no Authoring address is served. */
    authoringPort: PortSchema.optional(),
    /** #2055: Research's separate, opt-in listener for Authoring. */
    authoringResearchPort: PortSchema.min(1_024).optional(),
    /** Read only to keep the private listener off the Mac-only entry's port. */
    pilotOwnerPort: PortSchema.optional(),
    authoringFrontDoorSecretFile: z
      .string()
      .refine((path) => isAbsolute(path) && !path.includes("\0"))
      .optional(),
    /** Q6: Authoring addresses through the tunnel stay refused until milestone 5. */
    authoringThroughTunnel: z.boolean(),
    /** #1191: named catalog accounts admitted from outside the Mac. */
    authoringPeople: AuthoringPeopleSchema.default([]),
    publicApiOrigin: z.url().optional(),
    cloudDatabaseMode: z.enum(["pglite", "postgres"]),
    databaseUrl: z.string().trim().min(1).optional(),
    databaseHost: z.string().trim().min(1).optional(),
    databasePort: PortSchema.optional(),
    databaseName: z.string().trim().min(1).optional(),
    databaseUsername: z.string().trim().min(1).optional(),
    databasePassword: z.string().min(1).optional(),
    databaseSslMode: z.enum(["disable", "require", "verify-full"]),
    databaseCaCertPath: z.string().trim().min(1).optional(),
    runtimeMode: z.enum(["development", "mac-pilot", "managed-local"]),
    databaseMode: z.enum(["pglite", "postgres"]),
    pilotPgUrl: z.string().optional(),
    pilotObjectRoot: z.string().optional(),
    localSigningSecret: z.string().optional(),
    webPort: PortSchema,
    dataDir: z.string().min(1),
    clipExportDir: z
      .string()
      .refine((path) => isAbsolute(path) && !path.includes("\0"), {
        message: "CLIP_EXPORT_DIR must be an absolute local directory",
      }),
    objectStoreMode: z.enum(["memory", "s3", "local"]),
    queueMode: z.enum(["memory", "sqs"]),
    awsDevDurability: z.enum(["disabled", "enabled"]),
    jobQueueUrl: z.url().optional(),
    captionProvider: z.enum(["disabled", "yt-dlp"]),
    mediaProvider: z.enum(["disabled", "yt-dlp-audio"]),
    exportSourceProvider: z.enum(["disabled", "yt-dlp"]),
    ytDlpPath: z.string().trim().min(1),
    youtubeApiKey: z.string().trim().min(1).optional(),
    youtubeDailySearchLimit: z.coerce
      .number()
      .int()
      .min(1)
      .max(2147483647)
      .default(100),
    ffmpegPath: z.string().trim().min(1),
    wordTimingPython: z.string().trim().min(1).optional(),
    ffprobePath: z.string().trim().min(1),
    speechToTextProvider: z.enum(["disabled", "whisper-cpp"]),
    whisperCppPath: z.string().trim().min(1),
    whisperCppModelPath: z.string().trim().min(1).optional(),
    whisperCppModelName: z.string().trim().min(1).optional(),
    /** A full multilingual model; turbo models cannot translate. */
    whisperCppTranslationModelPath: z.string().trim().min(1).optional(),
    translationProvider: z
      .string()
      .regex(/^(disabled|[a-z0-9][a-z0-9.-]{1,158}[a-z0-9])$/u),
    awsTranslateTerminology: z.string().trim().min(1).optional(),
    localModelCatalogSigningKeyId: z.string().trim().min(1).max(160).optional(),
    localModelCatalogSigningPrivateKeyBase64: z
      .string()
      .trim()
      .min(1)
      .optional(),
    localModelCatalogTrustRoots: z.record(
      z.string().trim().min(1).max(160),
      z.string().trim().min(1).max(32_768),
    ),
    argosSidecarPath: z.string().trim().min(1).optional(),
    argosRuntimeVersions: z.array(z.string().trim().min(1).max(160)).max(32),
    awsRegion: z.string().min(1),
    transcriptBucket: z.string().min(3).optional(),
    workerAuthorization: z.string().trim().min(1).optional(),
    workerMode: z.enum(["once", "continuous"]),
    workerExecutionLocation: z.enum(["local", "hosted"]),
    workerConcurrency: z.coerce.number().int().min(1).max(8),
    workerPollIntervalMs: MillisecondsSchema,
    workerErrorBackoffMs: MillisecondsSchema,
    workerLeaseSeconds: z.coerce.number().int().min(30).max(900),
  })
  .superRefine((config, context) => {
    const reject = (path: string, message: string) =>
      context.addIssue({ code: "custom", path: [path], message });
    const productionCloudApi =
      config.nodeEnv === "production" && config.runtimeRole === "cloud-api";
    if (productionCloudApi && config.cloudAuthMode === "development") {
      reject("cloudAuthMode", "Production cloud API requires browser BFF mode");
    }
    if (
      config.cloudAuthMode === "development" &&
      !["localhost", "127.0.0.1", "::1"].includes(config.cloudApiHost)
    ) {
      reject("cloudApiHost", "Development bearer API must bind to loopback");
    }
    if (config.cloudAuthMode === "browser") {
      if (!["localhost", "127.0.0.1", "::1"].includes(config.cloudApiHost)) {
        reject(
          "cloudApiHost",
          "Browser BFF must be behind a local TLS ingress on loopback",
        );
      }
      const origin = config.browserPublicOrigin;
      try {
        const url = new URL(origin ?? "");
        if (
          url.protocol !== "https:" ||
          url.origin !== origin ||
          url.username ||
          url.password ||
          url.hash ||
          url.search
        )
          throw Error();
      } catch {
        reject(
          "browserPublicOrigin",
          "BROWSER_PUBLIC_ORIGIN must be an exact bare HTTPS origin",
        );
      }
      if (
        !origin ||
        config.browserCallbackUrl !== `${origin}/cloud-api/auth/callback`
      ) {
        reject(
          "browserCallbackUrl",
          "BROWSER_CALLBACK_URL must match exact HTTPS /cloud-api/auth/callback",
        );
      }
      if (!origin || config.browserLogoutUrl !== `${origin}/`) {
        reject(
          "browserLogoutUrl",
          "BROWSER_LOGOUT_URL must match exact HTTPS origin root",
        );
      }
      if (
        !/^https:\/\/cognito-idp\.[a-z0-9-]+\.amazonaws\.com\/[a-z0-9-]+_[A-Za-z0-9]+$/u.test(
          config.cognitoIssuer ?? "",
        )
      ) {
        reject(
          "cognitoIssuer",
          "COGNITO_ISSUER must identify an exact AWS Cognito user pool",
        );
      }
      try {
        const domain = new URL(config.cognitoDomain ?? "");
        if (
          domain.protocol !== "https:" ||
          domain.origin !== config.cognitoDomain ||
          domain.username ||
          domain.password
        )
          throw Error();
      } catch {
        reject(
          "cognitoDomain",
          "COGNITO_DOMAIN must be a bare HTTPS Managed Login origin",
        );
      }
      if (!config.cognitoClientId)
        reject("cognitoClientId", "COGNITO_CLIENT_ID required");
      if (!config.cognitoClientSecret)
        reject(
          "cognitoClientSecret",
          "COGNITO_CLIENT_SECRET required (server only)",
        );
      if (config.browserSessionIdleMs > config.browserSessionAbsoluteMs)
        reject(
          "browserSessionIdleMs",
          "Idle timeout cannot exceed absolute timeout",
        );
    }
    if (config.discordSignInEnabled) {
      if (
        config.cloudAuthMode !== "browser" ||
        config.runtimeRole !== "cloud-api"
      )
        reject(
          "discordSignInEnabled",
          "DISCORD_SIGN_IN_ENABLED requires browser cloud API mode",
        );
      if (
        !config.discordClientId ||
        !/^[A-Za-z0-9_-]+$/u.test(config.discordClientId)
      )
        reject("discordClientId", "DISCORD_CLIENT_ID required (server only)");
      if (
        !config.discordClientSecret ||
        !/^[A-Za-z0-9_-]+$/u.test(config.discordClientSecret)
      )
        reject(
          "discordClientSecret",
          "DISCORD_CLIENT_SECRET required (server only)",
        );
      if (
        !config.browserPublicOrigin ||
        config.discordCallbackUrl !==
          `${config.browserPublicOrigin}/cloud-api/auth/discord/callback`
      )
        reject(
          "discordCallbackUrl",
          "Discord callback must match the exact browser HTTPS origin",
        );
    }
    if (
      (config.authoringPort === undefined) !==
      (config.authoringFrontDoorSecretFile === undefined)
    )
      reject(
        "authoringPort",
        "AUTHORING_PORT and AUTHORING_FRONT_DOOR_SECRET_FILE must be set together",
      );
    if (config.authoringPort !== undefined) {
      if (config.cloudAuthMode !== "browser")
        reject("authoringPort", "AUTHORING_PORT requires browser sign-in");
      if (
        [config.cloudApiPort, config.operatorPort].includes(
          config.authoringPort,
        )
      )
        reject("authoringPort", "AUTHORING_PORT must be Authoring's own port");
    }
    if (config.authoringResearchPort !== undefined) {
      if (config.authoringPort === undefined)
        reject(
          "authoringResearchPort",
          "AUTHORING_RESEARCH_PORT requires AUTHORING_PORT",
        );
      for (const [name, port] of [
        ["CLOUD_API_PORT", config.cloudApiPort],
        ["OPERATOR_PORT", config.operatorPort],
        ["AUTHORING_PORT", config.authoringPort],
        ["PILOT_OWNER_PORT", config.pilotOwnerPort],
      ] as const)
        if (port === config.authoringResearchPort)
          reject(
            "authoringResearchPort",
            `AUTHORING_RESEARCH_PORT must be a separate port: it is the same as ${name}`,
          );
    }
    if (config.operatorPort === config.cloudApiPort)
      reject("operatorPort", "OPERATOR_PORT must differ from CLOUD_API_PORT");
    const accessConfigured =
      config.cloudflareAccessTeamDomain !== undefined ||
      config.cloudflareAccessAud !== undefined;
    if (accessConfigured) {
      let teamOk = false;
      try {
        const team = new URL(config.cloudflareAccessTeamDomain ?? "");
        teamOk =
          team.protocol === "https:" &&
          team.origin === config.cloudflareAccessTeamDomain &&
          /^[a-z0-9-]+\.cloudflareaccess\.com$/u.test(team.hostname);
      } catch {
        // Rejected below.
      }
      if (!teamOk)
        reject(
          "cloudflareAccessTeamDomain",
          "CF_ACCESS_TEAM_DOMAIN must be a bare https://<team>.cloudflareaccess.com origin",
        );
      if (!/^[0-9a-f]{64}$/u.test(config.cloudflareAccessAud ?? ""))
        reject(
          "cloudflareAccessAud",
          "CF_ACCESS_AUD must be the Access application's 64-character audience tag",
        );
      if (config.cloudAuthMode !== "browser")
        reject(
          "cloudflareAccessAud",
          "Cloudflare Access verification requires browser BFF mode",
        );
    }
    const productionPilot =
      config.nodeEnv === "production" && config.runtimeMode === "mac-pilot";
    if (productionPilot && config.pilotPublicAuthMode !== "vera")
      reject(
        "pilotPublicAuthMode",
        "Mac pilot requires explicit PILOT_PUBLIC_AUTH_MODE=vera; migrate while the tunnel is paused",
      );
    if (config.pilotPublicAuthMode === "vera") {
      if (!productionPilot || config.cloudAuthMode !== "browser")
        reject(
          "pilotPublicAuthMode",
          "PILOT_PUBLIC_AUTH_MODE=vera requires the production browser Mac pilot",
        );
      if (accessConfigured)
        reject(
          "pilotPublicAuthMode",
          "Remove CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD before selecting VERA public auth; migrate while paused",
        );
      if (config.cloudApiPort === 43_111 || config.cloudApiPort < 1024)
        reject(
          "cloudApiPort",
          "Set CLOUD_API_PORT to a dedicated unprivileged pilot port, not the development default 43111",
        );
      if (config.operatorPort < 1024)
        reject("operatorPort", "OPERATOR_PORT must be unprivileged");
      if (config.cloudApiHost !== "127.0.0.1")
        reject(
          "cloudApiHost",
          "The public pilot tunnel requires CLOUD_API_HOST=127.0.0.1",
        );
      try {
        if (new URL(config.browserPublicOrigin ?? "").port)
          reject(
            "browserPublicOrigin",
            "The public pilot origin must use standard HTTPS port 443",
          );
      } catch {
        /* Browser configuration validation reports malformed URLs. */
      }
    }
    if (
      productionCloudApi &&
      config.runtimeMode !== "mac-pilot" &&
      config.cloudDatabaseMode !== "postgres"
    ) {
      context.addIssue({
        code: "custom",
        path: ["runtimeMode"],
        message:
          "Production configuration must explicitly select a durable runtime",
      });
    }
    if (config.runtimeMode === "managed-local") {
      if (
        config.nodeEnv === "production" ||
        config.cloudAuthMode !== "development"
      )
        reject(
          "runtimeMode",
          "Managed Research is development-only and cannot enable browser BFF mode",
        );
      if (!["127.0.0.1", "localhost", "::1"].includes(config.cloudApiHost))
        reject(
          "cloudApiHost",
          "Managed Research cloud API must bind to loopback",
        );
      if (
        config.databaseMode !== "pglite" ||
        config.objectStoreMode !== "local" ||
        config.queueMode !== "memory"
      )
        reject(
          "runtimeMode",
          "Managed Research requires isolated PGlite, signed local objects and memory queue",
        );
      if (
        !config.pilotObjectRoot ||
        !isAbsolute(config.pilotObjectRoot) ||
        config.pilotObjectRoot.includes("\0") ||
        resolve(config.pilotObjectRoot) !==
          join(config.dataDir, "transcript-objects")
      )
        reject(
          "pilotObjectRoot",
          "Managed Research requires objects under its private data root",
        );
      if (
        !config.localSigningSecret ||
        Buffer.byteLength(config.localSigningSecret) < 32
      )
        reject(
          "localSigningSecret",
          "Managed Research requires a private signing secret of at least 32 bytes",
        );
      if (
        config.workerMode !== "continuous" ||
        config.workerExecutionLocation !== "local" ||
        !config.workerAuthorization
      )
        reject(
          "workerMode",
          "Managed Research requires a continuously running authorized local worker",
        );
    }
    if (config.runtimeMode === "mac-pilot") {
      if (
        config.databaseMode !== "postgres" ||
        config.objectStoreMode !== "local"
      ) {
        context.addIssue({
          code: "custom",
          path: ["runtimeMode"],
          message: "Mac pilot requires PostgreSQL and local durable objects",
        });
      }
      if (!["127.0.0.1", "localhost", "::1"].includes(config.cloudApiHost)) {
        context.addIssue({
          code: "custom",
          path: ["cloudApiHost"],
          message: "Mac pilot cloud API must bind to loopback",
        });
      }
      if (!config.pilotObjectRoot || !isAbsolute(config.pilotObjectRoot)) {
        context.addIssue({
          code: "custom",
          path: ["pilotObjectRoot"],
          message: "Mac pilot requires an absolute local object root",
        });
      }
      if (
        !config.localSigningSecret ||
        Buffer.byteLength(config.localSigningSecret) < 32
      ) {
        context.addIssue({
          code: "custom",
          path: ["localSigningSecret"],
          message:
            "Mac pilot requires a private signing secret of at least 32 bytes",
        });
      }
      let safePgUrl = false;
      try {
        const pg = new URL(config.pilotPgUrl ?? "");
        safePgUrl =
          ["postgres:", "postgresql:"].includes(pg.protocol) &&
          ["127.0.0.1", "localhost", "[::1]"].includes(pg.hostname) &&
          Boolean(pg.username && pg.password) &&
          !pg.hash;
      } catch {
        // Refuse absent or malformed local PostgreSQL URLs.
      }
      if (!safePgUrl) {
        context.addIssue({
          code: "custom",
          path: ["pilotPgUrl"],
          message: "Mac pilot requires a credentialed loopback PostgreSQL URL",
        });
      }
      if (config.queueMode !== "memory") {
        context.addIssue({
          code: "custom",
          path: ["queueMode"],
          message: "Mac pilot cannot enable a hosted queue",
        });
      }
    } else if (
      config.runtimeMode !== "managed-local" &&
      (config.databaseMode !== "pglite" || config.objectStoreMode === "local")
    ) {
      context.addIssue({
        code: "custom",
        path: ["runtimeMode"],
        message: "PostgreSQL/local objects require explicit Mac pilot mode",
      });
    }
    if (config.objectStoreMode === "s3" && !config.transcriptBucket) {
      context.addIssue({
        code: "custom",
        path: ["transcriptBucket"],
        message: "TRANSCRIPT_BUCKET is required when OBJECT_STORE_MODE=s3",
      });
    }
    if (config.wordTimingPython && config.mediaProvider !== "yt-dlp-audio") {
      context.addIssue({
        code: "custom",
        path: ["wordTimingPython"],
        message: "VERA_WORD_TIMING_PYTHON requires MEDIA_PROVIDER=yt-dlp-audio",
      });
    }
    if (config.wordTimingPython && config.workerExecutionLocation !== "local") {
      context.addIssue({
        code: "custom",
        path: ["wordTimingPython"],
        message: "VERA_WORD_TIMING_PYTHON is only supported by local workers",
      });
    }
    if (config.localAgentPort === 0 && config.runtimeRole !== "desktop-local") {
      context.addIssue({
        code: "custom",
        path: ["localAgentPort"],
        message:
          "Only the supervised desktop agent may request an ephemeral port",
      });
    }
    const hasDatabaseParts = Boolean(
      config.databaseHost &&
      config.databasePort &&
      config.databaseName &&
      config.databaseUsername &&
      config.databasePassword,
    );
    if (
      config.cloudDatabaseMode === "postgres" &&
      !config.databaseUrl &&
      !hasDatabaseParts
    ) {
      context.addIssue({
        code: "custom",
        path: ["databaseUrl"],
        message:
          "DATABASE_URL or all DATABASE_HOST/PORT/NAME/USERNAME/PASSWORD fields are required when CLOUD_DATABASE_MODE=postgres",
      });
    }
    if (config.awsDevDurability === "enabled") {
      if (
        config.nodeEnv === "production" ||
        config.runtimeRole !== "cloud-api" ||
        config.runtimeMode !== "development" ||
        config.cloudDatabaseMode !== "pglite" ||
        config.cloudAuthMode !== "cognito" ||
        !config.publicApiOrigin?.startsWith("https://") ||
        config.objectStoreMode !== "s3" ||
        config.queueMode !== "sqs"
      ) {
        reject(
          "awsDevDurability",
          "AWS_DEV_DURABILITY=enabled requires the HTTPS Cognito development cloud API with PGlite, S3 and SQS",
        );
      }
      const queue = config.jobQueueUrl && URL.parse(config.jobQueueUrl);
      if (
        !queue ||
        queue.host !== `sqs.${config.awsRegion}.amazonaws.com` ||
        queue.protocol !== "https:" ||
        queue.username ||
        queue.password ||
        queue.search ||
        queue.hash ||
        !/^\/[0-9]{12}\/[a-zA-Z0-9_-]{1,80}$/u.test(queue.pathname)
      ) {
        reject("jobQueueUrl", "Use the regional HTTPS SQS Standard queue URL");
      }
      if (
        !config.transcriptBucket ||
        !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(config.transcriptBucket)
      ) {
        reject("transcriptBucket", "Use the S3 transcript bucket name");
      }
    }
    if (config.queueMode === "sqs" && !config.jobQueueUrl) {
      context.addIssue({
        code: "custom",
        path: ["jobQueueUrl"],
        message: "JOB_QUEUE_URL is required when QUEUE_MODE=sqs",
      });
    }
    if (config.cloudAuthMode === "cognito") {
      for (const [path, value, message] of [
        ["cognitoUserPoolId", config.cognitoUserPoolId, "COGNITO_USER_POOL_ID"],
        ["cognitoClientId", config.cognitoClientId, "COGNITO_CLIENT_ID"],
        ["cognitoDomain", config.cognitoDomain, "COGNITO_DOMAIN"],
        [
          "cognitoRedirectUri",
          config.cognitoRedirectUri,
          "COGNITO_REDIRECT_URI",
        ],
        ["cognitoLogoutUri", config.cognitoLogoutUri, "COGNITO_LOGOUT_URI"],
      ] as const) {
        if (!value) {
          context.addIssue({
            code: "custom",
            path: [path],
            message: `${message} is required when CLOUD_AUTH_MODE=cognito`,
          });
        }
      }
    }
    if (
      Boolean(config.localModelCatalogSigningKeyId) !==
      Boolean(config.localModelCatalogSigningPrivateKeyBase64)
    ) {
      context.addIssue({
        code: "custom",
        path: ["localModelCatalogSigningPrivateKeyBase64"],
        message:
          "LOCAL_MODEL_CATALOG_SIGNING_KEY_ID and LOCAL_MODEL_CATALOG_SIGNING_PRIVATE_KEY_BASE64 must be configured together",
      });
    }
    if (productionCloudApi && config.runtimeMode !== "mac-pilot") {
      const productionRequirements = [
        [
          config.cloudDatabaseMode === "postgres",
          "cloudDatabaseMode",
          "Production requires PostgreSQL.",
        ],
        [
          config.databaseSslMode === "verify-full",
          "databaseSslMode",
          "Production PostgreSQL requires verify-full TLS.",
        ],
        [
          Boolean(config.databaseCaCertPath),
          "databaseCaCertPath",
          "Production PostgreSQL requires an explicit trusted CA bundle.",
        ],
        [
          config.cloudAuthMode === "browser" ||
            config.cloudAuthMode === "cognito",
          "cloudAuthMode",
          "Production requires authenticated cloud mode.",
        ],
        [
          config.objectStoreMode === "s3",
          "objectStoreMode",
          "Production requires private S3 object storage.",
        ],
        [
          config.queueMode === "sqs",
          "queueMode",
          "Production requires SQS delivery.",
        ],
        [
          Boolean(config.publicApiOrigin?.startsWith("https://")),
          "publicApiOrigin",
          "Production requires an HTTPS public API origin.",
        ],
      ] as const;
      for (const [valid, path, message] of productionRequirements) {
        if (!valid) context.addIssue({ code: "custom", path: [path], message });
      }
    }
    if (config.speechToTextProvider === "whisper-cpp") {
      if (!config.whisperCppModelPath) {
        context.addIssue({
          code: "custom",
          path: ["whisperCppModelPath"],
          message:
            "WHISPER_CPP_MODEL_PATH is required when SPEECH_TO_TEXT_PROVIDER=whisper-cpp",
        });
      }
      if (!config.whisperCppModelName) {
        context.addIssue({
          code: "custom",
          path: ["whisperCppModelName"],
          message:
            "WHISPER_CPP_MODEL_NAME is required when SPEECH_TO_TEXT_PROVIDER=whisper-cpp",
        });
      }
    }
  });

export type AppConfig = z.infer<typeof AppConfigSchema>;

/** The same explicit pilot-only policy is used by API, worker and status. */
export function pilotQueuePolicy(config: AppConfig, subject?: string) {
  if (
    config.runtimeMode !== "mac-pilot" ||
    !config.pilotInvitedTranscriptionEnabled
  )
    return undefined;
  const prefix = `cognito:${config.cognitoIssuer}#`;
  if (
    !config.cognitoIssuer ||
    !subject?.startsWith(prefix) ||
    !z.uuid().safeParse(subject.slice(prefix.length)).success
  )
    throw new Error("Configure the pilot Producer for the current issuer.");
  return { producerSubject: subject, limits: config.pilotQueueLimits };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return AppConfigSchema.parse({
    nodeEnv: env.NODE_ENV ?? "development",
    runtimeRole: env.APP_RUNTIME_ROLE ?? "cloud-api",
    localAgentHost: env.LOCAL_AGENT_HOST ?? "127.0.0.1",
    localAgentPort: env.LOCAL_AGENT_PORT ?? 43_110,
    cloudApiHost: env.CLOUD_API_HOST ?? "127.0.0.1",
    cloudAuthMode: env.CLOUD_AUTH_MODE ?? "development",
    cognitoUserPoolId: env.COGNITO_USER_POOL_ID,
    browserPublicOrigin: env.BROWSER_PUBLIC_ORIGIN,
    browserCallbackUrl: env.BROWSER_CALLBACK_URL,
    browserLogoutUrl: env.BROWSER_LOGOUT_URL,
    cognitoRedirectUri: env.COGNITO_REDIRECT_URI,
    cognitoLogoutUri: env.COGNITO_LOGOUT_URI,
    cognitoIssuer: env.COGNITO_ISSUER,
    cognitoDomain: env.COGNITO_DOMAIN,
    cognitoClientId: env.COGNITO_CLIENT_ID,
    cognitoClientSecret: env.COGNITO_CLIENT_SECRET,
    discordSignInEnabled: env.DISCORD_SIGN_IN_ENABLED === "true",
    discordClientId:
      env.DISCORD_SIGN_IN_ENABLED === "true"
        ? env.DISCORD_CLIENT_ID
        : undefined,
    discordClientSecret:
      env.DISCORD_SIGN_IN_ENABLED === "true"
        ? env.DISCORD_CLIENT_SECRET
        : undefined,
    // No independent environment override for the callback or provider host.
    discordCallbackUrl:
      env.DISCORD_SIGN_IN_ENABLED === "true" && env.BROWSER_PUBLIC_ORIGIN
        ? `${env.BROWSER_PUBLIC_ORIGIN}/cloud-api/auth/discord/callback`
        : undefined,
    trustedProxyPeers: (env.TRUSTED_PROXY_PEERS ?? "127.0.0.1,::1")
      .split(",")
      .map((value) => value.trim()),
    pilotPublicAuthMode: env.PILOT_PUBLIC_AUTH_MODE,
    cloudflareAccessTeamDomain: env.CF_ACCESS_TEAM_DOMAIN,
    cloudflareAccessAud: env.CF_ACCESS_AUD,
    operatorPort: env.OPERATOR_PORT ?? 43_114,
    diskPauseBelowMb: env.PILOT_DISK_PAUSE_BELOW_MB ?? 2_048,
    pilotInvitedTranscriptionEnabled:
      env.PILOT_INVITED_TRANSCRIPTION_ENABLED ?? "false",
    pilotQueueLimits: {
      personOutstanding: env.PILOT_TRANSCRIPTION_PERSON_OUTSTANDING ?? 5,
      projectOutstanding: env.PILOT_TRANSCRIPTION_PROJECT_OUTSTANDING ?? 20,
      personDaily: env.PILOT_TRANSCRIPTION_PERSON_DAILY ?? 10,
      projectDaily: env.PILOT_TRANSCRIPTION_PROJECT_DAILY ?? 50,
    },
    browserSessionIdleMs: env.BROWSER_SESSION_IDLE_MS ?? BROWSER_SESSION_MAX_MS,
    browserSessionAbsoluteMs:
      env.BROWSER_SESSION_ABSOLUTE_MS ?? BROWSER_SESSION_MAX_MS,
    cloudApiPort: env.CLOUD_API_PORT ?? 43_111,
    authoringPort: env.AUTHORING_PORT,
    authoringResearchPort: env.AUTHORING_RESEARCH_PORT,
    pilotOwnerPort:
      env.AUTHORING_RESEARCH_PORT === undefined
        ? undefined
        : env.PILOT_OWNER_PORT,
    authoringFrontDoorSecretFile: env.AUTHORING_FRONT_DOOR_SECRET_FILE,
    // Anything but the exact word leaves it off.
    authoringThroughTunnel: env.AUTHORING_THROUGH_TUNNEL === "true",
    authoringPeople: parseAuthoringPeople(env.AUTHORING_PEOPLE),
    publicApiOrigin: env.PUBLIC_API_ORIGIN,
    cloudDatabaseMode: env.CLOUD_DATABASE_MODE ?? "pglite",
    databaseUrl: env.DATABASE_URL,
    databaseHost: env.DATABASE_HOST,
    databasePort: env.DATABASE_PORT,
    databaseName: env.DATABASE_NAME,
    databaseUsername: env.DATABASE_USERNAME,
    databasePassword: env.DATABASE_PASSWORD,
    databaseSslMode: env.DATABASE_SSL_MODE ?? "disable",
    databaseCaCertPath: env.DATABASE_CA_CERT_PATH,
    runtimeMode: env.VERA_RUNTIME_MODE ?? "development",
    databaseMode: env.DATABASE_MODE ?? "pglite",
    pilotPgUrl: env.PILOT_PG_URL,
    pilotObjectRoot: env.PILOT_OBJECT_ROOT,
    localSigningSecret: env.LOCAL_UPLOAD_SIGNING_SECRET,
    webPort: env.WEB_PORT ?? 43_112,
    dataDir: resolve(env.DATA_DIR ?? "./data"),
    clipExportDir:
      env.CLIP_EXPORT_DIR ?? join(resolve(env.DATA_DIR ?? "./data"), "exports"),
    objectStoreMode: env.OBJECT_STORE_MODE ?? "memory",
    queueMode: env.QUEUE_MODE ?? "memory",
    awsDevDurability: env.AWS_DEV_DURABILITY ?? "disabled",
    jobQueueUrl: env.JOB_QUEUE_URL,
    captionProvider: env.CAPTION_PROVIDER ?? "disabled",
    mediaProvider: env.MEDIA_PROVIDER ?? "disabled",
    exportSourceProvider: env.EXPORT_SOURCE_PROVIDER ?? "disabled",
    ytDlpPath: env.YT_DLP_PATH ?? "yt-dlp",
    youtubeApiKey: env.YOUTUBE_API_KEY,
    youtubeDailySearchLimit: env.YOUTUBE_DAILY_SEARCH_LIMIT,
    ffmpegPath: env.FFMPEG_PATH ?? "ffmpeg",
    wordTimingPython: env.VERA_WORD_TIMING_PYTHON,
    ffprobePath: env.FFPROBE_PATH ?? "ffprobe",
    speechToTextProvider: env.SPEECH_TO_TEXT_PROVIDER ?? "disabled",
    whisperCppPath: env.WHISPER_CPP_PATH ?? "whisper-cli",
    whisperCppModelPath: env.WHISPER_CPP_MODEL_PATH,
    whisperCppModelName: env.WHISPER_CPP_MODEL_NAME,
    whisperCppTranslationModelPath: env.WHISPER_CPP_TRANSLATION_MODEL_PATH,
    translationProvider: env.TRANSLATION_PROVIDER ?? "disabled",
    awsTranslateTerminology: env.AWS_TRANSLATE_TERMINOLOGY,
    localModelCatalogSigningKeyId: env.LOCAL_MODEL_CATALOG_SIGNING_KEY_ID,
    localModelCatalogSigningPrivateKeyBase64:
      env.LOCAL_MODEL_CATALOG_SIGNING_PRIVATE_KEY_BASE64,
    localModelCatalogTrustRoots: parseStringRecord(
      env.LOCAL_MODEL_CATALOG_TRUST_ROOTS_JSON,
    ),
    argosSidecarPath: env.ARGOS_SIDECAR_PATH,
    argosRuntimeVersions: (env.ARGOS_RUNTIME_VERSIONS ?? "1.9")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    awsRegion: env.AWS_REGION ?? "us-east-1",
    transcriptBucket: env.TRANSCRIPT_BUCKET,
    workerAuthorization: env.WORKER_AUTHORIZATION,
    workerMode: env.WORKER_MODE ?? "once",
    workerExecutionLocation: env.WORKER_EXECUTION_LOCATION ?? "local",
    workerConcurrency: env.WORKER_CONCURRENCY ?? 1,
    workerPollIntervalMs: env.WORKER_POLL_INTERVAL_MS ?? 2_000,
    workerErrorBackoffMs: env.WORKER_ERROR_BACKOFF_MS ?? 5_000,
    workerLeaseSeconds: env.WORKER_LEASE_SECONDS ?? 120,
  });
}

function parseStringRecord(value: string | undefined): Record<string, string> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}
