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

// Phase 1: explicitly opt in to reproduce the unmet integration criteria on main.
// Phase 2/3/4: wire the enabled policy and private operator binding, then enable
// the corresponding tests unconditionally. No fixture calls an external provider.
const red = it.skipIf(process.env.VERA_277_RED !== "1");

async function fixture() {
  const database = await createMigratedCloudTestDatabase();
  const catalog = new SharedProjectCatalog(
    database,
    new MemoryTranscriptObjectStore(),
  );
  const owner = { userId: randomUUID(), externalSubject: "fixture:owner" };
  const guest = { userId: randomUUID(), externalSubject: "fixture:guest" };
  await catalog.registerUser(owner, "Producer");
  await catalog.registerUser(guest, "Researcher");
  const project = await catalog.createProject(owner, { name: "Queue fixture" });
  await catalog.addMember(owner, project.id, guest.userId, "researcher");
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
  const submit = (actor: typeof owner, projectId = project.id) =>
    catalog.addVideo(actor, projectId, video(), {
      automaticLocalProcessing: true,
    });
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
  };
}

red(
  "per-person outstanding limit refuses a sixth job, not the other person",
  async () => {
    const f = await fixture();
    try {
      for (let i = 0; i < 5; i++) await f.submit(f.guest);
      await expect(f.submit(f.guest)).rejects.toMatchObject({
        statusCode: 429,
        code: "transcription_queue_limit",
        message: expect.stringMatching(/per-person outstanding.*5/i),
      });
      await expect(f.submit(f.owner)).resolves.toBeDefined();
    } finally {
      await f.database.close();
    }
  },
);

red("per-project outstanding limit refuses the next distinct job", async () => {
  const f = await fixture();
  try {
    // Phase 2 fixture configuration: personOutstanding=5, projectOutstanding=2.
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

red("per-person daily limit survives terminal jobs", async () => {
  const f = await fixture();
  try {
    // Phase 2 fixture configuration: personDaily=2, projectDaily=50.
    for (let i = 0; i < 2; i++) {
      await f.submit(f.owner);
      await f.settle();
    }
    await expect(f.submit(f.owner)).rejects.toMatchObject({
      statusCode: 429,
      code: "transcription_queue_limit",
      message: expect.stringMatching(/per-person daily.*2/i),
    });
  } finally {
    await f.database.close();
  }
});

red(
  "per-project daily limit counts distinct people's completed admissions",
  async () => {
    const f = await fixture();
    try {
      // Phase 2 fixture configuration: projectDaily=2, personDaily=10.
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
  },
);

red(
  "two people submitting five videos each alternate through the actual claim path",
  async () => {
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
  },
);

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

red("Producer private operator can cancel one queued job", async () => {
  const f = await fixture();
  const root = await mkdtemp(join(tmpdir(), "vera277-cancel-"));
  const app = createOperatorApi({
    port: 43114,
    gate: new PilotWriteGate(
      root,
      new DiskSpaceMonitor(root, 50, Date.now, async () => 100, 0),
    ),
    counters: new OperatorCounters(),
  });
  try {
    await f.submit(f.owner);
    const jobs = await f.database.query<{ id: string }>(
      "SELECT id FROM jobs WHERE state='queued'",
    );
    // Phase 4: bind the actual private queue operator with the configured Producer/token.
    const result = await app.inject({
      method: "POST",
      url: "/__operator/transcription-queue",
      headers: {
        host: "127.0.0.1:43114",
        "x-vera-people-token": "a".repeat(43),
      },
      payload: {
        action: "cancel",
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
