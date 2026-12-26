import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { SharedProjectCatalog } from "@research-video/catalog";
import { LanguageServiceControlPlane } from "@research-video/catalog/language-services";
import type {
  AuthenticatedActor,
  CreateTranscriptionBatchResponse,
  PaidServicePolicy,
} from "@research-video/contracts";
import { asCloudDatabase, runCloudMigrations } from "@research-video/db-cloud";
import type {
  SpeechToTextProvider,
  TranslationProvider,
} from "@research-video/providers";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { DatabaseAwsTranscribeOperationStore } from "@research-video/providers/speech-aws-transcribe";
import { normalizeGeneratedTranscript } from "@research-video/transcript";

import { confirmRightsBasis } from "../../../tests/fixtures/rights-basis.ts";
import { createCloudSpeechToTextResolver } from "../../worker/src/cloud-speech.ts";
import {
  createTranscriptPipelineExecutor,
  HttpTranscriptPublicationClient,
} from "../../worker/src/pipeline.ts";
import { HttpClaimedTranslationClient } from "../../worker/src/translation-cloud.ts";
import {
  ClaimingTranscriptionWorker,
  HttpTranscriptionWorkerControlPlane,
} from "../../worker/src/worker.ts";
import { createCloudApi } from "./app.ts";

// The real API, catalog and worker, with fake providers that only count calls.
// Nothing here can reach a provider or cost money.
const db = new PGlite();
let clock = new Date("2026-12-10T12:00:00.000Z");
const now = () => clock;
const catalog = new SharedProjectCatalog(
  db,
  new MemoryTranscriptObjectStore(),
  now,
);
const control = new LanguageServiceControlPlane(db, now);
const owner: AuthenticatedActor = {
  userId: randomUUID(),
  externalSubject: "fixture:owner",
};
const savedResults = new DatabaseAwsTranscribeOperationStore(db);
const paid = { transcription: 0, translation: 0 };
const translator = (
  provider: string,
  onCall?: () => void,
): TranslationProvider => ({
  translate: async (input) => {
    onCall?.();
    return {
      provider,
      segments: input.segments.map((segment) => ({
        sourceSegmentId: segment.id,
        text: `English from ${provider}.`,
      })),
    };
  },
});
const app = createCloudApi({
  catalog,
  languageServices: control,
  authenticate: async () => owner,
  translationProvider: translator("fixture-translation", () => {
    paid.translation += 1;
  }),
  videoMetadataProvider: {
    resolve: async (videoId) => ({
      videoId,
      title: "Waiting fixture",
      channel: "Fixture channel",
      sourceLanguage: "fr",
      durationMs: 60_000,
    }),
  },
});
const services = ["transcription", "translation"] as const;
type Service = (typeof services)[number];
let projectId = "";
let scratchRoot = "";
let sources = 0;
/** A video whose language someone has already confirmed. */
const newSource = async (language: "en" | "fr" = "fr") => {
  const youtubeVideoId = `Waiting${String(++sources).padStart(4, "0")}`;
  const video = await catalog.addVideo(owner, projectId, {
    youtubeVideoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
    title: "Waiting fixture",
    durationMs: 60_000,
  });
  await catalog.confirmProjectVideoLanguageDecision(
    owner,
    projectId,
    video.id,
    {
      idempotencyKey: randomUUID(),
      expectedDecisionVersion: 0,
      resolvedLanguage: language,
      basis: "user_confirmation",
    },
  );
  return youtubeVideoId;
};

