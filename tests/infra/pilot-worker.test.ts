import { inviteAndAcceptFixtureMember } from "../fixtures/project-membership.ts";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import { LocalTranscriptObjectStore } from "@research-video/storage";
import { loadConfig } from "@research-video/config";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";
import {
  applyAcousticAlignment,
  buildClipLanguageEvidence,
  deriveTranscriptSelection,
} from "@research-video/transcript";
import { createTranscriptPipelineExecutor } from "../../apps/worker/src/pipeline.ts";
import { ClaimingProjectKeywordScanWorker } from "../../apps/worker/src/keyword-scan.ts";
import {
  ClaimingWordTimingWorker,
  type TranscriptAlignmentProvider,
} from "../../apps/worker/src/word-timing.ts";
import { createWorkerFailureLog } from "../../apps/worker/src/failure-log.ts";
import { DiskSpaceMonitor } from "../../apps/cloud-api/src/pilot-operations.ts";
import {
  ClaimingTranscriptionWorker,
  SpeechLaneRequiredError,
} from "../../apps/worker/src/worker.ts";
import * as maintenance from "../../packages/db-cloud/src/maintenance.ts";
import {
  createPilotKeywordScanAdapter,
  createPilotWordTimingAdapter,
  createPilotWorkerAdapter,
  checkPilotTools,
  pilotProducerSubject,
  pilotWorkerDiskWrite,
  runPilotWorker,
} from "../../scripts/pilot-host/worker.ts";

