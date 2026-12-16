import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { SharedProjectCatalog } from "../../catalog/src/index.ts";
import { MemoryTranscriptObjectStore } from "../../storage/src/index.ts";
import { runCloudMigrations } from "./index.ts";

it("backfills only known initial local admissions, preserving unknown provenance and excluding upload/hosted work", async () => {
  const db = new PGlite();
  try {
    // Seed the legacy job/batch/source tables via the current catalog, which
    // needs the additive queue tables even with pilot admission disabled.
    // Remove exactly the additive migration tables/receipts before replaying
    // migrations: the legacy schema and all original source/job rows remain.
    await runCloudMigrations(db);
    const now = new Date("2026-12-13T23:59:59.000Z");
    const catalog = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
      () => now,
    );
    const owner = { userId: randomUUID(), externalSubject: "fixture:owner" };
    const guest = { userId: randomUUID(), externalSubject: "fixture:guest" };
    await catalog.registerUser(owner, "Producer");
    await catalog.registerUser(guest, "Researcher");
    const project = await catalog.createProject(owner, { name: "Fixture" });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      guest.userId,
      "researcher",
    );
    const video = (id: string) => ({
      youtubeVideoId: id,
      canonicalUrl: "https://www.youtube.com/watch?v=" + id,
      title: "Fixture",
      sourceLanguage: "en",
      durationMs: 1000,
    });
    // The automatic batch is initially created by owner, then reused by guest.
    const auto = await catalog.addVideo(
      owner,
      project.id,
      video("Fixture0001"),
      { automaticLocalProcessing: true },
    );
    const invited = await catalog.addVideo(
      guest,
      project.id,
      video("Fixture0002"),
      { automaticLocalProcessing: true },
    );
    const unknown = await catalog.addVideo(
      guest,
      project.id,
      video("Fixture0003"),
      { automaticLocalProcessing: true },
    );
    await db.query(
      "UPDATE project_videos SET added_by=NULL WHERE project_id=$1 AND video_id=$2",
      [project.id, unknown.id],
    );
    const manualVideo = await catalog.addVideo(
      owner,
      project.id,
      video("Fixture0004"),
    );
    const manual = await catalog.createTranscriptionBatch(guest, {
      projectId: project.id,
      name: "Manual fixture",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          ...video("Fixture0004"),
          inputIndex: 0,
          input: "https://youtu.be/Fixture0004",
          status: "ready",
          processingNeed: "transcription",
          catalogVideoId: manualVideo.id,
        },
      ],
    });
    const unbound = await catalog.addVideo(
      owner,
      project.id,
      video("Fixture0005"),
      { automaticLocalProcessing: true },
    );
    const hosted = await catalog.addVideo(
      owner,
      project.id,
      video("Fixture0006"),
      { automaticLocalProcessing: true },
    );
    const getJob = async (id: string) =>
      (
        await db.query<{ id: string }>(
          "SELECT id FROM jobs WHERE payload->>'catalogVideoId'=$1",
          [id],
        )
      ).rows[0]!.id;
    const [autoJob, invitedJob, unknownJob, unboundJob, hostedJob] =
      await Promise.all(
        [auto.id, invited.id, unknown.id, unbound.id, hosted.id].map(getJob),
      );
    // Inconsistent originating batch evidence is not inferred from a sibling.
    await db.query(
      "UPDATE jobs SET payload=payload||jsonb_build_object('batchId',$1::text) WHERE id=$2",
      [randomUUID(), unboundJob],
    );
    await db.query(
      'UPDATE jobs SET payload=payload||\'{"executionLocation":"hosted"}\'::jsonb WHERE id=$1',
      [hostedJob],
    );
    const uploadJob = randomUUID();
    await db.query(
      "INSERT INTO jobs(id,project_id,kind,state,idempotency_key,payload) VALUES($1,$2,'transcription','processing',$3,jsonb_build_object('catalogVideoId',$4::text))",
      [uploadJob, project.id, "upload:" + uploadJob, auto.id],
    );
    await db.query("UPDATE jobs SET state='failed',attempt=3 WHERE id=$1", [
      autoJob,
    ]);
    await db.exec(`
      DROP TABLE pilot_transcription_cancel_commands;
      DROP TABLE pilot_transcription_last_served;
      DROP TABLE pilot_transcription_scheduler;
      DROP TABLE pilot_transcription_admission_events;
      DROP TABLE pilot_transcription_admissions;
      DELETE FROM schema_migrations WHERE version IN ('0081_pilot_transcription_queue', '0082_pilot_queue_cancel_commands');
    `);
    expect(await runCloudMigrations(db)).toEqual([
      "0081_pilot_transcription_queue",
      "0082_pilot_queue_cancel_commands",
    ]);
    const rows = (
      await db.query<{
        job_id: string;
        submitter_id: string | null;
        generation: number;
        admitted_at: Date;
        project_id: string;
      }>("SELECT * FROM pilot_transcription_admissions")
    ).rows;
    expect(rows.map((row) => [row.job_id, row.submitter_id]).sort()).toEqual(
      [
        [autoJob, owner.userId],
        [invitedJob, guest.userId],
        [unknownJob, null],
        [manual.items[0]!.jobId, guest.userId],
        [unboundJob, null],
      ].sort(),
    );
    for (const row of rows) {
      expect(row.generation).toBe(1);
      expect(row.project_id).toBe(project.id);
      expect(row.admitted_at).toEqual(now);
    }
    expect(
      (await db.query("SELECT * FROM pilot_transcription_admission_events"))
        .rows,
    ).toEqual(expect.arrayContaining(rows));
    expect(
      (await db.query("SELECT * FROM pilot_transcription_admission_events"))
        .rows,
    ).toHaveLength(5);
    expect(
      (
        await db.query(
          "SELECT service_ordinal::int AS ordinal FROM pilot_transcription_scheduler",
        )
      ).rows,
    ).toEqual([{ ordinal: 0 }]);
    expect(
      (await db.query("SELECT * FROM pilot_transcription_last_served")).rows,
    ).toEqual([]);
    expect(await runCloudMigrations(db)).toEqual([]);
    await expect(
      db.query(
        "INSERT INTO pilot_transcription_admission_events(job_id,project_id,submitter_id,generation,admitted_at) SELECT job_id,project_id,submitter_id,generation,admitted_at FROM pilot_transcription_admissions WHERE job_id=$1",
        [autoJob],
      ),
    ).rejects.toThrow();
    // A retry generation can be charged without overwriting initial evidence.
    await db.query(
      "INSERT INTO pilot_transcription_admission_events(job_id,generation,project_id,submitter_id,admitted_at) VALUES($1,2,$2,$3,$4)",
      [autoJob, project.id, guest.userId, "2026-12-14T00:00:00Z"],
    );
    expect(
      (
        await db.query(
          "SELECT generation,submitter_id FROM pilot_transcription_admission_events WHERE job_id=$1 ORDER BY generation",
          [autoJob],
        )
      ).rows,
    ).toEqual([
      { generation: 1, submitter_id: owner.userId },
      { generation: 2, submitter_id: guest.userId },
    ]);
  } finally {
    await db.close();
  }
}, 60000);
