import { YouTubeComments, youtubeCommentReader } from "./youtube-comments.ts";
import { publicClientKey } from "./public-client-limit.ts";
import { preparePdfPage } from "@research-video/media/pdf-documents";
import { ReleaseMetadataMaintenance } from "./release-metadata-maintenance.ts";
import { SqlYouTubeSearchBudget } from "./youtube-search-budget.ts";
import { PlannedDowntime } from "./planned-downtime.ts";
import { readFileSync } from "node:fs";
import {
  createPrivateKey,
  randomUUID,
  sign as signBytes,
  type KeyObject,
} from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createOwnerEntry } from "./browser-auth/owner.ts";
import { createFileSessionVault } from "./browser-auth/session-vault.ts";
import { askAuthoring, readFrontDoorSecret } from "./front-door/handover.ts";
import { registerWebApp } from "./front-door/web-app.ts";
import { createBrowserAuth } from "./browser-auth/routes.ts";
import { createDiscordProvider } from "./browser-auth/discord-provider.ts";
import { createCognitoProvider } from "./browser-auth/provider.ts";

import { S3Client } from "@aws-sdk/client-s3";
import { SQSClient } from "@aws-sdk/client-sqs";
import { PGlite } from "@electric-sql/pglite";
import type { FastifyRequest } from "fastify";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  CloudDatabaseLocalModelOperationStore,
  ContentAddressedImmutableArtifactStore,
  DurableLocalModelOperationRunner,
  HttpArgosSourceAdapter,
  TranscriptImmutableByteObjectStore,
} from "@research-video/catalog/local-model-operation-runner";
import { LanguageServiceControlPlane } from "@research-video/catalog/language-services";
import { createCognitoSessionProvider } from "@research-video/auth";
import { pilotQueuePolicy, type AppConfig } from "@research-video/config";
import {
  startSharedResearchProcess,
  type SharedResearchInfrastructure,
} from "../../../scripts/pilot-host/shared-research-runtime.ts";
import {
  asCloudDatabase,
  assertStandalonePilotCatalog,
  createPostgresCloudDatabase,
  createPostgresDatabase,
  pilotBackupGateIsActive,
  runCloudMigrations,
  type CloudDatabaseInput,
} from "@research-video/db-cloud";
import {
  YouTubeDataApiDurationMetadataProvider,
  YouTubeDataApiSearchProvider,
  YouTubeReleaseVideoProvider,
  YouTubeOEmbedMetadataProvider,
} from "@research-video/providers";
import { LanguageServiceRegistry } from "@research-video/providers/language-service-registry";
import { ArgosLocalModelCatalog } from "@research-video/providers/local-model-argos-catalog";
import {
  createAwsTranslationProviderAdapterFactory,
  createTranslationProvider,
} from "@research-video/providers/translation-aws";
import {
  createAwsTranscribeProviderAdapterFactory,
  DatabaseAwsTranscribeOperationStore,
} from "@research-video/providers/speech-aws-transcribe";
import {
  MemoryStagedUploadUrlIssuer,
  MemoryTranscriptObjectStore,
  LocalStagedUploadUrlIssuer,
  S3StagedUploadUrlIssuer,
  S3TranscriptObjectStore,
} from "@research-video/storage";

import { createLibraryAudioTranscriber } from "@research-video/providers/library-audio-speech";
import {
  authenticateDevBearer,
  createCloudApi,
  type CloudApiDependencies,
} from "./app.ts";
import {
  cloudflareAccessVerifier,
  createCloudflareAccessGuard,
} from "./cloudflare-access.ts";
import {
  createOperatorApi,
  DiskSpaceMonitor,
  guardPilotRelease,
  OperatorCounters,
  PilotWriteGate,
  readPilotPeopleToken,
  scopedSubject,
} from "./pilot-operations.ts";
import { hostedProjectCreationPolicy } from "./project-creation-policy.ts";
import { MeteredLocalObjectStore, UsageControl } from "./usage-control.ts";
import { bootstrapManagedResearch } from "./managed-bootstrap.ts";
import { pumpJobQueueOnce, SqsJobQueue } from "./job-queue.ts";
import { verifyAwsDevDurability } from "./aws-dev-durability.ts";
import { readPrivateEnvFile } from "../../../scripts/pilot-host/files.ts";
import { deliverRegistrationMail } from "./registration-mail.ts";
import { smtpRegistrationMail } from "./registration-smtp.ts";
import { createAuthoringResearchApi } from "./authoring-research.ts";
import { clipFootageMedia } from "./clip-footage.ts";

type SharedResearchProcess = Awaited<
  ReturnType<typeof startSharedResearchProcess>