it.each(["readiness probe", "unexpected poll"] as const)(
  "logs and flushes repeated %s failures from the running pilot worker",
  async (source) => {
    const root = await mkdtemp(join(tmpdir(), "vera-worker-poll-"));
    const issuer = "https://issuer.example.test";
    const subject = `cognito:${issuer}#${randomUUID()}`;
    const config = {
      ...loadConfig({}),
      cognitoIssuer: issuer,
      browserPublicOrigin: "https://research.example.test",
      pilotObjectRoot: root,
      workerPollIntervalMs: 11,
      workerErrorBackoffMs: 23,
    };
    const existingListeners = process.listeners("SIGTERM");
    // The keyword lane would interleave its own polls with the ones counted
    // here; hold it until the worker is told to stop.
    let releaseScanLane = () => {};
    vi.spyOn(
      ClaimingProjectKeywordScanWorker.prototype,
      "runOnce",
    ).mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseScanLane = () => resolve("idle");
        }),
    );
    const stopWorker = () => {
      process
        .listeners("SIGTERM")
        .find((listener) => !existingListeners.includes(listener))?.("SIGTERM");
      releaseScanLane();
    };
    const error = new TypeError("Fixture fetch failed", {
      cause: Object.assign(new Error("Fixture connection refused"), {
        code: "ECONNREFUSED",
      }),
    });
    vi.spyOn(maintenance, "assertStandalonePilotCatalog").mockResolvedValue();
    const now = new Date().toISOString();
    vi.spyOn(
      SharedProjectCatalog.prototype,
      "findUserByVerifiedSubject",
    ).mockResolvedValue({
      id: randomUUID(),
      externalSubject: subject,
      handle: "pilot_fixture",
      displayName: "Pilot Fixture",
      preferredLanguage: "en",
      createdAt: now,
      updatedAt: now,
    });
    const claim = vi.spyOn(
      SharedProjectCatalog.prototype,
      "claimTranscriptionJob",
    );
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const delay = vi.spyOn(globalThis, "setTimeout");
    let polls = 0;
    const fetcher = vi.spyOn(globalThis, "fetch").mockRejectedValue(error);
    try {
      await runPilotWorker(config, subject, root, async () => {
        if (++polls === 3) setImmediate(stopWorker);
        if (source === "unexpected poll") throw error;
        return true;
      });
      expect(polls).toBe(3);
      expect(fetcher).toHaveBeenCalledTimes(
        source === "readiness probe" ? 3 : 0,
      );
      expect(claim).not.toHaveBeenCalled();
      const intervals = delay.mock.calls
        .map(([, ms]) => ms)
        .filter(
          (ms) =>
            ms === config.workerPollIntervalMs ||
            ms === config.workerErrorBackoffMs,
        );
      const expectedInterval =
        source === "readiness probe"
          ? config.workerPollIntervalMs
          : config.workerErrorBackoffMs;
      expect(intervals).toEqual(Array(3).fill(expectedInterval));
      const entry = {
        time: expect.any(String),
        stage: "getting the audio",
        reason: "lost contact with Research",
      };
      expect(
        write.mock.calls.map(([line]) => JSON.parse(String(line))),
      ).toEqual([entry, { ...entry, repeated: 2 }]);
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("requires the configured issuer, exact Producer UUID and local providers", async () => {
  const issuer =
    "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Example";
  const identity = `cognito:${issuer}#${randomUUID()}`;
  const config = { ...loadConfig({}), cognitoIssuer: issuer };
  expect(pilotProducerSubject(config, identity)).toBe(identity);
  for (const bad of [
    undefined,
    identity + "oops",
    identity.replace("Example", "Other"),
  ])
    expect(() => pilotProducerSubject(config, bad)).toThrow("Producer");
  expect(() =>
    pilotProducerSubject(
      { ...config, workerExecutionLocation: "hosted" },
      identity,
    ),
  ).toThrow("local");
  await expect(
    checkPilotTools({
      ...config,
      captionProvider: "yt-dlp",
      ytDlpPath: process.execPath,
    }),
  ).resolves.toBeUndefined();
});

it("publishes the Producer's fixture through the real local catalog and leaves another submitter queued", async () => {
  const root = await mkdtemp(join(tmpdir(), "vera-270-worker-"));
  const database = await createMigratedCloudTestDatabase();
  try {
    const store = new LocalTranscriptObjectStore(join(root, "objects"));
    const catalog = new SharedProjectCatalog(database, store);
    const owner = { userId: randomUUID(), externalSubject: "fixture:owner" };
    const other = { userId: randomUUID(), externalSubject: "fixture:other" };
    await catalog.registerUser(owner, "Pilot Owner", "pilot_owner");
    await catalog.registerUser(other, "Other User", "other_user");
    const project = await catalog.createProject(owner, {
      name: "Pilot fixture",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      other.userId,
      "researcher",
    );
    const submit = (actor: typeof owner, id: string) =>
      catalog.addVideo(
        actor,
        project.id,
        {
          youtubeVideoId: id,
          title: "Fixture",
          canonicalUrl: "https://www.youtube.com/watch?v=" + id,
          sourceLanguage: "en",
          durationMs: 60000,
        },
        { automaticLocalProcessing: true },
      );
    await submit(other, "OtherVideo1");
    const video = await submit(owner, "OwnerVideo1");
    let writes = 0;
    const adapter = createPilotWorkerAdapter(
      catalog,
      owner,
      async (action) => {
        writes++;
        return action();
      },
      120,
    );
    expect(
      await catalog.producerTranscriptionCounts(owner.externalSubject),
    ).toEqual({ queued: 1, running: 0 });
    const scratchRoot = join(root, "scratch");
    const vtt = await readFile(
      new URL("../fixtures/transcripts/auto-word-timed.vtt", import.meta.url),
    );
    const alignment: TranscriptAlignmentProvider = {
      align: async ({ transcript, segmentIds }) =>
        applyAcousticAlignment(transcript, {
          artifactId: `sha256:${"a".repeat(64)}`,
          tokens: transcript.tokens
            .filter(({ segmentId }) => segmentIds.includes(segmentId))
            .map(({ id, startMs = 0 }) => ({
              tokenId: id,
              status: "acoustic",
              startMs: startMs + 20,
              endMs: startMs + 150,
            })),
        }),
    };
    const media = {
      acquireAuthorizedSource: async (videoId: string, scratch: string) => {
        const scratchPath = join(scratch, "audio.flac");
        await writeFile(scratchPath, "fixture");
        return {
          videoId,
          scratchPath,
          byteSize: 7,
          format: "flac" as const,
          provider: "fixture",
          contentSha256: "0".repeat(64),
        };
      },
    };
    const worker = new ClaimingTranscriptionWorker(
      adapter,
      createTranscriptPipelineExecutor({
        scratchRoot,
        publication: adapter,
        media,
        captions: {
          discover: async () => [
            {
              id: "english:auto",
              language: "en",
              kind: "automatic",
              translatable: false,
              downloadAccess: "available",
            },
          ],
          acquire: async (videoId, track, scratch) => {
            const path = join(scratch, "captions.vtt");
            await writeFile(path, vtt);
            return {
              videoId,
              track,
              path,
              format: "vtt",
              byteSize: vtt.length,
              provider: "fixture",
            };
          },
        },
      }),
    );
    expect(await worker.runOnce()).toBe("processed");
    expect(await readdir(scratchRoot)).toEqual([]);
    expect(writes).toBeGreaterThan(5);
    expect(await worker.runOnce()).toBe("idle");
    expect(
      await catalog.producerTranscriptionCounts(owner.externalSubject),
    ).toEqual({ queued: 0, running: 0 });
    expect(
      (await database.query("SELECT video_id FROM transcript_versions")).rows,
    ).toEqual([{ video_id: video.id }]);

    // Captions are live. A clip logged from them is timed later, through the
    // same fenced, in-process catalog.
    const captions = await catalog.readPublishedClipEvidenceTracks(
      owner,
      project.id,
      "OwnerVideo1",
    );
    const line = captions.english.segments[0]!;
    const words = captions.english.tokens.filter(
      ({ segmentId }) => segmentId === line.id,
    );
    const selection = deriveTranscriptSelection({
      transcript: captions.english,
      anchor: { segmentId: line.id, tokenId: words[0]!.id },
      focus: { segmentId: line.id, tokenId: words.at(-1)!.id },
    });
    const logClip = () =>
      catalog.createHostedClipCandidate(owner, project.id, {
        transcriptVersionId: captions.transcriptVersionId,
        clip: {
          idempotencyKey: "queue:pilot-timing",
          video: {
            youtubeVideoId: "OwnerVideo1",
            canonicalUrl: "https://www.youtube.com/watch?v=OwnerVideo1",
            title: "Fixture",
          },
          selection,
          languageEvidence: buildClipLanguageEvidence({
            original: captions.original!,
            english: captions.english,
            startMs: selection.transcriptStartMs,
            endMs: selection.transcriptEndMs,
          }),
          notes: "",
          tags: [],
        },
      });
    const privateDetails = [
      "/Users/fixture/private/audio.wav",
      "https://private.example.test/audio",
      "synthetic-private-token",
    ];
    const log: string[] = [];
    let firstTimingAttempt = true;
    const timingWorker = new ClaimingWordTimingWorker({
      controlPlane: createPilotWordTimingAdapter(
        catalog,
        owner,
        async (action) => {
          writes++;
          return action();
        },
        120,
      ),
      media,
      alignment: async () => {
        if (firstTimingAttempt) {
          firstTimingAttempt = false;
          throw new Error(privateDetails.join(" "));
        }
        return alignment;
      },
      scratchRoot,
      heartbeatIntervalMs: 40_000,
      logFailure: createWorkerFailureLog((line) => log.push(line)).report,
    });
    expect(await timingWorker.runOnce()).toBe("idle");
    const logged = await logClip();
    expect(await timingWorker.runOnce()).toBe("failed");
    const stored = await database.query<{ id: string }>(
      "SELECT id, state, payload FROM jobs WHERE kind = 'word_timing'",
    );
    expect(stored.rows).toEqual([
      {
        id: expect.any(String),
        state: "queued",
        payload: expect.objectContaining({
          lastError: {
            attempt: 1,
            code: "word_timing_failed",
            retryable: true,
            failedAt: expect.any(String),
          },
        }),
      },
    ]);
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0]!)).toMatchObject({
      jobId: stored.rows[0]!.id,
      attempt: 1,
      stage: "timing the words",
      reason: "timing tool refused or crashed",
    });
    for (const detail of privateDetails) {
      expect(log[0]).not.toContain(detail);
      expect(JSON.stringify(stored.rows)).not.toContain(detail);
    }
    const writesBeforeTiming = writes;
    expect(await timingWorker.runOnce()).toBe("processed");
    expect(await timingWorker.runOnce()).toBe("idle");
    expect(writes).toBe(writesBeforeTiming + 3);
    expect(await readdir(scratchRoot)).toEqual([]);
    expect(
      (await catalog.getClipCandidate(owner, project.id, logged.id)).selection,
    ).toMatchObject({
      timingPrecision: "word",
      exportStartMs: selection.exportStartMs + 20,
    });
    // The video's own transcript is untouched.
    expect(
      (
        await catalog.readPublishedEnglishTranscript(
          owner,
          project.id,
          "OwnerVideo1",
        )
      ).transcriptVersionId,
    ).toBe(captions.transcriptVersionId);

    // Queued scans are claimed and finished without any HTTP object URL.
    await catalog.createProjectKeyword(owner, project.id, {
      label: "closely",
      idempotencyKey: "pilot-scan",
    });
    const scanWorker = new ClaimingProjectKeywordScanWorker(
      createPilotKeywordScanAdapter(
        catalog,
        store,
        owner,
        async (action) => action(),
        120,
      ),
    );
    const scanResults: string[] = [];
    do scanResults.push(await scanWorker.runOnce());
    while (scanResults.at(-1) === "processed");
    expect(scanResults.at(-1)).toBe("idle");
    expect(scanResults.length).toBeGreaterThan(1);
    expect(
      await catalog.getProjectKeywordScanSummary(owner, project.id, video.id),
    ).toMatchObject({ status: "current", occurrenceCount: 1 });
    await submit(owner, "ToolsGone01");
    const missing = new ClaimingTranscriptionWorker(adapter, async () =>
      checkPilotTools({
        ...loadConfig({}),
        captionProvider: "yt-dlp",
        ytDlpPath: join(root, "private-missing-path"),
      }),
    );
    expect(await missing.runOnce()).toBe("failed");
    const failed = (
      await database.query(
        "SELECT * FROM transcription_batch_items WHERE state='failed'",
      )
    ).rows;
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      error_code: "pilot_tool_missing",
      error_retryable: true,
    });
    await submit(owner, "GoneVideo01");
    const unavailable = new ClaimingTranscriptionWorker(
      adapter,
      createTranscriptPipelineExecutor({
        scratchRoot,
        publication: adapter,
        captions: {
          discover: async () => {
            throw new Error("Private stderr: " + root);
          },
          acquire: async () => {
            throw new Error("Unexpected acquisition");
          },
        },
      }),
    );
    expect(await unavailable.runOnce()).toBe("failed");
    const result = await database.query(
      "SELECT error_message, error_retryable FROM transcription_batch_items WHERE error_code='worker_execution_failed'",
    );
    expect(result.rows).toEqual([
      {
        error_message: expect.stringContaining("source availability"),
        error_retryable: true,
      },
    ]);
    expect(JSON.stringify(failed)).not.toContain(root);
    expect(
      (await catalog.claimTranscriptionJob(owner, "local", 120))?.job,
    ).toBeDefined();
  } finally {
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it("publishes captioned videos while one without captions waits for speech", async () => {
  const root = await mkdtemp(join(tmpdir(), "vera-1179-lanes-"));
  const database = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      database,
      new LocalTranscriptObjectStore(join(root, "objects")),
    );
    const owner = { userId: randomUUID(), externalSubject: "fixture:owner" };
    await catalog.registerUser(owner, "Pilot Owner", "pilot_owner");
    const project = await catalog.createProject(owner, { name: "Lanes" });
    for (const id of ["NoCaptions1", "HasCaption1", "HasCaption2"])
      await catalog.addVideo(
        owner,
        project.id,
        {
          youtubeVideoId: id,
          title: id,
          canonicalUrl: "https://www.youtube.com/watch?v=" + id,
          sourceLanguage: "en",
          durationMs: 60000,
        },
        { automaticLocalProcessing: true },
      );
    const vtt = await readFile(
      new URL("../fixtures/transcripts/auto-word-timed.vtt", import.meta.url),
    );
    const adapter = createPilotWorkerAdapter(
      catalog,
      owner,
      (action) => action(),
      120,
      "captions",
    );
    const listened = vi.fn(() => Promise.reject(new SpeechLaneRequiredError()));
    const captionsLane = new ClaimingTranscriptionWorker(
      adapter,
      createTranscriptPipelineExecutor({
        scratchRoot: join(root, "scratch"),
        publication: adapter,
        media: { acquireAuthorizedSource: listened },
        speechToText: {
          checkLanguageSupport: () => ({
            state: "supported",
            provider: "fixture",
            operation: "speech_to_text",
            sourceLanguage: "en",
          }),
          detectLanguage: async () => "en",
          transcribe: async () => {
            throw new Error("The captions lane must not transcribe.");
          },
        },
        captions: {
          discover: async (id) =>
            id === "NoCaptions1"
              ? []
              : [
                  {
                    id: "english:auto",
                    language: "en",
                    kind: "automatic",
                    translatable: false,
                    downloadAccess: "available",
                  },
                ],
          acquire: async (videoId, track, scratch) => {
            const path = join(scratch, "captions.vtt");
            await writeFile(path, vtt);
            return {
              videoId,
              track,
              path,
              format: "vtt",
              byteSize: vtt.length,
              provider: "fixture",
            };
          },
        },
      }),
    );
    // The first video in line has no captions. It goes back once, unfailed.
    expect(await captionsLane.runOnce()).toBe("sent-to-speech");
    expect(listened).toHaveBeenCalledTimes(1);
    expect(
      (
        await database.query(
          `SELECT bi.state, j.state AS job, j.payload->'speechLane' AS lane,
             (SELECT count(*)::int FROM worker_leases) AS leases
           FROM jobs j JOIN transcription_batch_items bi ON bi.job_id = j.id
           WHERE j.payload->>'youtubeVideoId' = 'NoCaptions1'`,
        )
      ).rows,
    ).toEqual([{ state: "queued", job: "queued", lane: true, leases: 0 }]);
    expect(await captionsLane.runOnce()).toBe("processed");
    expect(await captionsLane.runOnce()).toBe("processed");
    expect(await captionsLane.runOnce()).toBe("idle");

    const speech = createPilotWorkerAdapter(
      catalog,
      owner,
      (action) => action(),
      120,
      "speech",
    );
    const claim = await speech.claim();
    expect(claim?.job.payload).toMatchObject({ youtubeVideoId: "NoCaptions1" });
    expect(claim?.lease.attempt).toBe(2);
    expect(await speech.claim()).toBeUndefined();
    expect(speech.sendToSpeechLane).toBeUndefined();
  } finally {
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it("rotates ten real fixture publications across worker restart and refuses unsafe disk claims", async () => {
  const root = await mkdtemp(join(tmpdir(), "vera-277-worker-"));
  const database = await createMigratedCloudTestDatabase();
  try {
    const owner = {
      userId: randomUUID(),
      externalSubject: "fixture:fair-owner",
    };
    const guest = {
      userId: randomUUID(),
      externalSubject: "fixture:fair-guest",
    };
    const policy = {
      producerSubject: owner.externalSubject,
      limits: {
        personOutstanding: 5,
        projectOutstanding: 20,
        personDaily: 10,
        projectDaily: 50,
      },
    };
    let tick = Date.parse("2026-12-14T12:00:00Z");
    const makeCatalog = () =>
      new SharedProjectCatalog(
        database,
        new LocalTranscriptObjectStore(join(root, "objects")),
        () => new Date(tick++),
        undefined,
        policy,
      );
    let catalog = makeCatalog();
    await catalog.registerUser(owner, "Producer");
    await catalog.registerUser(guest, "Researcher");
    const project = await catalog.createProject(owner, {
      name: "Fair fixture",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      guest.userId,
      "researcher",
    );
    for (const [actor, prefix] of [
      [owner, "Owner"],
      [guest, "Guest"],
    ] as const)
      for (let i = 0; i < 5; i++) {
        const id = prefix + String(i).padStart(6, "0");
        await catalog.addVideo(
          actor,
          project.id,
          {
            youtubeVideoId: id,
            canonicalUrl: "https://www.youtube.com/watch?v=" + id,
            title: "Synthetic",
            sourceLanguage: "en",
            durationMs: 60000,
          },
          { automaticLocalProcessing: true },
        );
      }
    // High priority is honored only within the selected person's queue.
    await database.query(
      "UPDATE jobs SET payload = jsonb_set(payload, '{priority}', '\"high\"'::jsonb) WHERE payload->>'youtubeVideoId' = 'Guest000004'",
    );
    const scratchRoot = join(root, "scratch");
    const vtt = await readFile(
      new URL("../fixtures/transcripts/auto-word-timed.vtt", import.meta.url),
    );
    let free = 49;
    let unreadable = false;
    let fenced = 0;
    const disk = new DiskSpaceMonitor(
      root,
      50,
      Date.now,
      async () => {
        if (unreadable) throw new Error("fixture probe failure");
        return free;
      },
      0,
    );
    const write = pilotWorkerDiskWrite(disk, async (action) => {
      fenced++;
      return action();
    });
    const order: string[] = [];
    const makeWorker = (race?: "cancel-first" | "complete-first") => {
      const adapter = createPilotWorkerAdapter(catalog, owner, write, 120);
      const publication = race
        ? {
            ...adapter,
            async finalize(
              jobId: string,
              input: Parameters<typeof adapter.finalize>[1],
            ) {
              const queued = (
                await catalog.pilotTranscriptionQueue(owner.externalSubject)
              ).jobs.find((job) => job.jobId === jobId)!;
              expect(queued.state).toBe("running");
              const command = {
                jobId,
                expectedAttempt: queued.attempt,
                expectedGeneration: queued.generation,
                idempotencyKey: race,
              };
              if (race === "cancel-first") {
                expect(
                  await catalog.cancelPilotTranscription(
                    owner.externalSubject,
                    command,
                  ),
                ).toEqual({ outcome: "canceling" });
                return adapter.finalize(jobId, input);
              }
              const result = await adapter.finalize(jobId, input);
              await expect(
                catalog.cancelPilotTranscription(
                  owner.externalSubject,
                  command,
                ),
              ).rejects.toMatchObject({ statusCode: 409 });
              return result;
            },
          }
        : adapter;
      return {
        adapter,
        worker: new ClaimingTranscriptionWorker(
          adapter,
          createTranscriptPipelineExecutor({
            scratchRoot,
            publication,
            captions: {
              discover: async (videoId) => {
                order.push(videoId);
                return [
                  {
                    id: "english:auto",
                    language: "en",
                    kind: "automatic",
                    translatable: false,
                    downloadAccess: "available",
                  },
                ];
              },
              acquire: async (videoId, track, scratch) => {
                const path = join(scratch, "captions.vtt");
                await writeFile(path, vtt);
                return {
                  videoId,
                  track,
                  path,
                  format: "vtt",
                  byteSize: vtt.length,
                  provider: "fixture",
                };
              },
            },
          }),
        ),
      };
    };
    let lane = makeWorker();
    expect(
      await catalog.producerTranscriptionCounts(owner.externalSubject),
    ).toEqual({ queued: 10, running: 0 });
    await expect(lane.adapter.claim()).rejects.toThrow("storage unavailable");
    unreadable = true;
    free = 100;
    await expect(lane.adapter.claim()).rejects.toThrow("storage unavailable");
    expect(fenced).toBe(2);
    expect(
      await catalog.producerTranscriptionCounts(owner.externalSubject),
    ).toEqual({ queued: 10, running: 0 });
    expect(
      (
        await database.query(
          "SELECT service_ordinal::int AS ordinal FROM pilot_transcription_scheduler",
        )
      ).rows,
    ).toEqual([{ ordinal: 0 }]);
    unreadable = false;
    free = 50;
    for (let i = 0; i < 10; i++) {
      if (i === 3) {
        catalog = makeCatalog();
        lane = makeWorker();
      }
      expect(await lane.worker.runOnce()).toBe("processed");
    }
    expect(order).toEqual([
      "Owner000000",
      "Guest000004",
      "Owner000001",
      "Guest000000",
      "Owner000002",
      "Guest000001",
      "Owner000003",
      "Guest000002",
      "Owner000004",
      "Guest000003",
    ]);
    expect(await lane.worker.runOnce()).toBe("idle");
    expect(
      await catalog.producerTranscriptionCounts(owner.externalSubject),
    ).toEqual({ queued: 0, running: 0 });
    expect(
      (await database.query("SELECT id FROM transcript_versions")).rows,
    ).toHaveLength(10);
    expect(
      (
        await database.query(
          "SELECT * FROM pilot_transcription_admission_events",
        )
      ).rows,
    ).toHaveLength(10);
    expect(
      (
        await database.query(
          "SELECT service_ordinal::int AS ordinal FROM pilot_transcription_scheduler",
        )
      ).rows,
    ).toEqual([{ ordinal: 10 }]);
    expect(await readdir(scratchRoot)).toEqual([]);
    // Exercise both orders at the real publication boundary using the same
    // local adapter and immutable fixture objects, not fabricated job states.
    for (const [race, id, expected] of [
      ["cancel-first", "RaceCancel1", "canceled"],
      ["complete-first", "RaceFinish1", "complete"],
    ] as const) {
      const video = await catalog.addVideo(
        owner,
        project.id,
        {
          youtubeVideoId: id,
          canonicalUrl: "https://www.youtube.com/watch?v=" + id,
          title: "Fixture publication race",
          sourceLanguage: "en",
          durationMs: 60000,
        },
        { automaticLocalProcessing: true },
      );
      const before = (
        await catalog.pilotTranscriptionQueue(owner.externalSubject)
      ).jobs[0]!;
      const outcome = await makeWorker(race).worker.runOnce();
      expect(outcome).toBe(race === "cancel-first" ? "failed" : "processed");
      expect(
        (
          await database.query("SELECT state FROM jobs WHERE id=$1", [
            before.jobId,
          ])
        ).rows,
      ).toEqual([{ state: expected }]);
      expect(
        (
          await database.query(
            "SELECT job_id FROM worker_leases WHERE job_id=$1",
            [before.jobId],
          )
        ).rows,
      ).toEqual([]);
      const versions = (
        await database.query(
          "SELECT id FROM transcript_versions WHERE video_id=$1",
          [video.id],
        )
      ).rows;
      expect(versions).toHaveLength(race === "cancel-first" ? 0 : 1);
      expect(
        (
          await database.query(
            "SELECT state FROM transcription_batch_items WHERE job_id=$1",
            [before.jobId],
          )
        ).rows,
      ).toEqual([
        { state: race === "cancel-first" ? "canceled" : "ready_for_review" },
      ]);
      expect(
        (
          await database.query(
            "SELECT video_id FROM project_videos WHERE project_id=$1 AND video_id=$2",
            [project.id, video.id],
          )
        ).rows,
      ).toHaveLength(1);
      expect(await readdir(scratchRoot)).toEqual([]);
    }
    expect(
      (await database.query("SELECT id FROM transcript_versions")).rows,
    ).toHaveLength(11);
  } finally {
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
