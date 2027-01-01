import {
  startSharedResearchProcess,
  type SharedResearchInfrastructure,
} from "./shared-research-runtime.ts";
import { assertStandalonePilotCatalog } from "../../packages/db-cloud/src/maintenance.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { Pool } from "pg";
import { z } from "zod";
import { SharedProjectCatalog } from "@research-video/catalog";
import type { AuthenticatedActor } from "@research-video/contracts";
import { ConnectionAffineDatabase } from "@research-video/db-cloud";
import { LocalTranscriptObjectStore } from "@research-video/storage";
import {
  createMediaAcquisitionProvider,
  SpawnMediaCommandRunner,
} from "@research-video/media";
import { createLocalAlignmentProvider } from "@research-video/providers/alignment-local";
import { createCaptionProvider } from "@research-video/providers/captions-local";
import {
  createSpeechToTextProvider,
  createSpeechTranslationProvider,
} from "@research-video/providers/speech-whisper-cpp";
import { pilotQueuePolicy, type loadConfig } from "@research-video/config";
import {
  clipFootageMedia,
  remakeClipFootage,
} from "../../apps/cloud-api/src/clip-footage.ts";
import { DiskSpaceMonitor } from "../../apps/cloud-api/src/pilot-operations.ts";
import {
  ClipFootageWorker,
  inTurn,
} from "../../apps/worker/src/clip-footage.ts";
import { createWorkerFailureLog } from "../../apps/worker/src/failure-log.ts";
import {
  createTranscriptPipelineExecutor,
  type TranscriptPublicationClient,
} from "../../apps/worker/src/pipeline.ts";
import { createTranscriptStepLog } from "../../apps/worker/src/step-log.ts";
import {
  SpeechLaneRequiredError,
  WorkerControlPlaneError,
  ClaimingTranscriptionWorker,
  TranscriptionWorkerService,
  type ClaimingWorkerRunner,
  type TranscriptionWorkerControlPlane,
} from "../../apps/worker/src/worker.ts";
import {
  ClaimingWordTimingWorker,
  type WordTimingControlPlane,
} from "../../apps/worker/src/word-timing.ts";
import { createClipTimingSchedule } from "../../apps/worker/src/word-timing-schedule.ts";
import {
  ClaimingProjectKeywordScanWorker,
  ProjectKeywordScanWorkerError,
  type ProjectKeywordScanControlPlane,
} from "../../apps/worker/src/keyword-scan.ts";
import { sweepAbandonedTranscriptionScratch } from "../../apps/worker/src/transcription-scratch-sweeper.ts";
import { pilotApiIsOrigin } from "./reachability.ts";
import { withPilotWorkerWrite } from "./worker-gate.ts";

type Config = ReturnType<typeof loadConfig>;

export function pilotProducerSubject(config: Config, subject?: string) {
  const prefix = `cognito:${config.cognitoIssuer}#`;
  if (
    !config.cognitoIssuer ||
    !subject?.startsWith(prefix) ||
    !z.uuid().safeParse(subject.slice(prefix.length)).success
  )
    throw new Error("Configure the pilot Producer for the current issuer.");
  if (
    config.workerExecutionLocation !== "local" ||
    config.translationProvider !== "disabled" ||
    !["disabled", "whisper-cpp"].includes(config.speechToTextProvider)
  )
    throw new Error(
      "The pilot worker requires local transcription and disabled translation.",
    );
  return subject;
}

