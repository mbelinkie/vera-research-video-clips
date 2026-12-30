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
  derivePlayerRangeTranscriptAttachment,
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
      },
      claim,
    );
    return { versionId: manifest.id, catalogVideoId: item.catalogVideoId! };
  }

  const read = (videoId = "M7lc1UVf-VE") =>
    catalog.readPublishedEnglishTranscript(worker, project.id, videoId);
  return {
    catalog,
    database,
    worker,
    project,
    publishCaptions,
    read,
    advance: (ms: number) => (clock += ms),
    now: () => new Date(clock),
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

const media = "M7lc1UVf-VE";
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** What the page sends when a researcher logs words from the given one on. */
async function clipFrom(f: Fixture, firstWord = 0, paddingAfterMs = 0) {
  const tracks = await f.catalog.readPublishedClipEvidenceTracks(
    f.worker,
    f.project.id,
    media,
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
        youtubeVideoId: media,
        canonicalUrl: `https://www.youtube.com/watch?v=${media}`,
        title: media,
      },
      selection,
      languageEvidence: buildClipLanguageEvidence({
        original: tracks.original!,
        english: tracks.english,
        startMs: selection.transcriptStartMs,
        endMs: selection.transcriptEndMs,
      }),
      notes: "Worth a look",
      tags: ["draft"],
    },
  };
}
const log = async (f: Fixture, firstWord = 0, paddingAfterMs = 0) =>
  f.catalog.createHostedClipCandidate(
    f.worker,
    f.project.id,
    await clipFrom(f, firstWord, paddingAfterMs),
  );
const claim = (f: Fixture, savedBefore?: Date) =>
  f.catalog.claimWordTimingJob(f.worker, 120, savedBefore);
const time = async (f: Fixture, unaligned: number[] = []) => {
  const job = (await claim(f))!;
  return f.catalog.completeWordTiming(
    f.worker,
    job.jobId,
    measured(job.transcript, job.attempt, unaligned),
  );
};
const clip = (f: Fixture, id: string) =>
  f.catalog.getClipCandidate(f.worker, f.project.id, id);
const timing = (f: Fixture, id: string) =>
  f.catalog.getClipWordTiming(f.worker, f.project.id, id);
const versions = async (f: Fixture) =>
  (await f.database.query("SELECT id FROM transcript_versions")).rows.length;

