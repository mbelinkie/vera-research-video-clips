import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TranscriptionJobPayloadSchema,
  type AuthenticatedActor,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  buildClipLanguageEvidence,
  deriveTranscriptSelection,
  normalizeWebVttCaption,
} from "@research-video/transcript";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { SharedProjectCatalog } from "./index.ts";

const videoId = "M7lc1UVf-VE";
const databases: Awaited<ReturnType<typeof createMigratedCloudTestDatabase>>[] =
  [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.close()));
});

async function fixture(others: string[] = []) {
  let clock = Date.now();
  const database = await createMigratedCloudTestDatabase();
  databases.push(database);
  const store = new MemoryTranscriptObjectStore();
  const catalog = new SharedProjectCatalog(
    database,
    store,
    () => new Date(clock),
  );
  const worker: AuthenticatedActor = {
    userId: randomUUID(),
    externalSubject: "fixture:worker",
  };
  await catalog.registerUser(worker, "Worker");
  const project = await catalog.createProject(worker, { name: "Foreign" });
  const add = () =>
    catalog.createTranscriptionBatch(worker, {
      projectId: project.id,
      name: "Paste",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          inputIndex: 0,
          input: `https://youtu.be/${videoId}`,
          status: "ready",
          processingNeed: "transcription",
          youtubeVideoId: videoId,
          canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
          title: "Seoul market",
          sourceLanguage: "ko",
        },
        ...others.map((id, index) => ({
          inputIndex: index + 1,
          input: `https://youtu.be/${id}`,
          status: "ready" as const,
          processingNeed: "transcription" as const,
          youtubeVideoId: id,
          canonicalUrl: `https://www.youtube.com/watch?v=${id}`,
          title: "Another video",
        })),
      ],
    });
  const batchId = (await add()).batch.id;
  // The foreign video is first in line.
  await database.query(
    `UPDATE jobs SET created_at = created_at - interval '1 minute'
     WHERE payload->>'youtubeVideoId' = $1`,
    [videoId],
  );
  const claim = async () =>
    (await catalog.claimTranscriptionJob(worker, "local", 120))!;
  const original = await normalizeWebVttCaption({
    contents: new TextEncoder().encode(
      "WEBVTT\n\n00:00.000 --> 00:02.000\n안녕하세요 여러분\n",
    ),
    videoId,
    language: "ko",
    source: "youtube-manual",
    provider: "fixture",
  });
  const keep = async (translatable = true) => {
    const { job, lease } = await claim();
    await catalog.keepOriginalTranscript(worker, job.id, {
      attempt: lease.attempt,
      translatable,
      transcript: original,
    });
    return job.id;
  };
  return {
    catalog,
    database,
    store,
    worker,
    project,
    original,
    add,
    batchId,
    claim,
    keep,
    advance: (ms: number) => (clock += ms),
    move: async (command: "archive" | "restore") =>
      catalog.changeProjectState(worker, project.id, command, {
        expectedVersion: (await catalog.getProject(worker, project.id)).version,
        idempotencyKey: randomUUID(),
      }),
    status: () =>
      catalog.getVideoTranslationStatus(worker, project.id, videoId),
    start: () => catalog.startVideoTranslation(worker, project.id, videoId),
    cancel: () => catalog.cancelVideoTranslation(worker, project.id, videoId),
    kept: () => catalog.readKeptOriginalTranscript(worker, project.id, videoId),
    item: async () =>
      (await catalog.getTranscriptionBatch(worker, project.id, batchId))
        .items[0]!,
  };
}