const post = async (path: string, payload: object) => {
  const response = await app.inject({
    method: "POST",
    url: `/api/projects/${projectId}/${path}`,
    payload,
  });
  return { status: response.statusCode, body: response.json() };
};
const start = async (
  input: string,
  using: readonly Service[],
  disclosure: number | Record<Service, number> = 1,
) => {
  const accepted = (service: Service) =>
    typeof disclosure === "number" ? disclosure : disclosure[service];
  const response = await post("transcription-batches", {
    name: "Waiting fixture",
    inputs: [input],
    acceptedEstimateMicros: 1_000_000,
    sourcePolicy: "force-generate",
    ...(using.includes("transcription")
      ? {
          transcriptionExecutionPolicy: {
            schemaVersion: 1,
            execution: "cloud",
            providerId: "fixture-transcription",
            fallback: "none",
          },
          transcriptionConsent: {
            providerId: "fixture-transcription",
            service: "transcription",
            disclosureVersion: accepted("transcription"),
            consentAccepted: true,
          },
        }
      : {}),
    ...(using.includes("translation")
      ? {
          translationConsent: {
            provider: "fixture-translation",
            disclosureVersion: accepted("translation"),
            transcriptTextTransferAccepted: true,
          },
        }
      : {}),
  });
  expect(response.status).toBe(201);
  return one(response.body);
};
const one = (batch: CreateTranscriptionBatchResponse) => batch.items[0]!;
type Item = ReturnType<typeof one>;
const read = async (item: Item) =>
  one(await catalog.getTranscriptionBatch(owner, projectId, item.batchId));
const retry = (item: Item) =>
  post(`transcription-batches/${item.batchId}/items/${item.id}/retry`, {
    idempotencyKey: randomUUID(),
    expectedVersion: item.version,
  });
const wait = (minutes: number) => {
  clock = new Date(clock.getTime() + minutes * 60_000);
};

const inject: typeof fetch = async (url, init) => {
  const response = await app.inject({
    method: "POST",
    url: new URL(String(url)).pathname,
    headers: { "content-type": "application/json" },
    payload: String(init?.body),
  });
  return new Response(response.statusCode === 204 ? null : response.body, {
    status: response.statusCode,
  });
};
/** One pass of the real worker over the next queued job. */
const work = (
  options: {
    freeTranslator?: false;
    paidTranscription?: "still running";
  } = {},
) => {
  const http = {
    baseUrl: "https://fixture.invalid",
    authorization: "Bearer fixture",
    fetcher: inject,
  };
  const recognize = (provider: string): SpeechToTextProvider => ({
    detectLanguage: async () => "fr",
    checkLanguageSupport: (language) => ({
      state: "supported",
      provider,
      operation: "speech_to_text",
      sourceLanguage: language,
      version: "fixture-v1",
    }),
    transcribe: async ({ videoId, language }) =>
      normalizeGeneratedTranscript({
        videoId,
        language: language!,
        provider,
        model: "fixture",
        segments: [{ startMs: 0, endMs: 60_000, text: "Bonjour." }],
      }),
  });
  // Saves its result the way the real paid recognizer does.
  const paidRecognizer = (provider: string): SpeechToTextProvider => ({
    ...recognize(provider),
    transcribe: async (input) => {
      paid.transcription += 1;
      if (options.paidTranscription === "still running")
        throw new Error("Still running at the provider.");
      const result = await recognize(provider).transcribe(input);
      const file = { bucket: "fixture-bucket", key: randomUUID() };
      await savedResults.getOrCreate({
        id: randomBytes(24).toString("hex"),
        jobName: `fixture-${input.workId}`,
        videoId: input.videoId,
        mediaFormat: "flac",
        input: file,
        output: file,
        state: "succeeded",
        workId: input.workId!,
        result,
      });
      return result;
    },
  });
  return new ClaimingTranscriptionWorker(
    new HttpTranscriptionWorkerControlPlane({
      ...http,
      executionLocation: "local",
    }),
    createTranscriptPipelineExecutor({
      scratchRoot,
      now,
      publication: new HttpTranscriptPublicationClient(http),
      media: {
        acquireAuthorizedSource: async (videoId, scratch) => {
          const scratchPath = join(scratch, "audio.flac");
          await writeFile(scratchPath, "fixture audio");
          return {
            videoId,
            scratchPath,
            byteSize: 13,
            format: "flac" as const,
            provider: "fixture",
            contentSha256: "0".repeat(64),
          };
        },
      },
      speechToText: recognize("fixture-local"),
      resolveCloudSpeechToText: createCloudSpeechToTextResolver({
        database: asCloudDatabase(db),
        operations: control,
        defaultRegion: "fixture",
        resolveProvider: paidRecognizer,
        savedResult: (jobId) => savedResults.savedResult(jobId),
      }),
      finishCloudSpeechToText: (outcome) =>
        control.finishProviderOperation({
          ...outcome,
          cleanup: outcome.cleanup ?? "completed",
        }),
      claimedTranslation: new HttpClaimedTranslationClient(http),
      ...(options.freeTranslator === false
        ? {}
        : { translation: translator("fixture-free") }),
    }),
  ).runOnce();
};
/** Who made the English that people now read for this source. */
const englishProvider = async (item: Item) => {
  const { catalogVideoId, activeTranscriptVersionId } = await read(item);
  const { bytes } = await catalog.getActiveTranscriptArtifact(
    owner,
    projectId,
    catalogVideoId!,
    activeTranscriptVersionId!,
    "english-normalized",
  );
  return JSON.parse(new TextDecoder().decode(bytes)).track.provider as string;
};

