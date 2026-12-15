import { randomUUID } from "node:crypto";

import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AuthenticationError } from "@research-video/auth";
import { SharedProjectCatalog } from "@research-video/catalog";
import { LanguageServiceControlPlane } from "@research-video/catalog/language-services";
import type {
  AuthenticatedActor,
  CloudProviderDescriptor,
} from "@research-video/contracts";
import { runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";

import { createCloudApi, type CloudApiDependencies } from "./app.ts";

const resources: Array<{ app: ReturnType<typeof createCloudApi>; db: PGlite }> =
  [];

afterEach(async () => {
  await Promise.all(
    resources.splice(0).map(async ({ app, db }) => {
      await app.close();
      await db.close();
    }),
  );
});

function descriptor(id: string, service: "translation" | "transcription") {
  return {
    id,
    service,
    displayName: `${id} fixture`,
    adapterContractVersion: 1,
    configurationRevision: "fixture-config-1",
    capabilityRevision: "fixture-capability-1",
    supportedLanguages: [
      {
        language: "en",
        roles: ["source", "target"],
        supportsAutoDetection: false,
      },
    ],
    inputModes: service === "translation" ? ["text_segments"] : ["object_uri"],
    disclosure: {
      version: 1,
      title: `${id} disclosure`,
      summary: "Data leaves the workstation only after explicit approval.",
      dataCategories:
        service === "translation" ? ["transcript_text"] : ["audio_media"],
      publishedAt: "2026-08-26T12:00:00.000Z",
    },
    pricing: {
      currency: "USD",
      unit: service === "translation" ? "characters" : "audio_seconds",
      amountMicros: 1,
      quantity: 1,
      effectiveAt: "2026-08-26T12:00:00.000Z",
    },
    state: "enabled",
  } satisfies CloudProviderDescriptor;
}

async function fixture(
  localModelArtifactDownloads?: CloudApiDependencies["localModelArtifactDownloads"],
  extraActors: Record<string, AuthenticatedActor> = {},
  includeControlPlane = true,
) {
  const db = new PGlite();
  await runCloudMigrations(db);
  const catalog = new SharedProjectCatalog(
    db,
    new MemoryTranscriptObjectStore(),
    () => new Date("2026-08-26T15:00:00.000Z"),
  );
  const admin: AuthenticatedActor = {
    userId: randomUUID(),
    externalSubject: "fixture:platform-admin",
    platformCapabilities: ["manage_language_services"],
  };
  const user: AuthenticatedActor = {
    userId: randomUUID(),
    externalSubject: "fixture:user",
  };
  await catalog.registerUser(admin, "Platform Admin", "platform_admin");
  await catalog.registerUser(user, "Research User", "research_user");
  const controlPlane = new LanguageServiceControlPlane(
    db,
    () => new Date("2026-08-26T15:00:00.000Z"),
  );
  await controlPlane.synchronizeDeployedProviders([
    descriptor("third-translate", "translation"),
    descriptor("third-transcribe", "transcription"),
  ]);
  const app = createCloudApi({
    catalog,
    ...(includeControlPlane ? { languageServices: controlPlane } : {}),
    ...(localModelArtifactDownloads ? { localModelArtifactDownloads } : {}),
    authenticate: async (request) => {
      const token = request.headers.authorization;
      if (token === "Bearer admin") return admin;
      if (token === "Bearer user") return user;
      const extra = token && extraActors[token];
      if (extra) return extra;
      throw new AuthenticationError("fixture authentication failed");
    },
    videoMetadataProvider: {
      resolve: async (videoId) => ({
        videoId,
        title: "Provider policy fixture",
        channel: "Fixture channel",
        sourceLanguage: "en",
      }),
    },
  });
  resources.push({ app, db });
  return { app, db, catalog, controlPlane, admin, user };
}

describe("provider-neutral language-service API", () => {
  it("requires platform authority and renders arbitrary deployed providers", async () => {
    const { app } = await fixture();
    const denied = await app.inject({
      method: "GET",
      url: "/api/admin/language-service-providers",
      headers: { authorization: "Bearer user" },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe("platform_access_denied");

    const adminList = await app.inject({
      method: "GET",
      url: "/api/admin/language-service-providers",
      headers: { authorization: "Bearer admin" },
    });
    expect(adminList.statusCode).toBe(200);
    expect(adminList.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          descriptor: expect.objectContaining({
            id: "third-translate",
            state: "draft",
          }),
        }),
        expect.objectContaining({
          descriptor: expect.objectContaining({ id: "third-transcribe" }),
        }),
      ]),
    );
  });

  it("supports provider-specific request, approval, and one-time launch grant", async () => {
    const { app } = await fixture();
    const enable = await app.inject({
      method: "POST",
      url: "/api/admin/language-service-providers/third-transcribe/state",
      headers: { authorization: "Bearer admin" },
      payload: {
        state: "enabled",
        expectedVersion: 1,
        idempotencyKey: "enable-third-transcribe",
      },
    });
    expect(enable.statusCode).toBe(200);

    const providers = await app.inject({
      method: "GET",
      url: "/api/language-service-providers",
      headers: { authorization: "Bearer user" },
    });
    expect(providers.json()).toEqual([
      expect.objectContaining({
        id: "third-transcribe",
        service: "transcription",
      }),
    ]);

    const requested = await app.inject({
      method: "POST",
      url: "/api/account/cloud-provider-requests",
      headers: { authorization: "Bearer user" },
      payload: {
        providerId: "third-transcribe",
        service: "transcription",
        disclosureVersion: 1,
        consentAccepted: true,
        idempotencyKey: "request-third-transcribe",
      },
    });
    expect(requested.statusCode).toBe(201);
    const request = requested.json();

    const decided = await app.inject({
      method: "POST",
      url: `/api/admin/cloud-provider-requests/${request.id}/decision`,
      headers: { authorization: "Bearer admin" },
      payload: {
        action: "approve",
        expectedVersion: 1,
        idempotencyKey: "approve-third-transcribe",
      },
    });
    expect(decided.statusCode).toBe(200);
    expect(decided.json().state).toBe("approved");

    const granted = await app.inject({
      method: "POST",
      url: "/api/account/cloud-provider-launch-grants",
      headers: { authorization: "Bearer user" },
      payload: {
        providerId: "third-transcribe",
        service: "transcription",
        accessRequestId: request.id,
        expectedAccessVersion: 2,
        idempotencyKey: "grant-third-transcribe",
      },
    });
    expect(granted.statusCode).toBe(201);
    expect(granted.json()).toMatchObject({
      providerId: "third-transcribe",
      service: "transcription",
      version: 1,
    });
    expect(granted.json().grantReference).toMatch(/^lsg_/u);
  });

  it("persists the exact approved transcription provider on a new batch", async () => {
    const { app, db, catalog, admin, user } = await fixture();
    const project = await catalog.createProject(user, {
      name: "Provider-specific batch",
    });
    await app.inject({
      method: "POST",
      url: "/api/admin/language-service-providers/third-transcribe/state",
      headers: { authorization: "Bearer admin" },
      payload: {
        state: "enabled",
        expectedVersion: 1,
        idempotencyKey: "enable-batch-provider",
      },
    });
    const requested = await app.inject({
      method: "POST",
      url: "/api/account/cloud-provider-requests",
      headers: { authorization: "Bearer user" },
      payload: {
        providerId: "third-transcribe",
        service: "transcription",
        disclosureVersion: 1,
        consentAccepted: true,
        idempotencyKey: "request-batch-provider",
      },
    });
    const access = requested.json();
    await app.inject({
      method: "POST",
      url: `/api/admin/cloud-provider-requests/${access.id}/decision`,
      headers: { authorization: "Bearer admin" },
      payload: {
        action: "approve",
        expectedVersion: 1,
        idempotencyKey: "approve-batch-provider",
      },
    });
    await app.inject({
      method: "POST",
      url: "/api/account/cloud-provider-launch-grants",
      headers: { authorization: "Bearer user" },
      payload: {
        providerId: "third-transcribe",
        service: "transcription",
        accessRequestId: access.id,
        expectedAccessVersion: 2,
        idempotencyKey: "launch-batch-provider",
      },
    });

    const payload = {
      inputs: ["M7lc1UVf-VE"],
      sourcePolicy: "force-generate",
      transcriptionExecutionPolicy: {
        schemaVersion: 1,
        execution: "cloud",
        providerId: "third-transcribe",
        fallback: "local",
      },
    };
    const preflight = () =>
      app.inject({
        method: "POST",
        url: `/api/projects/${project.id}/videos/preflight`,
        headers: { authorization: "Bearer user" },
        payload,
      });
    const create = () =>
      app.inject({
        method: "POST",
        url: `/api/projects/${project.id}/transcription-batches`,
        headers: { authorization: "Bearer user" },
        payload: { ...payload, name: "Cloud selected batch" },
      });
    for (const response of [await preflight(), await create()]) {
      expect(response.statusCode).toBe(403);
      expect(response.json().error).toMatchObject({
        code: "paid_service_not_allowed",
        decision: "approval_required",
      });
    }
    await catalog.updateProjectPaidService(user, project.id, "translation", {
      policy: "everyone_except_viewers",
      expectedVersion: 0,
    });
    await catalog.updateProjectPaidService(user, project.id, "transcription", {
      policy: "off",
      expectedVersion: 0,
    });
    for (const response of [await preflight(), await create()]) {
      expect(response.statusCode).toBe(403);
      expect(response.json().error).toMatchObject({
        code: "paid_service_not_allowed",
        decision: "off",
      });
    }
    // Translation and transcription have independent switches, and all-Off
    // does not affect a local-only request.
    await app.inject({
      method: "POST",
      url: "/api/admin/language-service-providers/third-translate/state",
      headers: { authorization: "Bearer admin" },
      payload: {
        state: "enabled",
        expectedVersion: 1,
        idempotencyKey: "enable-batch-translation",
      },
    });
    await catalog.updateProjectPaidService(user, project.id, "translation", {
      policy: "off",
      expectedVersion: 1,
    });
    await catalog.updateProjectPaidService(user, project.id, "narration", {
      policy: "off",
      expectedVersion: 0,
    });
    const local = await app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/videos/preflight`,
      headers: { authorization: "Bearer user" },
      payload: { inputs: ["Fixture0001"] },
    });
    expect(local.statusCode).toBe(200);
    const localCreated = await app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/transcription-batches`,
      headers: { authorization: "Bearer user" },
      payload: { name: "Free fixture", inputs: ["Fixture0001"] },
    });
    expect(localCreated.statusCode).toBe(201);
    await catalog.updateProjectPaidService(user, project.id, "transcription", {
      policy: "producers",
      expectedVersion: 1,
    });
    for (const endpoint of ["videos/preflight", "transcription-batches"]) {
      const denied = await app.inject({
        method: "POST",
        url: `/api/projects/${project.id}/${endpoint}`,
        headers: { authorization: "Bearer user" },
        payload: {
          ...payload,
          ...(endpoint === "transcription-batches"
            ? { name: "Denied translation fixture" }
            : {}),
          translationConsent: {
            provider: "third-translate",
            disclosureVersion: 1,
            transcriptTextTransferAccepted: true,
          },
        },
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toMatchObject({
        code: "paid_service_not_allowed",
        decision: "off",
      });
    }
    const created = await create();
    expect(created.statusCode).toBe(201);
    expect(created.json().batch.transcriptionExecutionPolicy).toEqual({
      schemaVersion: 1,
      execution: "cloud",
      providerId: "third-transcribe",
      fallback: "local",
    });
    const stored = await db.query<{
      transcription_access_request_id: string;
    }>(
      "SELECT transcription_access_request_id FROM transcription_batches WHERE id = $1",
      [created.json().batch.id],
    );
    expect(stored.rows[0]?.transcription_access_request_id).toBe(access.id);
    expect(admin.userId).not.toBe(user.userId);
  });

  it("serves a bounded authenticated in-memory model target only before its expiry", async () => {
    const bytes = new TextEncoder().encode("fixture-argos-pack");
    const read = vi.fn(async () => ({
      bytes,
      contentType: "application/octet-stream",
    }));
    const releaseId = randomUUID();
    const versionId = randomUUID();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const { app, controlPlane } = await fixture({
      issue: async () => ({
        downloadUrl: `https://api.example.test/api/local-model-catalog/${releaseId}/versions/${versionId}/artifact?expiresAt=${encodeURIComponent(expiresAt)}`,
        expiresAt,
      }),
      read,
    });
    vi.spyOn(controlPlane, "getLocalModelArtifactSource").mockResolvedValue({
      catalogReleaseId: releaseId,
      versionId,
      mirroredArtifactId: "models/fixture.argosmodel",
      artifactSha256: "a".repeat(64),
      artifactByteSize: bytes.byteLength,
    });

    const descriptor = await app.inject({
      method: "GET",
      url: `/api/local-model-catalog/${releaseId}/versions/${versionId}/download`,
      headers: { authorization: "Bearer user" },
    });
    expect(descriptor.statusCode).toBe(200);
    expect(descriptor.json()).toMatchObject({
      catalogReleaseId: releaseId,
      versionId,
      expiresAt,
    });

    const artifact = await app.inject({
      method: "GET",
      url: `/api/local-model-catalog/${releaseId}/versions/${versionId}/artifact?expiresAt=${encodeURIComponent(expiresAt)}`,
      headers: { authorization: "Bearer user" },
    });
    expect(artifact.statusCode).toBe(200);
    expect(artifact.rawPayload).toEqual(Buffer.from(bytes));
    expect(read).toHaveBeenCalledOnce();

    const expired = await app.inject({
      method: "GET",
      url: `/api/local-model-catalog/${releaseId}/versions/${versionId}/artifact?expiresAt=${encodeURIComponent(new Date(Date.now() - 1_000).toISOString())}`,
      headers: { authorization: "Bearer user" },
    });
    expect(expired.statusCode).toBe(410);
    expect(read).toHaveBeenCalledOnce();
  });
});