describe("a foreign video's kept original", () => {
  it("waits for a person instead of failing, and stays readable", async () => {
    const f = await fixture();
    await f.keep();
    expect(await f.status()).toEqual({
      language: "ko",
      languageName: "Korean",
      state: "offered",
    });
    expect(await f.kept()).toEqual(f.original);
    expect((await f.item()).state).toBe("blocked");
    expect((await f.item()).error?.code).toBe("translation_offered");
    // Nobody asked, so nothing may start.
    expect(await f.claim()).toBeUndefined();
  });

  it("translates only once asked, however often the button is pressed", async () => {
    const f = await fixture();
    const jobId = await f.keep();
    expect((await f.start()).state).toBe("waiting");
    expect((await f.start()).state).toBe("waiting");
    const claimed = await f.claim();
    expect(claimed.job.id).toBe(jobId);
    expect(
      TranscriptionJobPayloadSchema.parse(claimed.job.payload)
        .translateToEnglish,
    ).toBe(true);
    expect(
      await f.catalog.readKeptOriginalForJob(
        f.worker,
        jobId,
        claimed.lease.attempt,
      ),
    ).toEqual(f.original);
    f.advance(30_000);
    expect(await f.start()).toEqual({
      language: "ko",
      languageName: "Korean",
      state: "translating",
    });
  });

  it("passes on how far the running translation has got, and forgets it for a retry", async () => {
    const f = await fixture();
    await f.keep();
    await f.start();
    const { job, lease } = await f.claim();
    const beat = (progress?: {
      percent: number;
      reachedMs: number;
      elapsedMs: number;
    }) =>
      f.catalog.heartbeatTranscriptionJob(
        f.worker,
        job.id,
        lease.attempt,
        120,
        "translating",
        progress,
      );
    await beat();
    expect(await f.status()).not.toHaveProperty("progress");
    await beat({ percent: 25, reachedMs: 60_000, elapsedMs: 65_000 });
    f.advance(10_000);
    // Time keeps running between the worker's reports.
    expect((await f.status()).progress).toEqual({
      percent: 25,
      reachedMs: 60_000,
      elapsedMs: 75_000,
    });
    // The worker goes silent and a later attempt takes the job over.
    f.advance(110_000); // Exactly the expiration boundary.
    expect(await f.status()).toEqual({
      language: "ko",
      languageName: "Korean",
      state: "paused",
    });
    const again = await f.claim();
    expect(again.job.id).toBe(job.id);
    expect(again.lease.attempt).toBe(lease.attempt + 1);
    expect((await f.status()).state).toBe("translating");
    expect(await f.status()).not.toHaveProperty("progress");
  });

  it("pauses an archived translation with a live lease and resumes on reclaim", async () => {
    const f = await fixture();
    const jobId = await f.keep();
    await f.start();
    const first = await f.claim();
    const beat = (attempt: number) =>
      f.catalog.heartbeatTranscriptionJob(
        f.worker,
        jobId,
        attempt,
        120,
        "translating",
        { percent: 25, reachedMs: 60_000, elapsedMs: 65_000 },
      );
    const paused = { language: "ko", languageName: "Korean", state: "paused" };
    await beat(first.lease.attempt);
    f.advance(10_000);
    expect(await f.status()).toMatchObject({
      state: "translating",
      progress: { percent: 25, reachedMs: 60_000, elapsedMs: 75_000 },
    });
    await f.move("archive");
    expect(await f.status()).toEqual(paused);
    expect(await f.kept()).toEqual(f.original);
    await expect(beat(first.lease.attempt)).rejects.toMatchObject({
      code: "project_archived",
    });
    await expect(f.start()).rejects.toMatchObject({ code: "project_archived" });
    await expect(f.cancel()).rejects.toMatchObject({
      code: "project_archived",
    });
    const subtitles = {
      format: "srt" as const,
      text: "1\n00:00:00,000 --> 00:00:01,500\nHello everyone\n",
    };
    await expect(
      f.catalog.addEnglishSubtitles(f.worker, f.project.id, videoId, subtitles),
    ).rejects.toMatchObject({ code: "project_archived" });
    f.advance(200_000);
    expect(await f.status()).toEqual(paused);
    expect(await f.claim()).toBeUndefined();
    await f.move("restore");
    expect(await f.status()).toEqual(paused);
    const jobBefore = await f.database.query(
      "SELECT * FROM jobs WHERE id = $1",
      [jobId],
    );
    const objectsBefore = await f.store.list(`projects/${f.project.id}/`);
    expect(await f.start()).toEqual(paused);
    await expect(
      f.catalog.addEnglishSubtitles(f.worker, f.project.id, videoId, subtitles),
    ).rejects.toThrow("Cancel the translation before adding subtitles.");
    expect(
      (await f.database.query("SELECT * FROM jobs WHERE id = $1", [jobId]))
        .rows,
    ).toEqual(jobBefore.rows);
    expect(await f.store.list(`projects/${f.project.id}/`)).toEqual(
      objectsBefore,
    );
    expect(
      (
        await f.database.query(
          "SELECT id FROM transcript_versions WHERE project_id = $1",
          [f.project.id],
        )
      ).rows,
    ).toEqual([]);
    const next = await f.claim();
    expect(next.job.id).toBe(jobId);
    expect(next.lease.attempt).toBe(first.lease.attempt + 1);
    expect(await f.status()).toEqual({ ...paused, state: "translating" });
    await beat(next.lease.attempt);
    expect((await f.status()).progress).toMatchObject({ percent: 25 });
    expect(await f.kept()).toEqual(f.original);
  });

  it("does not revive pre-restore progress until a new heartbeat", async () => {
    const f = await fixture();
    const jobId = await f.keep();
    await f.start();
    const { lease } = await f.claim();
    const beat = () =>
      f.catalog.heartbeatTranscriptionJob(
        f.worker,
        jobId,
        lease.attempt,
        120,
        "translating",
        { percent: 25, reachedMs: 60_000, elapsedMs: 65_000 },
      );
    await beat();
    f.advance(1_000);
    await f.move("archive");
    f.advance(1_000);
    await f.move("restore");
    expect(await f.status()).toEqual({
      language: "ko",
      languageName: "Korean",
      state: "paused",
    });
    expect(await f.claim()).toBeUndefined();
    f.advance(1_000);
    await beat();
    expect(await f.status()).toMatchObject({
      state: "translating",
      progress: { percent: 25, elapsedMs: 65_000 },
    });
  });

  it("pauses a claimed translation whose lease is missing and keeps the request", async () => {
    const f = await fixture();
    const jobId = await f.keep();
    await f.start();
    const first = await f.claim();
    await f.database.query("DELETE FROM worker_leases WHERE job_id = $1", [
      jobId,
    ]);
    expect(await f.status()).toEqual({
      language: "ko",
      languageName: "Korean",
      state: "paused",
    });
    expect((await f.start()).state).toBe("paused");
    const next = await f.claim();
    expect(next.job.id).toBe(jobId);
    expect(next.lease.attempt).toBe(first.lease.attempt + 1);
    expect((await f.status()).state).toBe("translating");
  });

  it("pauses an archived queued request without changing an unrequested offer", async () => {
    const f = await fixture();
    await f.keep();
    await f.move("archive");
    expect((await f.status()).state).toBe("offered");
    await f.move("restore");
    expect((await f.start()).state).toBe("waiting");
    await f.move("archive");
    expect((await f.status()).state).toBe("paused");
    expect(await f.claim()).toBeUndefined();
    await f.move("restore");
    expect((await f.status()).state).toBe("waiting");
  });

  it.each([1, 2])(
    "translates one video of a paused batch and leaves the other %i paused",
    async (count) => {
      const f = await fixture(["aaaaaaaaaaa", "bbbbbbbbbbb"].slice(0, count));
      const jobId = await f.keep();
      const read = () =>
        f.catalog.getTranscriptionBatch(f.worker, f.project.id, f.batchId);
      await f.catalog.controlTranscriptionBatch(
        f.worker,
        f.project.id,
        f.batchId,
        {
          action: "pause_pending",
          expectedVersion: (await read()).batch.version,
        },
      );
      await f.start();
      expect((await read()).batch.dispatchStatus).toBe("paused");
      expect(await f.catalog.listUndispatchedTranscriptionJobs()).toEqual([
        { jobId, executionLocation: "local" },
      ]);
      expect(await f.catalog.markTranscriptionJobDispatched(jobId)).toBe(true);
      expect(
        await f.catalog.markTranscriptionJobQueueDelivered(jobId, "local"),
      ).toBe(true);
      expect((await f.claim()).job.id).toBe(jobId);
      expect(await f.claim()).toBeUndefined();
      expect((await read()).items.slice(1).map(({ state }) => state)).toEqual(
        Array(count).fill("queued"),
      );
    },
  );

  it.each(["waiting", "sent to the worker"])(
    "holds a translation already %s when the batch is paused",
    async (progress) => {
      const f = await fixture();
      const jobId = await f.keep();
      const control = async (action: "pause_pending" | "resume") =>
        f.catalog.controlTranscriptionBatch(f.worker, f.project.id, f.batchId, {
          action,
          expectedVersion: (
            await f.catalog.getTranscriptionBatch(
              f.worker,
              f.project.id,
              f.batchId,
            )
          ).batch.version,
        });
      await f.start();
      if (progress !== "waiting") {
        await f.catalog.markTranscriptionJobDispatched(jobId);
        await f.catalog.markTranscriptionJobQueueDelivered(jobId, "local");
      }
      await control("pause_pending");
      expect((await f.status()).state).toBe("waiting");
      expect(await f.catalog.listUndispatchedTranscriptionJobs()).toEqual([]);
      expect(await f.claim()).toBeUndefined();
      await control("resume");
      expect((await f.claim()).job.id).toBe(jobId);
    },
  );

  it("runs a held translation once it is asked for again", async () => {
    const f = await fixture();
    const jobId = await f.keep();
    await f.start();
    await f.catalog.controlTranscriptionBatch(
      f.worker,
      f.project.id,
      f.batchId,
      {
        action: "pause_pending",
        expectedVersion: (
          await f.catalog.getTranscriptionBatch(
            f.worker,
            f.project.id,
            f.batchId,
          )
        ).batch.version,
      },
    );
    await f.cancel();
    expect(await f.claim()).toBeUndefined();
    await f.start();
    expect((await f.claim()).job.id).toBe(jobId);
  });

  it("shows the offer again, and starts nothing, when the video is added again", async () => {
    const f = await fixture();
    await f.keep();
    const [again] = (await f.add()).items;
    expect(again).toMatchObject({
      state: "blocked",
      error: { code: "translation_offered" },
    });
    expect(await f.claim()).toBeUndefined();
    expect((await f.status()).state).toBe("offered");
  });

  it("is marked as already in the project when YouTube search finds it", async () => {
    const f = await fixture();
    await f.keep();
    expect(
      await f.catalog.findProjectYouTubeMediaIds(f.worker, f.project.id, [
        videoId,
        "aaaaaaaaaaa",
      ]),
    ).toEqual(new Set([videoId]));
  });

  it("looks again at an untranslatable video once it is added again", async () => {
    const f = await fixture();
    const jobId = await f.keep(false);
    const [again] = (await f.add()).items;
    expect(again!.state).toBe("queued");
    // A translator has been set up since.
    expect(await f.keep(true)).toBe(jobId);
    expect((await f.status()).state).toBe("offered");
    expect((await f.item()).state).toBe("blocked");
  });

  it("keeps the original through a failure and a second try", async () => {
    const f = await fixture();
    await f.keep();
    await f.start();
    const { job, lease } = await f.claim();
    await f.catalog.failTranscriptionJob(f.worker, job.id, {
      attempt: lease.attempt,
      code: "transcript_provider_failed",
      message: "Failed.",
      retryable: true,
    });
    expect((await f.status()).state).toBe("failed");
    expect(await f.kept()).toEqual(f.original);
    expect((await f.start()).state).toBe("waiting");
  });

  it("goes back to the offer when canceled, waiting or running", async () => {
    const f = await fixture();
    await f.keep();
    await f.start();
    expect((await f.cancel()).state).toBe("offered");
    await f.start();
    const { job, lease } = await f.claim();
    expect((await f.cancel()).state).toBe("canceling");
    // It can't be asked for again until the worker has let go.
    expect((await f.start()).state).toBe("canceling");
    expect(await f.status()).not.toHaveProperty("progress");
    await expect(
      f.catalog.addEnglishSubtitles(f.worker, f.project.id, videoId, {
        format: "srt",
        text: "1\n00:00:00,000 --> 00:00:01,500\nHello everyone\n",
      }),
    ).rejects.toThrow("still being canceled");
    const beat = await f.catalog.heartbeatTranscriptionJob(
      f.worker,
      job.id,
      lease.attempt,
      120,
      "translating",
    );
    expect(beat.status).toBe("cancellation_requested");
    expect((await f.status()).state).toBe("offered");
    expect(await f.kept()).toEqual(f.original);
    // And it can be asked for again.
    expect((await f.start()).state).toBe("waiting");
    expect((await f.claim()).job.id).toBe(job.id);
  });

  it("stops saying canceling once a silent worker's lease ends", async () => {
    const f = await fixture();
    await f.keep();
    await f.start();
    const silent = await f.claim();
    expect((await f.cancel()).state).toBe("canceling");
    f.advance(119_000);
    expect((await f.status()).state).toBe("canceling");
    // No other worker comes to clear the job away.
    f.advance(2_000);
    expect((await f.status()).state).toBe("offered");
    expect((await f.start()).state).toBe("waiting");
    const next = await f.claim();
    expect(next.job.id).toBe(silent.job.id);
    expect(next.lease.attempt).toBeGreaterThan(silent.lease.attempt);
    // The old worker comes back too late to touch the new translation.
    await expect(
      f.catalog.createClaimedTranscriptUpload(
        f.worker,
        silent.job.id,
        silent.lease.attempt,
        {
          lineageId: randomUUID(),
          version: 1,
          artifactTypes: ["english-normalized"],
        },
      ),
    ).rejects.toThrow("stale or expired");
    await expect(
      f.catalog.heartbeatTranscriptionJob(
        f.worker,
        silent.job.id,
        silent.lease.attempt,
        120,
        "translating",
      ),
    ).rejects.toThrow("stale or expired");
    expect((await f.status()).state).toBe("translating");
  });

  it("takes English subtitles once a silent worker's lease ends", async () => {
    const f = await fixture();
    await f.keep();
    await f.start();
    const silent = await f.claim();
    await f.cancel();
    f.advance(121_000);
    await f.catalog.addEnglishSubtitles(f.worker, f.project.id, videoId, {
      format: "srt",
      text: "1\n00:00:00,000 --> 00:00:01,500\nHello everyone\n",
    });
    expect((await f.status()).state).toBe("ready");
    await expect(
      f.catalog.readKeptOriginalForJob(
        f.worker,
        silent.job.id,
        silent.lease.attempt,
      ),
    ).rejects.toThrow("does not own the job lease");
    expect(await f.claim()).toBeUndefined();
  });

  it("never offers a language nothing here can translate", async () => {
    const f = await fixture();
    await f.keep(false);
    expect((await f.status()).state).toBe("unsupported");
    await expect(f.start()).rejects.toThrow("can't be translated");
  });

  it("refuses subtitle publication after editor demotion during upload", async () => {
    const f = await fixture();
    await f.keep(false);
    const editor = { userId: randomUUID(), externalSubject: "fixture:editor" };
    await f.catalog.registerUser(editor, "Editor");
    await f.database.query(
      "INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ($1, $2, 'editor', now())",
      [f.project.id, editor.userId],
    );
    const put = f.store.put.bind(f.store);
    const before = await f.store.list(`projects/${f.project.id}/`);
    const upload = vi
      .spyOn(f.store, "put")
      .mockImplementationOnce(async (input) => {
        const result = await put(input);
        await f.database.query(
          "UPDATE project_members SET role = 'viewer' WHERE project_id = $1 AND user_id = $2",
          [f.project.id, editor.userId],
        );
        return result;
      });
    await expect(
      f.catalog.addEnglishSubtitles(editor, f.project.id, videoId, {
        format: "srt",
        text: "1\n00:00:00,000 --> 00:00:01,500\nHello\n",
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(upload).toHaveBeenCalled();
    expect(await f.store.list(`projects/${f.project.id}/`)).toEqual(before);
    expect((await f.item()).state).toBe("blocked");
    expect((await f.status()).state).toBe("unsupported");
    expect(
      (
        await f.database.query(
          "SELECT id FROM transcript_versions WHERE project_id = $1",
          [f.project.id],
        )
      ).rows,
    ).toEqual([]);
  });

  it("publishes English subtitles beside the kept original", async () => {
    const f = await fixture();
    await f.keep(false);
    await expect(
      f.catalog.addEnglishSubtitles(f.worker, f.project.id, videoId, {
        format: "srt",
        text: "not subtitles",
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect((await f.status()).state).toBe("unsupported");
    const published = await f.catalog.addEnglishSubtitles(
      f.worker,
      f.project.id,
      videoId,
      {
        format: "vtt",
        text: "WEBVTT\n\n00:00.000 --> 00:01.500\nHello everyone\n\n00:00.500 --> 00:01.000\nSecond speaker\n",
      },
    );
    const tracks = await f.catalog.readPublishedClipEvidenceTracks(
      f.worker,
      f.project.id,
      videoId,
    );
    expect(tracks.original).toEqual(f.original);
    expect(
      tracks.english.segments.map(({ startMs, endMs, text }) => ({
        startMs,
        endMs,
        text,
      })),
    ).toEqual([
      { startMs: 0, endMs: 1500, text: "Hello everyone" },
      { startMs: 500, endMs: 1000, text: "Second speaker" },
    ]);
    expect(tracks.english.track.sourceTrackId).toBe(f.original.track.id);
    const selection = deriveTranscriptSelection({
      transcript: tracks.english,
      anchor: { segmentId: tracks.english.segments[0]!.id },
      focus: { segmentId: tracks.english.segments[1]!.id },
    });
    const logged = await f.catalog.createHostedClipCandidate(
      f.worker,
      f.project.id,
      {
        transcriptVersionId: published.transcriptVersionId,
        clip: {
          idempotencyKey: "overlapping-english-clip",
          video: {
            youtubeVideoId: videoId,
            canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
            title: "Seoul market",
          },
          selection,
          languageEvidence: buildClipLanguageEvidence({
            original: f.original,
            english: tracks.english,
            startMs: selection.transcriptStartMs,
            endMs: selection.transcriptEndMs,
          }),
          notes: "",
          tags: [],
        },
      },
    );
    expect(logged.selection).toMatchObject({
      transcriptStartMs: 0,
      transcriptEndMs: 1500,
      exportStartMs: 0,
      exportEndMs: 1500,
      timingPrecision: "cue",
      text: "Hello everyone Second speaker",
    });
    expect(
      (
        await f.database.query(
          "SELECT transcript_start_ms::int, transcript_end_ms::int, export_start_ms::int, export_end_ms::int FROM clip_candidates WHERE id = $1",
          [logged.id],
        )
      ).rows[0],
    ).toEqual({
      transcript_start_ms: 0,
      transcript_end_ms: 1500,
      export_start_ms: 0,
      export_end_ms: 1500,
    });
    expect((await f.item()).state).toBe("ready_for_review");
    expect((await f.status()).state).toBe("ready");
    await expect(
      f.catalog.addEnglishSubtitles(f.worker, f.project.id, videoId, {
        format: "srt",
        text: "1\n00:00:00,000 --> 00:00:01,500\nAgain\n",
      }),
    ).rejects.toThrow("already has an English transcript");
  });

  it("is private to the project", async () => {
    const f = await fixture();
    await f.keep();
    const stranger = {
      userId: randomUUID(),
      externalSubject: "fixture:stranger",
    };
    await f.catalog.registerUser(stranger, "Stranger");
    for (const attempt of [
      f.catalog.getVideoTranslationStatus(stranger, f.project.id, videoId),
      f.catalog.readKeptOriginalTranscript(stranger, f.project.id, videoId),
      f.catalog.startVideoTranslation(stranger, f.project.id, videoId),
      f.catalog.cancelVideoTranslation(stranger, f.project.id, videoId),
    ])
      await expect(attempt).rejects.toThrow();
  });
});
