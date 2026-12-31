import { createHash, randomUUID } from "node:crypto";
import type { SharedProjectCatalog } from "@research-video/catalog";
import type {
  AuthenticatedActor,
  NormalizedTranscript,
  TranscriptManifest,
} from "@research-video/contracts";
import type { CloudDatabase } from "@research-video/db-cloud";
import type { LocalTranscriptObjectStore } from "@research-video/storage";
import {
  buildClipLanguageEvidence,
  deriveTranscriptSelection,
} from "@research-video/transcript";
import { inviteAndAcceptFixtureMember } from "../fixtures/project-membership.ts";
import {
  buildLargeProject,
  WORD_COUNT,
} from "../perf/fixtures/large-project.ts";
import { ALIGN_MS } from "./report.ts";

export const names = ["Researcher One", "Researcher Two"];
export const mediaIds = [
  "HeavyUse001",
  "HeavyUse002",
  "HeavyUse003",
  "HeavyUse004",
];
export type Project = {
  id: string;
  sources: Array<{ id: string; title: string }>;
};
export type Fixture = { projects: Project[]; worker: AuthenticatedActor };

async function publish(
  catalog: SharedProjectCatalog,
  store: LocalTranscriptObjectStore,
  actor: AuthenticatedActor,
  projectId: string,
  base: NormalizedTranscript,
  index: number,
) {
  const youtubeVideoId = mediaIds[index]!;
  const title = `Synthetic long transcript ${index + 1}`;
  const canonicalUrl = `https://www.youtube.com/watch?v=${youtubeVideoId}`;
  const wordMs = [240, 300, 360, 360][index]!;
  const video = await catalog.addVideo(actor, projectId, {
    youtubeVideoId,
    title,
    canonicalUrl,
    durationMs: WORD_COUNT * wordMs,
    sourceLanguage: "en",
  });
  const trackId = randomUUID();
  const transcript: NormalizedTranscript = {
    track: {
      ...base.track,
      id: trackId,
      videoId: youtubeVideoId,
      timingPrecision: "cue",
    },
    segments: base.segments.map((segment, index) => ({
      ...segment,
      trackId,
      startMs: index * 10 * wordMs,
      endMs: (index + 1) * 10 * wordMs,
    })),
    tokens: base.tokens.map(({ id, segmentId, ordinal, text }) => ({
      id,
      segmentId,
      ordinal,
      text,
    })),
  };
  const lineageId = randomUUID();
  const grant = await catalog.createTranscriptUpload(actor, {
    projectId,
    catalogVideoId: video.id,
    lineageId,
    version: 1,
    artifactTypes: ["english-normalized"],
  });
  async function put<T extends "manifest" | "english-normalized">(
    type: T,
    value: unknown,
  ) {
    const objectKey = grant.targets.find(
      (target) => target.type === type,
    )!.objectKey;
    const bytes = Buffer.from(JSON.stringify(value));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const stored = await store.put({
      key: objectKey,
      bytes,
      sha256,
      contentType: "application/json",
    });
    return {
      type,
      objectKey,
      objectVersionId: stored.versionId,
      sha256,
      byteSize: bytes.length,
    };
  }
  const manifest: TranscriptManifest = {
    schemaVersion: 1,
    id: randomUUID(),
    version: 1,
    projectId,
    catalogVideoId: video.id,
    videoId: youtubeVideoId,
    lineageId,
    sourceLanguage: "en",
    targetLanguage: "en",
    timingPrecision: "cue",
    normalizationSchemaVersion: transcript.track.schemaVersion,
    provider: "fixture",
    jobId: grant.jobId,
    createdBy: actor.userId,
    createdAt: new Date().toISOString(),
    artifacts: [await put("english-normalized", transcript)],
  };
  await catalog.finalizeTranscript(actor, {
    uploadId: grant.uploadId,
    idempotencyKey: manifest.id,
    manifest: await put("manifest", manifest),
  });
  const firstSegmentId = transcript.segments[0]!.id;
  const selection = deriveTranscriptSelection({
    transcript,
    anchor: { segmentId: firstSegmentId },
    focus: { segmentId: firstSegmentId },
  });
  const clip = await catalog.createHostedClipCandidate(actor, projectId, {
    transcriptVersionId: manifest.id,
    clip: {
      idempotencyKey: randomUUID(),
      selection,
      video: { youtubeVideoId, canonicalUrl, title },
      notes: "Synthetic timing candidate",
      tags: [],
      languageEvidence: buildClipLanguageEvidence({
        original: transcript,
        english: transcript,
        startMs: selection.transcriptStartMs,
        endMs: selection.transcriptEndMs,
      }),
    },
  });
  return { video, manifest, transcript, clip, title };
}

