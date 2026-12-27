import { randomUUID } from "node:crypto";

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AuthenticationError } from "@research-video/auth";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  deterministicProviderOperationId,
  LanguageServiceControlPlane,
} from "@research-video/catalog/language-services";
import type {
  AuthenticatedActor,
  BatchOptions,
  BatchPreflightItem,
  PaidServicePolicy,
} from "@research-video/contracts";
import { runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";

import { confirmRightsBasis } from "../../../tests/fixtures/rights-basis.ts";
import { createCloudApi } from "./app.ts";

// Project settings, not an account approval, decide who may start paid work.
// Every provider here is a database row; nothing can be called or billed.
const db = new PGlite();
let clock = new Date("2026-12-10T12:00:00.000Z");
const now = () => clock;
const catalog = new SharedProjectCatalog(
  db,
  new MemoryTranscriptObjectStore(),
  now,
);
const control = new LanguageServiceControlPlane(db, now);
const people = [
  "owner",
  "administrator",
  "editor",
  "researcher",
  "viewer",
  "outsider",
] as const;
type Person = (typeof people)[number];
const actors = Object.fromEntries(
  people.map((name) => [
    name,
    { userId: randomUUID(), externalSubject: `fixture:${name}` },
  ]),
) as Record<Person, AuthenticatedActor>;
const app = createCloudApi({
  catalog,
  languageServices: control,
  authenticate: async (request) => {
    const actor = actors[request.headers.authorization as Person];
    if (!actor) throw new AuthenticationError("fixture");
    return actor;
  },
  videoMetadataProvider: {
    resolve: async (videoId) => ({
      videoId,
      title: "Authority fixture",
      channel: "Fixture channel",
      sourceLanguage: videoId === "English0001" ? "en" : "fr",
      durationMs: 60_000,
    }),
  },
});
const services = ["transcription", "translation"] as const;
type Service = (typeof services)[number];
const providerFor = (service: Service) => `fixture-${service}`;
let projectId = "";
let source = 0;
const newSource = () => `Fixture${String(++source).padStart(4, "0")}`;

function paidOptions(service: Service, disclosureVersion = 1) {
  return service === "transcription"
    ? {
        sourcePolicy: "force-generate" as const,
        transcriptionExecutionPolicy: {
          schemaVersion: 1 as const,
          execution: "cloud" as const,
          providerId: providerFor(service),
          fallback: "none" as const,
        },
        transcriptionConsent: {
          providerId: providerFor(service),
          service,
          disclosureVersion,
          consentAccepted: true as const,
        },
      }
    : {
        sourcePolicy: "force-generate" as const,
        translationConsent: {
          provider: providerFor(service),
          disclosureVersion,
          transcriptTextTransferAccepted: true as const,
        },
      };
}
async function setPolicy(service: Service, policy: PaidServicePolicy) {
  await db.query(
    `INSERT INTO project_paid_service_policies(project_id,service,policy,version)
     VALUES ($1,$2,$3,1)
     ON CONFLICT (project_id,service) DO UPDATE SET policy=excluded.policy`,
    [projectId, service, policy],
  );
}
async function setProvider(service: Service, state: "enabled" | "disabled") {
  await db.query("UPDATE language_service_providers SET state=$2 WHERE id=$1", [
    providerFor(service),
    state,
  ]);
}
async function setDisclosure(service: Service, version: number) {
  await db.query(
    "UPDATE language_service_providers SET disclosure=jsonb_set(disclosure,'{version}',to_jsonb($2::int)) WHERE id=$1",
    [providerFor(service), version],
  );
}
async function post(who: Person, path: string, payload: object) {
  const response = await app.inject({
    method: "POST",
    url: `/api/projects/${projectId}/${path}`,
    headers: { authorization: who },
    payload,
  });
  return { status: response.statusCode, body: response.json() };
}
const estimate = (who: Person, service: Service, input = newSource()) =>
  post(who, "videos/preflight", { inputs: [input], ...paidOptions(service) });
const start = (
  who: Person,
  service: Service,
  acceptedEstimateMicros: number,
  input = newSource(),
) =>
  post(who, "transcription-batches", {
    name: "Paid fixture",
    inputs: [input],
    acceptedEstimateMicros,
    ...paidOptions(service),
  });
async function recorded() {
  const tables = [
    "transcription_batches",
    "jobs",
    "cloud_provider_access_requests",
    "cloud_provider_launch_grants",
    "cloud_provider_operations",
    "cloud_provider_usage",
  ];
  return Object.fromEntries(
    await Promise.all(
      tables.map(async (table) => [
        table,
        (await db.query(`SELECT 1 FROM ${table}`)).rows.length,
      ]),
    ),
  ) as Record<string, number>;
}

beforeAll(async () => {
  await runCloudMigrations(db);
  for (const name of people)
    await catalog.registerUser(actors[name], name, `fixture_${name}`);
  projectId = (await catalog.createProject(actors.owner, { name: "Harbor" }))
    .id;
  await confirmRightsBasis(catalog, actors.owner, projectId);
  for (const role of [
    "administrator",
    "editor",
    "researcher",
    "viewer",
  ] as const)
    await db.query(
      "INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,$3)",
      [projectId, actors[role].userId, role],
    );
  await control.synchronizeDeployedProviders(
    services.map((service) => ({
      id: providerFor(service),
      service,
      displayName: `Fixture ${service}`,
      adapterContractVersion: 1,
      configurationRevision: "fixture-v1",
      capabilityRevision: "fixture-v1",
      supportedLanguages: [],
      inputModes: [
        service === "transcription"
          ? ("direct_upload" as const)
          : ("text_segments" as const),
      ],
      disclosure: {
        version: 1,
        title: "Fixture",
        summary: "Synthetic data only.",
        dataCategories: [
          service === "transcription"
            ? ("audio_media" as const)
            : ("transcript_text" as const),
        ],
        publishedAt: "2026-08-26T12:00:00.000Z",
      },
      pricing: {
        currency: "USD" as const,
        unit:
          service === "transcription"
            ? ("audio_seconds" as const)
            : ("characters" as const),
        amountMicros: 10,
        quantity: 1,
        effectiveAt: "2026-08-26T12:00:00.000Z",
      },
      state: "enabled" as const,
    })),
  );
  for (const service of services) await setProvider(service, "enabled");
}, 60_000);
afterAll(async () => {
  await app.close();
  await db.close();
});

describe.each(services)("project authority for paid %s", (service) => {
  const startJob = async (who: Person) => {
    const batchId = (await start(who, service, 1_000_000)).body.batch.id;
    const { rows } = await db.query<{ job_id: string; grant_id: string }>(
      `SELECT item.job_id,
                coalesce(batch.transcription_grant_id, batch.translation_grant_id) AS grant_id
         FROM transcription_batch_items item
         JOIN transcription_batches batch ON batch.id = item.batch_id
         WHERE batch.id = $1`,
      [batchId],
    );
    return rows[0]!;
  };
  const operation = (jobId: string, grantId: string) => ({
    operationId:
      service === "transcription"
        ? jobId
        : deterministicProviderOperationId(
            jobId,
            service,
            providerFor(service),
          ),
    jobId,
    projectId,
    providerId: providerFor(service),
    service,
    grantId,
    attempt: 1,
    estimatedQuantity: 60,
    quantityMeasured: true,
    policySnapshot: { providerId: providerFor(service) },
    inputMode:
      service === "transcription"
        ? ("direct_upload" as const)
        : ("text_segments" as const),
  });

  if (service === "translation")
    it("does not grant paid translation when the reviewed videos appear English", async () => {
      await setPolicy(service, "producers");
      const inputs = ["English0001"];
      const options = paidOptions(service);
      const review = await post("owner", "videos/preflight", {
        inputs,
        ...options,
      });
      expect(review.status).toBe(200);
      expect(review.body.paidEstimate).toBeNull();
      const before = await recorded();
      const request = {
        name: "Reported as English",
        inputs,
        ...options,
        reviewId: review.body.reviewId,
      };
      const refused = await post("owner", "transcription-batches", request);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatchObject({
        code: "paid_estimate_unavailable",
        message:
          "The paid service estimate is unavailable. Use the free local route instead.",
      });
      expect(await recorded()).toEqual(before);

      const free = await post("owner", "transcription-batches", {
        ...request,
        translationConsent: undefined,
      });
      expect(free.status).toBe(201);
      expect(free.body.items[0].state).toBe("queued");
      expect((await recorded()).cloud_provider_launch_grants).toBe(
        before.cloud_provider_launch_grants,
      );
    });

  it.each([
    ["owner", "producers"],
    ["administrator", "producers"],
    ["editor", "producers_and_editors"],
    ["researcher", "everyone_except_viewers"],
  ] as const)(
    "lets the %s estimate and Start under %s without an account request",
    async (who, policy) => {
      await setPolicy(service, policy);
      const input = newSource();
      const before = await recorded();
      const shown = await estimate(who, service, input);
      expect(shown.status).toBe(200);
      const micros = shown.body.paidEstimate.estimateMicros;
      expect(micros).toBeGreaterThan(0);
      // An estimate alone records nothing.
      expect(await recorded()).toEqual(before);
      const started = await start(who, service, micros, input);
      expect(started.status).toBe(201);
      expect(await recorded()).toEqual({
        ...before,
        transcription_batches: before.transcription_batches! + 1,
        jobs: before.jobs! + 1,
        cloud_provider_launch_grants: before.cloud_provider_launch_grants! + 1,
      });
      expect(before.cloud_provider_access_requests).toBe(0);
    },
  );

  it.each([
    ["viewer", "everyone_except_viewers", "not_for_viewers"],
    ["researcher", "producers_and_editors", "approval_required"],
    ["editor", "producers", "approval_required"],
    ["owner", "approval_required", "approval_required"],
    ["owner", "off", "off"],
  ] as const)(
    "refuses the %s under %s at the estimate and at Start",
    async (who, policy, decision) => {
      await setPolicy(service, policy);
      const before = await recorded();
      for (const refused of [
        await estimate(who, service),
        await start(who, service, 1_000_000),
      ]) {
        expect(refused.status).toBe(403);
        expect(refused.body.error).toMatchObject({
          code: "paid_service_not_allowed",
          decision,
        });
      }
      expect(await recorded()).toEqual(before);
    },
  );

  it("refuses a non-member, and everyone while no provider is set up", async () => {
    await setPolicy(service, "everyone_except_viewers");
    const before = await recorded();
    for (const refused of [
      await estimate("outsider", service),
      await start("outsider", service, 1_000_000),
    ])
      expect(refused.status).toBe(403);
    await setProvider(service, "disabled");
    try {
      for (const refused of [
        await estimate("owner", service),
        await start("owner", service, 1_000_000),
      ]) {
        expect(refused.status).toBe(403);
        expect(refused.body.error.decision).toBe("not_set_up");
      }
    } finally {
      await setProvider(service, "enabled");
    }
    expect(await recorded()).toEqual(before);
  });

  // The API checks first, but only this transaction creates authority, so it
  // must refuse by itself when a setting changes between the two.
  it("rechecks policy, disclosure and estimate where authority is created", async () => {
    const id = newSource();
    const options: BatchOptions = {
      targetLanguage: "en",
      transcriptionProfile: "default",
      executionLocation: "local",
      priority: "normal",
      ...paidOptions(service),
    };
    const canonicalUrl = `https://www.youtube.com/watch?v=${id}`;
    const item: BatchPreflightItem = {
      inputIndex: 0,
      input: canonicalUrl,
      status: "ready",
      processingNeed: "transcription",
      canonicalUrl,
      youtubeVideoId: id,
      sourceIdentity: {
        schemaVersion: 1,
        provider: "youtube",
        providerMediaId: id,
        canonicalUrl,
      },
      title: "Authority fixture",
      durationMs: 60_000,
      sourceLanguage: "fr",
    };
    const create = (acceptedEstimateMicros?: number) =>
      catalog.createTranscriptionBatch(actors.researcher, {
        projectId,
        name: "Direct fixture",
        options,
        items: [item],
        ...(acceptedEstimateMicros === undefined
          ? {}
          : { acceptedEstimateMicros }),
      });
    const before = await recorded();
    await setPolicy(service, "producers");
    await expect(create(1_000_000)).rejects.toMatchObject({
      code: "paid_service_not_allowed",
      decision: "approval_required",
    });
    await setPolicy(service, "everyone_except_viewers");
    await setDisclosure(service, 2);
    await expect(create(1_000_000)).rejects.toThrow("disclosure has changed");
    await setDisclosure(service, 1);
    for (const shown of [undefined, 1])
      await expect(create(shown)).rejects.toMatchObject({
        code: "paid_estimate_changed",
      });
    expect(await recorded()).toEqual(before);
    await expect(create(1_000_000)).resolves.toMatchObject({
      items: [{ state: "queued" }],
    });
  });

  it("ties consent to the chosen provider and stops when it is suspended", async () => {
    await setPolicy(service, "producers");
    const second = `second-${service}`;
    await db.query(
      `INSERT INTO language_service_providers
         (id, service, display_name, adapter_contract_version,
          configuration_revision, capability_revision, supported_languages,
          input_modes, disclosure, pricing, state)
       SELECT $2, service, display_name, adapter_contract_version,
              configuration_revision, capability_revision, supported_languages,
              input_modes, disclosure, pricing, 'enabled'
       FROM language_service_providers WHERE id = $1`,
      [providerFor(service), second],
    );
    try {
      const queued = await startJob("owner");
      const begin = (providerId = providerFor(service)) =>
        control.beginProviderOperation({
          ...operation(queued.job_id, queued.grant_id),
          operationId:
            service === "transcription"
              ? queued.job_id
              : deterministicProviderOperationId(
                  queued.job_id,
                  service,
                  providerId,
                ),
          providerId,
        });
      const before = await recorded();
      if (service === "transcription") {
        const options = paidOptions(service);
        const mismatched = await post("owner", "transcription-batches", {
          name: "Paid fixture",
          inputs: [newSource()],
          acceptedEstimateMicros: 1_000_000,
          ...options,
          transcriptionConsent: {
            ...("transcriptionConsent" in options
              ? options.transcriptionConsent
              : {}),
            providerId: second,
          },
        });
        expect(mismatched.status).toBe(400);
      }
      // Authority for one provider never starts another.
      await expect(begin(second)).rejects.toMatchObject({
        code: "paid_terms_changed",
      });
      // The service still has an enabled provider, so only this check stops it.
      await db.query(
        "UPDATE language_service_providers SET state='suspended' WHERE id=$1",
        [providerFor(service)],
      );
      const refused = await start("owner", service, 1_000_000);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.status).toBeLessThan(500);
      await expect(begin()).rejects.toMatchObject({
        code: "paid_terms_changed",
      });
      expect(await recorded()).toEqual(before);
    } finally {
      await setProvider(service, "enabled");
      await db.query("DELETE FROM language_service_providers WHERE id=$1", [
        second,
      ]);
    }
  });

  it("gives a queued job only its own project's current authority", async () => {
    await setPolicy(service, "everyone_except_viewers");
    const mine = await startJob("researcher");
    const other = await startJob("researcher");
    const begin = (
      input: ReturnType<typeof operation> = operation(
        mine.job_id,
        mine.grant_id,
      ),
    ) => control.beginProviderOperation(input);
    const elsewhere = await catalog.createProject(actors.researcher, {
      name: "Elsewhere " + randomUUID(),
    });
    // Otherwise ready for paid work, so only the job's authority can refuse it.
    await confirmRightsBasis(catalog, actors.researcher, elsewhere.id);
    await db.query(
      "INSERT INTO project_paid_service_policies(project_id,service,policy,version) VALUES ($1,$2,'everyone_except_viewers',1)",
      [elsewhere.id, service],
    );
    const before = await recorded();
    const inactive = "launch authority is no longer active";
    // One job's authority starts neither another job nor another project's work.
    await expect(begin(operation(other.job_id, mine.grant_id))).rejects.toThrow(
      inactive,
    );
    await expect(
      begin({
        ...operation(mine.job_id, mine.grant_id),
        projectId: elsewhere.id,
      }),
    ).rejects.toThrow(inactive);
    await setPolicy(service, "off");
    await expect(begin()).rejects.toMatchObject({ decision: "off" });
    await setPolicy(service, "producers");
    await expect(begin()).rejects.toMatchObject({
      decision: "approval_required",
    });
    await setPolicy(service, "everyone_except_viewers");
    await setDisclosure(service, 2);
    await expect(begin()).rejects.toThrow(inactive);
    await setDisclosure(service, 1);
    expect(await recorded()).toEqual(before);
    // The authority lasts as long as its batch, however long the job waits.
    const started = clock;
    clock = new Date(started.getTime() + 16 * 60_000);
    try {
      await expect(begin()).resolves.toBe("started");
    } finally {
      clock = started;
    }
  });

  it("creates and runs no paid work in an archived or deleted project", async () => {
    const shared = projectId;
    const project = await catalog.createProject(actors.owner, {
      name: `Closing ${service}`,
    });
    projectId = project.id;
    try {
      await confirmRightsBasis(catalog, actors.owner, projectId);
      await setPolicy(service, "producers");
      const { job_id, grant_id } = await startJob("owner");
      const begin = () =>
        control.beginProviderOperation(operation(job_id, grant_id));
      const move = async (command: "archive" | "restore" | "delete") => {
        const { rows } = await db.query<{ version: number }>(
          "SELECT version FROM projects WHERE id=$1",
          [projectId],
        );
        await catalog.changeProjectState(actors.owner, projectId, command, {
          expectedVersion: Number(rows[0]!.version),
          idempotencyKey: `${service}-${command}`,
        });
      };
      const before = await recorded();
      await move("archive");
      for (const refused of [
        await estimate("owner", service),
        await start("owner", service, 1_000_000),
      ]) {
        expect(refused.status).toBe(409);
        expect(refused.body.error.code).toBe("project_archived");
      }
      await expect(begin()).rejects.toMatchObject({ code: "project_archived" });
      await move("restore");
      await move("delete");
      // Nobody is a member of a deleted project any more.
      for (const refused of [
        await estimate("owner", service),
        await start("owner", service, 1_000_000),
      ])
        expect(refused.status).toBe(403);
      await expect(begin()).rejects.toMatchObject({
        code: "paid_service_not_allowed",
      });
      expect(await recorded()).toEqual(before);
    } finally {
      projectId = shared;
    }
  });
});
