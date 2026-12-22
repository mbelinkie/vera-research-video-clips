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
  ["mira", "jonah", "wren", "viewer"].map((name) => [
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
  // The provider's own access still comes first.
  expect((await call("jonah", "", ask)).status).toBe(400);
  const accessId = randomUUID();
  await db.query(
    `INSERT INTO cloud_provider_access_requests
       (id,provider_id,service,account_id,disclosure_version,consent_accepted_at,state,decision_by,decision_at)
     VALUES ($1,'fixture-translate','translation',$2,1,now(),'approved',$3,now())`,
    [accessId, actors.jonah!.userId, actors.mira!.userId],
  );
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
  const approved = await call("mira", `/${id}/decision`, approve);
  expect(approved.body).toMatchObject({ state: "approved", version: 2 });
  expect(approved.text).not.toMatch(figures);

  const start = { expectedVersion: 2, estimateMicros: 620_000 };
  expect((await call("wren", `/${id}/start`, start)).status).toBe(404);
  // No launch grant yet: refused, and the approval stays.
  expect((await call("jonah", `/${id}/start`, start)).status).toBe(400);
  const grantId = randomUUID();
  await db.query(
    `INSERT INTO cloud_provider_launch_grants
       (id,provider_id,service,access_request_id,account_id,grant_reference_sha256,issued_at,expires_at)
     VALUES ($1,'fixture-translate','translation',$2,$3,$4,$5,$6)`,
    [
      grantId,
      accessId,
      actors.jonah!.userId,
      "a".repeat(64),
      now().toISOString(),
      "2026-12-10T12:15:00.000Z",
    ],
  );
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
  const again = await call("jonah", `/${id}/start`, start);
  expect([again.status, again.body.batch.id]).toEqual([
    200,
    started.body.batch.id,
  ]);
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
