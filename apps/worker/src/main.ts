import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { loadConfig } from "@research-video/config";
import {
  durationSeconds,
  LanguageServiceControlPlane,
} from "@research-video/catalog/language-services";
import { createPostgresCloudDatabase } from "@research-video/db-cloud";
import {
  openLocalDatabase,
  runLocalMigrations,
} from "@research-video/db-local";
import { createMediaAcquisitionProvider } from "@research-video/media";
import { createLocalAlignmentProvider } from "@research-video/providers/alignment-local";
import { createCaptionProvider } from "@research-video/providers/captions-local";
import { LanguageServiceRegistry } from "@research-video/providers/language-service-registry";
import {
  createAwsTranscribeProviderAdapterFactory,
  DatabaseAwsTranscribeOperationStore,
} from "@research-video/providers/speech-aws-transcribe";
import {
  createSpeechToTextProvider,
  createSpeechTranslationProvider,
} from "@research-video/providers/speech-whisper-cpp";
import { createEd25519CatalogVerifier } from "@research-video/providers/cloud-local-model-catalog";
import { LocalArgosModelManager } from "@research-video/providers/local-argos-model-manager";
import { SqliteLocalArgosModelStore } from "@research-video/providers/local-argos-model-store-sqlite";
import { checkAwsTranslationLanguagePair } from "@research-video/providers/translation-aws";
import { CloudManagedArgosTranslationProvider } from "@research-video/providers/translation-argos-cloud-managed";

import {
  HttpTranscriptPublicationClient,
  PaidServiceDeniedError,
  createTranscriptPipelineExecutor,
} from "./pipeline.ts";
import {
  ClaimingProjectKeywordScanWorker,
  HttpProjectKeywordScanControlPlane,
  ProjectKeywordScanWorkerService,
} from "./keyword-scan.ts";
import { HttpClaimedTranslationClient } from "./translation-cloud.ts";
import type { TranscriptTimingSink } from "./transcript-timing.ts";
import { sweepAbandonedTranscriptionScratch } from "./transcription-scratch-sweeper.ts";
import {
  ClaimingWordTimingWorker,
  HttpWordTimingControlPlane,
} from "./word-timing.ts";
import {
  ClaimingTranscriptionWorker,
  HttpTranscriptionWorkerControlPlane,
  TranscriptionWorkerService,
} from "./worker.ts";

const config = loadConfig();