>;
type RunningCloudApi = { stop(): Promise<void> };
type DrainProbe = { delay(): Promise<void>; complete(): void };

export function startStandaloneCloudApi(
  config: AppConfig,
): Promise<RunningCloudApi> {
  return startCloudApiRuntime(config);
}

/** Trusted operator entrypoint only. The normal CLI cannot select shared mode. */
export async function startSharedCloudApi(
  config: AppConfig,
  infrastructure: SharedResearchInfrastructure,
  drainProbe?: DrainProbe,
): Promise<RunningCloudApi> {
  if (config.runtimeRole !== "cloud-api")
    throw new Error("Shared cloud API role required");
  let stop: (() => Promise<void>) | undefined;
  let idleFailed = false;
  const shared = await startSharedResearchProcess(
    config,
    infrastructure,
    () => {
      idleFailed = true;
      if (stop)
        void stop().catch(() => {
          process.exitCode = 1;
        });
    },
  );
  try {
    const running = await startCloudApiRuntime(config, shared, drainProbe);
    stop = running.stop;
    if (idleFailed) await stop();
    return running;
  } catch (error) {
    shared.lifetime.markUncertain();
    await shared.database.close().catch(() => undefined);
    throw error;
  }
}

async function startCloudApiRuntime(
  config: AppConfig,
  shared?: SharedResearchProcess,
  drainProbe?: DrainProbe,
): Promise<RunningCloudApi> {
  if (config.runtimeRole !== "cloud-api") {
    throw new Error("The cloud API requires APP_RUNTIME_ROLE=cloud-api.");
  }
  const s3 =
    config.objectStoreMode === "s3"
      ? new S3Client({ region: config.awsRegion })
      : undefined;
  const sqs =
    config.queueMode === "sqs"
      ? new SQSClient({ region: config.awsRegion })
      : undefined;
  if (config.awsDevDurability === "enabled") {
    await verifyAwsDevDurability({
      s3: s3!,
      sqs: sqs!,
      bucket: config.transcriptBucket!,
      queueUrl: config.jobQueueUrl!,
      region: config.awsRegion,
    });
  }
  await mkdir(config.dataDir, { recursive: true });
  if (config.runtimeMode === "managed-local") {
    const rootInfo = await lstat(config.dataDir);
    if (
      !rootInfo.isDirectory() ||
      rootInfo.isSymbolicLink() ||
      (rootInfo.mode & 0o077) !== 0
    )
      throw new Error(
        "Managed Research requires a private non-symlink data directory (0700)",
      );
  }
  const pilot = config.runtimeMode === "mac-pilot";
  const registrationMail =
    pilot && config.cloudAuthMode === "browser" && process.env.PILOT_ENV_FILE
      ? smtpRegistrationMail(
          await readPrivateEnvFile(process.env.PILOT_ENV_FILE),
        )
      : undefined;
  const localObjects = pilot || config.runtimeMode === "managed-local";
  if (pilot && (await pilotBackupGateIsActive(config.pilotObjectRoot!))) {
    throw new Error(
      "Mac pilot cannot start while the backup write gate is active",
    );
  }
  if (localObjects) {
    await mkdir(config.pilotObjectRoot!, { recursive: true, mode: 0o700 });
    const objectRootInfo = await lstat(config.pilotObjectRoot!);
    if (
      !objectRootInfo.isDirectory() ||
      objectRootInfo.isSymbolicLink() ||
      (objectRootInfo.mode & 0o077) !== 0
    ) {
      throw new Error(
        "Local transcript root must be a private non-symlink directory (0700)",
      );
    }
  }
  let databaseInput: CloudDatabaseInput;
  if (shared) {
    databaseInput = shared.database;
  } else if (pilot) {
    databaseInput = createPostgresDatabase(config.pilotPgUrl!);
  } else if (config.cloudDatabaseMode === "postgres") {
    const ssl =
      config.databaseSslMode === "disable"
        ? false
        : {
            rejectUnauthorized: config.databaseSslMode === "verify-full",
            ...(config.databaseCaCertPath
              ? { ca: readFileSync(config.databaseCaCertPath, "utf8") }
              : {}),
          };
    databaseInput = createPostgresCloudDatabase({
      ...(config.databaseUrl
        ? { connectionString: config.databaseUrl }
        : {
            host: config.databaseHost!,
            port: config.databasePort!,
            database: config.databaseName!,
            user: config.databaseUsername!,
            password: config.databasePassword!,
          }),
      ssl,
    });
  } else {
    databaseInput = new PGlite(join(config.dataDir, "cloud-catalog"));
  }
  const database = asCloudDatabase(databaseInput);
  if (pilot && !shared) {
    // Legacy pilot mode always refuses a shared target before DDL
    // or accepting traffic. Legacy pilot mode is never the shared runtime.
    await assertStandalonePilotCatalog(database);
  }
  if (!shared) await runCloudMigrations(databaseInput);

  const deployedLanguageServiceRegistry = new LanguageServiceRegistry([
    createAwsTranslationProviderAdapterFactory({
      region: config.awsRegion,
      ...(config.awsTranslateTerminology
        ? { terminologyName: config.awsTranslateTerminology }
        : {}),
    }),
    ...(config.transcriptBucket
      ? [
          createAwsTranscribeProviderAdapterFactory({
            region: config.awsRegion,
            storageBucket: config.transcriptBucket,
            operationStore: new DatabaseAwsTranscribeOperationStore(database),
          }),
        ]
      : []),
  ]);
  const catalogSigningKey = config.localModelCatalogSigningPrivateKeyBase64
    ? loadEd25519PrivateKey(config.localModelCatalogSigningPrivateKeyBase64)
    : undefined;
  const catalogSigner =
    catalogSigningKey && config.localModelCatalogSigningKeyId
      ? {
          keyId: config.localModelCatalogSigningKeyId,
          sign: async (payload: Uint8Array) =>
            signBytes(null, Buffer.from(payload), catalogSigningKey).toString(
              "base64",
            ),
        }
      : undefined;
  const languageServices = new LanguageServiceControlPlane(
    database,
    () => new Date(),
    catalogSigner,
  );
  await languageServices.synchronizeDeployedProviders(
    deployedLanguageServiceRegistry.list(),
  );
  await languageServices.synchronizeLocalModelSources([
    {
      id: "argos-package-index",
      adapter: "argos-package-index",
      sourceUrl:
        "https://raw.githubusercontent.com/argosopentech/argospm-index/main/index.json",
      state: "disabled",
      refreshIntervalHours: 24,
      version: 1,
    },
  ]);

  const transcriptBucket = config.transcriptBucket!;
  const objectStore = localObjects
    ? new MeteredLocalObjectStore(config.pilotObjectRoot!)
    : s3
      ? new S3TranscriptObjectStore(s3, transcriptBucket)
      : new MemoryTranscriptObjectStore();
  const uploadUrlIssuer = localObjects
    ? new LocalStagedUploadUrlIssuer(
        config.cloudAuthMode === "browser"
          ? `${config.browserPublicOrigin!}/cloud-api/`
          : `http://${config.cloudApiHost}:${config.cloudApiPort}/`,
        config.localSigningSecret!,
      )
    : s3
      ? new S3StagedUploadUrlIssuer(s3, transcriptBucket)
      : new MemoryStagedUploadUrlIssuer();
  const localModelOperationStore = new CloudDatabaseLocalModelOperationStore(
    database,
  );
  const localModelRunner = new DurableLocalModelOperationRunner(
    localModelOperationStore,
    new ContentAddressedImmutableArtifactStore(
      new TranscriptImmutableByteObjectStore(objectStore),
    ),
    new HttpArgosSourceAdapter(),
    new ArgosLocalModelCatalog({
      sourceUrl:
        "https://raw.githubusercontent.com/argosopentech/argospm-index/main/index.json",
      runtimeFamily: "argos-translate",
      signer: catalogSigner ?? {
        keyId: "catalog-signing-unconfigured",
        sign: async () => {
          throw new Error("catalog_signing_unconfigured");
        },
      },
    }),
  );
  let pilotAdmission: ReturnType<typeof pilotQueuePolicy>;
  try {
    pilotAdmission = pilotQueuePolicy(
      config,
      process.env.PILOT_PEOPLE_PRODUCER_SUBJECT,
    );
  } catch (error) {
    await database.close();
    throw error;
  }
  const hostedProjectCreation = hostedProjectCreationPolicy(
    config,
    process.env.PILOT_PEOPLE_PRODUCER_SUBJECT,
  );
  const catalog = new SharedProjectCatalog(
    database,
    objectStore,
    () => new Date(),
    uploadUrlIssuer,
    pilotAdmission,
    shared?.broker,
    hostedProjectCreation,
  );
  if (config.runtimeMode === "managed-local") {
    const authorization = process.env.MANAGED_RESEARCH_AUTHORIZATION;
    if (!authorization || authorization !== config.workerAuthorization) {
      await database.close();
      throw new Error(
        "Managed Research requires matching private proxy and worker identities.",
      );
    }
    await bootstrapManagedResearch(catalog, authorization);
  }
  const publicNetwork =
    config.pilotPublicAuthMode === "vera"
      ? publicClientKey(config.trustedProxyPeers)
      : undefined;
  const peopleProducerSubject = pilot
    ? process.env.PILOT_PEOPLE_PRODUCER_SUBJECT
    : undefined;
  /** The VERA Administrator: one configured account, never a project role. */
  const administratorSubject =
    peopleProducerSubject &&
    config.cognitoIssuer &&
    scopedSubject(config.cognitoIssuer, peopleProducerSubject)
      ? peopleProducerSubject
      : undefined;
  const browserAuth =
    config.cloudAuthMode === "browser"
      ? createBrowserAuth({
          publicOrigin: config.browserPublicOrigin!,
          trustedProxyPeers: config.trustedProxyPeers,
          publicClientKey: publicNetwork,
          ...(administratorSubject
            ? { producerSubject: administratorSubject }
            : {}),
          provider: createCognitoProvider({
            issuer: config.cognitoIssuer!,
            domain: config.cognitoDomain!,
            clientId: config.cognitoClientId!,
            clientSecret: config.cognitoClientSecret!,
            callbackUrl: config.browserCallbackUrl!,
            logoutUrl: config.browserLogoutUrl!,
          }),
          ...(config.discordSignInEnabled
            ? {
                discordProvider: createDiscordProvider({
                  clientId: config.discordClientId!,
                  clientSecret: config.discordClientSecret!,
                  callbackUrl: config.discordCallbackUrl!,
                }),
              }
            : {}),
          catalog,
          sessionIdleMs: config.browserSessionIdleMs,
          sessionAbsoluteMs: config.browserSessionAbsoluteMs,
          ...(process.env.PILOT_SIGN_INS_FILE
            ? {
                sessionVault: createFileSessionVault({
                  path: process.env.PILOT_SIGN_INS_FILE,
                  keyMaterial: config.cognitoClientSecret!,
                }),
              }
            : {}),
        })
      : undefined;
  const disk = pilot
    ? new DiskSpaceMonitor(
        config.pilotObjectRoot!,
        config.diskPauseBelowMb * 1024 * 1024,
      )
    : undefined;
  const gate = localObjects
    ? new PilotWriteGate(config.pilotObjectRoot!, disk)
    : undefined;
  const counters = new OperatorCounters();
  // One person or project has one allowance across the public and owner sites.
  const usage = browserAuth ? new UsageControl() : undefined;
  const ingressGuard =
    config.pilotPublicAuthMode !== "vera" &&
    config.cloudflareAccessTeamDomain &&
    config.cloudflareAccessAud
      ? createCloudflareAccessGuard(
          cloudflareAccessVerifier({
            teamDomain: config.cloudflareAccessTeamDomain,
            audience: config.cloudflareAccessAud,
          }),
        )
      : undefined;
  const jobQueue = sqs
    ? new SqsJobQueue({
        queueUrl: config.jobQueueUrl!,
        region: config.awsRegion,
        client: sqs,
      })
    : undefined;
  const releaseVideoProvider = config.youtubeApiKey
    ? new YouTubeReleaseVideoProvider(config.youtubeApiKey)
    : undefined;
  const youtubeComments = new YouTubeComments(
    database,
    config.youtubeApiKey
      ? youtubeCommentReader(config.youtubeApiKey)
      : undefined,
  );
  const apiDependencies: CloudApiDependencies = {
    youtubeComments,
    ...(registrationMail ? { registrationMail } : {}),
    ...(releaseVideoProvider ? { releaseVideoProvider } : {}),
    ...(administratorSubject
      ? { accountCreatorSubject: administratorSubject }
      : {}),
    ...(shared ? { sharedAdmission: shared.lifetime } : {}),
    ...(browserAuth ? { browserAuth } : {}),
    ...(publicNetwork ? { publicClientKey: publicNetwork } : {}),
    ...(pilot && browserAuth && process.env.PILOT_HOME
      ? {
          plannedDowntime: new PlannedDowntime(
            process.env.PILOT_HOME,
            administratorSubject,
          ),
        }
      : {}),
    ...(ingressGuard ? { ingressGuard } : {}),
    counters,
    ...(usage ? { usage } : {}),
    catalog,
    languageServices,
    ...(config.speechToTextProvider === "whisper-cpp"
      ? {
          transcribePublicAudio: createLibraryAudioTranscriber({
            executable: config.whisperCppPath,
            modelPath: config.whisperCppModelPath!,
            modelName: config.whisperCppModelName!,
          }),
        }
      : {}),
    localModelArtifactDownloads: {
      issue: async (input) => {
        const stored = objectStore.head
          ? await objectStore.head(input.mirroredArtifactId)
          : await objectStore.get(input.mirroredArtifactId);
        if (
          !stored ||
          stored.sha256 !== input.artifactSha256 ||
          ("byteSize" in stored ? stored.byteSize : stored.bytes.byteLength) !==
            input.artifactByteSize
        ) {
          throw new Error("local_model_artifact_integrity_mismatch");
        }
        const expiresInSeconds = 300;
        const expiresAt = new Date(
          Date.now() + expiresInSeconds * 1_000,
        ).toISOString();
        const issued = await uploadUrlIssuer.issueGetUrl({
          objectKey: stored.key,
          objectVersionId: stored.versionId,
          projectId: null,
          expiresInSeconds,
        });
        const apiOrigin = (
          config.publicApiOrigin ??
          `http://${config.cloudApiHost}:${config.cloudApiPort}`
        ).replace(/\/$/u, "");
        return {
          downloadUrl: issued.startsWith("memory-download:")
            ? `${apiOrigin}/api/local-model-catalog/${encodeURIComponent(input.catalogReleaseId)}/versions/${encodeURIComponent(input.versionId)}/artifact?expiresAt=${encodeURIComponent(expiresAt)}`
            : issued,
          expiresAt,
        };
      },
      read: async (input) => {
        const metadata = objectStore.head
          ? await objectStore.head(input.mirroredArtifactId)
          : undefined;
        if (
          !metadata ||
          metadata.sha256 !== input.artifactSha256 ||
          metadata.byteSize !== input.artifactByteSize
        ) {
          throw new Error("local_model_artifact_integrity_mismatch");
        }
        const stored = await objectStore.getBounded(
          input.mirroredArtifactId,
          metadata.versionId,
          input.artifactByteSize,
        );
        if (
          !stored ||
          stored.sha256 !== input.artifactSha256 ||
          stored.bytes.byteLength !== input.artifactByteSize
        ) {
          throw new Error("local_model_artifact_integrity_mismatch");
        }
        return { bytes: stored.bytes, contentType: stored.contentType };
      },
    },
    languageServiceRegistry: deployedLanguageServiceRegistry,
    verifyActiveTranscriptArtifacts:
      objectStore instanceof MemoryTranscriptObjectStore,
    ...(config.publicApiOrigin
      ? { publicApiOrigin: config.publicApiOrigin }
      : {}),
    authenticate: browserAuth
      ? (request) => browserAuth.authenticate(request)
      : config.cloudAuthMode === "cognito"
        ? createCognitoSessionProvider<FastifyRequest>({
            configuration: {
              userPoolId: config.cognitoUserPoolId!,
              clientId: config.cognitoClientId!,
              issuer: `https://cognito-idp.${config.awsRegion}.amazonaws.com/${config.cognitoUserPoolId!}`,
            },
            getAuthorizationHeader: (request) => request.headers.authorization,
          }).authenticate
        : authenticateDevBearer,
    videoMetadataProvider: config.youtubeApiKey
      ? new YouTubeDataApiDurationMetadataProvider(
          new YouTubeOEmbedMetadataProvider(),
          config.youtubeApiKey,
        )
      : new YouTubeOEmbedMetadataProvider(),
    ...(localObjects && uploadUrlIssuer instanceof LocalStagedUploadUrlIssuer
      ? {
          localArtifacts: {
            store: objectStore,
            issuer: uploadUrlIssuer,
            objectRoot: config.pilotObjectRoot!,
            ...(gate ? { gate } : {}),
          },
        }
      : {}),
    ...(config.youtubeApiKey
      ? {
          youtubeSearchBudget: new SqlYouTubeSearchBudget(
            database,
            config.youtubeApiKey,
            config.youtubeDailySearchLimit,
          ),
          sourceSearchProviders: {
            youtube: new YouTubeDataApiSearchProvider(config.youtubeApiKey),
          },
        }
      : {}),
    queueDeliveryRequired: Boolean(jobQueue),
    ...(() => {
      const translationProvider = createTranslationProvider({
        mode:
          config.translationProvider === "aws-translate"
            ? "aws-translate"
            : "disabled",
        region: config.awsRegion,
        ...(config.awsTranslateTerminology
          ? { terminologyName: config.awsTranslateTerminology }
          : {}),
      });
      return translationProvider ? { translationProvider } : {};
    })(),
  };
  // Off unless configured. A person's id means the same thing to both services
  // only on the shared catalog, so nothing else may switch this on (#287).
  if (config.authoringPort !== undefined && !shared) {
    await database.close();
    throw new Error("Authoring addresses require the shared catalog.");
  }
  const authoring =
    config.authoringPort !== undefined && browserAuth
      ? {
          port: config.authoringPort,
          secret: await readFrontDoorSecret(
            config.authoringFrontDoorSecretFile!,
          ),
          throughTunnel: config.authoringThroughTunnel,
          people: Object.freeze([...config.authoringPeople]),
        }
      : undefined;
  const authoringResearch =
    config.authoringResearchPort !== undefined && authoring && shared
      ? createAuthoringResearchApi({
          database,
          catalog,
          secret: authoring.secret,
          sharedAdmission: shared.lifetime,
          ...(apiDependencies.localArtifacts && {
            localArtifacts: apiDependencies.localArtifacts,
          }),
          cutMedia: clipFootageMedia(config),
        })
      : undefined;
  const app = createCloudApi({
    ...apiDependencies,
    ...(authoring && browserAuth
      ? { authoring: { ...authoring, sessions: browserAuth.frontDoor } }
      : {}),
  });

  const awaitingPilotUpdate = guardPilotRelease(
    app,
    pilot ? process.env.PILOT_RELEASE_PENDING_FILE : undefined,
  );
  if (authoringResearch)
    guardPilotRelease(
      authoringResearch,
      process.env.PILOT_RELEASE_PENDING_FILE,
    );

  const localModelWorkerId = randomUUID();
  let localModelPumpActive = false;
  const pumpLocalModelOperations = async () => {
    if (localModelPumpActive) return;
    localModelPumpActive = true;
    try {
      const work = async () => {
        if (await awaitingPilotUpdate()) return;
        const now = new Date();
        await localModelOperationStore.recoverExpiredLeases(
          now.toISOString(),
          25,
        );
        for (const source of await localModelRunner.discoverDueSources(10)) {
          const active = await database.query(
            `SELECT 1 FROM local_model_operations
         WHERE source_id = $1 AND kind = 'refresh_source'
           AND state IN ('queued', 'running') LIMIT 1`,
            [source.id],
          );
          if (active.rows[0]) continue;
          const enablingActor = await database.query<{ actor_id: string }>(
            `SELECT actor_id FROM language_service_command_receipts
         WHERE command_type = 'update_local_model_source'
           AND response_json->>'id' = $1
         ORDER BY created_at DESC LIMIT 1`,
            [source.id],
          );
          const actorId = enablingActor.rows[0]?.actor_id;
          if (!actorId) continue;
          await localModelOperationStore.enqueue({
            id: randomUUID(),
            kind: "refresh_source",
            idempotencyKey: `scheduled:${source.id}:${now.toISOString().slice(0, 13)}`,
            createdBy: actorId,
            createdAt: now.toISOString(),
            sourceId: source.id,
          });
        }
        const queued = await database.query<{ id: string }>(
          `SELECT id FROM local_model_operations
       WHERE state = 'queued' ORDER BY created_at, id LIMIT 1`,
        );
        if (queued.rows[0]) {
          await localModelRunner.run(queued.rows[0].id, localModelWorkerId);
        }
      };
      if (shared) await shared.lifetime.run("materializer", work);
      else await work();
    } catch (error) {
      app.log.error(
        { error: error instanceof Error ? error.message : "unknown error" },
        "Local-model operation pump failed; durable work remains recoverable.",
      );
    } finally {
      localModelPumpActive = false;
    }
  };
  const localModelPumpTimer = setInterval(
    () => void pumpLocalModelOperations(),
    2_000,
  );
  void pumpLocalModelOperations();

  let pdfPreparationRunning: Promise<void> | undefined;
  const pumpPdfPreparation = () => {
    if (pdfPreparationRunning) return;
    const work = async () => {
      if (await awaitingPilotUpdate()) return;
      await catalog.library.runPdfPreparationOnce(preparePdfPage);
    };
    pdfPreparationRunning = (
      shared ? shared.lifetime.run("materializer", work) : work()
    )
      .catch(() => {
        app.log.warn(
          "PDF preparation pump failed; durable work remains recoverable.",
        );
      })
      .finally(() => {
        pdfPreparationRunning = undefined;
      });
  };
  const pdfPreparationTimer = setInterval(pumpPdfPreparation, 1_000);
  pumpPdfPreparation();

  let queuePumpActive = false;
  const pumpJobQueue = async () => {
    if (!jobQueue || queuePumpActive) return;
    queuePumpActive = true;
    try {
      const work = async () => {
        if (await awaitingPilotUpdate()) return;
        await pumpJobQueueOnce(jobQueue, catalog);
      };
      if (shared) await shared.lifetime.run("materializer", work);
      else await work();
    } catch (error) {
      app.log.error(
        { error: error instanceof Error ? error.message : "unknown error" },
        "Job queue dispatch failed; the database-backed job remains pending.",
      );
    } finally {
      queuePumpActive = false;
    }
  };
  const queuePumpTimer = jobQueue
    ? setInterval(() => void pumpJobQueue(), 2_000)
    : undefined;
  void pumpJobQueue();

  const releaseMaintenance = new ReleaseMetadataMaintenance(
    database,
    releaseVideoProvider,
  );
  let releaseMaintenanceRunning: Promise<void> | undefined;
  const pumpReleaseMetadata = () => {
    if (releaseMaintenanceRunning) return;
    const work = async () => {
      if (await awaitingPilotUpdate()) return;
      try {
        await releaseMaintenance.sweep();
      } finally {
        await youtubeComments.sweep();
      }
    };
    releaseMaintenanceRunning = (
      shared ? shared.lifetime.run("materializer", work) : work()
    )
      .catch(() => {
        app.log.warn(
          "Release metadata maintenance failed; expired details remain hidden.",
        );
      })
      .finally(() => {
        releaseMaintenanceRunning = undefined;
      });
  };
  const releaseMaintenanceTimer = setInterval(pumpReleaseMetadata, 60_000);
  pumpReleaseMetadata();

  const mailStop = new AbortController();
  let mailRunning: Promise<void> | undefined;
  let mailTimer: ReturnType<typeof setInterval> | undefined;
  const mailOrigin = config.browserPublicOrigin;
  if (registrationMail && mailOrigin && administratorSubject) {
    const requests = catalog.accountRegistrationRequests;
    const pumpMail = () => {
      if (mailRunning || mailStop.signal.aborted) return;
      const work = async () => {
        if (await awaitingPilotUpdate()) return;
        const owner = await requests.mailOwner();
        if (owner)
          await deliverRegistrationMail(
            requests,
            owner,
            owner.email,
            owner.displayName ?? "The VERA account owner",
            mailOrigin,
            registrationMail,
            mailStop.signal,
          );
      };
      mailRunning = (
        shared ? shared.lifetime.run("materializer", work) : work()
      )
        .catch(() => {
          app.log.warn("The VERA email queue could not be checked.");
        })
        .finally(() => {
          mailRunning = undefined;
        });
    };
    app.addHook("onReady", async () => {
      mailTimer = setInterval(pumpMail, 5_000);
      pumpMail();
    });
  }

  const stopPumps = () => {
    clearInterval(localModelPumpTimer);
    clearInterval(pdfPreparationTimer);
    clearInterval(releaseMaintenanceTimer);
    if (queuePumpTimer) clearInterval(queuePumpTimer);
    clearInterval(mailTimer);
    mailStop.abort();
  };
  app.addHook("onClose", async () => {
    shared?.lifetime.beginDrain();
    stopPumps();
    try {
      await releaseMaintenanceRunning;
      await pdfPreparationRunning;
      await mailRunning;
      await shared?.lifetime.waitForIdle();
    } finally {
      jobQueue?.destroy();
      try {
        await database.close();
      } finally {
        s3?.destroy();
      }
    }
  });

  const peopleTokenFile = pilot
    ? process.env.PILOT_PEOPLE_TOKEN_FILE
    : undefined;
  const people =
    peopleTokenFile &&
    peopleProducerSubject &&
    browserAuth &&
    config.cognitoIssuer &&
    config.browserPublicOrigin &&
    config.pilotPublicAuthMode === "vera"
      ? {
          token: await readPilotPeopleToken(peopleTokenFile),
          issuer: config.cognitoIssuer,
          publicOrigin: config.browserPublicOrigin,
          protocol: 2 as const,
          producerSubject: peopleProducerSubject,
          catalog,
          ...(pilotAdmission ? { queue: catalog } : {}),
          sessions: browserAuth,
          releasePending: awaitingPilotUpdate,
        }
      : undefined;

  // Opt in only on the Mac pilot. Never select local authentication by
  // request Host, path or headers on the listener that cloudflared targets.
  const ownerPort = process.env.PILOT_OWNER_PORT;
  const pilotHome = process.env.PILOT_HOME;
  function createOwnerListener(port: number) {
    if (
      !pilot ||
      !browserAuth ||
      !pilotHome ||
      !peopleProducerSubject ||
      !config.cognitoIssuer ||
      config.pilotPublicAuthMode !== "vera" ||
      !apiDependencies.localArtifacts
    )
      throw new Error(
        "PILOT_OWNER_PORT requires the browser Mac pilot, private home and configured Producer.",
      );
    const origin = `http://127.0.0.1:${port}`;
    const issuer = new LocalStagedUploadUrlIssuer(
      origin + "/",
      config.localSigningSecret!,
    );
    // Same database and objects, but issue download links for this listener.
    const ownerCatalog = new SharedProjectCatalog(
      database,
      objectStore,
      () => new Date(),
      issuer,
      pilotAdmission,
      shared?.broker,
      hostedProjectCreation,
    );
    const entry = createOwnerEntry({
      catalog: ownerCatalog,
      issuer: config.cognitoIssuer,
      subject: peopleProducerSubject,
      port,
      publicPort: config.cloudApiPort,
      operatorPort: config.operatorPort,
      authoringAvailable: authoring !== undefined,
      // This entry has no password, so it keeps shorter limits than hosted
      // sign-in.
      sessionIdleMs: Math.min(config.browserSessionIdleMs, 30 * 60_000),
      sessionAbsoluteMs: Math.min(
        config.browserSessionAbsoluteMs,
        8 * 60 * 60_000,
      ),
    });
    const listener = createCloudApi({
      ...apiDependencies,
      ...entry.auth,
      publicClientKey: undefined,
      ...(authoring
        ? { authoring: { ...authoring, sessions: entry.frontDoor } }
        : {}),
      catalog: ownerCatalog,
      publicApiOrigin: origin,
      localArtifacts: { ...apiDependencies.localArtifacts, issuer },
    });
    guardPilotRelease(listener, process.env.PILOT_RELEASE_PENDING_FILE);
    return {
      listener,
      port,
      writeLauncher: () => entry.writeLauncher(pilotHome),
    };
  }
  const owner =
    ownerPort === undefined
      ? undefined
      : createOwnerListener(Number(ownerPort));
  try {
    if (browserAuth) {
      // Neither browser listener mounts the local agent.
      await registerWebApp(app, resolve("dist/web"));
    }
    await app.listen({ host: config.cloudApiHost, port: config.cloudApiPort });
    if (owner) {
      await registerWebApp(owner.listener, resolve("dist/web"));
      await owner.listener.listen({ host: "127.0.0.1", port: owner.port });
      await owner.writeLauncher();
    }
    if (authoringResearch)
      await authoringResearch.listen({
        host: "127.0.0.1",
        port: config.authoringResearchPort!,
      });
  } catch (error) {
    await authoringResearch?.close();
    await owner?.listener.close();
    await app.close();
    throw error;
  }
  // Loopback-only operator listener for status, backups and restore drills.
  // The Cloudflare tunnel must only ever target CLOUD_API_PORT.
  const operator = pilot
    ? createOperatorApi({
        ...(shared ? { sharedAdmission: shared.lifetime } : {}),
        port: config.operatorPort,
        ...(gate ? { gate } : {}),
        ...(disk ? { disk } : {}),
        ...(people ? { people } : {}),
        counters,
        publicPort: config.cloudApiPort,
        pilotPublicAuthMode: config.pilotPublicAuthMode,
        checkDatabase: () => database.query("SELECT 1"),
        ...(authoring
          ? {
              checkAuthoring: () =>
                askAuthoring(authoring.port, authoring.secret),
            }
          : {}),
        ...(process.env.PILOT_RELEASE_COMMIT
          ? { release: process.env.PILOT_RELEASE_COMMIT }
          : {}),
        ...(config.browserPublicOrigin
          ? { publicOrigin: config.browserPublicOrigin }
          : {}),
      })
    : undefined;
  if (operator) {
    try {
      await operator.listen({ host: "127.0.0.1", port: config.operatorPort });
    } catch (error) {
      await authoringResearch?.close();
      await owner?.listener.close();
      await app.close();
      throw error;
    }
  }
  let closing: Promise<void> | undefined;
  const stopResources = async () => {
    stopPumps();
    await drainProbe?.delay();
    // All listeners share the same durable lifetime. Close private ingress
    // before closing the public listener and its database pool.
    await operator?.close();
    await authoringResearch?.close();
    await owner?.listener.close();
    await app.close();
  };
  const stop = () =>
    (closing ??= shared
      ? shared.lifetime.drain(stopResources)
      : stopResources());
  const onSignal = () => {
    void stop().then(
      () => {
        drainProbe?.complete();
        process.exitCode = 0;
      },
      () => {
        process.exitCode = 1;
      },
    );
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, onSignal);
  app.log.info(
    `Cloud API listening on ${config.publicApiOrigin ?? `http://${config.cloudApiHost}:${config.cloudApiPort}`}`,
  );

  return {
    stop: async () => {
      try {
        await stop();
      } finally {
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
      }
    },
  };
}

function loadEd25519PrivateKey(value: string): KeyObject {
  const key = createPrivateKey(Buffer.from(value, "base64").toString("utf8"));
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Local-model catalog signing requires an Ed25519 key.");
  }
  return key;
}