beforeAll(async () => {
  scratchRoot = await mkdtemp(join(tmpdir(), "waiting-"));
  await runCloudMigrations(db);
  await catalog.registerUser(owner, "Owner", "fixture_owner");
  projectId = (await catalog.createProject(owner, { name: "Harbor" })).id;
  await confirmRightsBasis(catalog, owner, projectId);
  await control.synchronizeDeployedProviders(
    services.map((service) => ({
      id: `fixture-${service}`,
      service,
      displayName: `Fixture ${service}`,
      adapterContractVersion: 1,
      configurationRevision: "fixture-v1",
      capabilityRevision: "fixture-v1",
      supportedLanguages: [],
      inputModes: [
        service === "transcription" ? "direct_upload" : "text_segments",
      ],
      disclosure: {
        version: 1,
        title: "Fixture",
        summary: "Synthetic data only.",
        dataCategories: [
          service === "transcription" ? "audio_media" : "transcript_text",
        ],
        publishedAt: "2026-08-26T12:00:00.000Z",
      },
      pricing: {
        currency: "USD",
        unit: service === "transcription" ? "audio_seconds" : "characters",
        amountMicros: 10,
        quantity: 1,
        effectiveAt: "2026-08-26T12:00:00.000Z",
      },
      state: "enabled",
    })),
  );
  await db.query("UPDATE language_service_providers SET state='enabled'");
}, 60_000);
afterAll(async () => {
  await app.close();
  await db.close();
  await rm(scratchRoot, { recursive: true, force: true });
});
const setPolicy = (service: Service, policy: PaidServicePolicy) =>
  db.query(
    `INSERT INTO project_paid_service_policies(project_id,service,policy,version)
     VALUES ($1,$2,$3,1)
     ON CONFLICT (project_id,service) DO UPDATE SET policy=excluded.policy`,
    [projectId, service, policy],
  );
const setLimit = (micros: number | null) =>
  db.query(
    `INSERT INTO project_paid_service_limits(project_id,limit_micros,version,updated_by)
     VALUES ($1,$2,1,$3)
     ON CONFLICT (project_id) DO UPDATE SET limit_micros=excluded.limit_micros`,
    [projectId, micros, owner.userId],
  );
const setDisclosure = (service: Service, version: number) =>
  db.query(
    "UPDATE language_service_providers SET disclosure=jsonb_set(disclosure,'{version}',to_jsonb($2::int)) WHERE id=$1",
    [`fixture-${service}`, version],
  );
const charges = async () =>
  (await db.query("SELECT 1 FROM cloud_provider_usage")).rows.length;
beforeEach(async () => {
  paid.transcription = 0;
  paid.translation = 0;
  for (const service of services) {
    await setPolicy(service, "producers");
    await setDisclosure(service, 1);
  }
  await setLimit(null);
  // Nothing an earlier test left may run in this one.
  await db.query("UPDATE jobs SET state='canceled' WHERE state='queued'");
});