export async function seed(
  database: CloudDatabase,
  catalog: SharedProjectCatalog,
  store: LocalTranscriptObjectStore,
  actors: AuthenticatedActor[],
  minutes: number,
): Promise<Fixture> {
  const [owner, editor] = actors;
  const fixture = buildLargeProject();
  const projects = [];
  for (const name of ["Heavy-use catalog", "Second research project"]) {
    const { id } = await catalog.createProject(owner!, { name });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner!,
      id,
      editor!.userId,
      "editor",
    );
    projects.push({ id, sources: [] } as Project);
  }
  const large = projects[0]!;
  // Bulk seed before the measurement window. Reads, writes, and publication
  // under load still go through the application.
  await database.query(
    `
    INSERT INTO library_sources(project_id, id, kind, bibliography, details, create_actor_id)
    SELECT $1, id, 'offline', jsonb_build_object('title', bibliography->'title'), '{}'::jsonb, $2
    FROM jsonb_to_recordset($3::jsonb) AS f(id uuid, bibliography jsonb)
  `,
    [
      large.id,
      owner!.userId,
      JSON.stringify(
        fixture.sources
          .slice(1)
          .map(({ id, bibliography }) => ({ id, bibliography })),
      ),
    ],
  );
  await database.query(
    `
    INSERT INTO library_items(id, project_id, source_id, kind, content, created_by)
    SELECT id, $1, "sourceId", kind, content, $2
    FROM jsonb_to_recordset($3::jsonb) AS f(id uuid, "sourceId" uuid, kind text, content jsonb)
  `,
    [large.id, owner!.userId, JSON.stringify(fixture.quotes)],
  );

  const jobsPerSource = Math.ceil(
    ((minutes * 60_000) / ALIGN_MS + 8) / mediaIds.length,
  );
  const queuedAt = Date.now() - 60_000;
  for (const index of mediaIds.keys()) {
    const project = index === mediaIds.length - 1 ? projects[1]! : large;
    const { video, manifest, transcript, clip, title } = await publish(
      catalog,
      store,
      owner!,
      project.id,
      fixture.published.transcript,
      index,
    );
    project.sources.push({ id: video.id, title });
    // Each prequeued job has a different real clip to retime and covers the
    // whole source. Normal pilot jobs usually time just the clip's lines.
    const jobs = Array.from({ length: jobsPerSource }, (_, jobIndex) => ({
      job: randomUUID(),
      clip: randomUUID(),
      at: new Date(
        queuedAt - (jobIndex * mediaIds.length + index),
      ).toISOString(),
    }));
    await database.transaction(async () => {
      for (const job of jobs) {
        await database.query(
          `
          INSERT INTO clip_candidates
          SELECT (jsonb_populate_record(NULL::clip_candidates,
             to_jsonb(c) || jsonb_build_object('id', $2::uuid, 'idempotency_key', $2::uuid::text))).*
          FROM clip_candidates c WHERE id = $1
        `,
          [clip.id, job.clip],
        );
        await database.query(
          `
          INSERT INTO clip_language_evidence
          SELECT (jsonb_populate_record(NULL::clip_language_evidence,
             to_jsonb(e) || jsonb_build_object('clip_id', $2::uuid))).*
          FROM clip_language_evidence e WHERE clip_id = $1
        `,
          [clip.id, job.clip],
        );
        await database.query(
          `
          INSERT INTO jobs (id, project_id, kind, state, idempotency_key, payload, created_at, updated_at)
          VALUES ($1, $2, 'word_timing', 'queued', $1::uuid::text, $3, $4, $4)
        `,
          [
            job.job,
            project.id,
            JSON.stringify({
              transcriptVersionId: manifest.id,
              catalogVideoId: video.id,
              youtubeVideoId: manifest.videoId,
              workerId: owner!.userId,
              segmentIds: transcript.segments.map(({ id }) => id),
              clips: [{ id: job.clip, rangeRevision: 1 }],
            }),
            job.at,
          ],
        );
      }
    });
  }
  return { projects, worker: owner! };
}
