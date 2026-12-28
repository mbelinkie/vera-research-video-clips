import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  TranscriptionJobPayloadSchema,
  isCurrentClipEvidence,
  type AuthenticatedActor,
  type CompleteWordTimingRequest,
  type NormalizedTranscript,
  type TranscriptManifest,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  buildClipLanguageEvidence,
  deriveTranscriptSelection,
  normalizeWebVttCaption,
  transcriptToSrt,
} from "@research-video/transcript";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { SharedProjectCatalog } from "./index.ts";

const databases: Awaited<ReturnType<typeof createMigratedCloudTestDatabase>>[] =
  [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.close()));
});
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const json = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));

async function fixture() {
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
  const project = await catalog.createProject(worker, { name: "Timing" });

  async function publishCaptions(
    videoId = "M7lc1UVf-VE",
    wordTiming = true,
    sourcePolicy: "prefer-existing" | "force-generate" = "prefer-existing",
    words?: string,
  ) {
    const created = await catalog.createTranscriptionBatch(worker, {
      projectId: project.id,
      name: `Paste ${randomUUID()}`,
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy,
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
          title: videoId,
          sourceLanguage: "en",
        },
      ],
    });
    const item = created.items[0]!;
    const claimed = (await catalog.claimTranscriptionJob(
      worker,
      "local",
      120,
    ))!;
    expect(claimed.job.id).toBe(item.jobId);
    const payload = TranscriptionJobPayloadSchema.parse(claimed.job.payload);
    const claim = { jobId: claimed.job.id, attempt: claimed.lease.attempt };
    const lineageId = "019fbb95-cd76-7920-93fa-e23ba755ee51";
    const grant = await catalog.createClaimedTranscriptUpload(
      worker,
      claim.jobId,
      claim.attempt,
      {
        lineageId,
        version: 1,
        artifactTypes: ["english-normalized", "english-srt"],
      },
    );
    const base = await normalizeWebVttCaption({
      contents: new TextEncoder().encode(
        `WEBVTT\n\n00:00.000 --> 00:02.000\n${words ?? "Hello there world"}\n`,
      ),
      videoId,
      language: "en",
      source: words ? "youtube-auto" : "youtube-manual",
      provider: "fixture",
    });
    const transcript: NormalizedTranscript = {
      ...base,
      track: { ...base.track, version: grant.version },
    };
    const put = async (
      type: "manifest" | "english-normalized" | "english-srt",
      bytes: Uint8Array,
      contentType: "application/json" | "application/x-subrip",
    ) => {
      const { type: _, ...stored } =
        await catalog.uploadClaimedTranscriptArtifact(
          worker,
          claim.jobId,
          grant.uploadId,
          {
            attempt: claim.attempt,
            type,
            objectKey: grant.targets.find((t) => t.type === type)!.objectKey,
            contentType,
            bytes,
            sha256: sha(bytes),
          },
        );
      return stored;
    };
    const manifest: TranscriptManifest = {
      schemaVersion: 1,
      id: randomUUID(),
      projectId: project.id,
      catalogVideoId: item.catalogVideoId!,
      videoId,
      lineageId,
      version: grant.version,
      sourceLanguage: "en",
      targetLanguage: "en",
      timingPrecision: transcript.track.timingPrecision,
      provider: "fixture",
      normalizationSchemaVersion: transcript.track.schemaVersion,
      jobId: claim.jobId,
      createdBy: worker.userId,
      createdAt: new Date(clock).toISOString(),
      languageDecision: payload.languageDecision!,
      artifacts: [
        {
          type: "english-normalized",
          ...(await put(
            "english-normalized",
            json(transcript),
            "application/json",
          )),
        },
        {
          type: "english-srt",
          ...(await put(
            "english-srt",
            new TextEncoder().encode(transcriptToSrt(transcript)),
            "application/x-subrip",
          )),
        },
      ],
    };
    await catalog.finalizeTranscript(
      worker,
      {
        uploadId: grant.uploadId,
        idempotencyKey: `finalize:${manifest.id}`,
        manifest: {
          type: "manifest",
          ...(await put("manifest", json(manifest), "application/json")),
        },
        wordTiming,
      },
      claim,
    );
    return { versionId: manifest.id, catalogVideoId: item.catalogVideoId! };
  }

  const read = (videoId = "M7lc1UVf-VE") =>
    catalog.readPublishedEnglishTranscript(worker, project.id, videoId);
  const status = (videoId = "M7lc1UVf-VE") =>
    catalog.getTranscriptWordTimingStatus(worker, project.id, videoId);
  return {
    catalog,
    database,
    worker,
    project,
    publishCaptions,
    read,
    status,
    advance: (ms: number) => (clock += ms),
  };
}