describe("timing the words of logged clips (#1180)", () => {
  it("times nothing until a clip is logged, then moves that clip alone", async () => {
    const f = await fixture();
    const base = await f.publishCaptions();
    expect(await claim(f)).toBeUndefined();
    const before = await f.read();
    const logged = await log(f, 1);
    const job = (await claim(f))!;
    expect(job).toMatchObject({
      attempt: 1,
      providerMediaId: media,
      transcript: before.transcript,
      segmentIds: [before.transcript.segments[0]!.id],
    });
    // One worker owns it until the lease ends.
    expect(await claim(f)).toBeUndefined();
    expect(
      await f.catalog.completeWordTiming(
        f.worker,
        job.jobId,
        measured(job.transcript, job.attempt),
      ),
    ).toEqual({ outcome: "published" });

    const timed = await clip(f, logged.id);
    expect(timed).toMatchObject({
      rangeRevision: 2,
      notes: "Worth a look",
      selection: {
        text: "there world",
        transcriptVersion: 2,
        exportStartMs: 510,
        exportEndMs: 1_400,
        timingPrecision: "word",
      },
    });
    // The video's transcript is the one it was; the clip has its own.
    expect(await f.read()).toEqual(before);
    const own = await f.catalog.getClipTranscript(
      f.worker,
      f.project.id,
      logged.id,
    );
    expect(own.transcriptVersionId).not.toBe(base.versionId);
    expect(own.manifest).toMatchObject({ version: 2, timingPrecision: "word" });
    expect(
      await f.catalog.getActiveTranscript(
        f.worker,
        f.project.id,
        base.catalogVideoId,
        own.transcriptVersionId,
      ),
    ).toEqual(own);
    const { english } = await f.catalog.readPublishedClipEvidenceTracks(
      f.worker,
      f.project.id,
      media,
      own.transcriptVersionId,
    );
    expect(english.track.id).toBe(timed.selection.trackId);
    expect(english.segments.map(({ text }) => text)).toEqual(
      before.transcript.segments.map(({ text }) => text),
    );
    expect(await claim(f)).toBeUndefined();
  });

  it("leaves an open page current and Home's last change alone", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const video = [f.worker, f.project.id, media] as const;
    const page = await f.catalog.readPublishedClipEvidenceTracks(...video);
    const logged = await log(f, 1);
    const home = () => f.catalog.getOwnHomeState(f.worker, true);
    const before = await home();
    expect(before.projects[0]!.researchLastChange).toMatchObject({
      who: "you",
      at: logged.createdAt,
    });
    f.advance(60_000);
    await time(f);
    expect(await home()).toEqual(before);
    expect(
      isCurrentClipEvidence(
        page,
        await f.catalog.getClipEvidenceVersion(...video),
      ),
    ).toBe(true);
    // Another clip still logs from that page.
    expect((await log(f, 1)).selection.transcriptVersion).toBe(1);
  });

  it("trims to the words but never moves an edge set by hand", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const padded = await log(f, 1, 250);
    await time(f);
    expect((await clip(f, padded.id)).selection).toMatchObject({
      transcriptStartMs: 510,
      transcriptEndMs: 1_400,
      exportStartMs: 510,
      exportEndMs: 2_250,
      timingPrecision: "word",
    });
  });

  it("times the words inside a range marked on the player and keeps the range", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const logged = await log(f);
    const range = {
      sourceStartMs: 450,
      sourceEndMs: 1_500,
      exportStartMs: 450,
      exportEndMs: 1_500,
    };
    const { transcript } = await f.read();
    const attachment = derivePlayerRangeTranscriptAttachment({
      transcript,
      ...range,
    })!;
    await f.catalog.reviseClipRange(f.worker, f.project.id, logged.id, {
      expectedVersion: logged.version,
      selection: {
        selectionType: "player_time_range",
        origin: "manual_player",
        speechStatus: "speech",
        ...range,
        transcriptAttachment: attachment,
      },
      languageEvidence: buildClipLanguageEvidence({
        original: transcript,
        english: transcript,
        startMs: attachment.transcriptStartMs,
        endMs: attachment.transcriptEndMs,
      }),
    });
    await time(f);
    expect((await clip(f, logged.id)).selection).toMatchObject({
      selectionType: "player_time_range",
      ...range,
      transcriptAttachment: {
        text: "there world",
        transcriptVersion: 2,
        transcriptStartMs: 510,
        transcriptEndMs: 1_400,
        timingPrecision: "word",
      },
    });
    expect(
      (await f.catalog.getClipTranscript(f.worker, f.project.id, logged.id))
        .manifest.version,
    ).toBe(2);
  });

  it("keeps the clip's edges when an end word was not found", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const logged = await log(f);
    await time(f, [0]);
    expect((await clip(f, logged.id)).selection).toMatchObject({
      transcriptVersion: 2,
      exportStartMs: 0,
      exportEndMs: 2_000,
      timingPrecision: "cue",
    });
  });

  it("does not widen a clip whose first word was not found (#1087)", async () => {
    const f = await fixture();
    await f.publishCaptions(
      media,
      "prefer-existing",
      "Hello<00:00:00.500><c> there</c><00:00:01.000><c> world</c>",
    );
    const logged = await log(f, 1);
    expect(logged.selection.exportStartMs).toBe(500);
    await time(f, [1]);
    expect(await clip(f, logged.id)).toEqual(logged);
    expect(await claim(f)).toBeUndefined();
  });

  it("leaves a clip as it was, once, when no word was found", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const logged = await log(f);
    expect(await timing(f, logged.id)).toBeUndefined();
    expect(await time(f, [0, 1, 2])).toEqual({ outcome: "published" });
    expect(await clip(f, logged.id)).toEqual(logged);
    expect(await timing(f, logged.id)).toBe("settled");
    expect(await versions(f)).toBe(1);
    expect(await claim(f)).toBeUndefined();
  });

  it("leaves a clip as it was when it cannot be saved", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const logged = await log(f, 1);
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

  it("waits for an export under way, then times the exported clip", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const logged = await log(f, 1);
    const exported = (state: string) =>
      f.database.query(
        "UPDATE clip_candidates SET export_status = $1 WHERE id = $2",
        [state, logged.id],
      );
    await exported("queued");
    expect(await claim(f)).toBeUndefined();
    await exported("complete");
    await time(f);
    // Its file is of the longer range, so it has to be exported again.
    expect(await clip(f, logged.id)).toMatchObject({
      exportStatus: "not_requested",
      selection: { exportStartMs: 510 },
    });
  });

  it("times a clip saved again meanwhile another night", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const logged = await log(f, 1);
    const job = (await claim(f))!;
    const { clip: words } = await clipFrom(f, 0);
    const revised = await f.catalog.reviseClipRange(
      f.worker,
      f.project.id,
      logged.id,
      {
        expectedVersion: logged.version,
        selection: words.selection,
        languageEvidence: words.languageEvidence,
      },
    );
    await f.catalog.completeWordTiming(
      f.worker,
      job.jobId,
      measured(job.transcript, job.attempt),
    );
    expect(await clip(f, logged.id)).toEqual(revised);
    await time(f);
    expect((await clip(f, logged.id)).selection).toMatchObject({
      text: "Hello there world",
      exportStartMs: 10,
    });
  });

  it("takes every due clip of a video together, and none saved later", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const early = [await log(f), await log(f, 1)];
    const fourAm = new Date(Date.parse(early[1]!.createdAt) + 1_000);
    f.advance(60_000);
    const late = await log(f, 1);
    const job = (await claim(f, fourAm))!;
    await f.catalog.completeWordTiming(
      f.worker,
      job.jobId,
      measured(job.transcript, job.attempt),
    );
    for (const { id } of early)
      expect((await clip(f, id)).selection.timingPrecision).toBe("word");
    expect(await clip(f, late.id)).toEqual(late);
    expect(await claim(f, fourAm)).toBeUndefined();
    expect(await claim(f)).toBeDefined();
  });

  it("tries a failed clip once a night, three nights", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const logged = await log(f, 1);
    let fourAm = new Date(Date.parse(logged.createdAt) + 1);
    for (const attempt of [1, 2, 3]) {
      f.advance(60_000);
      const job = (await claim(f, fourAm))!;
      expect(job.attempt).toBe(attempt);
      expect(await timing(f, logged.id)).toBe("running");
      await f.catalog.failWordTimingJob(f.worker, job.jobId, {
        attempt,
        code: "word_timing_failed",
        retryable: true,
      });
      expect(await timing(f, logged.id)).toBe(
        attempt < 3 ? "waiting" : "settled",
      );
      expect(await claim(f, fourAm)).toBeUndefined();
      fourAm = new Date(fourAm.getTime() + 60_000);
    }
    expect(await claim(f)).toBeUndefined();
    expect(await clip(f, logged.id)).toEqual(logged);
  });

  it("resumes after a worker dies, and refuses the dead worker's late result", async () => {
    const f = await fixture();
    await f.publishCaptions();
    await log(f, 1);
    const dead = (await claim(f))!;
    f.advance(121_000);
    const resumed = (await claim(f))!;
    expect(resumed).toEqual({ ...dead, attempt: 2 });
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
    const result = measured(resumed.transcript, resumed.attempt);
    for (let repeat = 0; repeat < 2; repeat++)
      expect(
        await f.catalog.completeWordTiming(f.worker, resumed.jobId, result),
      ).toEqual({ outcome: "published" });
    expect(await versions(f)).toBe(2);
  });

  it("stops retrying a worker that keeps dying", async () => {
    const f = await fixture();
    await f.publishCaptions();
    await log(f, 1);
    for (const attempt of [1, 2, 3]) {
      expect((await claim(f))!.attempt).toBe(attempt);
      f.advance(121_000);
    }
    expect(await claim(f)).toBeUndefined();
  });

  it("drops whole videos still waiting from before", async () => {
    const f = await fixture();
    const base = await f.publishCaptions();
    await f.database.query(
      `INSERT INTO jobs (id, project_id, kind, state, idempotency_key, attempt,
                         payload)
       VALUES ($1, $2, 'word_timing', 'queued', 'word-timing:old', 0, $3)`,
      [
        randomUUID(),
        f.project.id,
        JSON.stringify({
          transcriptVersionId: base.versionId,
          catalogVideoId: base.catalogVideoId,
          youtubeVideoId: media,
          workerId: f.worker.userId,
        }),
      ],
    );
    expect(await claim(f)).toBeUndefined();
    expect(
      (
        await f.database.query(
          "SELECT state FROM jobs WHERE kind = 'word_timing'",
        )
      ).rows,
    ).toEqual([{ state: "canceled" }]);
  });

  it("times a clip whose video has since been transcribed again", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const request = await clipFrom(f, 1);
    const logged = await log(f, 1);
    const newer = await f.publishCaptions(media, "force-generate");
    // A page still open on the old captions has to reload first.
    await expect(
      f.catalog.createHostedClipCandidate(f.worker, f.project.id, request),
    ).rejects.toThrow("Published clip evidence changed");
    await time(f);
    expect((await clip(f, logged.id)).selection.exportStartMs).toBe(510);
    expect((await f.read()).transcriptVersionId).toBe(newer.versionId);
  });

  it("imports a timed clip whose version number the project already used", async () => {
    const f = await fixture();
    await f.publishCaptions();
    const first = await log(f);
    const target = (
      await f.catalog.createProject(f.worker, { name: "Copy", kind: "shared" })
    ).id;
    const bring = async (itemId: string) => {
      const { version } = await clip(f, itemId);
      const receipt = await f.catalog.importLibrary(f.worker, target, {
        originProjectId: f.project.id,
        operationId: randomUUID(),
        items: [{ itemId, version }],
      });
      return receipt.items[0]!.targetItemId;
    };
    const untimed = await bring(first.id);
    // Each project times its own clip, and both call the result version 2.
    await time(f);
    const job = (await claim(f))!;
    await f.catalog.completeWordTiming(f.worker, job.jobId, {
      ...measured(job.transcript, job.attempt),
      artifactId: `sha256:${"b".repeat(64)}`,
    });
    const own = await f.catalog.getClipCandidate(f.worker, target, untimed);
    const theirs = await clip(f, first.id);
    expect(own.selection).toMatchObject({ transcriptVersion: 2 });
    expect(theirs.selection).toMatchObject({ transcriptVersion: 2 });
    const track = ({ selection }: typeof own) =>
      "trackId" in selection ? selection.trackId : undefined;
    expect(track(own)).not.toBe(track(theirs));

    f.advance(60_000);
    const second = await log(f, 1);
    await time(f);
    const copies = [await bring(first.id), await bring(second.id)];
    for (const id of [untimed, ...copies]) {
      const { selection } = await f.catalog.getClipCandidate(
        f.worker,
        target,
        id,
      );
      const { manifest, transcriptVersionId } =
        await f.catalog.getClipTranscript(f.worker, target, id);
      expect(selection).toMatchObject({
        transcriptVersion: manifest.version,
        timingPrecision: "word",
      });
      // The cutter reads this version and refuses any track but the clip's.
      const tracks = await f.catalog.readPublishedClipEvidenceTracks(
        f.worker,
        target,
        manifest.videoId,
        transcriptVersionId,
      );
      expect("trackId" in selection && selection.trackId).toBe(
        tracks.english.track.id,
      );
    }
    // Its own transcript is still the one its own clip reads.
    const readOf = async (projectId: string, id: string) =>
      (await f.catalog.getClipTranscript(f.worker, projectId, id)).manifest.id;
    expect(await readOf(target, copies[0]!)).toBe(
      await readOf(f.project.id, first.id),
    );
    expect(await readOf(target, untimed)).not.toBe(
      await readOf(f.project.id, first.id),
    );
  });

  it("lets only a member who can edit time a project's clips", async () => {
    const f = await fixture();
    await f.publishCaptions();
    await log(f, 1);
    const other: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:other",
    };
    await f.catalog.registerUser(other, "Other");
    expect(await f.catalog.claimWordTimingJob(other, 120)).toBeUndefined();
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.worker,
      f.project.id,
      other.userId,
      "editor",
    );
    expect(await f.catalog.claimWordTimingJob(other, 120)).toBeDefined();
  });
});

