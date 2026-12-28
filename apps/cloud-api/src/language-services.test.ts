import { randomUUID } from "node:crypto";
import {
  confirmRightsBasis,
  everyRow,
} from "../../../tests/fixtures/rights-basis.ts";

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
  const resolveMetadata = vi.fn(async (videoId: string) => ({
    videoId,
    title: "Provider policy fixture",
    channel: "Fixture channel",
    sourceLanguage: videoId === "French00001" ? "fr" : "en",
    ...(videoId === "M7lc1UVf-VE" ? { durationMs: 90_000 } : {}),
    ...(videoId === "French00001" ? { durationMs: 1_001 } : {}),
  }));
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
    videoMetadataProvider: { resolve: resolveMetadata },
  });
  resources.push({ app, db });
  return { app, db, catalog, controlPlane, admin, user, resolveMetadata };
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

  it("retires account authority commands without issuing a new request or grant", async () => {
    const { app, db } = await fixture();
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
    expect(requested.statusCode).toBe(410);
    expect(requested.json().error.code).toBe(
      "account_provider_authority_retired",
    );
    const historicalId = randomUUID();
    for (const [url, actor] of [
      [`/api/admin/cloud-provider-requests/${historicalId}/decision`, "admin"],
      [`/api/account/cloud-provider-access/${historicalId}/withdraw`, "user"],
      ["/api/account/cloud-provider-launch-grants", "user"],
    ]) {
      const result = await app.inject({
        method: "POST",
        url: url!,
        headers: { authorization: `Bearer ${actor}` },
        payload: {},
      });
      expect(result.statusCode).toBe(410);
      expect(result.json().error.code).toBe(
        "account_provider_authority_retired",
      );
    }
    expect(
      (await db.query("SELECT id FROM cloud_provider_access_requests")).rows,
    ).toEqual([]);
    expect(
      (await db.query("SELECT id FROM cloud_provider_launch_grants")).rows,
    ).toEqual([]);
  });

  it("refuses paid sends and exports over HTTP until the rights basis is confirmed", async () => {
    const outsider = {
      userId: randomUUID(),
      externalSubject: "fixture:rights-outsider",
    };
    const { app, db, catalog, controlPlane, admin, user, resolveMetadata } =
      await fixture(undefined, { "Bearer outsider": outsider });
    await catalog.registerUser(outsider, "Outsider", "rights_outsider");
    const project = await catalog.createProject(user, { name: "Rights" });
    const paid = [
      ["transcription", "third-transcribe"],
      ["translation", "third-translate"],
    ] as const;
    for (const [service, providerId] of paid) {
      await controlPlane.updateProviderState(admin, providerId, {
        state: "enabled",
        expectedVersion: 1,
        idempotencyKey: `enable-${service}`,
      });
      await catalog.updateProjectPaidService(user, project.id, service, {
        policy: "producers",
        expectedVersion: 0,
      });
    }
    const call = (
      method: "GET" | "PUT" | "POST",
      path: string,
      payload?: object,
      who = "user",
    ) =>
      app.inject({
        method,
        url: `/api/projects/${project.id}/${path}`,
        headers: { authorization: `Bearer ${who}` },
        ...(payload ? { payload } : {}),
      });
    const trackId = randomUUID();
    const evidence = {
      language: "en",
      text: "Rights fixture",
      trackId,
      trackVersion: 1,
      timingPrecision: "word",
    };
    const logClip = (idempotencyKey: string) =>
      call("POST", "clips", {
        idempotencyKey,
        video: {
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "Rights fixture",
        },
        selection: {
          trackId,
          transcriptVersion: 1,
          firstSegmentId: randomUUID(),
          lastSegmentId: randomUUID(),
          firstTokenId: randomUUID(),
          lastTokenId: randomUUID(),
          transcriptStartMs: 300,
          transcriptEndMs: 2_900,
          exportStartMs: 0,
          exportEndMs: 3_400,
          text: "Rights fixture",
          timingPrecision: "word",
        },
        languageEvidence: {
          schemaVersion: 2,
          native: { role: "native", ...evidence },
          english: { role: "english", ...evidence },
        },
        notes: "",
        tags: [],
      });
    const clip = await logClip("rights-clip");
    const sibling = await logClip("rights-sibling");
    expect(sibling.statusCode).toBe(201);
    expect(clip.statusCode).toBe(201);
    const exportCommand = {
      idempotencyKey: "rights-export",
      sourceLanguageClass: "confirmed_english",
      preset: {
        presetVersion: 1,
        name: "MP4",
        settings: {
          container: "mp4",
          videoCodec: "h264",
          videoRateControl: { mode: "crf", value: 20 },
          maxWidth: 1_920,
          frameRate: "source",
          audioCodec: "aac",
          audioKilobitsPerSecond: 192,
          omitSubtitleFilesForConfirmedEnglish: false,
          embedEnglishSubtitleTrack: false,
        },
      },
      sourceRights: {
        schemaVersion: 1,
        source: "youtube",
        youtubeVideoId: "M7lc1UVf-VE",
        confirmation: "authorized_to_process",
        disclosureVersion: 1,
      },
    };
    const exportPath = `clips/${clip.json().id}/exports`;
    const speech = {
      inputs: ["M7lc1UVf-VE"],
      transcriptionExecutionPolicy: {
        schemaVersion: 1,
        execution: "cloud",
        providerId: "third-transcribe",
        fallback: "local",
      },
      transcriptionConsent: {
        providerId: "third-transcribe",
        service: "transcription",
        disclosureVersion: 1,
        consentAccepted: true,
      },
    };
    const translation = {
      inputs: ["French00001"],
      translationConsent: {
        provider: "third-translate",
        disclosureVersion: 1,
        transcriptTextTransferAccepted: true,
      },
    };
    const options = { sourcePolicy: "force-generate" };
    const refused = [
      ["videos/preflight", { ...options, ...speech }],
      ["videos/preflight", { ...options, ...translation }],
      [
        "transcription-batches",
        // The 90 seconds of audio at the fixture price (#334).
        { ...options, ...speech, name: "Speech", acceptedEstimateMicros: 90 },
      ],
      [
        "transcription-batches",
        // The 1.001 seconds of audio round up to 26 estimated characters.
        {
          ...options,
          ...translation,
          name: "Text",
          acceptedEstimateMicros: 26,
        },
      ],
      [exportPath, exportCommand],
      [exportPath, { ...exportCommand, requestOrigin: "authoring_build" }],
      [
        "export-batches",
        {
          idempotencyKey: "rights-batch",
          items: [clip, sibling].map((logged) => ({
            clipId: logged.json().id,
            export: exportCommand,
          })),
        },
      ],
    ] as const;
    for (const [path, payload] of refused) {
      const before = await everyRow(db);
      const response = await call("POST", path, payload);
      expect(response.statusCode, path).toBe(409);
      expect(response.json(), path).toEqual({
        error: {
          code: "rights_basis_required",
          message:
            "A Producer must confirm this project's rights basis before paid online work or media export.",
          retryable: false,
        },
      });
      expect(await everyRow(db), path).toEqual(before);
    }
    // Refused before anything was looked up at YouTube.
    expect(resolveMetadata).not.toHaveBeenCalled();
    expect(
      (
        await call("POST", "transcription-batches", {
          name: "Free",
          inputs: ["Fixture0001"],
        })
      ).statusCode,
    ).toBe(201);

    expect((await call("GET", "rights-basis")).json()).toEqual({
      projectId: project.id,
      version: 0,
      state: "not_confirmed",
      exportsCovered: 0,
    });
    const confirm = {
      basis: "permission_on_file",
      expectedVersion: 0,
      idempotencyKey: "confirm-over-http",
    };
    for (const [method, payload] of [
      ["GET", undefined],
      ["PUT", confirm],
    ] as const)
      expect(
        (await call(method, "rights-basis", payload, "outsider")).statusCode,
      ).toBe(403);
    expect(
      (await call("PUT", "rights-basis", { ...confirm, note: "extra" }))
        .statusCode,
    ).toBe(400);
    const confirmed = await call("PUT", "rights-basis", confirm);
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toMatchObject({
      version: 1,
      state: "confirmed",
      basis: "permission_on_file",
      confirmedBy: { userId: user.userId, displayName: "Research User" },
    });
    expect(
      (
        await call("PUT", "rights-basis", {
          ...confirm,
          idempotencyKey: "stale-over-http",
        })
      ).json().error,
    ).toEqual({
      code: "conflict",
      message:
        "Another Producer changed the rights basis; reload before trying again.",
      retryable: false,
    });

    for (const [path, payload] of refused.slice(0, 4))
      expect((await call("POST", path, payload)).statusCode, path).toBe(
        path === "videos/preflight" ? 200 : 201,
      );
    const exported = await call("POST", exportPath, {
      ...exportCommand,
      requestOrigin: "authoring_build",
    });
    expect(exported.statusCode).toBe(201);
    expect(exported.json().rightsBasis).toEqual({
      version: 1,
      basis: "permission_on_file",
    });
    expect((await call("GET", "rights-basis")).json().exportsCovered).toBe(1);
  });

  it("saves a provider selection without creating account authority or consent", async () => {
    const { app, db } = await fixture();
    await app.inject({
      method: "POST",
      url: "/api/admin/language-service-providers/third-translate/state",
      headers: { authorization: "Bearer admin" },
      payload: {
        state: "enabled",
        expectedVersion: 1,
        idempotencyKey: "enable-for-selection",
      },
    });
    const url = "/api/account/cloud-provider-selection-preferences";
    const headers = { authorization: "Bearer user" };
    const payload = {
      providerId: "third-translate",
      expectedVersion: 0,
      idempotencyKey: "save-selection",
    };
    const saved = await app.inject({
      method: "PUT",
      url: url + "/translation",
      headers,
      payload,
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      service: "translation",
      providerId: "third-translate",
      version: 1,
    });
    expect(saved.json()).not.toHaveProperty("accessRequestId");
    expect((await app.inject({ method: "GET", url, headers })).json()).toEqual([
      saved.json(),
    ]);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: url + "/translation",
          headers,
          payload,
        })
      ).json(),
    ).toEqual(saved.json());
    expect(
      (
        await app.inject({
          method: "PUT",
          url: url + "/translation",
          headers,
          payload: { ...payload, idempotencyKey: "stale-selection" },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/account/cloud-provider-preferences",
          headers,
        })
      ).json(),
    ).toEqual([]);
    for (const table of [
      "cloud_provider_access_requests",
      "cloud_provider_launch_grants",
    ]) {
      expect((await db.query(`SELECT id FROM ${table}`)).rows).toEqual([]);
    }
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: url + "/translation",
          headers,
          payload: { expectedVersion: 1, idempotencyKey: "clear-selection" },
        })
      ).statusCode,
    ).toBe(204);
    expect((await app.inject({ method: "GET", url, headers })).json()).toEqual(
      [],
    );
  });

  it("persists the exact project-authorized transcription provider on a new batch", async () => {
    const { app, db, catalog, admin, user, resolveMetadata } = await fixture();
    const project = await catalog.createProject(user, {
      name: "Provider-specific batch",
    });
    await confirmRightsBasis(catalog, user, project.id);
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
    const payload = {
      inputs: ["M7lc1UVf-VE"],
      sourcePolicy: "force-generate",
      transcriptionExecutionPolicy: {
        schemaVersion: 1,
        execution: "cloud",
        providerId: "third-transcribe",
        fallback: "local",
      },
      transcriptionConsent: {
        providerId: "third-transcribe",
        service: "transcription",
        disclosureVersion: 1,
        consentAccepted: true,
      },
    };
    const preflight = (overrides: object = {}) =>
      app.inject({
        method: "POST",
        url: `/api/projects/${project.id}/videos/preflight`,
        headers: { authorization: "Bearer user" },
        payload: { ...payload, ...overrides },
      });
    const create = (overrides: object = {}) =>
      app.inject({
        method: "POST",
        url: `/api/projects/${project.id}/transcription-batches`,
        headers: { authorization: "Bearer user" },
        payload: { ...payload, ...overrides, name: "Cloud selected batch" },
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
    // The advertised/recommended provider is not the selected provider.
    await db.query(
      "INSERT INTO language_service_providers (id,service,display_name,adapter_contract_version,configuration_revision,capability_revision,disclosure,pricing,supported_languages,input_modes,state,recommended) SELECT 'other-transcribe',service,'Other fixture',adapter_contract_version,configuration_revision,capability_revision,disclosure,jsonb_set(pricing,'{amountMicros}','99'),supported_languages,input_modes,'enabled',true FROM language_service_providers WHERE id='third-transcribe'",
    );
    const setLimit = (limitMicros: number | null, expectedVersion: number) =>
      app.inject({
        method: "PUT",
        url: `/api/projects/${project.id}/paid-service-limit`,
        headers: { authorization: "Bearer user" },
        payload: { limitMicros, expectedVersion },
      });
    const counts = async () =>
      (
        await db.query<{
          batches: number;
          jobs: number;
          operations: number;
          attempts: number;
          usage: number;
          grants: number;
        }>(
          `SELECT (SELECT count(*) FROM transcription_batches) AS batches,
              (SELECT count(*) FROM jobs) AS jobs,
              (SELECT count(*) FROM cloud_provider_operations) AS operations,
              (SELECT count(*) FROM cloud_provider_operation_attempts) AS attempts,
              (SELECT count(*) FROM cloud_provider_usage) AS usage,
              (SELECT count(*) FROM cloud_provider_launch_grants) AS grants`,
        )
      ).rows;
    const completed = randomUUID();
    for (const [id, state, hold, terminal] of [
      [completed, "succeeded", null, "2026-08-26T14:00:00Z"],
      [randomUUID(), "running", 20, null],
    ] as const) {
      await db.query(
        `INSERT INTO cloud_provider_operations (id,provider_id,service,account_id,project_id,policy_snapshot,configuration_revision,capability_revision,input_mode,state,hold_micros,terminal_at,created_at)
         VALUES ($1,'third-transcribe','transcription',$2,$3,'{}','fixture-config-1','fixture-capability-1','object_uri',$4,$5,$6,'2026-07-31T23:59:00Z')`,
        [id, user.userId, project.id, state, hold, terminal],
      );
    }
    await db.query(
      `INSERT INTO cloud_provider_usage (id,provider_id,service,account_id,operation_id,pricing_snapshot,quantity,estimated_cost_micros,recorded_at)
       VALUES ($1,'third-transcribe','transcription',$2,$3,'{"currency":"USD"}',1,60,'2026-08-26T14:00:00Z')`,
      [randomUUID(), user.userId, completed],
    );
    const reusedVideo = await catalog.addVideo(user, project.id, {
      youtubeVideoId: "Reuse000001",
      canonicalUrl: "https://www.youtube.com/watch?v=Reuse000001",
      title: "Existing fixture",
      durationMs: 90_000,
    });
    const reusedVersion = randomUUID();
    await db.query(
      `INSERT INTO transcript_versions
         (id, project_id, video_id, lineage_id, version, schema_version,
          source_language, target_language, timing_precision,
          manifest_object_key, manifest_sha256, finalized_at)
       VALUES ($1, $2, $3, $4, 1, 1, 'en', 'en', 'cue', $5, $6, now())`,
      [
        reusedVersion,
        project.id,
        reusedVideo.id,
        randomUUID(),
        "fixture/reused.json",
        "a".repeat(64),
      ],
    );
    await db.query(
      "UPDATE project_videos SET active_transcript_version_id=$1 WHERE project_id=$2 AND video_id=$3",
      [reusedVersion, project.id, reusedVideo.id],
    );
    expect((await setLimit(169, 0)).statusCode).toBe(200);
    const before = await counts();
    const reused = await preflight({
      inputs: ["Reuse000001"],
      sourcePolicy: "prefer-existing",
    });
    expect(reused.statusCode).toBe(200);
    expect(reused.json()).toMatchObject({
      paidEstimate: null,
      items: [
        {
          status: "existing-transcript",
          processingNeed: "reuse-shared",
          activeTranscriptVersionId: reusedVersion,
        },
      ],
    });
    const preview = await preflight({ inputs: ["M7lc1UVf-VE", "M7lc1UVf-VE"] });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      limitMicros: 169,
      paidEstimate: {
        currency: "USD",
        estimateMicros: 90,
        fits: false,
        warning: false,
      },
      spending: { spentMicros: 60, heldMicros: 20, remainingMicros: 89 },
      summary: { ready: 1, duplicates: 1 },
    });
    expect(await counts()).toEqual(before);
    const rejected = await create();
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().error).toMatchObject({
      code: "monthly_limit_reached",
      retryable: false,
      details: {
        freeRoute: "local",
        estimateMicros: 90,
        fits: false,
        remainingMicros: 89,
      },
    });
    expect(await counts()).toEqual(before);
    // Same approved actor as a non-Producer must not see ledger details.
    await catalog.updateProjectPaidService(user, project.id, "transcription", {
      policy: "everyone_except_viewers",
      expectedVersion: 2,
    });
    await db.query(
      "UPDATE project_members SET role='researcher' WHERE project_id=$1 AND user_id=$2",
      [project.id, user.userId],
    );
    const memberPreview = await preflight();
    expect(memberPreview.statusCode).toBe(200);
    expect(memberPreview.json().paidEstimate).toEqual({
      currency: "USD",
      estimateMicros: 90,
      fits: false,
    });
    expect(memberPreview.json().reviewId).toEqual(expect.any(String));
    resolveMetadata.mockClear();
    const memberRejected = await create({
      reviewId: memberPreview.json().reviewId,
    });
    expect(resolveMetadata).not.toHaveBeenCalled();
    expect(memberRejected.statusCode).toBe(409);
    expect(memberRejected.json().error.details).toEqual({
      freeRoute: "local",
      estimateMicros: 90,
      fits: false,
    });
    for (const response of [memberPreview, memberRejected]) {
      expect(response.body).not.toMatch(
        /"(spentMicros|heldMicros|remainingMicros|spending|byService|warning|uncertainOutstanding)"/,
      );
    }
    expect(await counts()).toEqual(before);
    await db.query(
      "UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2",
      [project.id, user.userId],
    );

    expect((await setLimit(170, 1)).statusCode).toBe(200);
    const eligibleReview = await preflight();
    expect(eligibleReview.json().paidEstimate).toMatchObject({
      estimateMicros: 90,
      fits: true,
    });
    expect(eligibleReview.json().reviewId).toEqual(expect.any(String));
    const aggregate = await preflight({
      inputs: ["M7lc1UVf-VE", "French00001"],
    });
    expect(aggregate.json().paidEstimate).toMatchObject({
      estimateMicros: 92,
      fits: false,
    });
    const unknown = { inputs: ["Unknown0001"] };
    expect((await preflight(unknown)).json().paidEstimate).toMatchObject({
      estimateMicros: null,
      fits: false,
    });
    const unknownReview = await preflight(unknown);
    resolveMetadata.mockClear();
    const unknownDenied = await create({
      ...unknown,
      reviewId: unknownReview.json().reviewId,
    });
    expect(resolveMetadata).not.toHaveBeenCalled();
    expect(unknownDenied.statusCode).toBe(409);
    expect(unknownDenied.json().error.code).toBe("paid_estimate_unavailable");
    expect(await counts()).toEqual(before);
    const free = {
      transcriptionExecutionPolicy: { schemaVersion: 1, execution: "local" },
    };
    expect((await preflight(free)).json().paidEstimate).toBeNull();

    await catalog.updateProjectPaidService(user, project.id, "translation", {
      policy: "everyone_except_viewers",
      expectedVersion: 2,
    });
    const translationConsent = {
      provider: "third-translate",
      disclosureVersion: 1,
      transcriptTextTransferAccepted: true,
    };
    const mixed = await preflight({
      inputs: ["M7lc1UVf-VE", "French00001"],
      translationConsent,
    });
    expect(mixed.statusCode).toBe(200);
    // Either video can reach the translator. The transcription estimate is
    // 92 micros and translation adds 2,250 and 26 estimated characters.
    expect(mixed.json().paidEstimate).toMatchObject({
      estimateMicros: 2_368,
      fits: false,
    });
    const localTranslation = await preflight({
      ...free,
      inputs: ["French00001"],
      translationConsent,
    });
    expect(localTranslation.statusCode).toBe(200);
    expect(localTranslation.json().paidEstimate).toMatchObject({
      estimateMicros: 26,
      fits: true,
    });
    expect(await counts()).toEqual(before);

    expect((await setLimit(null, 2)).statusCode).toBe(200);
    expect((await preflight(unknown)).json().paidEstimate).toMatchObject({
      estimateMicros: null,
      fits: false,
    });
    expect((await setLimit(170, 3)).statusCode).toBe(200);
    const captionsOff = await app.inject({
      method: "PATCH",
      url: `/api/projects/${project.id}/settings/source-captions`,
      headers: { authorization: "Bearer user" },
      payload: {
        preferred: false,
        expectedVersion: 1,
        idempotencyKey: "disable-preferred-captions",
      },
    });
    expect(captionsOff.statusCode).toBe(200);
    const inherited = { sourcePolicy: undefined, executionLocation: "hosted" };
    const finalReview = await preflight(inherited);
    expect(finalReview.statusCode).toBe(200);
    expect(finalReview.json()).toMatchObject({
      options: { sourcePolicy: "force-generate" },
      paidEstimate: { estimateMicros: 90, fits: true },
    });
    const reviewed = {
      ...inherited,
      reviewId: finalReview.json().reviewId,
      reviewedSourcePolicy: finalReview.json().options.sourcePolicy,
    };
    const beforePaidCreation = await counts();
    resolveMetadata.mockClear();
    // Paid work needs the estimate the person saw, no lower than today's.
    for (const shown of [{}, { acceptedEstimateMicros: 89 }]) {
      const unseen = await create({
        ...reviewed,
        ...shown,
      });
      expect(unseen.statusCode).toBe(409);
      expect(unseen.json().error).toMatchObject({
        code: "paid_estimate_changed",
        details: { estimateMicros: 90 },
      });
    }
    expect(await counts()).toEqual(beforePaidCreation);
    const created = await create({
      ...reviewed,
      acceptedEstimateMicros: finalReview.json().paidEstimate.estimateMicros,
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().batch).toMatchObject({
      sourcePolicy: "force-generate",
      hostedApproval: { state: "pending", version: 1 },
    });
    const jobId = created.json().items[0].jobId;
    expect(jobId).toEqual(expect.any(String));
    const headers = { authorization: "Bearer user" };
    const claim = () =>
      app.inject({
        method: "POST",
        url: "/api/transcription-jobs/claim",
        headers,
        payload: { executionLocation: "hosted", leaseSeconds: 120 },
      });
    expect(
      await catalog.listUndispatchedTranscriptionJobs(),
    ).not.toContainEqual({
      jobId,
      executionLocation: "hosted",
    });
    await expect(catalog.markTranscriptionJobDispatched(jobId)).resolves.toBe(
      false,
    );
    await expect(
      catalog.markTranscriptionJobQueueDelivered(jobId, "hosted"),
    ).resolves.toBe(false);
    expect((await claim()).statusCode).toBe(204);
    const approved = await app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/transcription-batches/${created.json().batch.id}/hosted-approval`,
      headers,
      payload: {
        action: "approve",
        expectedVersion: 1,
        idempotencyKey: "approve-inherited-policy",
      },
    });
    expect(approved.statusCode).toBe(200);
    expect(await catalog.listUndispatchedTranscriptionJobs()).toContainEqual({
      jobId,
      executionLocation: "hosted",
    });
    const claimed = await claim();
    expect(claimed.statusCode).toBe(200);
    expect(claimed.json()).toMatchObject({ job: { id: jobId } });
    expect(resolveMetadata).not.toHaveBeenCalled();
    expect((await counts())[0]).toMatchObject({
      operations: before[0]!.operations,
      attempts: before[0]!.attempts,
      usage: before[0]!.usage,
    });
    expect(created.json().batch.transcriptionExecutionPolicy).toEqual({
      schemaVersion: 1,
      execution: "cloud",
      providerId: "third-transcribe",
      fallback: "local",
    });
    const stored = await db.query(
      `SELECT b.transcription_access_request_id, g.project_id, g.account_id,
              g.provider_id, g.service, g.project_disclosure_version, g.access_request_id
         FROM transcription_batches b
         JOIN cloud_provider_launch_grants g ON g.id = b.transcription_grant_id
         WHERE b.id = $1`,
      [created.json().batch.id],
    );
    expect(stored.rows).toEqual([
      {
        transcription_access_request_id: null,
        project_id: project.id,
        account_id: user.userId,
        provider_id: "third-transcribe",
        service: "transcription",
        project_disclosure_version: 1,
        access_request_id: null,
      },
    ]);
    expect(
      (await db.query("SELECT id FROM cloud_provider_access_requests")).rows,
    ).toEqual([]);
    expect((await setLimit(0, 4)).statusCode).toBe(200);
    const beforeRefusal = await counts();
    resolveMetadata.mockClear();
    const loweredLimit = await create({
      ...reviewed,
    });
    expect(loweredLimit.statusCode).toBe(409);
    expect(loweredLimit.json().error.code).toBe("monthly_limit_reached");
    expect(resolveMetadata).not.toHaveBeenCalled();
    expect(await counts()).toEqual(beforeRefusal);
    const freeUnderCap = await create({ ...free, inputs: ["Free0000001"] });
    expect(freeUnderCap.statusCode).toBe(201);
    expect((await setLimit(null, 5)).statusCode).toBe(200);
    // Even with No limit, nothing paid starts without an estimate.
    const noEstimate = await create({ ...unknown, acceptedEstimateMicros: 1 });
    expect(noEstimate.statusCode).toBe(409);
    expect(noEstimate.json().error.code).toBe("paid_estimate_unavailable");
    expect((await counts())[0]).toMatchObject({
      operations: before[0]!.operations,
      attempts: before[0]!.attempts,
      usage: before[0]!.usage,
    });
    const currentReview = await preflight();
    expect(currentReview.statusCode).toBe(200);
    const currentReviewId = currentReview.json().reviewId;
    expect(currentReviewId).toEqual(expect.any(String));
    const beforeRevocation = await counts();
    await db.query(
      "UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",
      [project.id, user.userId],
    );
    expect((await create({ reviewId: currentReviewId })).statusCode).toBe(403);
    expect(await counts()).toEqual(beforeRevocation);
    await db.query(
      "UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2",
      [project.id, user.userId],
    );
    // A different or stale disclosure must not use the previous review.
    for (const [transcriptionConsent, status] of [
      [undefined, 400],
      [{ ...payload.transcriptionConsent, disclosureVersion: 2 }, 409],
      [
        { ...payload.transcriptionConsent, providerId: "other-transcribe" },
        400,
      ],
    ] as const) {
      const refused = await create({
        transcriptionConsent,
        reviewId: currentReviewId,
        acceptedEstimateMicros: 90,
      });
      expect(refused.statusCode).toBe(status);
      expect(await counts()).toEqual(beforeRevocation);
    }
    // A translation-only Start needs no account access either.
    const translated = await create({
      ...free,
      inputs: ["French00001"],
      translationConsent,
      acceptedEstimateMicros: 26,
    });
    expect(translated.statusCode).toBe(201);
    expect(
      (
        await db.query(
          `SELECT g.project_id, g.account_id, g.service, g.provider_id, g.access_request_id, g.project_disclosure_version
         FROM transcription_batches b JOIN cloud_provider_launch_grants g ON g.id = b.translation_grant_id
         WHERE b.id = $1`,
          [translated.json().batch.id],
        )
      ).rows,
    ).toEqual([
      {
        project_id: project.id,
        account_id: user.userId,
        service: "translation",
        provider_id: "third-translate",
        access_request_id: null,
        project_disclosure_version: 1,
      },
    ]);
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
      ["researcher", "viewer", "outsider"].map((role) => [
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
      pendingRequestCount: 0,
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
    for (const actor of ["researcher", "viewer", "outsider"]) {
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
    for (const actor of ["researcher", "viewer"]) {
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
