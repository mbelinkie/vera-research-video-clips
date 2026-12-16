import { inviteAndAcceptFixtureMember } from "../fixtures/project-membership.ts";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  MemoryTranscriptObjectStore,
  LocalTranscriptObjectStore,
  LocalStagedUploadUrlIssuer,
} from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";
import { createCloudApi } from "../../apps/cloud-api/src/app.ts";
import {
  createOperatorApi,
  DiskSpaceMonitor,
  OperatorCounters,
  PilotWriteGate,
} from "../../apps/cloud-api/src/pilot-operations.ts";

// No fixture calls an external provider.
const issuer = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Fixture";
const binding = {
  issuer,
  publicOrigin: "https://research.example",
  audience: "a".repeat(64),
};

const defaultLimits = {
  personOutstanding: 5,
  projectOutstanding: 20,
  personDaily: 10,
  projectDaily: 50,
};

async function fixture(limits = defaultLimits, enabled = true) {
  const database = await createMigratedCloudTestDatabase();
  const owner = {
    userId: randomUUID(),
    externalSubject: "cognito:" + issuer + "#" + randomUUID(),
  };
  const guest = { userId: randomUUID(), externalSubject: "fixture:guest" };
  let now = new Date("2026-12-14T23:59:00Z");
  const catalog = new SharedProjectCatalog(
    database,
    new MemoryTranscriptObjectStore(),
    () => now,
    undefined,
    enabled ? { producerSubject: owner.externalSubject, limits } : undefined,
  );
  await catalog.registerUser(owner, "Producer");
  await catalog.registerUser(guest, "Researcher");
  const project = await catalog.createProject(owner, { name: "Queue fixture" });
  await inviteAndAcceptFixtureMember(
    catalog,
    owner,
    project.id,
    guest.userId,
    "researcher",
  );
  let serial = 0;
  const video = () => {
    const id = "Fixture" + String(++serial).padStart(4, "0");
    return {
      youtubeVideoId: id,
      canonicalUrl: "https://www.youtube.com/watch?v=" + id,
      title: "Fixture",
      sourceLanguage: "en",
      durationMs: 60000,
    };
  };
  const submit = (actor: typeof owner, projectId = project.id) => {
    now = new Date(now.getTime() + 1);
    return catalog.addVideo(actor, projectId, video(), {
      automaticLocalProcessing: true,
    });
  };
  const claim = () =>
    catalog.claimTranscriptionJob(owner, "local", 120, false, true);
  const settle = async () => {
    const job = await claim();
    if (!job) throw new Error("Expected a claim to settle");
    await catalog.failTranscriptionJob(owner, job.job.id, {
      attempt: job.lease.attempt,
      code: "fixture_failure",
      message: "Fixture",
      retryable: false,
    });
    return job;
  };
  return {
    database,
    catalog,
    owner,
    guest,
    project,
    submit,
    claim,
    settle,
    video,
    advance: () => {
      now = new Date("2026-12-15T00:00:00Z");
    },
  };
}

it("per-person outstanding limit refuses a sixth job, not the other person", async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 5; i++) await f.submit(f.guest);
    await expect(f.submit(f.guest)).rejects.toMatchObject({
      statusCode: 429,
      code: "transcription_queue_limit",
      message: expect.stringMatching(/per-person outstanding.*5/i),
    });
    await expect(f.submit(f.owner)).resolves.toBeDefined();
    expect((await f.database.query("SELECT id FROM jobs")).rows).toHaveLength(
      6,
    );
    expect((await f.database.query("SELECT id FROM videos")).rows).toHaveLength(
      6,
    );
    const events = await f.database.query<{ submitter_id: string }>(
      "SELECT submitter_id FROM pilot_transcription_admission_events",
    );
    expect(
      events.rows.filter((row) => row.submitter_id === f.guest.userId),
    ).toHaveLength(5);
    expect(
      events.rows.filter((row) => row.submitter_id === f.owner.userId),
    ).toHaveLength(1);
  } finally {
    await f.database.close();
  }
});