function measured(
  transcript: NormalizedTranscript,
  attempt: number,
  unaligned: number[] = [],
): CompleteWordTimingRequest {
  return {
    attempt,
    artifactId: `sha256:${"a".repeat(64)}`,
    tokens: transcript.tokens.map((token, index) =>
      unaligned.includes(index)
        ? {
            tokenId: token.id,
            status: "unaligned" as const,
            startMs: null,
            endMs: null,
          }
        : {
            tokenId: token.id,
            status: "acoustic" as const,
            startMs: index * 500 + 10,
            endMs: index * 500 + 400,
          },
    ),
  };
}

const texts = (transcript: NormalizedTranscript) => ({
  segments: transcript.segments.map(
    ({ id, ordinal, startMs, endMs, text }) => ({
      id,
      ordinal,
      startMs,
      endMs,
      text,
    }),
  ),
  tokens: transcript.tokens.map(({ id, segmentId, text }) => ({
    id,
    segmentId,
    text,
  })),
});

describe("word timing after captions", () => {
  it("publishes captions first, then replaces only their timing", async () => {
    const f = await fixture();
    const base = await f.publishCaptions();
    const captions = await f.read();
    expect(captions.transcriptVersionId).toBe(base.versionId);
    expect(await f.status()).toEqual({
      transcriptVersionId: base.versionId,
      state: "pending",
    });

    const job = (await f.catalog.claimWordTimingJob(f.worker, 120))!;
    expect(job).toMatchObject({ attempt: 1, providerMediaId: "M7lc1UVf-VE" });
    expect(job.transcript).toEqual(captions.transcript);
    // One lane owns it until the lease ends.
    expect(await f.catalog.claimWordTimingJob(f.worker, 120)).toBeUndefined();

    expect(
      await f.catalog.completeWordTiming(
        f.worker,
        job.jobId,
        measured(job.transcript, job.attempt),
      ),
    ).toEqual({ outcome: "published" });

    const timed = await f.read();
    expect(timed.transcriptVersionId).not.toBe(base.versionId);
    expect(timed.transcript.track).toMatchObject({
      timingPrecision: "word",
      version: 2,
    });
    expect(texts(timed.transcript)).toEqual(texts(captions.transcript));
    expect(timed.transcript.tokens[1]).toMatchObject({
      startMs: 510,
      endMs: 900,
      alignmentStatus: "acoustic",
    });
    expect(await f.status()).toEqual({
      transcriptVersionId: timed.transcriptVersionId,
      state: "ready",
    });
  });

  /** What the page sends when a researcher logs words from the given version. */
  async function clipFrom(
    f: Awaited<ReturnType<typeof fixture>>,
    firstWord = 0,
    paddingAfterMs = 0,
  ) {
    const tracks = await f.catalog.readPublishedClipEvidenceTracks(
      f.worker,
      f.project.id,
      "M7lc1UVf-VE",
    );
    const [first, last] = [
      tracks.english.tokens[firstWord]!,
      tracks.english.tokens.at(-1)!,
    ];
    const selection = deriveTranscriptSelection({
      transcript: tracks.english,
      anchor: { segmentId: first.segmentId, tokenId: first.id },
      focus: { segmentId: last.segmentId, tokenId: last.id },
      paddingAfterMs,
    });
    return {
      transcriptVersionId: tracks.transcriptVersionId,
      clip: {
        idempotencyKey: `queue:${randomUUID()}`,
        video: {
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "M7lc1UVf-VE",
        },
        selection,
        languageEvidence: buildClipLanguageEvidence({
          original: tracks.original!,
          english: tracks.english,
          startMs: selection.transcriptStartMs,
          endMs: selection.transcriptEndMs,
        }),
        notes: "Typed while the words were being timed",
        tags: ["draft"],
      },
    };
  }
  const time = async (
    f: Awaited<ReturnType<typeof fixture>>,
    unaligned: number[] = [],
  ) => {
    const job = (await f.catalog.claimWordTimingJob(f.worker, 120))!;
    return f.catalog.completeWordTiming(
      f.worker,
      job.jobId,
      measured(job.transcript, job.attempt, unaligned),
    );
  };
  const clip = (f: Awaited<ReturnType<typeof fixture>>, id: string) =>
    f.catalog.getClipCandidate(f.worker, f.project.id, id);

  it("tightens a clip logged on the captions once its words are timed", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const request = await clipFrom(f, 1);
    const logged = await f.catalog.createHostedClipCandidate(
      f.worker,
      f.project.id,
      request,
    );
    // The words picked are the quote; the times are the caption's.
    expect(logged).toMatchObject({
      englishText: "there world",
      selection: {
        text: "there world",
        exportStartMs: 0,
        exportEndMs: 2_000,
        timingPrecision: "cue",
      },
    });
    expect(await time(f)).toEqual({ outcome: "published" });

    const tightened = await clip(f, logged.id);
    expect(tightened).toMatchObject({
      englishText: "there world",
      notes: "Typed while the words were being timed",
      tags: ["draft"],
      version: 2,
      rangeRevision: 2,
      selection: {
        text: "there world",
        transcriptVersion: 2,
        transcriptStartMs: 510,
        transcriptEndMs: 1_400,
        exportStartMs: 510,
        exportEndMs: 1_400,
        timingPrecision: "word",
      },
      languageEvidence: { english: { trackVersion: 2 } },
    });
    // The range it was logged with stays in its history.
    const events = await f.database.query(
      `SELECT 1 FROM sync_events WHERE entity_id = $1
         AND event_type = 'clip_candidate.range_revised'`,
      [logged.id],
    );
    expect(events.rows).toHaveLength(1);
    const { revisions } = await f.catalog.listClipRangeRevisions(
      f.worker,
      f.project.id,
      logged.id,
    );
    expect(revisions).toHaveLength(2);
  });

  it("names the same publication after a clip is logged, and another once its words are timed (#694)", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const video = [f.worker, f.project.id, "M7lc1UVf-VE"] as const;
    const page = await f.catalog.readPublishedClipEvidenceTracks(...video);
    const current = async () =>
      isCurrentClipEvidence(
        page,
        await f.catalog.getClipEvidenceVersion(...video),
      );
    const logged = await f.catalog.createHostedClipCandidate(
      f.worker,
      f.project.id,
      await clipFrom(f, 1),
    );
    // An open page keeps the captions it has already validated.
    expect(await current()).toBe(true);
    // Timing words is the worker's doing, so Home's last change stays (#1103).
    const home = () => f.catalog.getOwnHomeState(f.worker, true);
    const before = await home();
    expect(before.projects[0]!.researchLastChange).toMatchObject({
      who: "you",
      at: logged.createdAt,
    });
    f.advance(60_000);
    expect(await time(f)).toEqual({ outcome: "published" });
    expect(await home()).toEqual(before);
    // The page is told to read again, and the clip it logged is tightened.
    expect(await current()).toBe(false);
    expect((await clip(f, logged.id)).selection).toMatchObject({
      text: "there world",
      exportStartMs: 510,
      exportEndMs: 1_400,
      timingPrecision: "word",
    });
  });

  it.each(["player", "transcript"] as const)(
    "credits a manual %s range saved while word timing is queued",
    async (kind) => {
      const f = await fixture();
      const { project, catalog, worker } = f;
      const editor = {
        userId: randomUUID(),
        externalSubject: "fixture:editor",
      };
      await catalog.registerUser(editor, "Editor");
      await inviteAndAcceptFixtureMember(
        catalog,
        worker,
        project.id,
        editor.userId,
        "editor",
      );

      await f.publishCaptions();
      const logged = await catalog.createHostedClipCandidate(
        worker,
        project.id,
        await clipFrom(f, 1),
      );
      expect(await f.status()).toMatchObject({ state: "pending" });
      const words = (await clipFrom(f, 0)).clip;
      f.advance(1_000);
      const revised = await catalog.reviseClipRange(
        editor,
        project.id,
        logged.id,
        {
          expectedVersion: logged.version,
          ...(kind === "transcript"
            ? {
                selection: words.selection,
                languageEvidence: words.languageEvidence,
              }
            : {
                selection: {
                  selectionType: "player_time_range",
                  origin: "manual_player",
                  speechStatus: "speech",
                  sourceStartMs: 250,
                  sourceEndMs: 1_500,
                  exportStartMs: 250,
                  exportEndMs: 1_500,
                },
              }),
        },
      );
      const home = async () =>
        (await catalog.getOwnHomeState(worker, true)).projects[0];
      const change = {
        researchUpdated: true,
        researchLastChange: {
          who: "member",
          name: "Editor",
          at: revised.updatedAt,
        },
      };
      expect(await home()).toMatchObject(change);
      f.advance(60_000);
      expect(await time(f)).toEqual({ outcome: "published" });
      expect(await home()).toMatchObject(change);
      expect((await clip(f, logged.id)).rangeRevision).toBe(
        kind === "transcript" ? 3 : 2,
      );
    },
  );

  it("leaves alone clips whose range was set, exported or not measured", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const log = async (request: Awaited<ReturnType<typeof clipFrom>>) =>
      f.catalog.createHostedClipCandidate(f.worker, f.project.id, request);
    const padded = await log(await clipFrom(f, 1, 250));
    const exporting = await log(await clipFrom(f, 1));
    await f.database.query(
      "UPDATE clip_candidates SET export_status = 'queued' WHERE id = $1",
      [exporting.id],
    );
    const missed = await log(await clipFrom(f, 0));
    const fine = await log(await clipFrom(f, 1));
    expect(await time(f, [0])).toEqual({ outcome: "published" });
    for (const before of [padded, missed])
      expect(await clip(f, before.id)).toEqual(before);
    expect(await clip(f, exporting.id)).toMatchObject({
      version: 1,
      selection: exporting.selection,
    });
    expect((await clip(f, fine.id)).selection.exportStartMs).toBe(510);
  });

  it("keeps a missed word's caption start without changing a clip that ends on it (#1087)", async () => {
    const f = await fixture();
    await f.publishCaptions(
      "M7lc1UVf-VE",
      true,
      "prefer-existing",
      "Hello<00:00:00.500><c> there</c><00:00:01.000><c> world</c>",
    );
    const captions = (await f.read()).transcript;
    expect(captions.track.timingPrecision).toBe("estimated");
    const log = async (request: Awaited<ReturnType<typeof clipFrom>>) =>
      f.catalog.createHostedClipCandidate(f.worker, f.project.id, request);
    const missed = await log(await clipFrom(f, 1));
    expect(await time(f, [1])).toEqual({ outcome: "published" });

    const { track, tokens } = (await f.read()).transcript;
    expect(track.timingPrecision).toBe("cue");
    expect(tokens[1]).toEqual(captions.tokens[1]);
    expect(tokens[1]).toMatchObject({ startMs: 500, endTiming: "derived" });
    expect(tokens[2]!.alignmentStatus).toBe("acoustic");
    expect(await clip(f, missed.id)).toEqual(missed);
    // The timed version still logs that passage, at the line's own times.
    expect((await log(await clipFrom(f, 1))).selection).toMatchObject({
      transcriptStartMs: 0,
      transcriptEndMs: 2_000,
      timingPrecision: "cue",
    });
  });

  it("still publishes when a clip cannot be tightened", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const logged = await f.catalog.createHostedClipCandidate(
      f.worker,
      f.project.id,
      await clipFrom(f, 1),
    );
    await f.database.query(
      `CREATE FUNCTION refuse_revision() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN RAISE EXCEPTION 'refused'; END $$;`,
    );
    await f.database.query(
      `CREATE TRIGGER refuse_revision BEFORE INSERT ON clip_range_revisions
       FOR EACH ROW EXECUTE FUNCTION refuse_revision()`,
    );
    expect(await time(f)).toEqual({ outcome: "published" });
    expect(await clip(f, logged.id)).toEqual(logged);
  });

  it("logs a clip chosen on the captions after their timing publishes", async () => {
    const f = await fixture();
    const base = await f.publishCaptions();
    const request = await clipFrom(f);
    expect(request.transcriptVersionId).toBe(base.versionId);
    expect(await time(f)).toEqual({ outcome: "published" });

    const logged = await f.catalog.createHostedClipCandidate(
      f.worker,
      f.project.id,
      request,
    );
    // It missed the moment the times arrived, so it is tightened as it is logged.
    expect(logged).toMatchObject({
      notes: "Typed while the words were being timed",
      rangeRevision: 2,
      selection: {
        text: request.clip.selection.text,
        transcriptVersion: 2,
        exportStartMs: 10,
        exportEndMs: 1_400,
        timingPrecision: "word",
      },
    });
    // Sending it again answers with the same clip.
    expect(
      await f.catalog.createHostedClipCandidate(
        f.worker,
        f.project.id,
        request,
      ),
    ).toEqual(logged);
    // A clip from the timed version still logs, and is checked against it.
    const timed = await clipFrom(f);
    expect(timed.transcriptVersionId).not.toBe(base.versionId);
    await f.catalog.createHostedClipCandidate(f.worker, f.project.id, timed);
  });

  it("still refuses a clip that does not match the captions it names", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const request = await clipFrom(f);
    await time(f);
    const timed = await clipFrom(f);
    await expect(
      f.catalog.createHostedClipCandidate(f.worker, f.project.id, {
        ...timed,
        transcriptVersionId: request.transcriptVersionId,
      }),
    ).rejects.toThrow("Published clip evidence changed");
  });

  it("refuses the old captions once a different transcript is active", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const request = await clipFrom(f);
    await time(f);
    await f.publishCaptions("M7lc1UVf-VE", false, "force-generate");
    await expect(
      f.catalog.createHostedClipCandidate(f.worker, f.project.id, request),
    ).rejects.toThrow("Published clip evidence changed");
  });

  it("points the batch item at the timed version", async () => {
    const f = await fixture();
    const base = await f.publishCaptions();
    const version = async () =>
      (
        await f.database.query<{ id: string }>(
          `SELECT active_transcript_version_id AS id
           FROM transcription_batch_items WHERE catalog_video_id = $1`,
          [base.catalogVideoId],
        )
      ).rows.map((row) => row.id);
    expect(await version()).toEqual([base.versionId]);
    await time(f);
    expect(await version()).toEqual([(await f.read()).transcriptVersionId]);
  });

  it("answers a repeated completion without publishing twice", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const job = (await f.catalog.claimWordTimingJob(f.worker, 120))!;
    const result = measured(job.transcript, job.attempt);
    await f.catalog.completeWordTiming(f.worker, job.jobId, result);
    const timed = await f.read();
    expect(
      await f.catalog.completeWordTiming(f.worker, job.jobId, result),
    ).toEqual({ outcome: "published" });
    expect((await f.read()).transcriptVersionId).toBe(
      timed.transcriptVersionId,
    );
    expect(
      (await f.database.query("SELECT id FROM transcript_versions")).rows,
    ).toHaveLength(2);
  });

  it("keeps partial timing, and says so, when some words cannot be placed", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const job = (await f.catalog.claimWordTimingJob(f.worker, 120))!;
    await f.catalog.completeWordTiming(
      f.worker,
      job.jobId,
      measured(job.transcript, job.attempt, [1]),
    );
    const timed = await f.read();
    expect(timed.transcript.track.timingPrecision).toBe("cue");
    expect(timed.transcript.tokens.map((t) => t.alignmentStatus)).toEqual([
      "acoustic",
      "unaligned",
      "acoustic",
    ]);
    expect((await f.status()).state).toBe("ready");
  });

  it("never replaces a transcript that became active in the meantime", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const job = (await f.catalog.claimWordTimingJob(f.worker, 120))!;
    const newer = await f.publishCaptions(
      "M7lc1UVf-VE",
      false,
      "force-generate",
    );
    expect(
      await f.catalog.completeWordTiming(
        f.worker,
        job.jobId,
        measured(job.transcript, job.attempt),
      ),
    ).toEqual({ outcome: "superseded" });
    expect((await f.read()).transcriptVersionId).toBe(newer.versionId);
    expect(await f.status()).toEqual({
      transcriptVersionId: newer.versionId,
      state: "none",
    });
  });

  it("leaves a transcript alone once a translation is built on it", async () => {
    const f = await fixture();
    const base = await f.publishCaptions();
    const job = (await f.catalog.claimWordTimingJob(f.worker, 120))!;
    await f.database.query(
      `INSERT INTO transcript_translation_lineages
         (id, project_id, video_id, base_transcript_version_id,
          original_track_id, original_content_sha256, target_language,
          target_primary_language, provider, normalization_schema_version,
          idempotency_key, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'es', 'es', 'fixture', 1, 'es', $7)`,
      [
        randomUUID(),
        f.project.id,
        base.catalogVideoId,
        base.versionId,
        job.transcript.track.id,
        job.transcript.track.contentSha256,
        f.worker.userId,
      ],
    );
    expect(
      await f.catalog.completeWordTiming(
        f.worker,
        job.jobId,
        measured(job.transcript, job.attempt),
      ),
    ).toEqual({ outcome: "superseded" });
    expect(await f.status()).toEqual({
      transcriptVersionId: base.versionId,
      state: "unavailable",
    });
  });

  it("skips timing for a transcript that is no longer active", async () => {
    const f = await fixture();
    await f.publishCaptions();
    await f.publishCaptions("M7lc1UVf-VE", false, "force-generate");
    expect(await f.catalog.claimWordTimingJob(f.worker, 120)).toBeUndefined();
    expect((await f.status()).state).toBe("none");
  });

  it("resumes after a worker dies, and refuses the dead worker's late result", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const dead = (await f.catalog.claimWordTimingJob(f.worker, 120))!;
    f.advance(121_000);
    const resumed = (await f.catalog.claimWordTimingJob(f.worker, 120))!;
    expect(resumed).toMatchObject({ jobId: dead.jobId, attempt: 2 });
    await expect(
      f.catalog.completeWordTiming(
        f.worker,
        dead.jobId,
        measured(dead.transcript, dead.attempt),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    await f.catalog.heartbeatWordTimingJob(
      f.worker,
      resumed.jobId,
      resumed.attempt,
      120,
    );
    expect((await f.status()).state).toBe("pending");
    await f.catalog.completeWordTiming(
      f.worker,
      resumed.jobId,
      measured(resumed.transcript, resumed.attempt),
    );
    expect((await f.status()).state).toBe("ready");
  });

  it("tells a waiting job from a running one, and for how long it has run", async () => {
    const f = await fixture();
    const base = await f.publishCaptions();
    const waiting = { transcriptVersionId: base.versionId, state: "pending" };
    expect(await f.status()).toEqual(waiting);
    await f.catalog.claimWordTimingJob(f.worker, 120);
    f.advance(45_000);
    expect(await f.status()).toEqual({ ...waiting, runningMs: 45_000 });
    // The worker went away: nothing is running until someone takes over.
    f.advance(76_000);
    expect(await f.status()).toEqual(waiting);
    await f.catalog.claimWordTimingJob(f.worker, 120);
    f.advance(5_000);
    expect(await f.status()).toEqual({ ...waiting, runningMs: 5_000 });
  });

  it("gives up after three attempts and leaves the captions usable", async () => {
    const f = await fixture();
    const base = await f.publishCaptions();
    for (const attempt of [1, 2, 3]) {
      const job = (await f.catalog.claimWordTimingJob(f.worker, 120))!;
      expect(job.attempt).toBe(attempt);
      await f.catalog.failWordTimingJob(f.worker, job.jobId, {
        attempt,
        code: "provider_execution_failed",
        retryable: true,
      });
    }
    expect(await f.catalog.claimWordTimingJob(f.worker, 120)).toBeUndefined();
    expect(await f.status()).toEqual({
      transcriptVersionId: base.versionId,
      state: "unavailable",
    });
    expect((await f.read()).transcriptVersionId).toBe(base.versionId);
  });

  it("stops retrying a worker that keeps dying mid-alignment", async () => {
    const f = await fixture();
    await f.publishCaptions();
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect((await f.catalog.claimWordTimingJob(f.worker, 120))!.attempt).toBe(
        attempt,
      );
      f.advance(121_000);
    }
    expect(await f.catalog.claimWordTimingJob(f.worker, 120)).toBeUndefined();
    expect((await f.status()).state).toBe("unavailable");
  });

  it("times the most recently opened video first", async () => {
    const f = await fixture();
    await f.publishCaptions("AAAAAAAAAAA");
    f.advance(1_000);
    await f.publishCaptions("BBBBBBBBBBB");
    expect(
      (await f.catalog.claimWordTimingJob(f.worker, 120))!.providerMediaId,
    ).toBe("BBBBBBBBBBB");
  });

  it("creates no work for a worker without an aligner, and none for another worker", async () => {
    const f = await fixture();
    await f.publishCaptions("AAAAAAAAAAA", false);
    expect((await f.status("AAAAAAAAAAA")).state).toBe("none");
    await f.publishCaptions("BBBBBBBBBBB");
    const other: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:other",
    };
    await f.catalog.registerUser(other, "Other");
    expect(await f.catalog.claimWordTimingJob(other, 120)).toBeUndefined();
    await expect(
      f.catalog.getTranscriptWordTimingStatus(
        other,
        f.project.id,
        "BBBBBBBBBBB",
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});
