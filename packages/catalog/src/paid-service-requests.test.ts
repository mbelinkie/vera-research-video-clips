import { randomUUID } from "node:crypto";

import { PGlite } from "@electric-sql/pglite";
import {
  asCloudDatabase,
  createPostgresCloudDatabase,
  runCloudMigrations,
  type CloudDatabase,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { confirmRightsBasis } from "../../../tests/fixtures/rights-basis.ts";

import type { AuthenticatedActor } from "@research-video/contracts";

import { SharedProjectCatalog } from "./index.ts";
import { LanguageServiceControlPlane } from "./language-services.ts";
import { readSpending } from "./paid-service-limit.ts";
import { requestMaximumMicros } from "./paid-service-requests.ts";

// One audio second costs $0.001, so 920 seconds is the prototype's $0.92.
const minutes = 920_000;
const longer = 1_240_000;
const provider = "fixture-transcribe";

/** Everything runs against a real schema; no provider exists to be called. */
function harness(db: CloudDatabase, second: CloudDatabase = db) {
  let clock = new Date("2026-12-10T12:00:00.000Z");
  const now = () => clock;
  const catalogs = [db, second].map(
    (database) =>
      new SharedProjectCatalog(
        database,
        new MemoryTranscriptObjectStore(),
        now,
      ),
  ) as [SharedProjectCatalog, SharedProjectCatalog];
  const [catalog, other] = catalogs;
  const control = new LanguageServiceControlPlane(db, now);
  const person = async (name: string): Promise<AuthenticatedActor> => {
    const id = randomUUID();
    const actor = { userId: id, externalSubject: `fixture:${id}` };
    await catalog.registerUser(
      actor,
      name,
      `${name}_${id.slice(0, 8)}`.toLowerCase(),
    );
    return actor;
  };
  const deploy = async () => {
    await control.synchronizeDeployedProviders([
      {
        id: provider,
        service: "transcription",
        displayName: "Fixture transcription",
        adapterContractVersion: 1,
        configurationRevision: "fixture-v1",
        capabilityRevision: "fixture-v1",
        supportedLanguages: [],
        inputModes: ["direct_upload"],
        disclosure: {
          version: 1,
          title: "Fixture",
          summary: "Synthetic audio only.",
          dataCategories: ["audio_media"],
          publishedAt: "2026-08-26T12:00:00.000Z",
        },
        pricing: {
          currency: "USD",
          unit: "audio_seconds",
          amountMicros: 1_000,
          quantity: 1,
          effectiveAt: "2026-08-26T12:00:00.000Z",
        },
        state: "enabled",
      },
    ]);
    await db.query("UPDATE language_service_providers SET state='enabled'");
  };
  const project = async (limitMicros: number | null = 5_000_000) => {
    const mira = await person("Mira");
    const theo = await person("Theo");
    const jonah = await person("Jonah");
    const created = await catalog.createProject(mira, { name: "Harbor" });
    const projectId = created.id;
    await confirmRightsBasis(catalog, mira, projectId);
    const join = (actor: AuthenticatedActor, role: string) =>
      db.query(
        "INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,$3)",
        [projectId, actor.userId, role],
      );
    await join(theo, "administrator");
    await join(jonah, "researcher");
    await catalog.updateProjectPaidServiceLimit(mira, projectId, {
      limitMicros,
      expectedVersion: 0,
    });
    const source = async (language: string | null = "en") => {
      const youtubeVideoId = randomUUID().replaceAll("-", "").slice(0, 11);
      return (
        await catalog.addVideo(mira, projectId, {
          youtubeVideoId,
          canonicalUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
          title: "Harbor master interview",
          ...(language ? { sourceLanguage: language } : {}),
        })
      ).id;
    };
    const jobGrants = new Map<string, string>();
    const ask = async (
      options: { sourceId?: string; by?: AuthenticatedActor } = {},
    ) =>
      catalog.createPaidServiceRequest(
        options.by ?? jonah,
        projectId,
        {
          sourceId: options.sourceId ?? (await source()),
          service: "transcription",
          providerId: provider,
          disclosureVersion: 1,
          targetLanguage: "en",
          fallback: "none",
          estimateMicros: 920_000,
          maximumMicros: 1_000_000,
          message: "I need the quotes for row 14.",
          idempotencyKey: randomUUID(),
        },
        minutes,
      );
    const decide = (
      request: { id: string; version: number },
      action: "approve" | "decline" | "revoke" = "approve",
      by = mira,
      using = catalog,
    ) =>
      using.decidePaidServiceRequest(by, projectId, request.id, {
        action,
        expectedVersion: request.version,
      });
    const start = (
      request: { id: string; version: number },
      durationMs: number | undefined = minutes,
      using = catalog,
      by = jonah,
    ) =>
      using.startPaidServiceRequest(by, projectId, {
        requestId: request.id,
        expectedVersion: request.version,
        estimateMicros: 920_000,
        disclosureVersion: 1,
        consentAccepted: true,
        durationMs,
      });
    const approved = async (sourceId?: string) =>
      decide(await ask(sourceId ? { sourceId } : {}));
    const held = async () =>
      (await readSpending(db, projectId, now())).heldMicros;
    const state = async (id: string) =>
      (await catalog.listPaidServiceRequests(mira, projectId)).requests.find(
        (request) => request.id === id,
      )?.state;
    const operation = (jobId: string, seconds = 920, measured = true) => ({
      operationId: jobId,
      jobId,
      projectId,
      providerId: provider,
      service: "transcription" as const,
      grantId: jobGrants.get(jobId)!,
      attempt: 1,
      estimatedQuantity: seconds,
      quantityMeasured: measured,
      policySnapshot: {
        schemaVersion: 1,
        execution: "cloud",
        providerId: provider,
        fallback: "none",
      },
      inputMode: "direct_upload" as const,
    });
    const jobOf = async (batchId: string) => {
      const { rows } = await db.query<{
        job_id: string;
        transcription_grant_id: string;
      }>(
        `SELECT item.job_id, batch.transcription_grant_id
           FROM transcription_batch_items item
           JOIN transcription_batches batch ON batch.id = item.batch_id
           WHERE item.batch_id=$1`,
        [batchId],
      );
      const row = rows[0]!;
      expect(row.transcription_grant_id).toEqual(expect.any(String));
      jobGrants.set(row.job_id, row.transcription_grant_id);
      return row.job_id;
    };
    const settleJob = async (
      jobId: string,
      job: string,
      item: string = job,
    ) => {
      await db.query("UPDATE jobs SET state=$2 WHERE id=$1", [jobId, job]);
      await db.query(
        "UPDATE transcription_batch_items SET state=$2 WHERE job_id=$1",
        [jobId, item],
      );
    };
    return {
      projectId,
      mira,
      theo,
      jonah,
      join,
      source,
      ask,
      decide,
      start,
      approved,
      held,
      state,
      operation,
      jobOf,
      settleJob,
    };
  };
  return {
    db,
    catalog,
    other,
    control,
    deploy,
    person,
    project,
    at: (value: string) => {
      clock = new Date(value);
    },
  };
}

const refusal = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

it("sets the maximum at the next ten cents, with a little room", () => {
  expect([920_000, 1_240_000, 1_000_000, 0].map(requestMaximumMicros)).toEqual([
    1_000_000, 1_300_000, 1_100_000, 0,
  ]);
});

describe("one-job paid requests", () => {
  const embedded = new PGlite();
  const h = harness(asCloudDatabase(embedded));
  beforeAll(async () => {
    await runCloudMigrations(h.db);
    await h.deploy();
  }, 60_000);
  afterAll(() => embedded.close());

  it("lets the configured Administrator manage paid requests but never impersonate a requester", async () => {
    const p = await h.project();
    const admin = await h.person("Admin");
    const hosted = new SharedProjectCatalog(
      h.db,
      new MemoryTranscriptObjectStore(),
      () => new Date("2026-12-10T12:00:00.000Z"),
      undefined,
      undefined,
      undefined,
      { ownerSubject: admin.externalSubject },
    );
    const sourceId = await p.source();
    const facts = {
      sourceId,
      service: "transcription" as const,
      providerId: provider,
    };
    const request = await p.ask({ sourceId });
    for (const member of [false, true]) {
      if (member) await p.join(admin, "viewer");
      await expect(
        hosted.estimatePaidServiceRequest(admin, p.projectId, facts, minutes),
      ).rejects.toMatchObject({ code: "project_access_denied" });
      expect(
        (await hosted.listPaidServiceRequests(admin, p.projectId)).requests,
      ).toContainEqual(expect.objectContaining({ id: request.id }));
      await expect(
        hosted.closePaidServiceRequest(
          admin,
          p.projectId,
          request.id,
          "withdraw",
          request.version,
        ),
      ).rejects.toMatchObject({
        code: member ? "not_found" : "project_access_denied",
      });
      const policy = await hosted.updateProjectPaidService(
        admin,
        p.projectId,
        "narration",
        { policy: "off", expectedVersion: member ? 1 : 0 },
      );
      expect(policy).toMatchObject({
        policy: "off",
        version: member ? 2 : 1,
        forYou: "not_for_viewers",
      });
      const services = await hosted.getProjectPaidServices(admin, p.projectId);
      expect(services.canEdit).toBe(true);
      expect(
        services.services.every(
          (service) => service.forYou === "not_for_viewers",
        ),
      ).toBe(true);
      const limit = await hosted.updateProjectPaidServiceLimit(
        admin,
        p.projectId,
        { limitMicros: 5_000_000, expectedVersion: member ? 2 : 1 },
      );
      expect(limit.version).toBe(member ? 3 : 2);
    }
    await expect(p.decide(request, "approve", admin)).rejects.toMatchObject({
      code: "project_access_denied",
    });
    expect(await p.decide(request, "approve", admin, hosted)).toMatchObject({
      state: "approved",
    });
    expect(
      (
        await h.db.query(
          "SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2",
          [p.projectId, admin.userId],
        )
      ).rows,
    ).toEqual([{ role: "viewer" }]);
  });

  it("shows what is sent and holds nothing until a Producer approves", async () => {
    h.at("2026-12-10T12:00:00.000Z");
    const p = await h.project();
    const sourceId = await p.source();
    const facts = { sourceId, service: "transcription", providerId: provider };
    const estimate = await h.catalog.estimatePaidServiceRequest(
      p.jonah,
      p.projectId,
      facts as never,
      minutes,
    );
    expect(estimate).toEqual({
      provider: { id: provider, displayName: "Fixture transcription" },
      disclosureVersion: 1,
      sent: { kind: "audio", seconds: 920 },
      currency: "USD",
      estimateMicros: 920_000,
      maximumMicros: 1_000_000,
      fits: true,
      freeRoute: "local",
    });
    await expect(
      h.catalog.estimatePaidServiceRequest(
        p.jonah,
        p.projectId,
        facts as never,
        undefined,
      ),
    ).resolves.toMatchObject({ sent: null, estimateMicros: null, fits: false });

    const request = await p.ask({ sourceId });
    expect(request).toMatchObject({
      state: "pending",
      estimateMicros: 920_000,
      maximumMicros: 1_000_000,
      message: "I need the quotes for row 14.",
      source: { id: sourceId, title: "Harbor master interview" },
    });
    expect(await p.held()).toBe(0);
    await expect(p.start(request)).rejects.toMatchObject({
      code: "paid_request_not_open",
    });
    await expect(p.ask({ sourceId })).rejects.toMatchObject({
      code: "paid_request_duplicate",
    });
    // Both Producers see it and get the count; the requester gets no count.
    for (const producer of [p.mira, p.theo]) {
      const seen = await h.catalog.listPaidServiceRequests(
        producer,
        p.projectId,
      );
      expect(seen.pendingRequestCount).toBe(1);
      expect(seen.requests).toHaveLength(1);
    }
    expect(
      await h.catalog.getProjectPaidServices(p.mira, p.projectId),
    ).toMatchObject({ pendingRequestCount: 1 });
    expect(
      await h.catalog.getProjectPaidServices(p.jonah, p.projectId),
    ).not.toHaveProperty("pendingRequestCount");
    const own = await h.catalog.listPaidServiceRequests(p.jonah, p.projectId);
    expect(own).not.toHaveProperty("pendingRequestCount");
    expect(own.requests).toHaveLength(1);
  });

  it("keeps the first decision and holds the maximum until it is let go", async () => {
    h.at("2026-12-10T12:00:00.000Z");
    const p = await h.project();
    const request = await p.ask();
    const approval = await p.decide(request, "approve", p.theo);
    expect(approval).toMatchObject({
      state: "approved",
      expiresAt: "2027-01-01T00:00:00.000Z",
      decidedBy: { userId: p.theo.userId },
    });
    expect(await p.held()).toBe(1_000_000);
    await expect(p.decide(request, "decline")).rejects.toMatchObject({
      code: "paid_request_not_open",
      details: { state: "approved" },
    });

    await h.catalog.closePaidServiceRequest(
      p.jonah,
      p.projectId,
      approval.id,
      "release",
      approval.version,
    );
    expect(await p.held()).toBe(0);
    await expect(p.start(approval)).rejects.toMatchObject({
      details: { state: "released" },
    });

    const second = await p.approved();
    await p.decide(second, "revoke", p.theo);
    expect(await p.held()).toBe(0);
    await expect(p.start(second)).rejects.toMatchObject({
      details: { state: "revoked" },
    });

    const third = await p.ask();
    const declined = await h.catalog.decidePaidServiceRequest(
      p.mira,
      p.projectId,
      third.id,
      {
        action: "decline",
        expectedVersion: third.version,
        message: "Use captions.",
      },
    );
    expect(declined).toMatchObject({
      state: "declined",
      decisionMessage: "Use captions.",
    });
    const fourth = await p.ask();
    await h.catalog.closePaidServiceRequest(
      p.jonah,
      p.projectId,
      fourth.id,
      "withdraw",
      fourth.version,
    );
    await expect(p.decide(fourth)).rejects.toMatchObject({
      details: { state: "withdrawn" },
    });
    expect(
      await h.db.query("SELECT 1 FROM jobs WHERE project_id=$1", [p.projectId]),
    ).toMatchObject({ rows: [] });
  });

  it("expires at month end, frees the money and refuses Start", async () => {
    h.at("2026-12-31T23:59:59.999Z");
    const p = await h.project();
    const approval = await p.approved();
    expect(await p.held()).toBe(1_000_000);
    h.at("2027-01-01T00:00:00.000Z");
    expect(await p.held()).toBe(0);
    expect(await p.state(approval.id)).toBe("expired");
    await expect(p.start(approval)).rejects.toMatchObject({
      details: { state: "expired" },
    });
    await expect(p.decide(approval, "revoke")).rejects.toMatchObject({
      details: { state: "expired" },
    });
    h.at("2026-12-10T12:00:00.000Z");
  });

  it("starts one job and lets its one operation take over the hold", async () => {
    h.at("2026-12-10T12:00:00.000Z");
    const p = await h.project(1_000_000);
    const approval = await p.approved();
    const batch = await p.start(approval);
    const jobId = await p.jobOf(batch.batch.id);
    expect(batch.items).toMatchObject([{ state: "queued", jobId }]);
    expect(await p.held()).toBe(1_000_000);
    // A lost reply or a second click returns the same job.
    expect((await p.start(approval)).batch.id).toBe(batch.batch.id);
    await expect(p.decide(approval, "revoke")).rejects.toMatchObject({
      details: { state: "started" },
    });

    // The launch grant lasts 15 minutes; a queued approved job outlives it.
    h.at("2026-12-10T14:00:00.000Z");
    await h.control.checkProviderOperation(p.operation(jobId, 0, false));
    expect(await p.held()).toBe(1_000_000);
    await h.control.beginProviderOperation(p.operation(jobId, 930));
    expect(await p.held()).toBe(930_000);

    // A replacement job in the same batch cannot pay again on this approval.
    const replacement = randomUUID();
    await h.db.query(
      `INSERT INTO jobs (id,project_id,kind,state,idempotency_key,payload)
       SELECT $1::uuid,project_id,kind,'queued',$1::uuid::text,payload FROM jobs WHERE id=$2`,
      [replacement, jobId],
    );
    await expect(
      h.control.beginProviderOperation({
        ...p.operation(jobId),
        operationId: replacement,
        jobId: replacement,
      }),
    ).rejects.toMatchObject({ code: "paid_service_not_allowed" });

    await h.control.finishProviderOperation({
      operationId: jobId,
      attempt: 1,
      state: "succeeded",
      cleanup: "completed",
      quantity: 900,
    });
    expect(
      await readSpending(h.db, p.projectId, new Date("2026-12-10T14:00:00Z")),
    ).toMatchObject({ heldMicros: 0, spentMicros: 900_000 });
  });

  // #286: paid requests came after the archive was designed, so prove both meet.
  it("286 asks, decides, starts and pays for nothing while the project is archived", async () => {
    h.at("2026-12-10T12:00:00.000Z");
    const p = await h.project();
    const pending = await p.ask();
    const waiting = await p.approved();
    const queued = await p.approved();
    const { batch } = await p.start(queued);
    const job = await p.jobOf(batch.id);
    const move = async (command: "archive" | "restore") =>
      h.catalog.changeProjectState(p.mira, p.projectId, command, {
        expectedVersion: (await h.catalog.getProject(p.mira, p.projectId))
          .version,
        idempotencyKey: randomUUID(),
      });
    const rows = async () =>
      (
        await h.db.query(
          "SELECT to_jsonb(r)::text AS row FROM project_paid_service_requests r WHERE project_id=$1 ORDER BY id",
          [p.projectId],
        )
      ).rows;
    const sourceId = await p.source();
    await move("archive");
    const before = await rows();
    for (const [name, attempt] of [
      ["ask", () => p.ask({ sourceId })],
      ["approve", () => p.decide(pending)],
      ["decline", () => p.decide(pending, "decline")],
      ["start", () => p.start(waiting)],
      [
        "withdraw",
        () =>
          h.catalog.closePaidServiceRequest(
            p.jonah,
            p.projectId,
            pending.id,
            "withdraw",
            pending.version,
          ),
      ],
      ["pay", () => h.control.beginProviderOperation(p.operation(job))],
    ] as const)
      expect(await refusal(attempt()), name).toSatisfy(
        (error: { code?: string }) =>
          error?.code === "project_archived" || error?.code === "VP409",
      );
    expect(await rows()).toEqual(before);
    // Still there to read, and everything goes on after a restore.
    expect(await p.state(pending.id)).toBe("pending");
    await move("restore");
    await h.control.beginProviderOperation(p.operation(job));
    expect((await p.decide(pending)).state).toBe("approved");
  });

  it("needs a new approval when the estimate rises, at Start and when paying", async () => {
    h.at("2026-12-10T12:00:00.000Z");
    const p = await h.project();
    const atStart = await p.approved();
    await expect(p.start(atStart, longer)).rejects.toMatchObject({
      code: "paid_estimate_rose",
      details: { estimateMicros: 1_240_000, maximumMicros: 1_000_000 },
    });
    expect(await p.state(atStart.id)).toBe("estimate_rose");
    expect(await p.held()).toBe(0);
    await expect(p.start(atStart)).rejects.toMatchObject({
      details: { state: "estimate_rose" },
    });

    // Below the maximum but above what was shown: look again, still approved.
    const shown = await p.approved();
    await expect(p.start(shown, 950_000)).rejects.toMatchObject({
      code: "paid_estimate_changed",
    });
    await expect(p.start(shown)).resolves.toBeDefined();

    const paying = await p.approved();
    const unknown = await refusal(
      h.catalog.startPaidServiceRequest(p.jonah, p.projectId, {
        requestId: paying.id,
        expectedVersion: paying.version,
        estimateMicros: 920_000,
        disclosureVersion: 1,
        consentAccepted: true,
        durationMs: undefined,
      }),
    );
    expect(unknown).toMatchObject({ code: "paid_estimate_unavailable" });
    const jobId = await p.jobOf((await p.start(paying)).batch.id);
    await expect(
      h.control.beginProviderOperation(p.operation(jobId, 920, false)),
    ).rejects.toMatchObject({ code: "paid_estimate_unavailable" });
    const before = await p.held();
    await expect(
      h.control.beginProviderOperation(p.operation(jobId, 1_001)),
    ).rejects.toMatchObject({ code: "paid_estimate_rose" });
    expect(await p.state(paying.id)).toBe("estimate_rose");
    expect(await p.held()).toBe(before - 1_000_000);
    await expect(
      h.control.beginProviderOperation(p.operation(jobId)),
    ).rejects.toMatchObject({ code: "paid_service_not_allowed" });
    expect(
      (
        await h.db.query(
          "SELECT 1 FROM cloud_provider_operations WHERE project_id=$1",
          [p.projectId],
        )
      ).rows,
    ).toEqual([]);

    // A price rise is caught when a Producer approves.
    const priced = await p.ask();
    const price = (micros: number) =>
      h.db.query(
        "UPDATE language_service_providers SET pricing=jsonb_set(pricing,'{amountMicros}',to_jsonb($1::int))",
        [micros],
      );
    await price(2_000);
    try {
      await expect(p.decide(priced)).rejects.toMatchObject({
        code: "paid_estimate_rose",
      });
      expect(await p.state(priced.id)).toBe("estimate_rose");
    } finally {
      await price(1_000);
    }
  });

  it("frees a started job that ends before paying, and re-checks a revived one", async () => {
    h.at("2026-12-10T12:00:00.000Z");
    const p = await h.project(1_500_000);
    const sourceId = await p.source();
    const first = await p.approved(sourceId);
    const firstJob = await p.jobOf((await p.start(first)).batch.id);
    // The process stopped after Start: nothing else ran, and nothing is lost.
    expect(await p.held()).toBe(1_000_000);
    await p.settleJob(firstJob, "failed");
    expect(await p.held()).toBe(0);

    // Someone else's approval takes the money, then the first is retried.
    const second = await p.approved();
    await h.db.query(
      "UPDATE transcription_batch_items SET error_retryable=true WHERE job_id=$1",
      [firstJob],
    );
    const item = (await h.db.query(
      "SELECT id, batch_id, version FROM transcription_batch_items WHERE job_id=$1",
      [firstJob],
    )) as { rows: { id: string; batch_id: string; version: number }[] };
    const { id: itemId, batch_id: batchId, version } = item.rows[0]!;
    for (const retry of [
      () =>
        h.catalog.retryTranscriptionBatchItem(
          p.jonah,
          p.projectId,
          batchId,
          itemId,
          { expectedVersion: version, idempotencyKey: randomUUID() },
        ),
      () =>
        h.catalog.controlTranscriptionBatch(p.jonah, p.projectId, batchId, {
          action: "retry_failed",
          expectedVersion: 1,
        }),
    ])
      await expect(retry()).rejects.toMatchObject({
        code: "monthly_limit_reached",
      });
    const secondJob = await p.jobOf((await p.start(second)).batch.id);
    await h.control.beginProviderOperation(p.operation(secondJob));
    expect(await p.held()).toBe(920_000);
    // A hold revived some other way still cannot pass the limit.
    await p.settleJob(firstJob, "queued");
    const over = await refusal(
      h.control.beginProviderOperation({
        ...p.operation(firstJob),
        callerId: p.jonah.userId,
      }),
    );
    expect(over).toMatchObject({ code: "monthly_limit_reached" });
    expect(JSON.stringify(over)).not.toContain("remainingMicros");
    await p.settleJob(firstJob, "failed");
    await h.control.finishProviderOperation({
      operationId: secondJob,
      attempt: 1,
      state: "failed",
      cleanup: "completed",
    });
    // With the money free again, the same retry goes through.
    await h.catalog.retryTranscriptionBatchItem(
      p.jonah,
      p.projectId,
      batchId,
      itemId,
      { expectedVersion: version, idempotencyKey: randomUUID() },
    );
    expect(await p.held()).toBe(1_000_000);
    await p.settleJob(firstJob, "failed");

    // Asking again for the same source makes a new job, not the dead one.
    const again = await p.approved(sourceId);
    const againJob = await p.jobOf((await p.start(again)).batch.id);
    expect(againJob).not.toBe(firstJob);
    await p.settleJob(againJob, "canceled");
    expect(await p.held()).toBe(0);
  });

  it("keeps the approval through a language question, holding until month end", async () => {
    h.at("2026-12-10T12:00:00.000Z");
    const p = await h.project();
    const sourceId = await p.source(null);
    const batch = await p.start(await p.approved(sourceId));
    const item = batch.items[0]!;
    expect(item).toMatchObject({ state: "needs_language_confirmation" });
    expect(await p.held()).toBe(1_000_000);
    h.at("2027-01-01T00:00:00.000Z");
    expect(await p.held()).toBe(0);
    h.at("2026-12-10T12:00:00.000Z");
    // Confirming the language makes a new job in the same batch.
    await h.catalog.confirmProjectVideoLanguageDecision(
      p.jonah,
      p.projectId,
      sourceId,
      {
        idempotencyKey: randomUUID(),
        expectedDecisionVersion: 0,
        resolvedLanguage: "en",
        basis: "user_confirmation",
        batchItemId: item.id,
        expectedBatchItemVersion: item.version,
      },
    );
    const jobId = await p.jobOf(batch.batch.id);
    expect(await p.held()).toBe(1_000_000);
    await h.control.beginProviderOperation(p.operation(jobId));
    expect(await p.held()).toBe(920_000);
  });

  it("leaves the approval unspent when the same work is already running", async () => {
    h.at("2026-12-10T12:00:00.000Z");
    const p = await h.project();
    const sourceId = await p.source();
    const mine = await p.approved(sourceId);
    const theirs = await p.decide(await p.ask({ sourceId, by: p.theo }));
    await p.start(theirs, minutes, h.catalog, p.theo);
    await expect(p.start(mine)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining("already being processed"),
    });
    expect(await p.state(mine.id)).toBe("approved");
  });

  it("refuses another person, another project, a Viewer and a rejoined member", async () => {
    h.at("2026-12-10T12:00:00.000Z");
    const p = await h.project();
    const elsewhere = await h.project();
    const wren = await h.person("Wren");
    await p.join(wren, "researcher");
    const approval = await p.approved();

    // Another member, and a Producer of another project, learn nothing.
    await expect(
      p.start(approval, minutes, h.catalog, wren),
    ).rejects.toMatchObject({ statusCode: 404 });
    // Even a Producer cannot start someone else's approval.
    await expect(
      p.start(approval, minutes, h.catalog, p.mira),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(
      (await h.catalog.listPaidServiceRequests(wren, p.projectId)).requests,
    ).toEqual([]);
    await expect(elsewhere.decide(approval, "revoke")).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(
      p.decide(approval, "revoke", elsewhere.mira),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      p.decide(await p.ask(), "approve", p.jonah),
    ).rejects.toMatchObject({ statusCode: 403 });
    // A source from another project cannot be asked for here.
    await expect(
      p.ask({ sourceId: await elsewhere.source() }),
    ).rejects.toMatchObject({ code: "paid_request_source_unavailable" });
    expect(await elsewhere.held()).toBe(0);

    const jobId = await p.jobOf((await p.start(approval)).batch.id);
    await expect(
      h.control.beginProviderOperation({
        ...p.operation(jobId),
        projectId: elsewhere.projectId,
      }),
    ).rejects.toBeDefined();

    const role = (value: string) =>
      h.db.query(
        "UPDATE project_members SET role=$3 WHERE project_id=$1 AND user_id=$2",
        [p.projectId, p.jonah.userId, value],
      );
    await role("viewer");
    expect(await p.held()).toBe(0);
    await expect(
      h.control.beginProviderOperation(p.operation(jobId)),
    ).rejects.toMatchObject({ decision: "not_for_viewers" });
    await role("researcher");
    const waiting = await p.approved();
    await h.db.query(
      "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
      [p.projectId, p.jonah.userId],
    );
    expect(await p.held()).toBe(0);
    await p.join(p.jonah, "researcher");
    expect(await p.held()).toBe(0);
    await expect(p.start(waiting)).rejects.toMatchObject({
      code: "paid_service_not_allowed",
    });
    await expect(
      h.control.beginProviderOperation(p.operation(jobId)),
    ).rejects.toMatchObject({ code: "paid_service_not_allowed" });
    expect(
      (await h.catalog.listPaidServiceRequests(p.mira, p.projectId))
        .pendingRequestCount,
    ).toBe(0);
  });

  it("stops for Off and a lower limit, and a revoked grant", async () => {
    h.at("2026-12-10T12:00:00.000Z");
    const p = await h.project();
    const approval = await p.approved();
    const policy = (value: "off" | "producers", expectedVersion: number) =>
      h.catalog.updateProjectPaidService(p.mira, p.projectId, "transcription", {
        policy: value,
        expectedVersion,
      });
    await policy("off", 0);
    await expect(p.start(approval)).rejects.toMatchObject({ decision: "off" });
    await expect(p.ask()).rejects.toMatchObject({ decision: "off" });
    await policy("producers", 1);
    await h.catalog.updateProjectPaidServiceLimit(p.mira, p.projectId, {
      limitMicros: 999_999,
      expectedVersion: 1,
    });
    const lowered = await refusal(p.start(approval));
    expect(lowered).toMatchObject({ code: "monthly_limit_reached" });
    expect(lowered).not.toHaveProperty("details.remainingMicros");
    const tooMuch = await p.ask();
    await expect(p.decide(tooMuch)).rejects.toMatchObject({
      code: "monthly_limit_reached",
      details: { remainingMicros: -1 },
    });
    await h.catalog.updateProjectPaidServiceLimit(p.mira, p.projectId, {
      limitMicros: 1_000_000,
      expectedVersion: 2,
    });
    const jobId = await p.jobOf((await p.start(approval)).batch.id);
    await h.db.query(
      "UPDATE cloud_provider_launch_grants SET revoked_at=now() WHERE id=$1",
      [p.operation(jobId).grantId],
    );
    await expect(
      h.control.beginProviderOperation(p.operation(jobId)),
    ).rejects.toThrow("no longer active");
  });

  it("says a new approval is needed once a paid attempt has failed", async () => {
    h.at("2026-12-10T12:00:00.000Z");
    const p = await h.project();
    const attempt = async (state: "failed" | "canceled" | "succeeded") => {
      const jobId = await p.jobOf((await p.start(await p.approved())).batch.id);
      await h.control.beginProviderOperation(p.operation(jobId));
      await h.control.finishProviderOperation({
        operationId: jobId,
        attempt: 1,
        state,
        cleanup: "completed",
        ...(state === "succeeded" ? { quantity: 900 } : {}),
      });
      const retry = { ...p.operation(jobId), attempt: 2 };
      return [
        () => h.control.checkProviderOperation(retry),
        () => h.control.beginProviderOperation(retry),
      ];
    };
    for (const state of ["failed", "canceled"] as const)
      for (const again of await attempt(state))
        await expect(again()).rejects.toMatchObject({
          code: "paid_approval_used",
          retryable: false,
          message: expect.stringContaining("Ask a Producer for a new approval"),
        });
    // Work that finished is not a failure to approve again.
    for (const again of await attempt("succeeded"))
      await expect(again()).rejects.toThrow("already terminal");
  });

  it("counts a paid job stopped mid-run for its month only", async () => {
    h.at("2026-12-10T12:00:00.000Z");
    const p = await h.project();
    const jobId = await p.jobOf((await p.start(await p.approved())).batch.id);
    await h.control.beginProviderOperation(p.operation(jobId));
    h.at("2027-01-02T00:00:00.000Z");
    // Still running at the provider: a retry may recover it.
    expect(await p.held()).toBe(920_000);
    for (const stopped of ["failed", "canceled"]) {
      await p.settleJob(jobId, stopped);
      expect(await p.held()).toBe(0);
    }
    h.at("2026-12-20T00:00:00.000Z");
    expect(await p.held()).toBe(920_000);
  });
});

const databaseUrl = process.env.CLOUD_DATABASE_TEST_URL;
describe.skipIf(!databaseUrl)("one-job paid requests on PostgreSQL", () => {
  const schema = `paid_requests_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl });
  const connect = () =>
    createPostgresCloudDatabase({
      connectionString: databaseUrl!,
      options: `-c search_path=${schema}`,
      max: 4,
    });
  const first = connect();
  const second = connect();
  const h = harness(first, second);
  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await runCloudMigrations(first);
    await h.deploy();
  }, 60_000);
  afterAll(async () => {
    await Promise.all([first.close(), second.close()]);
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  // Ten rounds each: one round can pass by luck of timing.
  const rounds = Array.from({ length: 10 });

  it("lets one of two Producers decide at once", async () => {
    const p = await h.project(null);
    for (const _ of rounds) {
      const request = await p.ask();
      const outcomes = await Promise.allSettled([
        p.decide(request, "approve", p.mira, h.catalog),
        p.decide(request, "decline", p.theo, h.other),
      ]);
      const won = outcomes.flatMap((outcome) =>
        outcome.status === "fulfilled" ? [outcome.value.state] : [],
      );
      expect(won).toHaveLength(1);
      expect(
        outcomes.find((outcome) => outcome.status === "rejected"),
      ).toMatchObject({
        reason: { code: "paid_request_not_open", details: { state: won[0] } },
      });
      expect(await p.state(request.id)).toBe(won[0]);
    }
  }, 60_000);

  it("gives the last of the limit to one of two approvals", async () => {
    const p = await h.project(1_900_000);
    for (const _ of rounds) {
      const [a, b] = [await p.ask(), await p.ask()];
      const outcomes = await Promise.allSettled([
        p.decide(a, "approve", p.mira, h.catalog),
        p.decide(b, "approve", p.theo, h.other),
      ]);
      const [won] = outcomes.flatMap((outcome) =>
        outcome.status === "fulfilled" ? [outcome.value] : [],
      );
      expect(
        outcomes.filter((outcome) => outcome.status === "rejected"),
      ).toMatchObject([{ reason: { code: "monthly_limit_reached" } }]);
      expect(await p.held()).toBe(1_000_000);
      await p.decide(won!, "revoke");
      expect(await p.held()).toBe(0);
    }
  }, 60_000);

  it.each(["revoke", "release"] as const)(
    "runs Start or %s, never both",
    async (end) => {
      const p = await h.project(null);
      for (const _ of rounds) {
        const approval = await p.approved();
        const before = await p.held();
        const [started, revoked] = await Promise.allSettled([
          p.start(approval, minutes, h.catalog),
          end === "revoke"
            ? p.decide(approval, "revoke", p.theo, h.other)
            : h.other.closePaidServiceRequest(
                p.jonah,
                p.projectId,
                approval.id,
                "release",
                approval.version,
              ),
        ]);
        expect([started.status, revoked.status].sort()).toEqual([
          "fulfilled",
          "rejected",
        ]);
        const jobs = await first.query(
          "SELECT 1 FROM project_paid_service_requests WHERE id=$1 AND batch_id IS NOT NULL",
          [approval.id],
        );
        expect(jobs.rows).toHaveLength(started.status === "fulfilled" ? 1 : 0);
        expect(await p.held()).toBe(
          started.status === "fulfilled" ? before : before - 1_000_000,
        );
      }
    },
    60_000,
  );

  it("does not deadlock Start against ordinary batches in pilot mode", async () => {
    const pilot = (database: CloudDatabase) =>
      new SharedProjectCatalog(
        database,
        new MemoryTranscriptObjectStore(),
        () => new Date("2026-12-10T12:00:00.000Z"),
        undefined,
        {
          producerSubject: "fixture:producer",
          limits: {
            personOutstanding: 1_000,
            projectOutstanding: 1_000,
            personDaily: 1_000,
            projectDaily: 1_000,
          },
        },
      );
    const [a, b] = [pilot(first), pilot(second)];
    const p = await h.project(null);
    for (const [round] of rounds.entries()) {
      const approval = await p.approved();
      const id = `Pilot${String(round).padStart(6, "0")}`;
      const canonicalUrl = `https://www.youtube.com/watch?v=${id}`;
      const [started, ordinary] = await Promise.all([
        p.start(approval, minutes, a),
        b.createTranscriptionBatch(p.mira, {
          projectId: p.projectId,
          name: "Ordinary",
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
              input: canonicalUrl,
              status: "ready",
              processingNeed: "transcription",
              youtubeVideoId: id,
              canonicalUrl,
              title: "Ordinary video",
            },
          ],
        }),
        p.decide(await p.ask(), "approve", p.theo, h.other),
      ]);
      expect(started.items).toHaveLength(1);
      expect(ordinary.items).toHaveLength(1);
    }
  }, 60_000);

  it("makes one job from two Starts at once, and one operation from two workers", async () => {
    const p = await h.project(null);
    const control = new LanguageServiceControlPlane(second);
    for (const _ of rounds) {
      const approval = await p.approved();
      const [a, b] = await Promise.all([
        p.start(approval, minutes, h.catalog),
        p.start(approval, minutes, h.other),
      ]);
      expect(a.batch.id).toBe(b.batch.id);
      const jobId = await p.jobOf(a.batch.id);
      const before = await p.held();
      await Promise.all([
        h.control.beginProviderOperation(p.operation(jobId)),
        control.beginProviderOperation({ ...p.operation(jobId), attempt: 2 }),
      ]);
      expect(await p.held()).toBe(before - 80_000);
    }
  }, 60_000);

  // #963: Retry on the old job and a new job must never both be paid for.
  it("leaves one job to pay for when Retry and two new Starts race", async () => {
    const p = await h.project(null);
    await first.query(
      "INSERT INTO project_paid_service_policies(project_id,service,policy,version) VALUES ($1,'transcription','producers',1)",
      [p.projectId],
    );
    const start = async (sourceId: string, using = h.catalog) => {
      const { rows } = await first.query<{ id: string; url: string }>(
        "SELECT youtube_video_id AS id, canonical_url AS url FROM videos WHERE id=$1",
        [sourceId],
      );
      const { id, url } = rows[0]!;
      return using.createTranscriptionBatch(p.mira, {
        projectId: p.projectId,
        name: "Direct",
        acceptedEstimateMicros: 1_000_000,
        options: {
          targetLanguage: "en",
          transcriptionProfile: "default",
          sourcePolicy: "force-generate",
          executionLocation: "local",
          priority: "normal",
          transcriptionExecutionPolicy: {
            schemaVersion: 1,
            execution: "cloud",
            providerId: provider,
            fallback: "none",
          },
          transcriptionConsent: {
            providerId: provider,
            service: "transcription",
            disclosureVersion: 1,
            consentAccepted: true,
          },
        },
        items: [
          {
            inputIndex: 0,
            input: url,
            status: "ready",
            processingNeed: "transcription",
            youtubeVideoId: id,
            canonicalUrl: url,
            title: "Harbor master interview",
            durationMs: minutes,
          },
        ],
      });
    };
    for (const [round] of rounds.entries()) {
      const sourceId = await p.source();
      await h.catalog.confirmProjectVideoLanguageDecision(
        p.mira,
        p.projectId,
        sourceId,
        {
          idempotencyKey: randomUUID(),
          expectedDecisionVersion: (
            await first.query(
              "SELECT 1 FROM project_video_language_decisions WHERE video_id=$1",
              [sourceId],
            )
          ).rows.length,
          resolvedLanguage: "en",
          basis: "user_confirmation",
        },
      );
      const old = await start(sourceId);
      const item = old.items[0]!;
      await first.query(
        `UPDATE jobs SET state='failed',
           payload = payload || '{"lastError":{"retryable":true}}'::jsonb
         WHERE id=$1`,
        [item.jobId],
      );
      await first.query(
        `UPDATE transcription_batch_items
         SET state='failed', error_code='paid_service_not_allowed',
             error_message='Refused.', error_retryable=true WHERE id=$1`,
        [item.id],
      );
      const retry = () =>
        h.catalog.retryTranscriptionBatchItem(
          p.mira,
          p.projectId,
          old.batch.id,
          item.id,
          { idempotencyKey: randomUUID(), expectedVersion: item.version },
        );
      // Give each side the head start in turn.
      const [retried, ...starts] = await Promise.allSettled([
        round % 2
          ? new Promise((done) => setTimeout(done, 20)).then(retry)
          : retry(),
        start(sourceId, h.catalog),
        start(sourceId, h.other),
      ]);
      expect(starts.map((outcome) => outcome.status)).toEqual([
        "fulfilled",
        "fulfilled",
      ]);
      if (retried.status === "rejected")
        expect(retried.reason).toMatchObject({ statusCode: 409 });
      const { rows } = await first.query<{ id: string }>(
        `SELECT id FROM jobs WHERE kind='transcription' AND state='queued'
           AND payload->>'catalogVideoId'=$1`,
        [sourceId],
      );
      expect(rows).toHaveLength(1);
      expect(starts).toMatchObject(
        [1, 2].map(() => ({
          value: { items: [{ state: "queued", jobId: rows[0]!.id }] },
        })),
      );
    }
  }, 60_000);
});