it("per-project outstanding limit refuses the next distinct job", async () => {
  const f = await fixture({ ...defaultLimits, projectOutstanding: 2 });
  try {
    await f.submit(f.guest);
    await f.submit(f.owner);
    await expect(f.submit(f.owner)).rejects.toMatchObject({
      statusCode: 429,
      code: "transcription_queue_limit",
      message: expect.stringMatching(/per-project outstanding.*2/i),
    });
  } finally {
    await f.database.close();
  }
});

it("per-person daily limit survives terminal jobs", async () => {
  const f = await fixture({ ...defaultLimits, personDaily: 2 });
  try {
    for (let i = 0; i < 2; i++) {
      await f.submit(f.owner);
      await f.settle();
    }
    await expect(f.submit(f.owner)).rejects.toMatchObject({
      statusCode: 429,
      code: "transcription_queue_limit",
      message: expect.stringMatching(/per-person daily.*2/i),
    });
    f.advance();
    await expect(f.submit(f.owner)).resolves.toBeDefined();
  } finally {
    await f.database.close();
  }
});

it("per-project daily limit counts distinct people's completed admissions", async () => {
  const f = await fixture({ ...defaultLimits, projectDaily: 2 });
  try {
    for (let i = 0; i < 2; i++) {
      await f.submit(f.owner);
      await f.settle();
    }
    await expect(f.submit(f.guest)).rejects.toMatchObject({
      statusCode: 429,
      code: "transcription_queue_limit",
      message: expect.stringMatching(/per-project daily.*2/i),
    });
  } finally {
    await f.database.close();
  }
});

it("two people submitting five videos each alternate through the actual claim path", async () => {
  const f = await fixture();
  try {
    for (const actor of [f.owner, f.guest])
      for (let i = 0; i < 5; i++) await f.submit(actor);
    const actual: string[] = [];
    for (let i = 0; i < 10; i++) {
      const claimed = await f.claim();
      if (!claimed) break;
      const rows = await f.database.query<{ added_by: string }>(
        "SELECT added_by FROM project_videos WHERE project_id=$1 AND video_id=$2",
        [f.project.id, claimed.job.payload.catalogVideoId],
      );
      actual.push(rows.rows[0]!.added_by);
      await f.catalog.failTranscriptionJob(f.owner, claimed.job.id, {
        attempt: claimed.lease.attempt,
        code: "fixture_failure",
        message: "Fixture",
        retryable: false,
      });
    }
    expect(actual).toEqual(
      Array.from({ length: 10 }, (_, i) =>
        i % 2 === 0 ? f.owner.userId : f.guest.userId,
      ),
    );
  } finally {
    await f.database.close();
  }
});