describe.each(services)("paid %s that waits", (service) => {
  // Without a free translator a refusal has nowhere to go but a plain failure.
  const plain = { freeTranslator: false } as const;
  // Only translation needs a foreign video.
  const source = () => newSource(service === "translation" ? "fr" : "en");

  it("finishes after more than 15 minutes and is paid for once", async () => {
    const before = await charges();
    const item = await start(await source(), [service]);
    wait(16);
    await expect(work()).resolves.toBe("processed");
    expect(paid[service]).toBe(1);
    expect(await charges()).toBe(before + 1);
    const done = await read(item);
    expect(done).toMatchObject({ state: "ready_for_review" });
    expect(done.error).toBeUndefined();
    if (service === "translation")
      expect(await englishProvider(item)).toBe("fixture-translation");
  });

  it.each(["setting off", "limit reached"] as const)(
    "is refused while the %s, then Retry finishes it",
    async (reason) => {
      const before = await charges();
      const item = await start(await source(), [service]);
      wait(16);
      if (reason === "setting off") await setPolicy(service, "off");
      else await setLimit(0);
      await expect(work(plain)).resolves.toBe("failed");
      expect(paid[service]).toBe(0);
      const refused = await read(item);
      expect(refused).toMatchObject({
        state: "failed",
        error: {
          code:
            reason === "setting off"
              ? "paid_service_not_allowed"
              : "monthly_limit_reached",
          retryable: true,
        },
      });
      // Retry asks again; it never gets around the check.
      expect((await retry(refused)).status).toBe(200);
      await expect(work(plain)).resolves.toBe("failed");
      expect(paid[service]).toBe(0);
      await setPolicy(service, "producers");
      await setLimit(null);
      wait(16);
      expect((await retry(await read(item))).status).toBe(200);
      await expect(work(plain)).resolves.toBe("processed");
      expect(paid[service]).toBe(1);
      expect(await charges()).toBe(before + 1);
    },
  );

  it("is refused when the disclosure changes, and a new Start gets its own job", async () => {
    const before = await charges();
    const input = await source();
    const item = await start(input, [service]);
    wait(16);
    await setDisclosure(service, 2);
    await expect(work(plain)).resolves.toBe("failed");
    expect(paid[service]).toBe(0);
    expect((await read(item)).error).toEqual({
      code: "paid_terms_changed",
      message:
        "The paid service or its terms changed after this was started, so it did not run. Start it again to see the current terms.",
      retryable: false,
    });
    wait(1);
    const again = await start(input, [service], 2);
    expect(again.state).toBe("queued");
    expect(again.jobId).not.toBe(item.jobId);
    await expect(work(plain)).resolves.toBe("processed");
    expect(paid[service]).toBe(1);
    expect(await charges()).toBe(before + 1);
  });

  it("lets a new Start replace a refused job, so only one of them can be paid for", async () => {
    const before = await charges();
    const input = await source();
    const item = await start(input, [service]);
    await setPolicy(service, "off");
    await expect(work(plain)).resolves.toBe("failed");
    await setPolicy(service, "producers");
    wait(1);
    const second = await start(input, [service]);
    expect(second.state).toBe("queued");
    expect(second.jobId).not.toBe(item.jobId);
    // The replaced job offers no Retry, alone or with its whole batch.
    const replaced = await read(item);
    expect(replaced).toMatchObject({
      state: "failed",
      error: { retryable: false },
    });
    expect((await retry(replaced)).status).toBe(409);
    // A third Start while the second waits joins it.
    expect((await start(input, [service])).jobId).toBe(second.jobId);
    await expect(work(plain)).resolves.toBe("processed");
    await expect(work(plain)).resolves.toBe("idle");
    expect(paid[service]).toBe(1);
    expect(await charges()).toBe(before + 1);
  });

  it("gives every Start after a failed one its own job", async () => {
    const input = await source();
    const jobs = new Set<string>();
    for (const _ of [1, 2, 3]) {
      jobs.add((await start(input, [service])).jobId!);
      await setPolicy(service, "off");
      await expect(work(plain)).resolves.toBe("failed");
      await setPolicy(service, "producers");
      wait(1);
    }
    expect(jobs.size).toBe(3);
    expect(paid[service]).toBe(0);
  });
});

it("does not start a second job while the first may still be charged", async () => {
  const input = await newSource("en");
  const item = await start(input, ["transcription"]);
  await expect(work({ paidTranscription: "still running" })).resolves.toBe(
    "failed",
  );
  wait(16);
  const again = await start(input, ["transcription"]);
  expect(again).toMatchObject({
    jobId: item.jobId,
    state: "failed",
    error: { retryable: true },
  });
  expect((await retry(await read(item))).status).toBe(200);
  await expect(work()).resolves.toBe("processed");
  const { rows } = await db.query(
    "SELECT 1 FROM cloud_provider_operations WHERE id=$1",
    [item.jobId],
  );
  expect(rows).toHaveLength(1);
});