// One adapter per lane. No bearer, worker HTTP route or signed URL leaves this process.
export function createPilotWorkerAdapter(
  catalog: SharedProjectCatalog,
  actor: AuthenticatedActor,
  write: <T>(action: () => Promise<T>) => Promise<T>,
  leaseSeconds: number,
  lane?: "captions" | "speech",
): TranscriptionWorkerControlPlane & TranscriptPublicationClient {
  let upload: { jobId: string; attempt: number; uploadId: string } | undefined;
  return {
    claim: () =>
      write(() =>
        catalog.claimTranscriptionJob(
          actor,
          "local",
          leaseSeconds,
          false,
          true,
          lane,
        ),
      ),
    heartbeat: (id, attempt, stage, progress) =>
      write(async () => {
        const response = await catalog.heartbeatTranscriptionJob(
          actor,
          id,
          attempt,
          leaseSeconds,
          stage,
          progress,
        );
        if (response.status === "cancellation_requested")
          throw new WorkerControlPlaneError(
            "Transcription cancellation was requested.",
            409,
            "transcription_cancellation_requested",
            false,
          );
        return response.lease;
      }),
    recordSourcePlan: (id, attempt, plan) =>
      write(() => catalog.recordTranscriptSourcePlan(actor, id, attempt, plan)),
    observeLanguageEvidence: (id, request) =>
      write(() => catalog.observeWorkerLanguageEvidence(actor, id, request)),
    fail: (id, request) =>
      write(() => catalog.failTranscriptionJob(actor, id, request)),
    ...(lane === "captions"
      ? {
          sendToSpeechLane: (id: string, attempt: number) =>
            write(() =>
              catalog.sendTranscriptionJobToSpeechLane(actor, id, attempt),
            ),
        }
      : {}),
    async createUpload(jobId, input) {
      const grant = await write(() =>
        catalog.createClaimedTranscriptUpload(
          actor,
          jobId,
          input.attempt,
          input,
        ),
      );
      upload = { jobId, attempt: input.attempt, uploadId: grant.uploadId };
      return grant;
    },
    async upload(target, bytes, contentType) {
      if (
        !upload ||
        (contentType !== "application/json" &&
          contentType !== "application/x-subrip")
      )
        throw new Error("Invalid pilot artifact.");
      const { jobId, attempt, uploadId } = upload;
      return write(() =>
        catalog.uploadClaimedTranscriptArtifact(actor, jobId, uploadId, {
          attempt,
          type: target.type,
          objectKey: target.objectKey,
          contentType,
          bytes,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        }),
      );
    },
    keepOriginal: (jobId, input) =>
      write(() => catalog.keepOriginalTranscript(actor, jobId, input)),
    readKeptOriginal: (jobId, attempt) =>
      catalog.readKeptOriginalForJob(actor, jobId, attempt),
    finalize: (jobId, { attempt, ...input }) =>
      write(() => catalog.finalizeTranscript(actor, input, { jobId, attempt })),
  };
}

/** Word timing over the same in-process boundary and backup fence. */
export function createPilotWordTimingAdapter(
  catalog: SharedProjectCatalog,
  actor: AuthenticatedActor,
  write: <T>(action: () => Promise<T>) => Promise<T>,
  leaseSeconds: number,
): WordTimingControlPlane {
  return {
    claim: (savedBefore) =>
      write(() => catalog.claimWordTimingJob(actor, leaseSeconds, savedBefore)),
    heartbeat: (id, attempt) =>
      write(() =>
        catalog.heartbeatWordTimingJob(actor, id, attempt, leaseSeconds),
      ),
    complete: (id, result) =>
      write(() => catalog.completeWordTiming(actor, id, result)),
    fail: (id, failure) =>
      write(() => catalog.failWordTimingJob(actor, id, failure)),
  };
}

/** Keyword scans in-process: artifacts are read and written in the local
 * store, because the catalog's object URLs cannot be fetched from here. */