it("existing disk guard refuses real video admission and allows project video reads", async () => {
  const f = await fixture();
  const root = await mkdtemp(join(tmpdir(), "vera277-disk-"));
  const gate = new PilotWriteGate(
    root,
    new DiskSpaceMonitor(root, 50, Date.now, async () => 49, 0),
  );
  const app = createCloudApi({
    catalog: f.catalog,
    authenticate: async () => f.guest,
    counters: new OperatorCounters(),
    localArtifacts: {
      store: new LocalTranscriptObjectStore(root),
      issuer: new LocalStagedUploadUrlIssuer(
        "http://127.0.0.1:43111/",
        "fixture-secret-at-least-32-bytes-long",
      ),
      objectRoot: root,
      gate,
    },
  });
  try {
    const url = "/api/projects/" + f.project.id + "/videos";
    const write = await app.inject({ method: "POST", url, payload: f.video() });
    expect(write.statusCode).toBe(507);
    expect(write.json().error.code).toBe("host_disk_low");
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
    expect((await f.database.query("SELECT id FROM jobs")).rows).toHaveLength(
      0,
    );
  } finally {
    await app.close();
    await f.database.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("Producer private operator can cancel one queued job", async () => {
  const f = await fixture();
  const root = await mkdtemp(join(tmpdir(), "vera277-cancel-"));
  const app = createOperatorApi({
    port: 43114,
    gate: new PilotWriteGate(
      root,
      new DiskSpaceMonitor(root, 50, Date.now, async () => 100, 0),
    ),
    counters: new OperatorCounters(),
    people: {
      ...binding,
      producerSubject: f.owner.externalSubject,
      token: "a".repeat(43),
      catalog: f.catalog,
      queue: f.catalog,
      sessions: { invalidateSubject: () => {} },
    },
  });
  try {
    await f.submit(f.owner);
    const jobs = await f.database.query<{ id: string }>(
      "SELECT id FROM jobs WHERE state='queued'",
    );
    const result = await app.inject({
      method: "POST",
      url: "/__operator/transcription-queue",
      headers: {
        host: "127.0.0.1:43114",
        "x-vera-people-token": "a".repeat(43),
      },
      payload: {
        ...binding,
        producerSubject: f.owner.externalSubject,
        action: "cancel",
        expectedAttempt: 0,
        expectedGeneration: 1,
        jobId: jobs.rows[0]!.id,
        idempotencyKey: "fixture-cancel",
      },
    });
    expect(result.statusCode).toBe(200);
    expect(
      (
        await f.database.query("SELECT state FROM jobs WHERE id=$1", [
          jobs.rows[0]!.id,
        ])
      ).rows,
    ).toEqual([{ state: "canceled" }]);
  } finally {
    await app.close();
    await f.database.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("API refusal rolls back the video and leaves duplicate admission idempotent", async () => {
  const f = await fixture({ ...defaultLimits, personOutstanding: 1 });
  const app = createCloudApi({
    catalog: f.catalog,
    authenticate: async () => f.guest,
  });
  try {
    const url = "/api/projects/" + f.project.id + "/videos";
    const video = f.video();
    const post = (payload: ReturnType<typeof f.video>) =>
      app.inject({ method: "POST", url, payload });
    expect((await post(video)).statusCode).toBe(201);
    expect((await post(video)).statusCode).toBe(201);
    const denied = await post(f.video());
    expect(denied.statusCode, denied.body).toBe(429);
    expect(denied.json().error).toMatchObject({
      code: "transcription_queue_limit",
      message: expect.stringMatching(/per-person outstanding.*1/i),
    });
    for (const table of [
      "videos",
      "jobs",
      "transcription_batch_items",
      "pilot_transcription_admissions",
      "pilot_transcription_admission_events",
    ]) {
      expect(
        (await f.database.query("SELECT * FROM " + table)).rows,
      ).toHaveLength(1);
    }
  } finally {
    await app.close();
    await f.database.close();
  }
});

it("manual batch refuses atomically, deduplicates and charges explicit retry initiator only once", async () => {
  const f = await fixture({
    ...defaultLimits,
    projectOutstanding: 1,
    personDaily: 2,
  });
  try {
    const options = {
      targetLanguage: "en",
      transcriptionProfile: "default",
      sourcePolicy: "prefer-existing",
      executionLocation: "local",
      priority: "normal",
    } as const;
    const first = f.video();
    const second = f.video();
    const items = [first, second].map((v, inputIndex) => ({
      ...v,
      inputIndex,
      input: v.canonicalUrl,
      status: "ready" as const,
      processingNeed: "transcription" as const,
    }));
    const submit = (actor: typeof f.owner, count = 1) =>
      f.catalog.createTranscriptionBatch(actor, {
        projectId: f.project.id,
        name: "Manual fixture",
        options,
        items: items.slice(0, count),
      });
    await expect(submit(f.guest, 2)).rejects.toMatchObject({
      limitKey: "projectOutstanding",
    });
    for (const table of [
      "videos",
      "jobs",
      "transcription_batches",
      "transcription_batch_items",
      "pilot_transcription_admission_events",
    ]) {
      expect(
        (await f.database.query("SELECT * FROM " + table)).rows,
      ).toHaveLength(0);
    }
    const batch = await submit(f.owner);
    const same = await submit(f.guest);
    expect(same.items[0]!.jobId).toBe(batch.items[0]!.jobId);
    const job = await f.catalog.claimTranscriptionJob(f.owner, "local", 120);
    expect(job?.job.id).toBe(batch.items[0]!.jobId);
    await f.catalog.failTranscriptionJob(f.owner, job!.job.id, {
      attempt: job!.lease.attempt,
      code: "fixture_failure",
      message: "Fixture",
      retryable: true,
    });
    const failed = await f.catalog.getTranscriptionBatch(
      f.guest,
      f.project.id,
      batch.batch.id,
    );
    const retry = () =>
      f.catalog.retryTranscriptionBatchItem(
        f.guest,
        f.project.id,
        batch.batch.id,
        failed.items[0]!.id,
        {
          idempotencyKey: "retry-277",
          expectedVersion: failed.items[0]!.version,
        },
      );
    const receipt = await retry();
    expect(await retry()).toEqual(receipt);
    expect(
      (
        await f.database.query(
          "SELECT submitter_id, generation FROM pilot_transcription_admission_events ORDER BY generation",
        )
      ).rows,
    ).toEqual([
      { submitter_id: f.owner.userId, generation: 1 },
      { submitter_id: f.guest.userId, generation: 2 },
    ]);
    await expect(f.submit(f.owner)).rejects.toMatchObject({
      limitKey: "projectOutstanding",
    });
  } finally {
    await f.database.close();
  }
});

it("disabled mode preserves admission behavior and history for later opt-in", async () => {
  const f = await fixture({ ...defaultLimits, personOutstanding: 1 }, false);
  try {
    await f.submit(f.guest);
    await f.submit(f.guest);
    expect(
      (
        await f.database.query(
          "SELECT * FROM pilot_transcription_admission_events",
        )
      ).rows,
    ).toHaveLength(2);
    const enabled = new SharedProjectCatalog(
      f.database,
      new MemoryTranscriptObjectStore(),
      undefined,
      undefined,
      {
        producerSubject: f.owner.externalSubject,
        limits: { ...defaultLimits, personOutstanding: 1 },
      },
    );
    await expect(
      enabled.addVideo(f.guest, f.project.id, f.video(), {
        automaticLocalProcessing: true,
      }),
    ).rejects.toMatchObject({ limitKey: "personOutstanding" });
  } finally {
    await f.database.close();
  }
});

it("automatic backfill attributes the source submitter and rolls back the entire resume on quota refusal", async () => {
  const f = await fixture({ ...defaultLimits, personOutstanding: 1 });
  try {
    await f.catalog.updateProjectLocalProcessing(f.owner, f.project.id, {
      state: "paused",
      expectedVersion: 1,
      idempotencyKey: "pause-backfill",
    });
    await f.submit(f.guest);
    await f.submit(f.guest);
    const resume = {
      state: "automatic" as const,
      expectedVersion: 2,
      idempotencyKey: "resume-backfill",
    };
    await expect(
      f.catalog.updateProjectLocalProcessing(f.owner, f.project.id, resume),
    ).rejects.toMatchObject({ limitKey: "personOutstanding" });
    expect(
      await f.catalog.getProjectLocalProcessingStatus(f.owner, f.project.id),
    ).toMatchObject({
      policy: { state: "paused", version: 2 },
      workload: { queuedJobs: 0, unprocessedActiveVideoCount: 2 },
    });
    for (const table of [
      "jobs",
      "transcription_batches",
      "transcription_batch_items",
      "pilot_transcription_admission_events",
    ]) {
      expect(
        (await f.database.query("SELECT * FROM " + table)).rows,
      ).toHaveLength(0);
    }
    const higher = new SharedProjectCatalog(
      f.database,
      new MemoryTranscriptObjectStore(),
      undefined,
      undefined,
      {
        producerSubject: f.owner.externalSubject,
        limits: { ...defaultLimits, personOutstanding: 2 },
      },
    );
    const response = await higher.updateProjectLocalProcessing(
      f.owner,
      f.project.id,
      resume,
    );
    expect(response).toMatchObject({
      enqueuedCount: 2,
      remainingUnprocessedCount: 0,
    });
    expect(
      await higher.updateProjectLocalProcessing(f.owner, f.project.id, resume),
    ).toEqual(response);
    expect(
      (
        await f.database.query(
          "SELECT submitter_id FROM pilot_transcription_admission_events",
        )
      ).rows,
    ).toEqual([
      { submitter_id: f.guest.userId },
      { submitter_id: f.guest.userId },
    ]);
  } finally {
    await f.database.close();
  }
});

it("language requeue refuses atomically and does not charge an unresolved source or replay", async () => {
  const f = await fixture({ ...defaultLimits, personOutstanding: 1 });
  try {
    await f.submit(f.owner);
    const { sourceLanguage: _unknown, ...video } = f.video();
    const batch = await f.catalog.createTranscriptionBatch(f.guest, {
      projectId: f.project.id,
      name: "Unknown language fixture",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          ...video,
          inputIndex: 0,
          input: video.canonicalUrl,
          status: "ready",
          processingNeed: "transcription",
        },
      ],
    });
    const item = batch.items[0]!;
    expect(item.state).toBe("needs_language_confirmation");
    const videoId = item.catalogVideoId!;
    const command = {
      idempotencyKey: "confirm-277",
      expectedDecisionVersion: 0,
      resolvedLanguage: "en",
      basis: "user_confirmation" as const,
      batchItemId: item.id,
      expectedBatchItemVersion: item.version,
    };
    const confirm = () =>
      f.catalog.confirmProjectVideoLanguageDecision(
        f.owner,
        f.project.id,
        videoId,
        command,
      );
    await expect(confirm()).rejects.toMatchObject({
      limitKey: "personOutstanding",
    });
    expect(
      await f.catalog.getProjectVideoLanguageGate(
        f.owner,
        f.project.id,
        videoId,
      ),
    ).toMatchObject({ state: "needs_language_confirmation" });
    expect(
      (
        await f.database.query(
          "SELECT * FROM pilot_transcription_admission_events",
        )
      ).rows,
    ).toHaveLength(1);
    await f.settle();
    const response = await confirm();
    expect(await confirm()).toEqual(response);
    expect(
      (
        await f.database.query(
          "SELECT submitter_id FROM pilot_transcription_admission_events",
        )
      ).rows,
    ).toEqual([
      { submitter_id: f.owner.userId },
      { submitter_id: f.owner.userId },
    ]);
  } finally {
    await f.database.close();
  }
});

it("batch retry refuses atomically when multiple failed jobs would exceed daily capacity", async () => {
  const f = await fixture({ ...defaultLimits, personDaily: 3 });
  try {
    const items = [f.video(), f.video()].map((v, inputIndex) => ({
      ...v,
      inputIndex,
      input: v.canonicalUrl,
      status: "ready" as const,
      processingNeed: "transcription" as const,
    }));
    const batch = await f.catalog.createTranscriptionBatch(f.owner, {
      projectId: f.project.id,
      name: "Batch retry fixture",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items,
    });
    for (const _item of items) {
      const job = await f.claim();
      expect(job).toBeDefined();
      await f.catalog.failTranscriptionJob(f.owner, job!.job.id, {
        attempt: job!.lease.attempt,
        code: "fixture_failure",
        message: "Fixture",
        retryable: true,
      });
    }
    const failed = await f.catalog.getTranscriptionBatch(
      f.owner,
      f.project.id,
      batch.batch.id,
    );
    const command = {
      action: "retry_failed" as const,
      expectedVersion: failed.batch.version,
    };
    const retry = () =>
      f.catalog.controlTranscriptionBatch(
        f.owner,
        f.project.id,
        batch.batch.id,
        command,
      );
    await expect(retry()).rejects.toMatchObject({ limitKey: "personDaily" });
    expect(
      await f.catalog.getTranscriptionBatch(
        f.owner,
        f.project.id,
        batch.batch.id,
      ),
    ).toEqual(failed);
    expect(
      (await f.database.query("SELECT state FROM jobs ORDER BY id")).rows,
    ).toEqual([{ state: "failed" }, { state: "failed" }]);
    expect(
      (
        await f.database.query(
          "SELECT generation FROM pilot_transcription_admission_events",
        )
      ).rows,
    ).toEqual([{ generation: 1 }, { generation: 1 }]);
    f.advance();
    const retried = await retry();
    expect(retried.items.map((i) => i.state)).toEqual(["queued", "queued"]);
    expect(
      (
        await f.database.query(
          "SELECT generation FROM pilot_transcription_admission_events ORDER BY generation",
        )
      ).rows,
    ).toEqual([
      { generation: 1 },
      { generation: 1 },
      { generation: 2 },
      { generation: 2 },
    ]);
  } finally {
    await f.database.close();
  }
});

it("pilot quota remains owner-scoped and does not grant viewer or disabled-member writes", async () => {
  const f = await fixture({ ...defaultLimits, personOutstanding: 1 });
  try {
    await f.submit(f.guest);
    // The unrelated project is not eligible for the configured Producer's pilot.
    const outside = await f.catalog.createProject(f.guest, {
      name: "Unrelated",
    });
    await f.submit(f.guest, outside.id);
    await f.submit(f.guest, outside.id);
    await expect(f.submit(f.guest)).rejects.toMatchObject({
      limitKey: "personOutstanding",
    });
    const viewer = { userId: randomUUID(), externalSubject: "fixture:viewer" };
    await f.catalog.registerUser(viewer, "Viewer");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      viewer.userId,
      "viewer",
    );
    await expect(f.submit(viewer)).rejects.toMatchObject({ statusCode: 403 });
    await f.database.query(
      "UPDATE users SET admission_disabled=true WHERE id=$1",
      [f.guest.userId],
    );
    await expect(f.submit(f.guest)).rejects.toMatchObject({ statusCode: 404 });
    expect(
      (
        await f.database.query(
          "SELECT * FROM pilot_transcription_admission_events",
        )
      ).rows,
    ).toHaveLength(3);
  } finally {
    await f.database.close();
  }
});

it("individual retry refuses at daily cap, then admits once at UTC midnight", async () => {
  const f = await fixture({ ...defaultLimits, personDaily: 1 });
  try {
    const v = f.video();
    const batch = await f.catalog.createTranscriptionBatch(f.owner, {
      projectId: f.project.id,
      name: "Individual retry fixture",
      options: {
        targetLanguage: "en",
        transcriptionProfile: "default",
        sourcePolicy: "prefer-existing",
        executionLocation: "local",
        priority: "normal",
      },
      items: [
        {
          ...v,
          inputIndex: 0,
          input: v.canonicalUrl,
          status: "ready",
          processingNeed: "transcription",
        },
      ],
    });
    const job = await f.claim();
    expect(job).toBeDefined();
    await f.catalog.failTranscriptionJob(f.owner, job!.job.id, {
      attempt: job!.lease.attempt,
      code: "fixture_failure",
      message: "Fixture",
      retryable: true,
    });
    const failed = await f.catalog.getTranscriptionBatch(
      f.owner,
      f.project.id,
      batch.batch.id,
    );
    const item = failed.items[0]!;
    const retry = () =>
      f.catalog.retryTranscriptionBatchItem(
        f.owner,
        f.project.id,
        batch.batch.id,
        item.id,
        {
          idempotencyKey: "retry-at-midnight",
          expectedVersion: item.version,
        },
      );
    await expect(retry()).rejects.toMatchObject({ limitKey: "personDaily" });
    expect(
      await f.catalog.getTranscriptionBatch(
        f.owner,
        f.project.id,
        batch.batch.id,
      ),
    ).toEqual(failed);
    expect(
      (
        await f.database.query(
          "SELECT generation FROM pilot_transcription_admission_events",
        )
      ).rows,
    ).toEqual([{ generation: 1 }]);
    f.advance();
    const receipt = await retry();
    expect(await retry()).toEqual(receipt);
    expect(
      (
        await f.database.query(
          "SELECT generation FROM pilot_transcription_admission_events ORDER BY generation",
        )
      ).rows,
    ).toEqual([{ generation: 1 }, { generation: 2 }]);
  } finally {
    await f.database.close();
  }
});

it("private queue excludes other owners, labels revoked work, and cancels a shared job once without refunding daily admission", async () => {
  const f = await fixture();
  try {
    const video = await f.submit(f.guest);
    await f.submit(f.owner);
    const other = await f.catalog.createProject(f.guest, {
      name: "Other owner",
    });
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.guest,
      other.id,
      f.owner.userId,
      "researcher",
    );
    await f.submit(f.guest, other.id);
    const batch = await f.catalog.createTranscriptionBatch(f.owner, {
      projectId: f.project.id,
      name: "Second dependency",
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
          input: "https://youtu.be/Fixture0001",
          status: "ready",
          processingNeed: "transcription",
          catalogVideoId: video.id,
          youtubeVideoId: "Fixture0001",
          canonicalUrl: "https://www.youtube.com/watch?v=Fixture0001",
          title: "Fixture",
          sourceLanguage: "en",
          durationMs: 60000,
        },
      ],
    });
    expect(batch.items).toHaveLength(1);
    await expect(
      f.catalog.pilotTranscriptionQueue(f.guest.externalSubject),
    ).rejects.toMatchObject({ statusCode: 403 });
    await f.database.query(
      "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
      [f.project.id, f.guest.userId],
    );
    const queue = await f.catalog.pilotTranscriptionQueue(
      f.owner.externalSubject,
    );
    expect(queue.jobs).toHaveLength(2);
    const target = queue.jobs.find((job) => job.submitter === "Researcher")!;
    expect(target.state).toBe("ineligible");
    expect(target.admittedAt).toBe("2026-12-14T23:59:00.001Z");
    const input = {
      jobId: target.jobId,
      expectedAttempt: target.attempt,
      expectedGeneration: target.generation,
      idempotencyKey: "private-shared",
    };
    const count = await f.database.query(
      "SELECT id FROM transcription_batch_items WHERE job_id=$1",
      [target.jobId],
    );
    expect(count.rows.length).toBeGreaterThan(1);
    const admissionsBefore = await f.database.query(
      "SELECT * FROM pilot_transcription_admission_events",
    );
    await expect(
      f.catalog.cancelPilotTranscription(f.guest.externalSubject, input),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      await f.catalog.cancelPilotTranscription(f.owner.externalSubject, input),
    ).toEqual({ outcome: "canceled" });
    const settled = await f.database.query<{ state: string; version: number }>(
      "SELECT state,version FROM transcription_batch_items WHERE job_id=$1 ORDER BY id",
      [target.jobId],
    );
    expect(settled.rows.every((row) => row.state === "canceled")).toBe(true);
    expect(
      await f.catalog.cancelPilotTranscription(f.owner.externalSubject, input),
    ).toEqual({ outcome: "canceled" });
    expect(
      await f.database.query(
        "SELECT state,version FROM transcription_batch_items WHERE job_id=$1 ORDER BY id",
        [target.jobId],
      ),
    ).toEqual(settled);
    expect(
      await f.database.query(
        "SELECT * FROM pilot_transcription_admission_events",
      ),
    ).toEqual(admissionsBefore);
    const remaining = await f.catalog.pilotTranscriptionQueue(
      f.owner.externalSubject,
    );
    expect(remaining.jobs).toHaveLength(1);
    await expect(
      f.catalog.cancelPilotTranscription(f.owner.externalSubject, {
        ...input,
        jobId: remaining.jobs[0]!.jobId,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const outside = (
      await f.database.query<{ id: string }>(
        "SELECT id FROM jobs WHERE project_id=$1 AND kind='transcription'",
        [other.id],
      )
    ).rows[0]!;
    await expect(
      f.catalog.cancelPilotTranscription(f.owner.externalSubject, {
        ...input,
        jobId: outside.id,
        idempotencyKey: "outside",
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    const publicApp = createCloudApi({
      catalog: f.catalog,
      authenticate: async () => f.owner,
    });
    try {
      expect(
        (
          await publicApp.inject({
            method: "POST",
            url: "/__operator/transcription-queue",
            payload: { action: "list" },
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await publicApp.close();
    }
  } finally {
    await f.database.close();
  }
});

it("running cancellation uses the lease, rejects a stale attempt, and does not cancel terminal work", async () => {
  const f = await fixture();
  try {
    await f.submit(f.guest);
    await f.submit(f.owner);
    const queued = (
      await f.catalog.pilotTranscriptionQueue(f.owner.externalSubject)
    ).jobs[0]!;
    await expect(
      f.catalog.cancelPilotTranscription(f.owner.externalSubject, {
        jobId: queued.jobId,
        expectedAttempt: queued.attempt,
        expectedGeneration: queued.generation + 1,
        idempotencyKey: "wrong-generation",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const claim = (await f.claim())!;
    expect(claim.job.id).toBe(queued.jobId);
    const input = {
      jobId: queued.jobId,
      expectedAttempt: queued.attempt,
      expectedGeneration: queued.generation,
      idempotencyKey: "running",
    };
    await expect(
      f.catalog.cancelPilotTranscription(f.owner.externalSubject, input),
    ).rejects.toMatchObject({ statusCode: 409 });
    input.expectedAttempt = claim.lease.attempt;
    expect(
      await f.catalog.cancelPilotTranscription(f.owner.externalSubject, input),
    ).toEqual({ outcome: "canceling" });
    expect(
      (await f.catalog.pilotTranscriptionQueue(f.owner.externalSubject)).jobs[0]
        ?.state,
    ).toBe("canceling");
    const result = await f.catalog.heartbeatTranscriptionJob(
      f.owner,
      claim.job.id,
      claim.lease.attempt,
      120,
      "acquiring",
    );
    expect(result.status).toBe("cancellation_requested");
    expect(
      await f.catalog.cancelPilotTranscription(f.owner.externalSubject, input),
    ).toEqual({ outcome: "canceling" });
    expect(
      (await f.catalog.pilotTranscriptionQueue(f.owner.externalSubject)).jobs,
    ).toHaveLength(1);
    const next = (await f.claim())!;
    await f.database.query("UPDATE jobs SET state='complete' WHERE id=$1", [
      next.job.id,
    ]);
    await expect(
      f.catalog.cancelPilotTranscription(f.owner.externalSubject, {
        jobId: next.job.id,
        expectedAttempt: next.lease.attempt,
        expectedGeneration: 1,
        idempotencyKey: "completed",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      (
        await f.database.query("SELECT state FROM jobs WHERE id=$1", [
          next.job.id,
        ])
      ).rows,
    ).toEqual([{ state: "complete" }]);
  } finally {
    await f.database.close();
  }
});

it("admits and claims a pilot transcription submitted by a stored Editor", async () => {
  const f = await fixture();
  try {
    const editor = { userId: randomUUID(), externalSubject: "fixture:editor" };
    await f.catalog.registerUser(editor, "Editor");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      editor.userId,
      "editor",
    );
    const member = await f.database.query(
      "SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2",
      [f.project.id, editor.userId],
    );
    expect(member.rows).toEqual([{ role: "editor" }]);
    const video = await f.submit(editor);
    const claimed = await f.claim();
    expect(claimed?.job.payload).toMatchObject({ catalogVideoId: video.id });
    // A Viewer is still refused, so the Editor result is the role, not a hole.
    const viewer = { userId: randomUUID(), externalSubject: "fixture:viewer" };
    await f.catalog.registerUser(viewer, "Viewer");
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      f.project.id,
      viewer.userId,
      "viewer",
    );
    await expect(f.submit(viewer)).rejects.toMatchObject({ statusCode: 403 });
  } finally {
    await f.database.close();
  }
});