describe("making a timed clip's footage again (#1189)", () => {
  const night = (f: Fixture) => f.now();
  const remake = (f: Fixture, retryBefore = night(f)) =>
    f.catalog.claimClipFootageRemake(f.worker, retryBefore);
  const confirmation = async (f: Fixture, id: string) =>
    (await f.catalog.getClipCandidate(f.worker, f.project.id, id, true))
      .footageConfirmation;
  const confirmBasis = async (
    f: Fixture,
    basis: "fair_use" | "permission_on_file",
  ) =>
    f.catalog.updateProjectRightsBasis(f.worker, f.project.id, {
      basis,
      expectedVersion: (
        await f.catalog.getProjectRightsBasis(f.worker, f.project.id)
      ).version,
      idempotencyKey: randomUUID(),
    });
  /** A clip whose footage an editor made, confirming the source. */
  const madeFootage = async (f: Fixture) => {
    await f.publishCaptions();
    await confirmBasis(f, "fair_use");
    const editor: AuthenticatedActor = {
      userId: randomUUID(),
      externalSubject: "fixture:editor",
    };
    await f.catalog.registerUser(editor, "Editor");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.worker,
      f.project.id,
      editor.userId,
      "editor",
    );
    const logged = await log(f, 1);
    await f.catalog.recordAuthoringFootage(
      editor,
      f.project.id,
      logged,
      f.now(),
      1,
    );
    return { editor, logged };
  };

  it("asks nobody once only the words were timed, and does it once", async () => {
    const f = await fixture();
    const { editor, logged } = await madeFootage(f);
    expect(
      (
        await f.database.query(
          `SELECT clip_id, range_revision, made_by, confirmed_by,
                  rights_basis_version FROM clip_footage_confirmations`,
        )
      ).rows,
    ).toEqual([
      {
        clip_id: logged.id,
        range_revision: 1,
        made_by: "authoring_cut",
        confirmed_by: editor.userId,
        rights_basis_version: 1,
      },
    ]);
    // Nothing to do until the timing changes the clip.
    expect(await remake(f)).toBeUndefined();
    await time(f);
    expect(await confirmation(f, logged.id)).toBeUndefined();
    const due = (await remake(f))!;
    expect(due).toEqual({
      projectId: f.project.id,
      clipId: logged.id,
      clipVersion: logged.version + 1,
      rangeRevision: 2,
      confirmedBy: editor,
      rightsBasisVersion: 1,
    });
    f.advance(60_000);
    await f.catalog.completeClipFootageRemake(f.worker, due);
    expect(await remake(f)).toBeUndefined();
  });

  it("never makes footage for a clip that had none, or none on record", async () => {
    const f = await fixture();
    await f.publishCaptions();
    await confirmBasis(f, "fair_use");
    const [exported] = [await log(f), await log(f, 1)];
    await f.database.query(
      "UPDATE clip_candidates SET export_status = 'complete' WHERE id = $1",
      [exported!.id],
    );
    await time(f);
    expect((await clip(f, exported!.id)).rangeRevision).toBe(2);
    expect(await confirmation(f, exported!.id)).toEqual({
      code: "fresh_confirmation_required",
      reason: "confirmation_missing",
    });
    expect(await remake(f)).toBeUndefined();
  });

  it("asks a person again when anything but the timing changed", async () => {
    const cases: {
      reason?: string;
      change: (
        f: Fixture,
        made: Awaited<ReturnType<typeof madeFootage>>,
      ) => unknown;
    }[] = [
      {
        reason: "range_changed",
        change: async (f, { logged }) => {
          const { clip: words } = await clipFrom(f, 0);
          await f.catalog.reviseClipRange(f.worker, f.project.id, logged.id, {
            expectedVersion: (await clip(f, logged.id)).version,
            selection: words.selection,
            languageEvidence: words.languageEvidence,
          });
        },
      },
      {
        reason: "rights_basis_changed",
        change: (f) => confirmBasis(f, "permission_on_file"),
      },
      {
        reason: "source_changed",
        change: (f, { logged }) =>
          f.database.query(
            "UPDATE clip_candidates SET youtube_video_id = 'OtherVideo1' WHERE id = $1",
            [logged.id],
          ),
      },
      {
        reason: "confirmer_lost_access",
        change: (f, { editor }) =>
          f.database.query(
            "UPDATE project_members SET role = 'viewer' WHERE user_id = $1",
            [editor.userId],
          ),
      },
      {
        reason: "confirmer_lost_access",
        change: (f, { editor }) =>
          f.database.query("DELETE FROM project_members WHERE user_id = $1", [
            editor.userId,
          ]),
      },
      {
        change: async (f, { logged }) =>
          f.catalog.recordAuthoringFootage(
            f.worker,
            f.project.id,
            await clip(f, logged.id),
            f.now(),
            1,
          ),
      },
      {
        change: (f, { logged }) =>
          f.database.query(
            "UPDATE clip_candidates SET export_status = 'queued' WHERE id = $1",
            [logged.id],
          ),
      },
    ];
    for (const { reason, change } of cases) {
      const f = await fixture();
      const made = await madeFootage(f);
      await time(f);
      await change(f, made);
      expect(await remake(f), reason).toBeUndefined();
      expect(await confirmation(f, made.logged.id)).toEqual(
        reason ? { code: "fresh_confirmation_required", reason } : undefined,
      );
    }
  }, 120_000);

  it("asks again when the range was edited between the footage and the timing", async () => {
    const f = await fixture();
    const { logged } = await madeFootage(f);
    const { clip: words } = await clipFrom(f, 0);
    await f.catalog.reviseClipRange(f.worker, f.project.id, logged.id, {
      expectedVersion: logged.version,
      selection: words.selection,
      languageEvidence: words.languageEvidence,
    });
    await time(f);
    expect((await clip(f, logged.id)).rangeRevision).toBe(3);
    expect(await remake(f)).toBeUndefined();
    expect(await confirmation(f, logged.id)).toEqual({
      code: "fresh_confirmation_required",
      reason: "range_changed",
    });
  });

  it("keeps the rights basis the cut started under", async () => {
    const f = await fixture();
    const { editor, logged } = await madeFootage(f);
    await confirmBasis(f, "permission_on_file");
    // A second cut that started before that change and finished after it.
    await f.catalog.recordAuthoringFootage(
      editor,
      f.project.id,
      logged,
      f.now(),
      1,
    );
    await time(f);
    expect(await remake(f)).toBeUndefined();
  });

  it("checks a claimed remake again before the source is fetched", async () => {
    const f = await fixture();
    const { editor } = await madeFootage(f);
    await time(f);
    const due = (await remake(f))!;
    const allowed = () => f.catalog.assertClipFootageRemakeAllowed(due);
    await expect(allowed()).resolves.toBeUndefined();
    await f.database.query(
      "UPDATE project_members SET role = 'viewer' WHERE user_id = $1",
      [editor.userId],
    );
    await expect(allowed()).rejects.toMatchObject({ statusCode: 403 });
    await f.database.query(
      "UPDATE project_members SET role = 'editor' WHERE user_id = $1",
      [editor.userId],
    );
    await confirmBasis(f, "permission_on_file");
    await expect(allowed()).rejects.toThrow("rights basis changed");
  });

  it("tries failed footage once a night, three nights", async () => {
    const f = await fixture();
    await madeFootage(f);
    await time(f);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      f.advance(60_000);
      const fourAm = night(f);
      f.advance(60_000);
      expect(await remake(f, fourAm)).toBeDefined();
      expect(await remake(f, fourAm)).toBeUndefined();
    }
    f.advance(60_000);
    expect(await remake(f)).toBeUndefined();
  });
});