export function createPilotKeywordScanAdapter(
  catalog: SharedProjectCatalog,
  store: LocalTranscriptObjectStore,
  actor: AuthenticatedActor,
  write: <T>(action: () => Promise<T>) => Promise<T>,
  leaseSeconds: number,
): ProjectKeywordScanControlPlane {
  return {
    claim: () =>
      write(() =>
        catalog.claimProjectKeywordScan(actor, undefined, { leaseSeconds }),
      ),
    getInput: ({ job, attempt }) =>
      catalog.getProjectKeywordScanInput(actor, job.projectId, job.id, {
        attempt,
      }),
    heartbeat: ({ job, attempt }) =>
      write(() =>
        catalog.heartbeatProjectKeywordScan(actor, job.projectId, job.id, {
          attempt,
          leaseSeconds,
        }),
      ),
    createUpload: ({ job, attempt }) =>
      write(() =>
        catalog.createProjectKeywordScanArtifactUpload(
          actor,
          job.projectId,
          job.id,
          { attempt },
        ),
      ),
    upload: (grant, bytes) =>
      write(async () => {
        const stored = await store.put({
          key: grant.objectKey,
          bytes,
          contentType: "application/json",
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
        return stored.versionId;
      }),
    finalize: ({ job }, input) =>
      write(() =>
        catalog.finalizeProjectKeywordScan(actor, job.projectId, job.id, input),
      ),
    fail: ({ job, attempt }, error) =>
      write(() =>
        catalog.failProjectKeywordScan(actor, job.projectId, job.id, {
          attempt,
          error,
        }),
      ),
    async download(target) {
      const stored = await store.get(target.objectKey, target.objectVersionId);
      if (!stored)
        throw new ProjectKeywordScanWorkerError(
          "Transcript artifact download failed.",
          { code: "keyword_scan_transcript_download_failed" },
        );
      return stored.bytes;
    },
  };
}

export async function checkPilotTools(config: Config) {
  const tools = [config.ytDlpPath];
  if (config.speechToTextProvider === "whisper-cpp")
    tools.push(config.whisperCppPath, config.ffmpegPath, config.ffprobePath);
  if (config.wordTimingPython)
    tools.push(config.wordTimingPython, config.ffmpegPath);
  try {
    if (
      config.captionProvider === "disabled" &&
      (config.mediaProvider === "disabled" ||
        config.speechToTextProvider === "disabled")
    )
      throw new Error();
    for (const path of tools) {
      if (!isAbsolute(path)) throw new Error();
      await access(path, constants.X_OK);
    }
    if (config.speechToTextProvider === "whisper-cpp") {
      if (
        !config.whisperCppModelPath ||
        !isAbsolute(config.whisperCppModelPath)
      )
        throw new Error();
      await access(config.whisperCppModelPath, constants.R_OK);
    }
  } catch {
    throw Object.assign(new Error("Local transcription tools unavailable."), {
      code: "pilot_tool_missing",
    });
  }
}

/** Probe inside the existing backup fence, before any catalog write. */
export function pilotWorkerDiskWrite(
  disk: Pick<DiskSpaceMonitor, "paused">,
  fencedWrite: <T>(action: () => Promise<T>) => Promise<T>,
) {
  return <T>(action: () => Promise<T>) =>
    fencedWrite(async () => {
      if (await disk.paused()) throw new Error("Pilot storage unavailable.");
      return action();
    });
}

export async function runPilotWorker(
  config: Config,
  subject: string | undefined,
  home: string,
  allowedToClaim: () => Promise<boolean>,
  sharedInfrastructure?: SharedResearchInfrastructure,
) {
  const identity = pilotProducerSubject(config, subject);
  const root = config.pilotObjectRoot!;
  const shutdown = new AbortController();
  const shared = sharedInfrastructure
    ? await startSharedResearchProcess(config, sharedInfrastructure, () =>
        shutdown.abort(),
      )
    : undefined;
  const pool = shared
    ? undefined
    : new Pool({
        connectionString: config.pilotPgUrl!,
        connectionTimeoutMillis: 5000,
      });
  const stop = () => {
    shared?.lifetime.beginDrain();
    shutdown.abort();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const failureLog = createWorkerFailureLog();
  const reportPollFailure = (error: unknown) =>
    failureLog.report(error, {
      // A poll fails before we have audio or a claimed job.
      stage: "getting the audio",
      stopped: shutdown.signal.aborted,
    });
  const ready = async () =>
    (await allowedToClaim()) &&
    (await pilotApiIsOrigin(
      config.operatorPort,
      config.browserPublicOrigin!,
      config.cloudApiPort,
      fetch,
      reportPollFailure,
    ));
  let terminal = false;
  try {
    if (pool) await assertStandalonePilotCatalog(pool);
    const store = new LocalTranscriptObjectStore(root);
    const catalog = new SharedProjectCatalog(
      shared?.database ?? new ConnectionAffineDatabase(pool!),
      store,
      undefined,
      undefined,
      pilotQueuePolicy(config, identity),
      shared?.broker,
    );
    const user = await catalog.findUserByVerifiedSubject(identity);
    if (!user)
      throw new Error("The pilot Producer must register before transcription.");
    const disk = new DiskSpaceMonitor(
      root,
      config.diskPauseBelowMb * 1024 * 1024,
    );
    const actor = { userId: user.id, externalSubject: identity };
    const write = pilotWorkerDiskWrite(disk, (action) =>
      // The shared claim runner holds its admission across all direct
      // catalog operations, so accepted work can finish after CLOSED.
      pool ? withPilotWorkerWrite(pool, root, action) : action(),
    );
    const scratchRoot = join(home, "transcription-scratch");
    await sweepAbandonedTranscriptionScratch(scratchRoot);
    // yt-dlp locates ffmpeg and ffprobe by name when extracting audio.
    // Only its subprocess receives the additional private tool paths.
    const runner = new SpawnMediaCommandRunner();
    const media = createMediaAcquisitionProvider(
      {
        mode: config.mediaProvider,
        ytDlpPath: config.ytDlpPath,
      },
      {
        run: (executable, args, options) =>
          runner.run(executable, args, {
            ...options,
            environment: {
              HOME: process.env.HOME ?? home,
              LANG: "en_US.UTF-8",
              PATH: [config.ffmpegPath, config.ffprobePath]
                .filter((path) => isAbsolute(path))
                .map((path) => dirname(path))
                .concat(process.env.PATH ?? "/usr/bin:/bin")
                .join(":"),
            },
          }),
      },
    );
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
    const createAlignment = config.wordTimingPython
      ? () =>
          createLocalAlignmentProvider({
            python: config.wordTimingPython!,
            ffmpeg: config.ffmpegPath,
          })
      : undefined;
    const heartbeatIntervalMs = Math.floor(
      (config.workerLeaseSeconds * 1000) / 3,
    );
    const transcriptionLane = (lane?: "captions" | "speech") => {
      const adapter = createPilotWorkerAdapter(
        catalog,
        actor,
        write,
        config.workerLeaseSeconds,
        lane,
      );
      const timing = createTranscriptStepLog(lane ?? "captions");
      const captions = createCaptionProvider(
        { mode: config.captionProvider, ytDlpPath: config.ytDlpPath },
        undefined,
        (durationMs) =>
          timing({
            stage: "caption-direct-download",
            durationMs,
            outcome: "error",
          }),
      );
      const laneMedia =
        lane === "captions"
          ? {
              acquireAuthorizedSource: () =>
                Promise.reject(new SpeechLaneRequiredError()),
            }
          : media;
      return new ClaimingTranscriptionWorker(
        {
          ...adapter,
          claim: async () => ((await ready()) ? adapter.claim() : undefined),
        },
        async (job, context) => {
          await checkPilotTools(config);
          return createTranscriptPipelineExecutor({
            ...(laneMedia ? { media: laneMedia } : {}),
            ...(captions ? { captions } : {}),
            ...(speechToText ? { speechToText } : {}),
            speechTranslation,
            publication: adapter,
            scratchRoot,
          })(job, context);
        },
        undefined,
        { heartbeatIntervalMs, timing },
      );
    };
    // Listening to one video can take an hour. Videos with captions go past it
    // in their own lane (#1179). With no speech model nothing ever listens.
    const lanes: ClaimingWorkerRunner[] =
      media && (speechToText || speechTranslation)
        ? [transcriptionLane("captions"), transcriptionLane("speech")]
        : [transcriptionLane()];
    let timingLane: ClaimingWorkerRunner | undefined;
    if (media && createAlignment) {
      const timing = createPilotWordTimingAdapter(
        catalog,
        actor,
        write,
        config.workerLeaseSeconds,
      );
      const schedule = createClipTimingSchedule();
      timingLane = new ClaimingWordTimingWorker({
        controlPlane: {
          ...timing,
          claim: async (savedBefore) =>
            (await ready()) ? timing.claim(savedBefore) : undefined,
        },
        media,
        alignment: async () => {
          await checkPilotTools(config);
          return createAlignment();
        },
        scratchRoot,
        heartbeatIntervalMs,
        signal: shutdown.signal,
        logFailure: failureLog.report,
        schedule,
      });
      const footage = clipFootageMedia(config);
      if (footage)
        timingLane = inTurn(
          timingLane,
          new ClipFootageWorker({
            schedule,
            claim: async (retryBefore) =>
              (await ready())
                ? write(() =>
                    catalog.claimClipFootageRemake(actor, retryBefore),
                  )
                : undefined,
            make: (remake) =>
              remakeClipFootage(catalog, remake, footage, shutdown.signal),
            complete: (remake) =>
              write(() => catalog.completeClipFootageRemake(actor, remake)),
            stopped: () => shutdown.signal.aborted,
            logFailure: failureLog.report,
          }),
        );
      lanes.push(timingLane);
    }
    // Keyword scans need no media tools, so this lane always runs.
    const scans = createPilotKeywordScanAdapter(
      catalog,
      store,
      actor,
      write,
      config.workerLeaseSeconds,
    );
    lanes.push(
      new ClaimingProjectKeywordScanWorker(
        {
          ...scans,
          claim: async () => ((await ready()) ? scans.claim() : undefined),
        },
        { heartbeatIntervalMs },
      ),
    );
    await Promise.all(
      lanes.map((lane) =>
        new TranscriptionWorkerService(lane, {
          ...(shared ? { sharedAdmission: shared.lifetime } : {}),
          concurrency: 1,
          // Once a minute is often enough to notice that it is 4 am.
          idlePollMs:
            lane === timingLane ? 60_000 : config.workerPollIntervalMs,
          errorBackoffMs: config.workerErrorBackoffMs,
          onUnexpectedError: reportPollFailure,
        }).run(shutdown.signal),
      ),
    );
    terminal = true;
  } finally {
    failureLog.flush();
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    if (shared) {
      if (!terminal) shared.lifetime.markUncertain();
      await shared.lifetime.drain(() => shared.database.close());
    } else {
      await pool!.end();
    }
  }
}
