import { inviteAndAcceptFixtureMember } from "../fixtures/project-membership.ts";
/**
 * #53 end-to-end backup/restore rehearsal against REAL PostgreSQL.
 *
 * Opt-in only. Requires a disposable loopback cluster and a NON-superuser role
 * with CREATEDB, plus PostgreSQL client tools (pg_dump/pg_restore) on disk:
 *
 *   VERA53_TEST_PG_ADMIN_URL=postgresql://<role>:<secret>@127.0.0.1:<port>/postgres
 *   VERA53_TEST_PG_BIN=/Applications/Postgres.app/Contents/Versions/18/bin
 *
 * Only synthetic data is created, in databases named vera50_test_*, all of
 * which are dropped afterwards. Never point this at the Producer's pilot data.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { withPilotWorkerWrite } from "../../scripts/pilot-host/worker-gate.ts";

import { SharedProjectCatalog } from "@research-video/catalog";
import {
  CloudDatabaseLocalModelOperationStore,
  ContentAddressedImmutableArtifactStore,
  TranscriptImmutableByteObjectStore,
} from "@research-video/catalog/local-model-operation-runner";
import {
  AudioPeakCount,
  type TranscriptManifest,
} from "@research-video/contracts";
import {
  createPostgresDatabase,
  runCloudMigrations,
  type SqlDatabase,
} from "@research-video/db-cloud";
import {
  LocalStagedUploadUrlIssuer,
  LocalTranscriptObjectStore,
} from "@research-video/storage";
import { normalizeTranscriptFixture } from "@research-video/transcript";

import {
  authenticateDevBearer,
  createCloudApi,
} from "../../apps/cloud-api/src/app.ts";
import {
  createOperatorApi,
  OperatorCounters,
  PilotWriteGate,
} from "../../apps/cloud-api/src/pilot-operations.ts";
import { backupPilot, restorePilot } from "../../scripts/pilot-data.ts";
import { createKeyFile } from "../../scripts/pilot-host/backup-crypto.ts";
import {
  collectStatus,
  formatStatus,
  hostSettings,
  recoverBackup,
  runBackup,
  runRestoreDrill,
} from "../../scripts/pilot-host/operations.ts";
import wordFixture from "../fixtures/transcripts/english-word.json" with { type: "json" };

const adminUrl = process.env.VERA53_TEST_PG_ADMIN_URL;
const pgBin = process.env.VERA53_TEST_PG_BIN;
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

function audioFixture() {
  // One second of audible 440 Hz mono PCM in the application's preview format.
  const bytes = Buffer.alloc(44 + 16_000);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8_000, 24);
  bytes.writeUInt32LE(16_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(16_000, 40);
  for (let sample = 0; sample < 8_000; sample++)
    bytes.writeInt16LE(
      Math.round(8_000 * Math.sin((2 * Math.PI * 440 * sample) / 8_000)),
      44 + sample * 2,
    );
  return bytes;
}

async function keepPublishedArtifacts(
  db: SqlDatabase,
  store: LocalTranscriptObjectStore,
  ids: { project: string; video: string; transcript: string; actor: string },
) {
  const prefix = `projects/${ids.project}/backup-fixture`;
  const keep = (name: string) => {
    const bytes = Buffer.from(JSON.stringify({ fixture: name }));
    return store.put({
      key: `${prefix}/${name}.json`,
      bytes,
      sha256: digest(bytes),
      contentType: "application/json",
    });
  };
  const manifest = await keep("translation-manifest");
  const translation = await keep("translation-normalized");
  const scan = await keep("keyword-matches");
  const lineage = randomUUID();
  const version = randomUUID();
  const track = randomUUID();
  await db.query(
    `INSERT INTO transcript_translation_lineages
       (id, project_id, video_id, base_transcript_version_id, original_track_id,
        original_content_sha256, target_language, target_primary_language, provider,
        normalization_schema_version, idempotency_key, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,'es','es','fixture',1,$7,$8)`,
    [
      lineage,
      ids.project,
      ids.video,
      ids.transcript,
      track,
      "a".repeat(64),
      lineage,
      ids.actor,
    ],
  );
  await db.query(
    `INSERT INTO transcript_translation_versions
       (id, lineage_id, version, translated_track_id, translated_track_version,
        source_track_id, language, timing_precision, manifest_object_key,
        manifest_object_version_id, manifest_sha256, status, created_by)
     VALUES ($1,$2,1,$3,1,$4,'es','cue',$5,$6,$7,'active',$8)`,
    [
      version,
      lineage,
      randomUUID(),
      track,
      manifest.key,
      manifest.versionId,
      manifest.sha256,
      ids.actor,
    ],
  );
  for (const [type, object] of [
    ["manifest", manifest],
    ["translated-normalized", translation],
  ] as const) {
    await db.query(
      `INSERT INTO transcript_translation_artifacts
         (translation_version_id, artifact_type, object_key, object_version_id, byte_size, sha256)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        version,
        type,
        object.key,
        object.versionId,
        object.bytes.byteLength,
        object.sha256,
      ],
    );
  }
  await db.query(
    `INSERT INTO project_keyword_scans
       (id, project_id, video_id, transcript_version_id, keyword_set_version,
        scanner_schema_version, state, attempt, approved_keyword_count, artifact_object_key,
        artifact_object_version_id, artifact_sha256, artifact_size_bytes, artifact_schema_version,
        occurrence_count, matched_keyword_count, terminal_actor_id, completed_at)
     VALUES ($1,$2,$3,$4,99,1,'completed',1,1,$5,$6,$7,$8,1,0,0,$9,now())`,
    [
      randomUUID(),
      ids.project,
      ids.video,
      ids.transcript,
      scan.key,
      scan.versionId,
      scan.sha256,
      scan.bytes.byteLength,
      ids.actor,
    ],
  );
  return [manifest, translation, scan];
}

async function keepLocalModelArtifacts(
  db: ReturnType<typeof createPostgresDatabase>,
  store: LocalTranscriptObjectStore,
  actorId: string,
) {
  const artifacts = new ContentAddressedImmutableArtifactStore(
    new TranscriptImmutableByteObjectStore(store),
  );
  const sourceId = "argos-package-index";
  const sourceUrl = "https://fixture.invalid/argos/index.json";
  await db.query(
    `INSERT INTO local_model_sources (id, adapter, source_url, refresh_interval_hours)
     VALUES ($1, 'argos-package-index', $2, 24)`,
    [sourceId, sourceUrl],
  );
  const catalog = new CloudDatabaseLocalModelOperationStore(db, actorId);
  const entry = { from_code: "en", to_code: "es" };
  const rawFeed = JSON.stringify([entry]);
  const feed = await artifacts.putImmutable("raw_feed", Buffer.from(rawFeed));
  const rawEntry = await artifacts.putImmutable(
    "raw_candidate",
    Buffer.from(JSON.stringify(entry)),
  );
  const model = await artifacts.putImmutable(
    "artifact",
    Buffer.from("fixture model"),
  );
  const evidence = await artifacts.putImmutable(
    "evaluation",
    Buffer.from("fixture evaluation"),
  );
  const now = new Date().toISOString();
  const snapshotId = randomUUID();
  await catalog.putSnapshot(
    {
      id: snapshotId,
      sourceId,
      sourceUrl,
      fetchedAt: now,
      feedSha256: feed.sha256,
      rawFeed,
      entries: [entry],
    },
    feed,
  );
  const candidate = {
    id: randomUUID(),
    snapshotId,
    sourceId,
    artifactUrl: "https://fixture.invalid/argos/model",
    sourceLanguage: "en",
    targetLanguage: "es",
    packageVersion: "1",
    rawEntry: entry,
  } as const;
  await catalog.putCandidate(candidate, rawEntry);
  const evaluationId = randomUUID();
  await catalog.putEvaluation(
    {
      id: evaluationId,
      candidate,
      artifactSha256: model.sha256,
      byteSize: model.byteSize,
      archive: undefined,
      findings: [],
      evaluatedAt: now,
      runtimeFamily: "argos-translate",
      runtimeVersion: undefined,
      recommendation: "recommended",
    },
    evidence,
    model,
  );
  await catalog.putMirror(evaluationId, model);
  return [feed, rawEntry, model, evidence];
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  await new Promise<void>((closed) => server.close(() => closed()));
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}

describe.skipIf(!adminUrl)("Pilot #277 quota serialization", () => {
  it.each([
    "personOutstanding",
    "projectOutstanding",
    "personDaily",
    "projectDaily",
  ] as const)(
    "admits exactly one remaining %s slot across independent database connections",
    async (limitKey) => {
      const name = "vera50_test_quota_" + randomBytes(6).toString("hex");
      const admin = new Pool({ connectionString: adminUrl, max: 1 });
      const url = new URL(adminUrl!);
      url.pathname = "/" + name;
      const db = createPostgresDatabase(url.toString());
      const db2 = createPostgresDatabase(url.toString());
      const root = await mkdtemp(join(tmpdir(), "vera277-pg-"));
      try {
        await admin.query(`CREATE DATABASE "${name}"`);
        await runCloudMigrations(db);
        const owner = {
          userId: randomUUID(),
          externalSubject: "synthetic:quota-producer",
        };
        const guest = {
          userId: randomUUID(),
          externalSubject: "synthetic:quota-guest",
        };
        const other = {
          userId: randomUUID(),
          externalSubject: "synthetic:quota-other",
        };
        const policy = {
          producerSubject: owner.externalSubject,
          limits: {
            personOutstanding: 10,
            projectOutstanding: 10,
            personDaily: 10,
            projectDaily: 10,
            [limitKey]: 1,
          },
        };
        const now = () => new Date("2026-12-14T23:59:59Z");
        const a = new SharedProjectCatalog(
          db,
          new LocalTranscriptObjectStore(root),
          now,
          undefined,
          policy,
        );
        const b = new SharedProjectCatalog(
          db2,
          new LocalTranscriptObjectStore(root),
          now,
          undefined,
          policy,
        );
        for (const actor of [owner, guest, other])
          await a.registerUser(actor, "Fixture");
        const p1 = await a.createProject(owner, { name: "First" });
        const p2 = await a.createProject(owner, { name: "Second" });
        for (const project of [p1, p2]) {
          await inviteAndAcceptFixtureMember(
            a,
            owner,
            project.id,
            guest.userId,
            "researcher",
          );
          await inviteAndAcceptFixtureMember(
            a,
            owner,
            project.id,
            other.userId,
            "researcher",
          );
        }
        const person = limitKey.startsWith("person");
        const submit = (
          catalog: SharedProjectCatalog,
          actor: typeof owner,
          projectId: string,
          youtubeVideoId: string,
        ) =>
          catalog.addVideo(
            actor,
            projectId,
            {
              youtubeVideoId,
              canonicalUrl: "https://www.youtube.com/watch?v=" + youtubeVideoId,
              title: "Synthetic video",
              durationMs: 1000,
              sourceLanguage: "en",
            },
            { automaticLocalProcessing: true },
          );
        // Hold the actual scheduler row on a third independent connection.
        // Both submissions must reach that lock before either is admitted,
        // including the cross-project/person race (not a timing-only test).
        const blocker = new Pool({ connectionString: url.toString(), max: 1 });
        const lock = await blocker.connect();
        let waiting = 0;
        let finished = false;
        let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
        try {
          await lock.query("BEGIN");
          await lock.query(
            "SELECT singleton FROM pilot_transcription_scheduler WHERE singleton FOR UPDATE",
          );
          pending = Promise.allSettled([
            submit(a, guest, p1.id, "QuotaRace01"),
            submit(
              b,
              person ? guest : other,
              person ? p2.id : p1.id,
              "QuotaRace02",
            ),
          ]).then((result) => {
            finished = true;
            return result;
          });
          const deadline = Date.now() + 10000;
          while (!finished && Date.now() < deadline) {
            const activity = await admin.query<{ waiting: number }>(
              "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock' AND query LIKE 'SELECT singleton FROM pilot_transcription_scheduler%'",
              [name],
            );
            waiting = activity.rows[0]!.waiting;
            if (waiting === 2) break;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        } finally {
          await lock.query("ROLLBACK");
          lock.release();
          await blocker.end();
        }
        const result = await pending!;
        expect(
          waiting,
          "both admissions must wait on the durable scheduler row",
        ).toBe(2);
        expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(result.filter((r) => r.status === "rejected")).toEqual([
          {
            status: "rejected",
            reason: expect.objectContaining({
              statusCode: 429,
              limitKey,
              limit: 1,
            }),
          },
        ]);
        for (const table of [
          "jobs",
          "videos",
          "project_videos",
          "transcription_batch_items",
          "pilot_transcription_admissions",
          "pilot_transcription_admission_events",
        ]) {
          expect((await db.query("SELECT * FROM " + table)).rows).toHaveLength(
            1,
          );
        }
        // Unrelated person or project still has capacity.
        await expect(
          submit(b, other, p2.id, "QuotaRace03"),
        ).resolves.toBeDefined();
        expect(
          (await db.query("SELECT * FROM pilot_transcription_admission_events"))
            .rows,
        ).toHaveLength(2);
        if (limitKey === "personOutstanding") {
          // Work that waits in an archived project cannot run, so it does not
          // use up the person's places elsewhere (#286).
          const { rows } = await db.query<{ project_id: string }>(
            "SELECT project_id FROM pilot_transcription_admissions WHERE submitter_id=$1",
            [guest.userId],
          );
          const busy = rows[0]!.project_id;
          const free = busy === p1.id ? p2.id : p1.id;
          await expect(
            submit(a, guest, free, "QuotaRace04"),
          ).rejects.toMatchObject({ statusCode: 429 });
          await a.changeProjectState(owner, busy, "archive", {
            expectedVersion: (await a.getProject(owner, busy)).version,
            idempotencyKey: randomUUID(),
          });
          await expect(
            submit(a, guest, free, "QuotaRace04"),
          ).resolves.toBeDefined();
        }
      } finally {
        await db.close();
        await db2.close();
        await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
        await admin.end();
        await rm(root, { recursive: true, force: true });
      }
    },
    60000,
  );
});

describe.skipIf(!adminUrl)("Pilot #277 durable fair claim", () => {
  it("rotates across connections, preserves the lease and excludes ineligible work", async () => {
    const name = "vera50_test_fair_" + randomBytes(6).toString("hex");
    const admin = new Pool({ connectionString: adminUrl, max: 1 });
    const url = new URL(adminUrl!);
    url.pathname = "/" + name;
    const db = createPostgresDatabase(url.toString());
    const db2 = createPostgresDatabase(url.toString());
    const root = await mkdtemp(join(tmpdir(), "vera277-fair-pg-"));
    try {
      await admin.query(`CREATE DATABASE "${name}"`);
      await runCloudMigrations(db);
      const actor = (name: string) => ({
        userId: randomUUID(),
        externalSubject: "synthetic:" + name,
      });
      const owner = actor("producer"),
        guest = actor("guest"),
        revoked = actor("revoked"),
        disabled = actor("disabled"),
        viewer = actor("viewer"),
        outsider = actor("outsider");
      const policy = {
        producerSubject: owner.externalSubject,
        limits: {
          personOutstanding: 10,
          projectOutstanding: 30,
          personDaily: 20,
          projectDaily: 50,
        },
      };
      let tick = Date.parse("2026-12-14T12:00:00Z");
      const now = () => new Date(tick++);
      const a = new SharedProjectCatalog(
        db,
        new LocalTranscriptObjectStore(root),
        now,
        undefined,
        policy,
      );
      const b = new SharedProjectCatalog(
        db2,
        new LocalTranscriptObjectStore(root),
        now,
        undefined,
        policy,
      );
      for (const person of [owner, guest, revoked, disabled, viewer, outsider])
        await a.registerUser(person, "Fixture");
      const project = await a.createProject(owner, { name: "Pilot" });
      const outside = await a.createProject(outsider, { name: "Outside" });
      await inviteAndAcceptFixtureMember(
        a,
        outsider,
        outside.id,
        owner.userId,
        "researcher",
      );
      for (const person of [guest, revoked, disabled, viewer])
        await inviteAndAcceptFixtureMember(
          a,
          owner,
          project.id,
          person.userId,
          "researcher",
        );
      const submit = (
        person: typeof owner,
        id: string,
        projectId = project.id,
      ) =>
        a.addVideo(
          person,
          projectId,
          {
            youtubeVideoId: id,
            canonicalUrl: "https://www.youtube.com/watch?v=" + id,
            title: "Fixture",
            durationMs: 1000,
            sourceLanguage: "en",
          },
          { automaticLocalProcessing: true },
        );
      for (let i = 0; i < 5; i++)
        await submit(owner, "Owner" + String(i).padStart(6, "0"));
      for (let i = 0; i < 5; i++)
        await submit(guest, "Guest" + String(i).padStart(6, "0"));
      await submit(revoked, "Revoked0001");
      await submit(disabled, "Disable0001");
      await submit(viewer, "Viewer00001");
      await submit(outsider, "Outside0001", outside.id);
      await submit(owner, "Hosted00001");
      await submit(owner, "Cloud000001");
      await submit(owner, "Unknown0001");
      await db.query(
        "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
        [project.id, revoked.userId],
      );
      await db.query("UPDATE users SET admission_disabled=true WHERE id=$1", [
        disabled.userId,
      ]);
      await db.query(
        "UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",
        [project.id, viewer.userId],
      );
      await db.query(
        "UPDATE jobs SET payload=jsonb_set(payload,'{executionLocation}',to_jsonb('hosted'::text)) WHERE payload->>'youtubeVideoId'='Hosted00001'",
      );
      await db.query(
        "UPDATE jobs SET payload=jsonb_set(payload,'{transcriptionExecutionPolicy,execution}',to_jsonb('cloud'::text)) WHERE payload->>'youtubeVideoId'='Cloud000001'",
      );
      await db.query(
        "UPDATE pilot_transcription_admissions SET submitter_id=NULL WHERE job_id IN (SELECT id FROM jobs WHERE payload->>'youtubeVideoId'='Unknown0001')",
      );
      const claim = (catalog: SharedProjectCatalog, person = owner) =>
        catalog.claimTranscriptionJob(person, "local", 120, false, true);
      expect(await claim(a, guest)).toBeUndefined();
      expect(await claim(a, outsider)).toBeUndefined();
      expect(
        await a.claimTranscriptionJob(owner, "hosted", 120, false, true),
      ).toBeUndefined();
      expect(
        await a.producerTranscriptionCounts(owner.externalSubject),
      ).toEqual({ queued: 10, running: 0 });
      const first = await claim(a);
      expect(first?.job.payload.youtubeVideoId).toBe("Owner000000");
      const second = await claim(b);
      expect(second?.job.payload.youtubeVideoId).toBe("Guest000000");
      expect(second?.job.id).not.toBe(first?.job.id);
      // A second claim never steals an unexpired attempt. After lease expiry
      // it may be reclaimed on the owner's next turn without a quota charge.
      tick += 121000;
      const reclaimed = await claim(b);
      expect(reclaimed?.job.id).toBe(first?.job.id);
      expect(reclaimed?.lease.attempt).toBe(first!.lease.attempt + 1);
      await expect(
        a.heartbeatTranscriptionJob(
          owner,
          first!.job.id,
          first!.lease.attempt,
          120,
          "acquiring",
        ),
      ).rejects.toThrow();
      const settle = async (
        catalog: SharedProjectCatalog,
        job: NonNullable<typeof first>,
      ) =>
        catalog.failTranscriptionJob(owner, job.job.id, {
          attempt: job.lease.attempt,
          code: "fixture_failure",
          message: "Fixture",
          retryable: false,
        });
      await settle(b, reclaimed!);
      const order = [first!.job.payload.youtubeVideoId];
      for (let i = 1; i < 10; i++) {
        const catalog = i % 2 === 0 ? a : b;
        const next = await claim(catalog);
        expect(next).toBeDefined();
        order.push(next!.job.payload.youtubeVideoId);
        await settle(catalog, next!);
      }
      expect(order).toEqual(
        Array.from(
          { length: 10 },
          (_, i) =>
            (i % 2 === 0 ? "Owner" : "Guest") +
            String(Math.floor(i / 2)).padStart(6, "0"),
        ),
      );
      expect(await claim(a)).toBeUndefined();
      expect(
        await a.producerTranscriptionCounts(owner.externalSubject),
      ).toEqual({ queued: 0, running: 0 });
      expect(
        (
          await db.query(
            "SELECT service_ordinal::int AS ordinal FROM pilot_transcription_scheduler",
          )
        ).rows,
      ).toEqual([{ ordinal: 12 }]);
      expect(
        (await db.query("SELECT * FROM pilot_transcription_admission_events"))
          .rows,
      ).toHaveLength(17);
      // Generic local workers retain their prior membership-based path.
      expect(
        await a.claimTranscriptionJob(outsider, "local", 120),
      ).toBeDefined();
      // A concurrent worker holding the job lock must not deadlock a private
      // cancellation or mutate its items. Reload and retry after it releases.
      const queue = await a.pilotTranscriptionQueue(owner.externalSubject);
      expect(queue.jobs).toHaveLength(4);
      expect(queue.jobs.every((job) => job.state === "ineligible")).toBe(true);
      const target = queue.jobs[0]!;
      const command = {
        jobId: target.jobId,
        expectedAttempt: target.attempt,
        expectedGeneration: target.generation,
        idempotencyKey: "pg-lock",
      };
      await db2.withTransaction(async () => {
        await db2.query("SELECT id FROM jobs WHERE id=$1 FOR UPDATE", [
          target.jobId,
        ]);
        await expect(
          a.cancelPilotTranscription(owner.externalSubject, command),
        ).rejects.toMatchObject({ code: "55P03" });
      });
      expect(
        await b.cancelPilotTranscription(owner.externalSubject, command),
      ).toEqual({ outcome: "canceled" });
      expect(
        await a.cancelPilotTranscription(owner.externalSubject, command),
      ).toEqual({ outcome: "canceled" });
      // An admitted running guest's cancellation still settles by lease
      // expiry if their membership is removed before the worker returns.
      await submit(guest, "Expire00001");
      const active = (await claim(a))!;
      expect(active.job.payload.youtubeVideoId).toBe("Expire00001");
      const row = (
        await b.pilotTranscriptionQueue(owner.externalSubject)
      ).jobs.find((job) => job.jobId === active.job.id)!;
      await b.cancelPilotTranscription(owner.externalSubject, {
        jobId: row.jobId,
        expectedAttempt: row.attempt,
        expectedGeneration: row.generation,
        idempotencyKey: "pg-expiry",
      });
      await db.query(
        "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
        [project.id, guest.userId],
      );
      tick += 121000;
      expect(await claim(a)).toBeUndefined();
      expect(
        (await db.query("SELECT state FROM jobs WHERE id=$1", [row.jobId]))
          .rows,
      ).toEqual([{ state: "canceled" }]);
      expect(
        (
          await db.query("SELECT job_id FROM worker_leases WHERE job_id=$1", [
            row.jobId,
          ])
        ).rows,
      ).toEqual([]);
    } finally {
      await db.close();
      await db2.close();
      await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  }, 60000);
});

describe.skipIf(!adminUrl || !pgBin)("Mac pilot Producer admission", () => {
  it("leaves an invited researcher's earlier submission untouched in the shared automatic batch", async () => {
    const name = "vera50_test_worker_" + randomBytes(6).toString("hex");
    const admin = new Pool({ connectionString: adminUrl, max: 1 });
    const url = new URL(adminUrl!);
    url.pathname = "/" + name;
    const db = createPostgresDatabase(url.toString());
    const root = await mkdtemp(join(tmpdir(), "vera270-pg-"));
    try {
      await admin.query(`CREATE DATABASE "${name}"`);
      await runCloudMigrations(db);
      const catalog = new SharedProjectCatalog(
        db,
        new LocalTranscriptObjectStore(root),
      );
      const owner = {
        userId: randomUUID(),
        externalSubject: "synthetic:producer",
      };
      const guest = {
        userId: randomUUID(),
        externalSubject: "synthetic:guest",
      };
      await catalog.registerUser(owner, "Producer fixture");
      await catalog.registerUser(guest, "Guest fixture");
      const project = await catalog.createProject(owner, {
        name: "Pilot worker",
      });
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        guest.userId,
        "researcher",
      );
      const submit = (actor: typeof owner, youtubeVideoId: string) =>
        catalog.addVideo(
          actor,
          project.id,
          {
            youtubeVideoId,
            canonicalUrl: "https://www.youtube.com/watch?v=" + youtubeVideoId,
            title: "Fixture",
            durationMs: 4000,
            sourceLanguage: "en",
          },
          { automaticLocalProcessing: true },
        );
      await submit(guest, "Fixture270G");
      await submit(owner, "Fixture270P");
      const counts = () =>
        catalog.producerTranscriptionCounts(owner.externalSubject);
      expect(await counts()).toEqual({ queued: 1, running: 0 });
      const claim = (actor: typeof owner) =>
        catalog.claimTranscriptionJob(actor, "local", 120, false, true);
      expect(await claim(guest)).toBeUndefined();
      expect(await claim(owner)).toBeDefined();
      expect(await counts()).toEqual({ queued: 0, running: 1 });
      expect(await claim(owner)).toBeUndefined();
      expect(
        (
          await db.query(
            "SELECT id FROM jobs WHERE kind='transcription' AND state='queued'",
          )
        ).rows,
      ).toHaveLength(1);
    } finally {
      await db.close();
      await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  }, 60000);
});

describe.skipIf(!adminUrl || !pgBin)(
  "Mac pilot encrypted backup and restore drill (real PostgreSQL)",
  () => {
    it("backs up online, stores an encrypted verified copy off-device, restores it fresh, and reports tampering", async () => {
      process.env.PATH = `${pgBin}:${process.env.PATH ?? ""}`;
      const root = await mkdtemp(join(tmpdir(), "vera53-pg-"));
      const sourceName = `vera50_test_src_${randomBytes(4).toString("hex")}`;
      let recoveredName: string | undefined;
      const admin = new Pool({ connectionString: adminUrl, max: 1 });
      await admin.query(`CREATE DATABASE "${sourceName}"`);
      const sourceUrl = new URL(adminUrl!);
      sourceUrl.pathname = `/${sourceName}`;
      const database = createPostgresDatabase(sourceUrl.toString());
      const objectRoot = join(root, "objects");
      const operatorPort = await freePort();
      const gate = new PilotWriteGate(objectRoot);
      const operator = createOperatorApi({
        port: operatorPort,
        gate,
        counters: new OperatorCounters(),
      });
      try {
        // --- Seed one real published transcript through the signed HTTP path.
        await runCloudMigrations(database);
        const store = new LocalTranscriptObjectStore(objectRoot);
        const signer = new LocalStagedUploadUrlIssuer(
          "http://127.0.0.1:43111/",
          "synthetic-fixture-signing-key-32-bytes-minimum",
        );
        const catalog = new SharedProjectCatalog(
          database,
          store,
          () => new Date(),
          signer,
        );
        const actor = {
          userId: randomUUID(),
          externalSubject: "synthetic:vera53",
        };
        await catalog.registerUser(actor, "Fixture author");
        const project = await catalog.createProject(actor, {
          name: "Synthetic #53 project",
        });
        const video = await catalog.addVideo(actor, project.id, {
          youtubeVideoId: "fixture-english",
          canonicalUrl: "https://www.youtube.com/watch?v=fixture-english",
          title: "Fixture video",
          durationMs: 4_000,
          sourceLanguage: "en",
        });
        const grant = await catalog.createTranscriptUpload(actor, {
          projectId: project.id,
          catalogVideoId: video.id,
          lineageId: randomUUID(),
          version: 1,
          artifactTypes: ["english-normalized", "english-srt"],
        });
        const app = createCloudApi({
          catalog,
          authenticate: authenticateDevBearer,
          localArtifacts: { store, issuer: signer, objectRoot, gate },
        });
        const marker = `SYNTHETIC-MARKER-${randomUUID()}`;
        const wav = audioFixture();
        const projectPath = `/api/projects/${project.id}`;
        const auth = {
          authorization: `Bearer ${actor.userId}|${actor.externalSubject}`,
        };
        const transcriptId = randomUUID();
        let sourceId: string;
        try {
          const upload = async (
            type: "english-normalized" | "english-srt" | "manifest",
            bytes: Uint8Array,
          ) => {
            const target = grant.targets.find((item) => item.type === type)!;
            const response = await app.inject({
              method: "PUT",
              url: new URL(target.uploadUrl).pathname,
              payload: Buffer.from(bytes),
              headers: {
                "content-type":
                  type === "english-srt"
                    ? "application/x-subrip"
                    : "application/json",
              },
            });
            expect(response.statusCode).toBe(200);
            return {
              type,
              objectKey: target.objectKey,
              objectVersionId: String(response.headers["x-amz-version-id"]),
              byteSize: bytes.length,
              sha256: digest(bytes),
            };
          };
          const transcript = normalizeTranscriptFixture({
            ...wordFixture,
            track: { ...wordFixture.track, videoId: video.youtubeVideoId },
          });
          const normalized = await upload(
            "english-normalized",
            new TextEncoder().encode(JSON.stringify(transcript)),
          );
          const srt = await upload(
            "english-srt",
            new TextEncoder().encode(
              `1\n00:00:00,000 --> 00:00:04,000\n${marker}\n`,
            ),
          );
          const manifest: TranscriptManifest = {
            schemaVersion: 1,
            id: transcriptId,
            projectId: project.id,
            catalogVideoId: video.id,
            videoId: video.youtubeVideoId,
            lineageId: grant.lineageId,
            version: 1,
            sourceLanguage: "en",
            targetLanguage: "en",
            timingPrecision: "word",
            provider: "fixture",
            normalizationSchemaVersion: 1,
            jobId: grant.jobId,
            createdBy: actor.userId,
            createdAt: new Date().toISOString(),
            artifacts: [normalized, srt],
          };
          const manifestRef = await upload(
            "manifest",
            new TextEncoder().encode(JSON.stringify(manifest)),
          );
          const finalized = await app.inject({
            method: "POST",
            url: "/api/transcripts/finalize",
            headers: {
              authorization: `Bearer ${actor.userId}|${actor.externalSubject}`,
            },
            payload: {
              uploadId: grant.uploadId,
              idempotencyKey: `synthetic:${transcriptId}`,
              manifest: manifestRef,
            },
          });
          expect(finalized.statusCode).toBe(200);
          const audio = await app.inject({
            method: "POST",
            url: projectPath + "/audio/from-file",
            headers: auth,
            payload: {
              idempotencyKey: "backup-audio-source",
              title: "Fixture tone",
              role: "ambience",
              originalSha256: digest(wav),
              durationMs: 1_000,
              peaks: Array.from({ length: AudioPeakCount }, () => 0.25),
              previewBase64: wav.toString("base64"),
            },
          });
          expect(audio.statusCode, audio.body).toBe(201);
          sourceId = audio.json<{ id: string }>().id;
          const selection = await app.inject({
            method: "POST",
            url: projectPath + "/items",
            headers: auth,
            payload: {
              idempotencyKey: "backup-audio-selection",
              kind: "audio",
              sourceId,
              content: {
                title: "Selected fixture tone",
                startMs: 100,
                endMs: 900,
                role: "ambience",
              },
            },
          });
          expect(selection.statusCode, selection.body).toBe(201);
        } finally {
          await app.close();
        }
        const published = await keepPublishedArtifacts(database, store, {
          project: project.id,
          video: video.id,
          transcript: transcriptId,
          actor: actor.userId,
        });
        const modelArtifacts = await keepLocalModelArtifacts(
          database,
          store,
          actor.userId,
        );

        // --- Backup ONLINE: the API process (here, its gate + operator port) keeps running.
        await operator.listen({ host: "127.0.0.1", port: operatorPort });
        const home = join(root, "home");
        const offsite = join(root, "offsite");
        await mkdir(offsite, { recursive: true });
        const settings = hostSettings({
          PILOT_HOME: home,
          PILOT_PG_URL: sourceUrl.toString(),
          PILOT_OBJECT_ROOT: objectRoot,
          PILOT_BACKUP_DESTINATION: offsite,
          PILOT_BACKUP_KEY_FILE: join(root, "keys", "backup.key"),
          PILOT_DRILL_PG_URL: adminUrl!,
          OPERATOR_PORT: String(operatorPort),
        });
        await mkdir(join(root, "keys"), { mode: 0o700 });
        await createKeyFile(settings.keyFile);
        // A publication admitted before the backup must drain. The next
        // publication must wait for the backup marker to disappear.
        const worker = new Pool({ connectionString: sourceUrl.toString() });
        const backup = await (async () => {
          let release!: () => void;
          const hold = new Promise<void>((resolve) => {
            release = resolve;
          });
          let entered = false;
          const active = withPilotWorkerWrite(worker, objectRoot, async () => {
            entered = true;
            await hold;
          });
          try {
            await vi.waitFor(() => expect(entered).toBe(true), {
              timeout: 10000,
            });
            const pending = runBackup(settings);
            try {
              await vi.waitFor(
                async () => {
                  const waiting = await worker.query(
                    "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())",
                  );
                  expect(waiting.rowCount).toBe(1);
                },
                { timeout: 15000 },
              );
              const later = withPilotWorkerWrite(
                worker,
                objectRoot,
                async () => {
                  expect((await gate.status()).writesBlocked).toBe(false);
                  return "published";
                },
              );
              release();
              await active;
              const [result, publication] = await Promise.all([pending, later]);
              expect(publication).toBe("published");
              return result;
            } finally {
              release();
              await pending;
            }
          } finally {
            release();
            await active;
            await worker.end();
          }
        })();
        expect(await readdir(offsite)).toEqual([backup.name]);
        // The write gate was released after the backup.
        expect(await gate.status()).toMatchObject({
          writesBlocked: false,
          inFlightWrites: 0,
        });
        // Nothing readable leaves the laptop.
        const encrypted = await readFile(join(offsite, backup.name));
        expect(encrypted.includes(Buffer.from(marker))).toBe(false);
        expect(encrypted.includes(Buffer.from("Synthetic #53 project"))).toBe(
          false,
        );
        expect(await readdir(join(home, "staging"))).toEqual([]);

        // --- Restore drill into a brand-new database and object folder.
        const drill = await runRestoreDrill(settings);
        expect(drill.backup).toBe(backup.name);
        const leftover = await admin.query<{ datname: string }>(
          "SELECT datname FROM pg_database WHERE datname LIKE 'vera50_test_drill_%'",
        );
        expect(leftover.rows).toEqual([]);
        let status = await collectStatus(settings, new Date(), async () => ({
          loaded: false,
          running: false,
        }));
        expect(status.backup.lastSuccess?.name).toBe(backup.name);
        expect(status.drill.lastSuccess?.backup).toBe(backup.name);
        expect(status.problems.join("\n")).not.toMatch(/backup|drill/iu);

        const recovery = await recoverBackup(
          settings,
          join(offsite, backup.name),
          join(root, "recovered-objects"),
        );
        recoveredName = recovery.database;
        const recoveredUrl = new URL(adminUrl!);
        recoveredUrl.pathname = `/${recoveredName}`;
        const recoveredDb = createPostgresDatabase(recoveredUrl.toString());
        const recoveredStore = new LocalTranscriptObjectStore(
          recovery.objectRoot,
        );
        const recoveredApi = createCloudApi({
          catalog: new SharedProjectCatalog(recoveredDb, recoveredStore),
          authenticate: authenticateDevBearer,
        });
        try {
          const selection = await recoveredApi.inject({
            url: projectPath + "/items?kind=audio",
            headers: auth,
          });
          expect(selection.statusCode).toBe(200);
          expect(selection.body).toContain("Selected fixture tone");
          const playback = await recoveredApi.inject({
            url: `${projectPath}/audio/${sourceId}/playback`,
            headers: auth,
          });
          expect(playback.statusCode, playback.body).toBe(200);
          expect(playback.headers["content-type"]).toBe("audio/wav");
          expect(playback.rawPayload).toEqual(wav);
          for (const object of published) {
            const stored = await recoveredStore.get(
              object.key,
              object.versionId,
            );
            expect(stored?.sha256).toBe(object.sha256);
          }
          for (const artifact of modelArtifacts) {
            const stored = await recoveredStore.head(artifact.id);
            expect(stored).toMatchObject({
              sha256: artifact.sha256,
              byteSize: artifact.byteSize,
            });
          }
        } finally {
          await recoveredApi.close();
          await recoveredDb.close();
        }
        expect(drill.audioFilesChecked).toBe(1);
        expect(status.drill.lastSuccess?.audioFilesChecked).toBe(1);
        expect(formatStatus(status)).toContain(
          "Library audio files checked: 1",
        );

        // --- A tampered off-device copy fails the drill visibly; live data untouched.
        const flipped = Buffer.from(encrypted);
        flipped[200] = (flipped[200] ?? 0) ^ 0xff;
        await writeFile(join(offsite, backup.name), flipped);
        await expect(runRestoreDrill(settings)).rejects.toThrow("integrity");
        status = await collectStatus(settings, new Date(), async () => ({
          loaded: false,
          running: false,
        }));
        expect(status.problems.join("\n")).toContain(
          "Latest restore drill FAILED",
        );
        const live = await catalog.listProjects(actor);
        expect(live.map((p) => p.name)).toContain("Synthetic #53 project");
      } finally {
        await operator.close();
        await database.close();
        if (recoveredName)
          await admin.query(`DROP DATABASE "${recoveredName}"`);
        await admin.query(`DROP DATABASE IF EXISTS "${sourceName}"`);
        await admin.end();
        await rm(root, { recursive: true, force: true });
      }
    }, 180_000);
  },
);

describe.skipIf(!adminUrl || !pgBin)(
  "Ordinary pilot backup of retained library objects (real PostgreSQL)",
  () => {
    it.each([false, true])(
      "round trips retained library objects (reference picture migration applied: %s)",
      async (hasPictures) => {
        process.env.PATH = `${pgBin}:${process.env.PATH ?? ""}`;
        const root = await mkdtemp(join(tmpdir(), "vera129-pg-"));
        const suffix = randomBytes(6).toString("hex");
        const sourceName = `vera50_test_src_${suffix}`;
        const targetName = `vera50_test_dst_${suffix}`;
        const admin = new Pool({ connectionString: adminUrl, max: 1 });
        const sourceUrl = new URL(adminUrl!);
        sourceUrl.pathname = `/${sourceName}`;
        const targetUrl = new URL(adminUrl!);
        targetUrl.pathname = `/${targetName}`;
        const database = createPostgresDatabase(sourceUrl.toString());
        const objectRoot = join(root, "objects");
        const backupRoot = join(root, "backup");
        const targetRoot = join(root, "restored");
        const store = new LocalTranscriptObjectStore(objectRoot);
        const expected: Array<Awaited<ReturnType<typeof store.put>>> = [];
        try {
          await admin.query(`CREATE DATABASE "${sourceName}"`);
          await admin.query(`CREATE DATABASE "${targetName}"`);
          if (hasPictures) {
            await runCloudMigrations(database);
          } else {
            // Apply the genuine historical migration sequence.
            const migrations = new URL(
              "../../packages/db-cloud/migrations/",
              import.meta.url,
            );
            const old = join(root, "old-migrations");
            await mkdir(old);
            for (const file of await readdir(migrations)) {
              if (/^\d{4}_.*\.sql$/u.test(file) && file < "0062")
                await copyFile(new URL(file, migrations), join(old, file));
            }
            await runCloudMigrations(database, old);
          }
          const actor = {
            userId: randomUUID(),
            externalSubject: "synthetic:vera129",
          };
          const catalog = new SharedProjectCatalog(database, store);
          if (hasPictures) {
            await catalog.registerUser(actor, "Synthetic fixture");
          } else {
            // This historical schema predates profile_pending (0092).
            await database.query(
              "INSERT INTO users(id,external_subject,handle,normalized_handle,display_name) VALUES($1,$2,$3,$3,$4)",
              [
                actor.userId,
                actor.externalSubject,
                "synthetic_vera129",
                "Synthetic fixture",
              ],
            );
          }
          // The pre-0062 fixture predates admission_disabled (0073).
          // Seed that version's project without invoking today's admission API.
          const project = hasPictures
            ? await catalog.createProject(actor, {
                name: "Synthetic backup fixture",
              })
            : { id: randomUUID() };
          if (!hasPictures) {
            await database.query(
              "INSERT INTO projects(id,name,created_by,kind,visibility) VALUES($1,'Synthetic backup fixture',$2,'shared','invitation_only')",
              [project.id, actor.userId],
            );
            await database.query(
              "INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'owner')",
              [project.id, actor.userId],
            );
          }
          const source = randomUUID();
          const quote = randomUUID();
          const still = randomUUID();
          const capture = randomUUID();
          await database.query(
            "INSERT INTO library_sources(project_id,id,kind) VALUES($1,$2,'offline')",
            [project.id, source],
          );
          await database.query(
            "INSERT INTO library_items(id,project_id,source_id,kind,content,created_by) VALUES($1,$2,$3,'quote','{}',$4),($5,$2,$3,'still','{}',$4)",
            [quote, project.id, source, actor.userId, still],
          );
          await database.query(
            "INSERT INTO extension_captures(project_id,capture_id,actor_id,kind,request_fingerprint,source_id,item_id) VALUES($1,$2,$3,'quote',$4,$5,$6)",
            [project.id, capture, actor.userId, "a".repeat(64), source, quote],
          );
          const keep = async (family: string, owner: string, role: string) => {
            const bytes = Buffer.from(
              role === "original" || role === "top"
                ? "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII="
                : "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              "base64",
            );
            const object = await store.put({
              key: `projects/${project.id}/library/${family}/${owner}/${role}/${digest(bytes)}`,
              bytes,
              sha256: digest(bytes),
              contentType: "image/png",
            });
            expected.push(object);
            return [object.key, object.versionId, object.sha256, bytes.length];
          };
          for (const role of ["original", "display", "thumbnail"]) {
            const ref = await keep("stills", still, role);
            await database.query(
              `INSERT INTO library_still_assets(project_id,item_id,role,object_key,object_version_id,sha256,byte_size,mime_type,width,height,provenance)
               VALUES($1,$2,$3,$4,$5,$6,$7,'image/png',1,1,$8)`,
              [
                project.id,
                still,
                role,
                ...ref,
                role === "original" ? "{}" : null,
              ],
            );
          }
          for (const role of ["top", "passage"]) {
            const ref = await keep("captures", capture, role);
            await database.query(
              `INSERT INTO extension_capture_assets(project_id,capture_id,role,source_id,item_id,object_key,object_version_id,sha256,byte_size,mime_type,width,height,provenance)
               VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'image/png',1,1,'{}')`,
              [project.id, capture, role, source, quote, ...ref],
            );
          }
          if (hasPictures) {
            for (const kind of ["source", "quote"]) {
              const owner = kind === "source" ? source : quote;
              const revision = randomUUID();
              for (const role of ["original", "display", "thumbnail"]) {
                const ref = await keep(
                  `reference-pictures/${kind}`,
                  owner,
                  role,
                );
                await database.query(
                  `INSERT INTO library_reference_pictures(project_id,owner_kind,owner_id,source_id,item_id,role,revision_id,object_key,object_version_id,sha256,byte_size,mime_type,width,height)
                   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'image/png',1,1)`,
                  [
                    project.id,
                    kind,
                    owner,
                    kind === "source" ? owner : null,
                    kind === "quote" ? owner : null,
                    role,
                    revision,
                    ...ref,
                  ],
                );
              }
            }
          }
          const thumbnail = Buffer.from("synthetic WebP derivative");
          const preview = Buffer.from("synthetic MP4 derivative");
          const localVideo = hasPictures
            ? await catalog.library.publishLocalVisual(
                actor,
                project.id,
                {
                  kind: "local_video",
                  bibliography: {},
                  details: {
                    durationMs: 1_000,
                    localFile: {
                      sha256: digest(Buffer.from("fixture original")),
                      byteSize: 16,
                      format: "mp4",
                    },
                  },
                },
                thumbnail,
                preview,
              )
            : undefined;
          if (localVideo) {
            for (const role of ["thumbnail", "preview"] as const)
              expected.push(
                await catalog.library.getLocalFileAsset(
                  actor,
                  project.id,
                  localVideo.id,
                  role,
                ),
              );
          }
          await database.close();
          const backup = await backupPilot(
            sourceUrl.toString(),
            objectRoot,
            backupRoot,
            { offline: true, apiOrigin: "http://127.0.0.1" },
          );
          const manifest = JSON.parse(
            await readFile(join(backupRoot, "manifest.json"), "utf8"),
          );
          if (!hasPictures) {
            // Recreate the manifest layout written by the pre-#294 CLI for
            // this historical catalog, which has no omitted object references.
            manifest.format = "VERA50_PILOT_BACKUP_V1";
            for (const table of [
              "library_audio_assets",
              "transcript_translation_artifacts",
              "transcript_translation_versions",
              "project_keyword_scans",
              "local_model_feed_snapshots",
              "local_model_candidates",
              "local_model_evaluations",
              "local_model_versions",
            ]) {
              delete manifest.tableCounts[table];
              delete manifest.tableDigests[table];
            }
            const bytes = Buffer.from(JSON.stringify(manifest));
            await writeFile(join(backupRoot, "manifest.json"), bytes);
            await writeFile(
              join(backupRoot, "manifest.sha256"),
              digest(bytes) + "\n",
            );
          }
          // Remove only this test's original store before restoring.
          await rm(objectRoot, { recursive: true });
          const restored = await restorePilot(
            backupRoot,
            targetUrl.toString(),
            targetRoot,
          );
          const target = new LocalTranscriptObjectStore(targetRoot);
          for (const object of expected) {
            const actual = await target.get(object.key, object.versionId);
            expect(actual?.bytes, object.key).toEqual(
              new Uint8Array(object.bytes),
            );
            expect(actual?.sha256).toBe(object.sha256);
            expect(digest(actual!.bytes)).toBe(object.sha256);
          }
          expect(backup.objects).toBe(expected.length);
          expect(restored.objects).toBe(expected.length);
          expect(manifest.references).toHaveLength(expected.length);
          expect(manifest.tableCounts.library_still_assets).toBe(3);
          expect(manifest.tableCounts.extension_capture_assets).toBe(2);
          if (hasPictures) {
            expect(manifest.tableCounts.library_local_file_assets).toBe(2);
            expect(manifest.tableCounts.library_reference_pictures).toBe(6);
            expect(manifest.tableDigests.library_reference_pictures).toMatch(
              /^[a-f0-9]{64}$/u,
            );
          } else {
            expect(manifest.tableCounts).not.toHaveProperty(
              "library_reference_pictures",
            );
            expect(manifest.tableDigests).not.toHaveProperty(
              "library_reference_pictures",
            );
          }
        } finally {
          await database.close().catch(() => {});
          await admin.query(`DROP DATABASE IF EXISTS "${sourceName}"`);
          await admin.query(`DROP DATABASE IF EXISTS "${targetName}"`);
          await admin.end();
          await rm(root, { recursive: true, force: true });
        }
      },
      180_000,
    );
  },
);
