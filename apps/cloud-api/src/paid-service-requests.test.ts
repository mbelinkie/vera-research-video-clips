import { randomUUID } from "node:crypto";

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { AuthenticationError } from "@research-video/auth";
import { SharedProjectCatalog } from "@research-video/catalog";
import { LanguageServiceControlPlane } from "@research-video/catalog/language-services";
import type { AuthenticatedActor } from "@research-video/contracts";
import { runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";

import { confirmRightsBasis } from "../../../tests/fixtures/rights-basis.ts";
import { createCloudApi } from "./app.ts";

const db = new PGlite();
const now = () => new Date("2026-12-10T12:00:00.000Z");
const catalog = new SharedProjectCatalog(
  db,
  new MemoryTranscriptObjectStore(),
  now,
);
const control = new LanguageServiceControlPlane(db, now);
const actors = Object.fromEntries(
  ["mira", "jonah", "wren", "viewer", "outsider"].map((name) => [
    name,
    { userId: randomUUID(), externalSubject: `fixture:${name}` },
  ]),
) as Record<string, AuthenticatedActor>;
let durationMs: number | undefined = 62_000;
const resolve = vi.fn(async (videoId: string) => ({
  videoId,
  title: "Kriolu interview",
  ...(durationMs === undefined ? {} : { durationMs }),
}));
const app = createCloudApi({
  catalog,
  languageServices: control,
  authenticate: async (request) => {
    const actor = actors[String(request.headers.authorization)];
    if (!actor) throw new AuthenticationError("fixture");
    return actor;
  },
  videoMetadataProvider: { resolve },
});
let projectId = "";
let sourceId = "";
const call = async (
  who: string,
  path = "",
  payload?: object,
  root = "paid-service-requests",
) => {
  const response = await app.inject({
    method: payload ? "POST" : "GET",
    url: `/api/projects/${projectId}/${root}${path}`,
    headers: { authorization: who },
    ...(payload ? { payload } : {}),
  });
  return {
    status: response.statusCode,
    body: response.json(),
    text: response.body,
  };
};
const figures = /"(spentMicros|heldMicros|remainingMicros|spending|warning)"/;

beforeAll(async () => {
  await runCloudMigrations(db);
  for (const [name, actor] of Object.entries(actors))
    await catalog.registerUser(actor, name, name);
  projectId = (await catalog.createProject(actors.mira!, { name: "Harbor" }))
    .id;
  for (const [name, role] of [
    ["jonah", "researcher"],
    ["wren", "researcher"],
    ["viewer", "viewer"],
  ] as const)
    await db.query(
      "INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,$3)",
      [projectId, actors[name]!.userId, role],
    );
  await catalog.updateProjectPaidServiceLimit(actors.mira!, projectId, {
    limitMicros: 1_000_000,
    expectedVersion: 0,
  });
  await control.synchronizeDeployedProviders([
    {
      id: "fixture-translate",
      service: "translation",
      displayName: "Fixture translation",
      adapterContractVersion: 1,
      configurationRevision: "fixture-v1",
      capabilityRevision: "fixture-v1",
      supportedLanguages: [],
      inputModes: ["text_segments"],
      disclosure: {
        version: 1,
        title: "Fixture",
        summary: "Synthetic text only.",
        dataCategories: ["transcript_text"],
        publishedAt: "2026-08-26T12:00:00.000Z",
      },
      pricing: {
        currency: "USD",
        unit: "characters",
        amountMicros: 400,
        quantity: 1,
        effectiveAt: "2026-08-26T12:00:00.000Z",
      },
      state: "enabled",
    },
  ]);
  await db.query("UPDATE language_service_providers SET state='enabled'");
  // A client-supplied length must never price paid work.
  sourceId = (
    await catalog.addVideo(actors.mira!, projectId, {
      youtubeVideoId: "Kriolu00001",
      canonicalUrl: "https://www.youtube.com/watch?v=Kriolu00001",
      title: "Kriolu interview",
      sourceLanguage: "kea",
      durationMs: 1_000,
    })
  ).id;
}, 60_000);
afterAll(async () => {
  await app.close();
  await db.close();
});

it("asks, approves and starts one translation over HTTP without leaking spending", async () => {
  const facts = {
    sourceId,
    service: "translation",
    providerId: "fixture-translate",
  };
  const estimate = await call("jonah", "/estimate", facts);
  expect(estimate.status).toBe(200);
  // 62 seconds at 25 characters a second, not the stored one second.
  expect(estimate.body).toMatchObject({
    sent: { kind: "transcript_text", estimatedCharacters: 1_550 },
    estimateMicros: 620_000,
    maximumMicros: 700_000,
    fits: true,
  });
  expect(estimate.text).not.toMatch(figures);
  expect((await call("viewer", "/estimate", facts)).status).toBe(403);

  const ask = {
    ...facts,
    disclosureVersion: 1,
    estimateMicros: 620_000,
    maximumMicros: 700_000,
    idempotencyKey: "ask-once",
  };
  const low = await call("jonah", "", { ...ask, estimateMicros: 1 });
  expect(low.status).toBe(409);
  expect(low.body.error).toMatchObject({
    code: "paid_estimate_changed",
    details: { estimateMicros: 620_000 },
  });
  durationMs = undefined;
  expect((await call("jonah", "", ask)).body.error.code).toBe(
    "paid_estimate_unavailable",
  );
  durationMs = 62_000;
  const asked = await call("jonah", "", ask);
  expect(asked.status).toBe(201);
  expect((await call("jonah", "", ask)).body.id).toBe(asked.body.id);

  expect((await call("mira")).body).toMatchObject({
    pendingRequestCount: 1,
    requests: [{ id: asked.body.id, state: "pending" }],
  });
  expect(
    (await call("mira", "", undefined, "paid-services")).body,
  ).toMatchObject({ pendingRequestCount: 1 });
  expect((await call("wren")).body).toEqual({ requests: [] });
  const id = String(asked.body.id);
  const approve = { action: "approve", expectedVersion: 1 };
  expect((await call("jonah", `/${id}/decision`, approve)).status).toBe(403);
  const spending = (await call("mira", "", undefined, "paid-services")).body;
  const refusedApproval = await call("mira", `/${id}/decision`, approve);
  expect([refusedApproval.status, refusedApproval.body.error.code]).toEqual([
    409,
    "rights_basis_required",
  ]);
  expect((await call("mira")).body.requests).toMatchObject([
    { id, state: "pending", version: 1 },
  ]);
  expect((await call("mira", "", undefined, "paid-services")).body).toEqual(
    spending,
  );

  // Simulate an approval predating the rights-basis migration to exercise Start.
  await db.query(
    `UPDATE project_paid_service_requests
     SET state = 'approved', version = 2, decided_by = $2,
         decided_at = $3, updated_at = $3, expires_at = '2027-01-01T00:00:00Z'
     WHERE id = $1`,
    [id, actors.mira!.userId, now().toISOString()],
  );

  const start = {
    expectedVersion: 2,
    estimateMicros: 620_000,
    disclosureVersion: 1,
    consentAccepted: true,
  };
  expect((await call("wren", `/${id}/start`, start)).status).toBe(404);
  // The approved request does not itself accept the current disclosure.
  const missingConsent = await call("jonah", `/${id}/start`, {
    expectedVersion: 2,
    estimateMicros: 620_000,
  });
  expect(missingConsent.status).toBe(409);
  expect(missingConsent.body.error.code).toBe("paid_estimate_changed");
  expect(
    (await db.query("SELECT id FROM cloud_provider_launch_grants")).rows,
  ).toEqual([]);
  expect(
    (await call("jonah", `/${id}/start`, { ...start, estimateMicros: 5 })).body
      .error.code,
  ).toBe("paid_estimate_changed");
  // No confirmed rights basis yet (#335): refused, and the approval stays.
  const unconfirmed = await call("jonah", `/${id}/start`, start);
  expect([unconfirmed.status, unconfirmed.body.error.code]).toEqual([
    409,
    "rights_basis_required",
  ]);
  expect((await call("mira")).body.requests).toMatchObject([
    { id, state: "approved", version: 2 },
  ]);
  await confirmRightsBasis(catalog, actors.mira!, projectId);
  // Return the fixture to pending to cover the normal approval path as well.
  await db.query(
    `UPDATE project_paid_service_requests
     SET state = 'pending', version = 1, decided_by = NULL,
         decided_at = NULL, expires_at = NULL WHERE id = $1`,
    [id],
  );
  const approved = await call("mira", `/${id}/decision`, approve);
  expect(approved.body).toMatchObject({ state: "approved", version: 2 });
  expect(approved.text).not.toMatch(figures);
  const started = await call("jonah", `/${id}/start`, start);
  expect(started.status).toBe(201);
  expect(started.body).toMatchObject({
    batch: {
      executionLocation: "local",
      translationConsent: { provider: "fixture-translate" },
      transcriptionExecutionPolicy: { execution: "local" },
    },
    items: [{ state: "queued" }],
  });
  expect(started.text).not.toMatch(figures);
  const lookup = `?sourceId=${sourceId}&service=translation`;
  for (const who of ["mira", "jonah", "wren", "viewer"]) {
    const recovered = await call(who, lookup, undefined, "paid-service-jobs");
    expect(recovered.status).toBe(200);
    expect(recovered.body).toMatchObject({
      blocksStart: true,
      job: { id: started.body.items[0].id, batchId: started.body.batch.id },
    });
    expect(recovered.text).not.toMatch(figures);
  }
  expect(
    (await call("unknown", lookup, undefined, "paid-service-jobs")).status,
  ).toBe(401);
  expect(
    (await call("outsider", lookup, undefined, "paid-service-jobs")).status,
  ).toBe(403);
  const otherProject = await catalog.createProject(actors.mira!, {
    name: "Other harbor",
  });
  const foreignLookup = () =>
    app.inject({
      method: "GET",
      url: `/api/projects/${otherProject.id}/paid-service-jobs${lookup}`,
      headers: { authorization: "mira" },
    });
  expect((await foreignLookup()).statusCode).toBe(404);
  const sharedSource = await catalog.addVideo(actors.mira!, otherProject.id, {
    youtubeVideoId: "Kriolu00001",
    canonicalUrl: "https://www.youtube.com/watch?v=Kriolu00001",
    title: "Kriolu interview",
  });
  expect(sharedSource.id).toBe(sourceId);
  const isolated = await foreignLookup();
  expect(isolated.statusCode).toBe(200);
  expect(isolated.json()).toEqual({ job: null, blocksStart: false });
  expect(
    (
      await call(
        "mira",
        `?sourceId=${randomUUID()}&service=translation`,
        undefined,
        "paid-service-jobs",
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await call(
        "mira",
        `?sourceId=${sourceId}&service=narration`,
        undefined,
        "paid-service-jobs",
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await call(
        "mira",
        `?sourceId=${sourceId}&service=transcription`,
        undefined,
        "paid-service-jobs",
      )
    ).body,
  ).toEqual({ job: null, blocksStart: false });

  expect(
    (
      await db.query(
        `SELECT g.project_id, g.account_id, g.provider_id, g.service,
            g.access_request_id, g.project_disclosure_version
       FROM cloud_provider_launch_grants g
       JOIN transcription_batches b ON b.translation_grant_id = g.id
       WHERE b.id = $1`,
        [started.body.batch.id],
      )
    ).rows,
  ).toEqual([
    {
      project_id: projectId,
      account_id: actors.jonah!.userId,
      provider_id: "fixture-translate",
      service: "translation",
      access_request_id: null,
      project_disclosure_version: 1,
    },
  ]);
  expect(
    (await db.query("SELECT id FROM cloud_provider_access_requests")).rows,
  ).toEqual([]);

  const again = await call("jonah", `/${id}/start`, start);
  expect([again.status, again.body.batch.id]).toEqual([
    200,
    started.body.batch.id,
  ]);
  expect(
    (await db.query("SELECT id FROM cloud_provider_launch_grants")).rows,
  ).toHaveLength(1);
  const stale = await call("jonah", `/${id}/release`, { expectedVersion: 2 });
  expect(stale.body.error).toMatchObject({
    code: "paid_request_not_open",
    details: { state: "started" },
  });
  expect((await call("mira")).body.pendingRequestCount).toBe(0);
  // Queued is not paid: no operation and no usage exist.
  expect(
    (await db.query("SELECT 1 FROM cloud_provider_operations")).rows,
  ).toEqual([]);
});