describe("a paid transcription whose paid translation was refused", () => {
  const refuse = async (change: () => Promise<unknown>, free?: false) => {
    const input = await newSource();
    const item = await start(input, services);
    wait(16);
    await change();
    const outcome = await work(free === false ? { freeTranslator: false } : {});
    expect(paid).toEqual({ transcription: 1, translation: 0 });
    wait(1);
    return { input, item, outcome };
  };
  const paidOnce = async (item: Item, before: number) => {
    expect(paid).toEqual({ transcription: 1, translation: 1 });
    expect(await charges()).toBe(before + 2);
    expect(await englishProvider(item)).toBe("fixture-translation");
  };

  it("is reused by Retry", async () => {
    const before = await charges();
    const { item } = await refuse(() => setPolicy("translation", "off"));
    await setPolicy("translation", "producers");
    expect((await retry(await read(item))).status).toBe(200);
    await expect(work()).resolves.toBe("processed");
    await paidOnce(item, before);
  });

  it("is reused by a new Start", async () => {
    const before = await charges();
    const { input, item } = await refuse(() => setPolicy("translation", "off"));
    await setPolicy("translation", "producers");
    const again = await start(input, services);
    expect(again.jobId).not.toBe(item.jobId);
    expect((await retry(await read(item))).status).toBe(409);
    await expect(work()).resolves.toBe("processed");
    await paidOnce(again, before);
  });

  it.each([
    ["failed", false],
    ["processed", undefined],
  ] as const)(
    "is reused by a new Start with a new disclosure, after the first %s",
    async (outcome, free) => {
      const before = await charges();
      const refused = await refuse(() => setDisclosure("translation", 2), free);
      expect(refused.outcome).toBe(outcome);
      expect((await read(refused.item)).error?.code).toBe(
        outcome === "failed" ? "paid_terms_changed" : "paid_translation_missed",
      );
      const again = await start(refused.input, services, {
        transcription: 1,
        translation: 2,
      });
      await expect(work()).resolves.toBe("processed");
      await paidOnce(again, before);
    },
  );

  it("is not reused in another language, or once a job delivered it", async () => {
    const { input, item } = await refuse(() => setPolicy("translation", "off"));
    await setPolicy("translation", "producers");
    const { catalogVideoId } = await read(item);
    await catalog.confirmProjectVideoLanguageDecision(
      owner,
      projectId,
      catalogVideoId!,
      {
        idempotencyKey: randomUUID(),
        expectedDecisionVersion: 1,
        resolvedLanguage: "es",
        basis: "user_confirmation",
      },
    );
    await start(input, services);
    await expect(work()).resolves.toBe("processed");
    expect(paid.transcription).toBe(2);
    // Everything was delivered, so transcribing alone is a fresh request.
    wait(1);
    await start(input, ["transcription"]);
    await expect(work()).resolves.not.toBe("failed");
    expect(paid.transcription).toBe(3);
  });
});

it("joins a waiting job even when the disclosure changed since", async () => {
  const input = await newSource();
  const item = await start(input, services);
  await setDisclosure("translation", 2);
  wait(1);
  const again = await start(input, services, {
    transcription: 1,
    translation: 2,
  });
  expect(again.jobId).toBe(item.jobId);
});

it("says so when the free translator replaced the paid one", async () => {
  const input = await newSource();
  const item = await start(input, ["translation"]);
  wait(16);
  await setLimit(0);
  await expect(work()).resolves.toBe("processed");
  expect(paid.translation).toBe(0);
  expect(await englishProvider(item)).toBe("fixture-free");
  expect(await read(item)).toMatchObject({
    state: "ready_for_review",
    error: {
      code: "paid_translation_missed",
      message:
        "Paid translation did not run because this project's monthly limit is reached. The free translator made this English instead.",
      retryable: false,
    },
  });
  // Asking again for the paid English works, and its result carries no notice.
  await setLimit(null);
  wait(1);
  const again = await start(input, ["translation"]);
  expect(again).toMatchObject({ state: "queued" });
  expect(again.jobId).not.toBe(item.jobId);
  await expect(work()).resolves.toBe("processed");
  expect(paid.translation).toBe(1);
  expect(await englishProvider(again)).toBe("fixture-translation");
  expect((await read(again)).error).toBeUndefined();
});