describe("project paid-service policy API", () => {
  it("serves project policy even without the optional language-service dependency", async () => {
    const { app, catalog, user } = await fixture(undefined, {}, false);
    const project = await catalog.createProject(user, {
      name: "No control plane",
    });
    const url = `/api/projects/${project.id}/paid-services`;
    const headers = { authorization: "Bearer user" };
    const read = await app.inject({ method: "GET", url, headers });
    expect(read.statusCode).toBe(200);
    expect(read.json().services[0].forYou).toBe("not_set_up");
    expect(read.json().monthlyLimit).toEqual({
      limitMicros: null,
      currency: "USD",
      version: 0,
      canEdit: true,
    });
    const limit = await app.inject({
      method: "PUT",
      url: `/api/projects/${project.id}/paid-service-limit`,
      headers,
      payload: { limitMicros: 0, expectedVersion: 0 },
    });
    expect(limit.statusCode).toBe(200);
    expect(limit.json()).toEqual({
      limitMicros: 0,
      currency: "USD",
      version: 1,
      canEdit: true,
    });
    const saved = await app.inject({
      method: "PUT",
      url: `${url}/narration`,
      headers,
      payload: { policy: "off", expectedVersion: 0 },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      version: 1,
      forYou: "off",
      provider: null,
    });
  });

  it("reads defaults and independent policies, restricts edits, and refuses stale saves", async () => {
    const extraActors = Object.fromEntries(
      ["editor", "researcher", "viewer", "outsider"].map((role) => [
        `Bearer ${role}`,
        { userId: randomUUID(), externalSubject: `fixture:${role}` },
      ]),
    );
    const { app, db, catalog, user, admin, controlPlane } = await fixture(
      undefined,
      extraActors,
    );
    for (const [label, actor] of Object.entries(extraActors))
      await catalog.registerUser(actor, label);
    const project = await catalog.createProject(user, {
      name: "Policy fixture",
    });
    const hidden = await catalog.createProject(
      extraActors["Bearer outsider"]!,
      { name: "Other project" },
    );
    const second = await catalog.createProject(user, {
      name: "Second project",
    });
    const owned = await catalog.createProject(
      extraActors["Bearer researcher"]!,
      {
        name: "Owned project",
      },
    );
    for (const [actor, role, projectId] of [
      [admin, "administrator", project.id],
      [admin, "viewer", second.id],
      [extraActors["Bearer editor"]!, "editor", project.id],
      [extraActors["Bearer researcher"]!, "researcher", project.id],
      [extraActors["Bearer viewer"]!, "viewer", project.id],
      [extraActors["Bearer researcher"]!, "viewer", second.id],
    ] as const) {
      await db.query(
        "INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,$3)",
        [projectId, actor.userId, role],
      );
    }
    const root = `/api/projects/${project.id}/paid-services`;
    const get = (actor: string, url = root) =>
      app.inject({
        method: "GET",
        url,
        headers: { authorization: `Bearer ${actor}` },
      });
    const put = (
      actor: string,
      service: string,
      payload: Record<string, unknown>,
    ) =>
      app.inject({
        method: "PUT",
        url: `${root}/${service}`,
        headers: { authorization: `Bearer ${actor}` },
        payload,
      });
    const entry = (
      response: Awaited<ReturnType<typeof get>>,
      service: string,
    ) =>
      response
        .json()
        .services.find((item: { service: string }) => item.service === service);
    const defaults = await get("user");
    expect(defaults.statusCode).toBe(200);
    expect(defaults.json()).toEqual({
      canEdit: true,
      monthlyLimit: {
        limitMicros: null,
        currency: "USD",
        version: 0,
        canEdit: true,
      },
      spending: {
        limitMicros: null,
        spentMicros: 0,
        heldMicros: 0,
        remainingMicros: null,
        warning: false,
        byService: {
          transcription: { spentMicros: 0, heldMicros: 0 },
          translation: { spentMicros: 0, heldMicros: 0 },
          narration: { spentMicros: 0, heldMicros: 0 },
        },
      },
      services: [
        {
          service: "transcription",
          policy: "approval_required",
          version: 0,
          provider: null,
          forYou: "not_set_up",
        },
        {
          service: "translation",
          policy: "approval_required",
          version: 0,
          provider: null,
          forYou: "not_set_up",
        },
        {
          service: "narration",
          policy: "producers_and_editors",
          version: 0,
          provider: null,
          forYou: "allowed",
        },
      ],
    });
    expect((await get("admin")).json().canEdit).toBe(true);
    for (const actor of ["researcher", "viewer"]) {
      expect((await get(actor)).json().canEdit).toBe(false);
      expect(
        (
          await put(actor, "transcription", {
            policy: "off",
            expectedVersion: 0,
          })
        ).statusCode,
      ).toBe(403);
    }
    expect((await get("outsider")).statusCode).toBe(403);
    expect(
      (await get("admin", `/api/projects/${hidden.id}/paid-services`))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await put("outsider", "transcription", {
          policy: "off",
          expectedVersion: 0,
        })
      ).statusCode,
    ).toBe(403);

    const limitUrl = `/api/projects/${project.id}/paid-service-limit`;
    const limitPut = (
      actor: string,
      payload: Record<string, unknown>,
      url = limitUrl,
    ) =>
      app.inject({
        method: "PUT",
        url,
        headers: { authorization: `Bearer ${actor}` },
        payload,
      });
    const amount = (limitMicros: number | null, expectedVersion: number) => ({
      limitMicros,
      expectedVersion,
    });
    expect((await app.inject({ method: "GET", url: root })).statusCode).toBe(
      401,
    );
    expect(
      (
        await app.inject({
          method: "PUT",
          url: limitUrl,
          payload: amount(0, 0),
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await limitPut(
          "user",
          amount(0, 0),
          "/api/projects/not-a-uuid/paid-service-limit",
        )
      ).statusCode,
    ).toBe(400);
    for (const actor of ["editor", "researcher", "viewer", "outsider"]) {
      expect((await limitPut(actor, amount(0, 0))).statusCode).toBe(403);
    }
    expect(
      (
        await limitPut(
          "admin",
          amount(0, 0),
          `/api/projects/${hidden.id}/paid-service-limit`,
        )
      ).statusCode,
    ).toBe(403);
    for (const payload of [
      {},
      { limitMicros: null },
      { expectedVersion: 0 },
      { limitMicros: -1, expectedVersion: 0 },
      { limitMicros: 1.5, expectedVersion: 0 },
      { limitMicros: Number.MAX_SAFE_INTEGER + 1, expectedVersion: 0 },
      { limitMicros: "0", expectedVersion: 0 },
      { limitMicros: 0, expectedVersion: -1 },
      { limitMicros: 0, expectedVersion: "0" },
      { ...amount(0, 0), currency: "USD" },
    ]) {
      expect((await limitPut("user", payload)).statusCode).toBe(400);
    }
    const platformViewer = await get(
      "admin",
      `/api/projects/${second.id}/paid-services`,
    );
    expect(platformViewer.statusCode).toBe(200);
    expect(platformViewer.json().monthlyLimit).toEqual({
      ...defaults.json().monthlyLimit,
      canEdit: false,
    });
    expect(platformViewer.body).not.toMatch(
      /"(spentMicros|heldMicros|remainingMicros|spending|byService|warning|uncertainOutstanding)"/,
    );
    expect(
      (
        await limitPut(
          "admin",
          amount(0, 0),
          `/api/projects/${second.id}/paid-service-limit`,
        )
      ).statusCode,
    ).toBe(403);
    const staleFirst = await limitPut("admin", amount(100, 1));
    expect(staleFirst.statusCode).toBe(409);
    expect(staleFirst.json().error.code).toBe("version_conflict");
    expect((await get("user")).json()).toEqual(defaults.json());
    const limitRace = await Promise.all([
      limitPut("admin", amount(100, 0)),
      limitPut("user", amount(0, 0)),
    ]);
    expect(limitRace.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(limitRace.find((r) => r.statusCode === 409)!.json().error.code).toBe(
      "version_conflict",
    );
    const limitWinner = limitRace.find((r) => r.statusCode === 200)!.json();
    expect(limitWinner).toEqual({
      limitMicros: expect.any(Number),
      currency: "USD",
      version: 1,
      canEdit: true,
    });
    expect((await get("admin")).json().monthlyLimit).toEqual(limitWinner);
    expect((await limitPut("user", amount(null, 0))).statusCode).toBe(409);
    expect((await get("user")).json().monthlyLimit).toEqual(limitWinner);

    // Ledger fixtures use the injected August clock, not the machine's month.
    const completed = randomUUID();
    const running = randomUUID();
    for (const [id, state, hold, terminal] of [
      [completed, "succeeded", null, "2026-08-26T14:00:00.000Z"],
      [running, "running", 20, null],
    ] as const) {
      await db.query(
        `INSERT INTO cloud_provider_operations (id,provider_id,service,account_id,project_id,policy_snapshot,configuration_revision,capability_revision,input_mode,state,hold_micros,terminal_at,created_at)
         VALUES ($1,'third-transcribe','transcription',$2,$3,'{}','fixture-config-1','fixture-capability-1','object_uri',$4,$5,$6,'2026-07-31T23:59:00Z')`,
        [id, user.userId, project.id, state, hold, terminal],
      );
    }
    for (const [cost, recorded] of [
      [60, "2026-08-26T14:00:00Z"],
      [999, "2026-07-31T23:59:00Z"],
    ] as const) {
      await db.query(
        `INSERT INTO cloud_provider_usage (id,provider_id,service,account_id,operation_id,pricing_snapshot,quantity,estimated_cost_micros,recorded_at)
         VALUES ($1,'third-transcribe','transcription',$2,$3,'{"currency":"USD"}',1,$4,$5)`,
        [randomUUID(), user.userId, completed, cost, recorded],
      );
    }
    const zero = await limitPut("admin", amount(0, 1));
    expect(zero.statusCode).toBe(200);
    expect(zero.json()).toEqual({
      limitMicros: 0,
      currency: "USD",
      version: 2,
      canEdit: true,
    });
    for (const actor of ["user", "admin"]) {
      const response = (await get(actor)).json();
      expect(response.monthlyLimit).toEqual(zero.json());
      expect(response.spending).toEqual({
        limitMicros: 0,
        spentMicros: 60,
        heldMicros: 20,
        remainingMicros: -80,
        warning: true,
        byService: {
          transcription: { spentMicros: 60, heldMicros: 20 },
          translation: { spentMicros: 0, heldMicros: 0 },
          narration: { spentMicros: 0, heldMicros: 0 },
        },
      });
      expect(response).not.toHaveProperty("uncertainOutstanding");
    }
    for (const actor of ["editor", "researcher", "viewer"]) {
      const response = await get(actor);
      expect(response.statusCode).toBe(200);
      expect(response.json().monthlyLimit).toEqual({
        ...zero.json(),
        canEdit: false,
      });
      expect(response.body).not.toMatch(
        /"(spentMicros|heldMicros|remainingMicros|spending|byService|warning|uncertainOutstanding)"/,
      );
    }
    expect((await limitPut("admin", amount(100, 1))).statusCode).toBe(409);
    expect((await get("user")).json().monthlyLimit).toEqual(zero.json());
    const unlimited = await limitPut("user", amount(null, 2));
    expect(unlimited.statusCode).toBe(200);
    expect(unlimited.json()).toEqual({
      limitMicros: null,
      currency: "USD",
      version: 3,
      canEdit: true,
    });
    expect((await get("user")).json().spending).toMatchObject({
      limitMicros: null,
      spentMicros: 60,
      heldMicros: 20,
      remainingMicros: null,
      warning: false,
    });
    expect(
      (await get("user", `/api/projects/${second.id}/paid-services`)).json()
        .monthlyLimit,
    ).toEqual(defaults.json().monthlyLimit);

    // First-save CAS must not insert if a caller expects an existing row.
    expect(
      (
        await put("admin", "transcription", {
          policy: "off",
          expectedVersion: 1,
        })
      ).statusCode,
    ).toBe(409);
    expect(entry(await get("user"), "transcription").version).toBe(0);
    const first = await put("admin", "transcription", {
      policy: "off",
      expectedVersion: 0,
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({
      service: "transcription",
      policy: "off",
      version: 1,
      provider: null,
      forYou: "not_set_up",
    });
    expect(
      (
        await put("user", "transcription", {
          policy: "producers",
          expectedVersion: 0,
        })
      ).statusCode,
    ).toBe(409);
    expect(entry(await get("user"), "translation").version).toBe(0);

    await controlPlane.updateProviderState(admin, "third-transcribe", {
      state: "enabled",
      expectedVersion: 1,
      idempotencyKey: "policy-enable-transcription",
    });
    expect(entry(await get("user"), "transcription").forYou).toBe("off");
    expect(entry(await get("viewer"), "transcription").forYou).toBe(
      "not_for_viewers",
    );
    const races = await Promise.all([
      put("admin", "transcription", {
        policy: "producers",
        expectedVersion: 1,
      }),
      put("user", "transcription", {
        policy: "everyone_except_viewers",
        expectedVersion: 1,
      }),
    ]);
    expect(races.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const winner = races.find((r) => r.statusCode === 200)!;
    expect(entry(await get("user"), "transcription")).toEqual(winner.json());
    expect(winner.json().version).toBe(2);
    expect(winner.json().provider).toMatchObject({
      id: "third-transcribe",
      state: "enabled",
    });
    expect(winner.json().provider).not.toHaveProperty(
      "protectedCredentialReference",
    );
    const independent = await Promise.all([
      put("admin", "translation", { policy: "producers", expectedVersion: 0 }),
      put("user", "narration", {
        policy: "everyone_except_viewers",
        expectedVersion: 0,
      }),
    ]);
    expect(independent.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(entry(await get("user"), "transcription")).toEqual(winner.json());
    expect(entry(await get("researcher"), "narration").forYou).toBe("allowed");
    expect(entry(await get("viewer"), "narration").forYou).toBe(
      "not_for_viewers",
    );
    expect(entry(await get("researcher"), "translation").forYou).toBe(
      "not_set_up",
    );

    const account = await get("researcher", "/api/account/paid-services");
    expect(account.statusCode).toBe(200);
    expect(account.json()).toEqual(
      expect.arrayContaining([
        {
          projectId: project.id,
          name: project.name,
          role: "researcher",
          services: [
            {
              service: "transcription",
              forYou:
                winner.json().policy === "producers"
                  ? "approval_required"
                  : "allowed",
            },
            { service: "translation", forYou: "not_set_up" },
            { service: "narration", forYou: "allowed" },
          ],
        },
        {
          projectId: second.id,
          name: second.name,
          role: "viewer",
          services: ["transcription", "translation", "narration"].map(
            (service) => ({ service, forYou: "not_for_viewers" }),
          ),
        },
        {
          projectId: owned.id,
          name: owned.name,
          role: "owner",
          services: [
            { service: "transcription", forYou: "approval_required" },
            { service: "translation", forYou: "not_set_up" },
            { service: "narration", forYou: "allowed" },
          ],
        },
      ]),
    );
    expect(account.json()).toHaveLength(3);
    for (const [service, payload] of [
      ["unknown", { policy: "off", expectedVersion: 0 }],
      ["translation", { policy: "unknown", expectedVersion: 1 }],
      ["translation", { policy: "off", expectedVersion: -1 }],
      ["translation", { policy: "off", expectedVersion: "1" }],
      [
        "translation",
        { policy: "off", expectedVersion: 1, service: "narration" },
      ],
    ] as const) {
      expect((await put("user", service, payload)).statusCode).toBe(400);
    }
    expect(entry(await get("user"), "translation").version).toBe(1);
  });
});