if (!config.workerAuthorization) {
  process.stdout.write(
    "Worker standby: set WORKER_AUTHORIZATION to claim shared transcription jobs.\n",
  );
} else {
  const baseUrl =
    config.publicApiOrigin ??
    `http://${config.cloudApiHost}:${config.cloudApiPort}`;
  let localArgosDatabase: ReturnType<typeof openLocalDatabase> | undefined;
  let localTranslation: CloudManagedArgosTranslationProvider | undefined;
  if (
    config.argosSidecarPath &&
    Object.keys(config.localModelCatalogTrustRoots).length > 0
  ) {
    await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
    localArgosDatabase = openLocalDatabase(
      join(config.dataDir, "local-model-runtime.sqlite"),
    );
    runLocalMigrations(localArgosDatabase);
    const manager = new LocalArgosModelManager({
      rootDirectory: join(config.dataDir, "local-models"),
      store: new SqliteLocalArgosModelStore(localArgosDatabase),
      verifier: createEd25519CatalogVerifier(
        config.localModelCatalogTrustRoots,
      ),
      supportedRuntimeVersions: config.argosRuntimeVersions,
    });
    await manager.sweep(new Date().toISOString());
    localTranslation = new CloudManagedArgosTranslationProvider({
      baseUrl,
      authorizationProvider: {
        authorizationHeader: async () => config.workerAuthorization!,
      },
      manager,
      executable: config.argosSidecarPath,
    });
    await localTranslation.initialize().catch(() => {
      process.stderr.write(
        "Local translation catalog is not currently available; verified cached models will be retried when translation is needed.\n",
      );
    });
  }
  const heartbeatIntervalMs = Math.max(
    1_000,
    Math.floor((config.workerLeaseSeconds * 1_000) / 3),
  );
  const keywordScanWorker = new ClaimingProjectKeywordScanWorker(
    new HttpProjectKeywordScanControlPlane({
      baseUrl,
      authorization: config.workerAuthorization,
      leaseSeconds: config.workerLeaseSeconds,
    }),
    { heartbeatIntervalMs },
  );

  const media = createMediaAcquisitionProvider({
    mode: config.mediaProvider,
    ytDlpPath: config.ytDlpPath,
  });
  const speechToText =
    config.speechToTextProvider === "whisper-cpp"
      ? createSpeechToTextProvider({
          mode: "whisper-cpp",
          executable: config.whisperCppPath,
          modelPath: config.whisperCppModelPath!,
          modelName: config.whisperCppModelName!,
        })
      : undefined;
  const speechTranslation = await createSpeechTranslationProvider(config);
  const alignment = config.wordTimingPython
    ? await createLocalAlignmentProvider({
        python: config.wordTimingPython,
        ffmpeg: config.ffmpegPath,
      })
    : undefined;
  const captions = createCaptionProvider({
    mode: config.captionProvider,
    ytDlpPath: config.ytDlpPath,
  });
  const cloudOperationDatabase =
    config.cloudDatabaseMode === "postgres" && config.transcriptBucket
      ? createPostgresCloudDatabase({
          ...(config.databaseUrl
            ? { connectionString: config.databaseUrl }
            : {
                host: config.databaseHost!,
                port: config.databasePort!,
                database: config.databaseName!,
                user: config.databaseUsername!,
                password: config.databasePassword!,
              }),
          ssl:
            config.databaseSslMode === "disable"
              ? false
              : {
                  rejectUnauthorized: config.databaseSslMode === "verify-full",
                  ...(config.databaseCaCertPath
                    ? {
                        ca: readFileSync(config.databaseCaCertPath, "utf8"),
                      }
                    : {}),
                },
        })
      : undefined;
  const transcriptionProviders = new LanguageServiceRegistry(
    cloudOperationDatabase && config.transcriptBucket
      ? [
          createAwsTranscribeProviderAdapterFactory({
            region: config.awsRegion,
            storageBucket: config.transcriptBucket,
            operationStore: new DatabaseAwsTranscribeOperationStore(
              cloudOperationDatabase,
            ),
          }),
        ]
      : [],
  );
  const languageServiceOperations = cloudOperationDatabase
    ? new LanguageServiceControlPlane(cloudOperationDatabase)
    : undefined;
  const timing: TranscriptTimingSink | undefined =
    process.env.VERA_TRANSCRIPT_TIMINGS === "1"
      ? (sample) =>
          process.stdout.write(
            JSON.stringify({ transcriptTiming: sample }) + "\n",
          )
      : undefined;
  const shutdown = new AbortController();
  let transcriptionWorker: ClaimingTranscriptionWorker;
  let wordTimingWorker: ClaimingWordTimingWorker | undefined;
  {
    const controlPlane = new HttpTranscriptionWorkerControlPlane({
      baseUrl,
      authorization: config.workerAuthorization,
      executionLocation: config.workerExecutionLocation,
      leaseSeconds: config.workerLeaseSeconds,
    });
    const publication = new HttpTranscriptPublicationClient({
      baseUrl,
      authorization: config.workerAuthorization,
    });
    const scratchRoot = join(config.dataDir, "jobs", "transcription-scratch");
    await sweepAbandonedTranscriptionScratch(scratchRoot);
    const execute = createTranscriptPipelineExecutor({
      ...(captions ? { captions } : {}),
      ...(media ? { media } : {}),
      ...(speechToText ? { speechToText } : {}),
      speechTranslation,
      ...(alignment ? { alignment } : {}),
      resolveCloudSpeechToText: async (providerId, context) => {
        if (
          !cloudOperationDatabase ||
          !languageServiceOperations ||
          !context.grantId
        )
          throw new PaidServiceDeniedError();
        const operation = {
          operationId: context.operationId,
          jobId: context.operationId,
          projectId: context.projectId,
          providerId,
          service: "transcription" as const,
          grantId: context.grantId,
          attempt: context.attempt,
          policySnapshot: context.policy,
          inputMode: "direct_upload" as const,
        };
        const state = await cloudOperationDatabase.query<{
          region?: string;
          protected_credential_reference?: string;
          duration_ms?: string | number | null;
        }>(
          `SELECT configuration.region,
                  configuration.protected_credential_reference,
                  item.duration_ms
           FROM language_service_providers provider
           LEFT JOIN language_service_provider_server_configurations configuration
             ON configuration.provider_id = provider.id
           JOIN cloud_provider_launch_grants launch_grant
             ON launch_grant.provider_id = provider.id
            AND launch_grant.service = provider.service
           JOIN jobs job ON job.id = $3 AND job.project_id = $4 AND job.kind = 'transcription'
           JOIN transcription_batches batch
             ON batch.id::text = job.payload->>'batchId' AND batch.project_id = job.project_id
            AND batch.transcription_grant_id = launch_grant.id AND batch.created_by = launch_grant.account_id
            AND (launch_grant.project_id = batch.project_id OR launch_grant.project_id IS NULL)
           LEFT JOIN transcription_batch_items item
             ON item.job_id = job.id AND item.batch_id = batch.id
           WHERE provider.id = $1 AND provider.service = 'transcription'
             AND launch_grant.id = $2
             `,
          [providerId, context.grantId, context.operationId, context.projectId],
        );
        if (!state.rows[0]) throw new PaidServiceDeniedError();
        const startOperation = {
          ...operation,
          // Prefer the duration measured from the downloaded audio; the
          // batch item's duration is only known for some sources.
          estimatedQuantity:
            context.audioSeconds ??
            durationSeconds(Number(state.rows[0].duration_ms)),
          quantityMeasured: context.audioSeconds !== undefined,
        };
        await languageServiceOperations.checkProviderOperation(startOperation);
        let adapter;
        try {
          adapter = transcriptionProviders.resolveTranscription(providerId, {
            region: state.rows[0]?.region ?? config.awsRegion,
            ...(state.rows[0]?.protected_credential_reference
              ? {
                  protectedCredentialReference:
                    state.rows[0].protected_credential_reference,
                }
              : {}),
          });
        } catch {
          return undefined;
        }
        if (adapter && context.start)
          await languageServiceOperations.beginProviderOperation(
            startOperation,
          );
        return adapter;
      },
      finishCloudSpeechToText: async (outcome) =>
        languageServiceOperations!.finishProviderOperation({
          ...outcome,
          cleanup: outcome.cleanup ?? "completed",
        }),
      cloudTranslationCapability: (providerId, source, target) =>
        providerId === "amazon-translate"
          ? checkAwsTranslationLanguagePair(source, target)
          : undefined,
      claimedTranslation: new HttpClaimedTranslationClient({
        baseUrl,
        authorization: config.workerAuthorization,
      }),
      ...(localTranslation ? { translation: localTranslation } : {}),
      publication,
      scratchRoot,
    });
    transcriptionWorker = new ClaimingTranscriptionWorker(
      controlPlane,
      execute,
      undefined,
      {
        heartbeatIntervalMs,
        visibilitySeconds: config.workerLeaseSeconds,
        ...(timing ? { timing } : {}),
      },
    );
    if (alignment && media)
      wordTimingWorker = new ClaimingWordTimingWorker({
        controlPlane: new HttpWordTimingControlPlane({
          baseUrl,
          authorization: config.workerAuthorization,
          leaseSeconds: config.workerLeaseSeconds,
        }),
        media,
        alignment: async () => alignment,
        scratchRoot,
        heartbeatIntervalMs,
        signal: shutdown.signal,
        ...(timing ? { timing } : {}),
      });
  }

  if (config.workerMode === "once") {
    const [keywordScanResult, transcriptionResult] = await Promise.all([
      keywordScanWorker.runOnce(),
      transcriptionWorker.runOnce(),
    ]);
    const wordTimingResult = (await wordTimingWorker?.runOnce()) ?? "disabled";
    process.stdout.write(
      `Worker run completed: transcription ${transcriptionResult}; keyword scan ${keywordScanResult}; word timing ${wordTimingResult}.\n`,
    );
  } else {
    const stop = () => shutdown.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const transcriptionService = new TranscriptionWorkerService(
      transcriptionWorker,
      {
        concurrency: config.workerConcurrency,
        idlePollMs: config.workerPollIntervalMs,
        errorBackoffMs: config.workerErrorBackoffMs,
        onUnexpectedError: () => {
          // Worker control-plane exceptions may contain credentials or
          // private endpoints; do not print raw exceptions to shared logs.
          process.stderr.write("Worker loop error; retrying.\n");
        },
      },
    );
    const wordTimingService = wordTimingWorker
      ? new TranscriptionWorkerService(wordTimingWorker, {
          idlePollMs: config.workerPollIntervalMs,
          errorBackoffMs: config.workerErrorBackoffMs,
          onUnexpectedError: () => {
            process.stderr.write("Word timing worker loop error; retrying.\n");
          },
        })
      : undefined;
    const keywordScanService = new ProjectKeywordScanWorkerService(
      keywordScanWorker,
      {
        idlePollMs: config.workerPollIntervalMs,
        errorBackoffMs: config.workerErrorBackoffMs,
        onUnexpectedError: () => {
          process.stderr.write("Keyword scan worker loop error; retrying.\n");
        },
      },
    );
    process.stdout.write(
      `Worker service started (one keyword-scan lane, ${wordTimingService ? "one" : "no"} word-timing lane and ${config.workerConcurrency} concurrent ${config.workerExecutionLocation} transcription lane(s)).\n`,
    );
    const [keywordSummary, summary] = await Promise.all([
      keywordScanService.run(shutdown.signal),
      transcriptionService.run(shutdown.signal),
      wordTimingService?.run(shutdown.signal),
    ]);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    process.stdout.write(
      `Worker service stopped: ${summary.processed} processed, ${summary.failed} failed, ${summary.leaseLost} lease-lost, ${summary.unexpectedErrors} loop errors.\n`,
    );
    process.stdout.write(
      `Keyword scan service stopped: ${keywordSummary.processed} processed, ${keywordSummary.failed} failed, ${keywordSummary.leaseLost} lease-lost, ${keywordSummary.unexpectedErrors} loop errors.\n`,
    );
  }
  localArgosDatabase?.close();
  await cloudOperationDatabase?.close();
}
