import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { SharedProjectCatalog } from "@research-video/catalog";
import {
  deterministicProviderOperationId,
  LanguageServiceControlPlane,
} from "@research-video/catalog/language-services";
import type {
  AuthenticatedActor,
  CreateTranscriptionBatchResponse,
  PaidServicePolicy,
} from "@research-video/contracts";
import { asCloudDatabase, runCloudMigrations } from "@research-video/db-cloud";
import type { SpeechToTextProvider } from "@research-video/providers";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import type { TranslationProvider } from "@research-video/providers";
import { DatabaseAwsTranscribeOperationStore } from "@research-video/providers/speech-aws-transcribe";
import { normalizeGeneratedTranscript } from "@research-video/transcript";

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
import { readSpending } from "../../../packages/catalog/src/paid-service-limit.ts";
import { createCloudApi } from "./app.ts";

// Paid work cut off partway (#1021): the real API, catalog and
// worker, with fake providers that only count calls. Nothing here can reach a
// provider or cost money.
const db = new PGlite();
let clock = new Date("2026-12-10T12:00:00.000Z");
const now = () => clock;
const objects = new MemoryTranscriptObjectStore();
const catalog = new SharedProjectCatalog(db, objects, now);
const control = new LanguageServiceControlPlane(db, now);
const owner: AuthenticatedActor = {
  userId: randomUUID(),
  externalSubject: "fixture:owner",
};
const stranger: AuthenticatedActor = {
  userId: randomUUID(),
  externalSubject: "fixture:stranger",
};
const savedResults = new DatabaseAwsTranscribeOperationStore(db);
const paid = { transcription: 0, translation: 0 };
const translator = (
  provider: string,
  onCall?: () => unknown,
): TranslationProvider => ({
  translate: async (input) => {
    await onCall?.();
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
    return duringTranslation?.();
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
/** What happens while the paid translator works. */
let duringTranslation: (() => unknown) | undefined;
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
const cancel = async (item: Item) => {
  const { version } = await read(item);
  const response = await post(
    `transcription-batches/${item.batchId}/items/${item.id}/cancel`,
    { idempotencyKey: randomUUID(), expectedVersion: version },
  );
  expect(response.status).toBe(200);
};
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
    fetcher?: typeof fetch;
    /** Runs in place of the paid transcription, until it settles. */
    duringTranscription?: (signal: AbortSignal) => Promise<unknown>;
  } = {},
) => {
  const http = {
    baseUrl: "https://fixture.invalid",
    authorization: "Bearer fixture",
    fetcher: options.fetcher ?? inject,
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
      await options.duringTranscription?.(input.signal!);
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
      claimedTranslation: new HttpClaimedTranslationClient({
        ...http,
      }),
      ...(options.freeTranslator === false
        ? {}
        : { translation: translator("fixture-free") }),
    }),
    undefined,
    { heartbeatIntervalMs: options.duringTranscription ? 10 : 40_000 },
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
  await catalog.registerUser(stranger, "Stranger", "fixture_stranger");
  projectId = (await catalog.createProject(owner, { name: "Harbor" })).id;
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
/** Every charge recorded for this job's paid work, in millionths of a dollar. */
const charged = async (item: Item, service: Service) =>
  (
    await db.query<{ micros: string }>(
      `SELECT estimated_cost_micros AS micros FROM cloud_provider_usage
       WHERE operation_id = $1 ORDER BY recorded_at`,
      [operationOf(item, service)],
    )
  ).rows.map((row) => Number(row.micros));
const operationOf = (item: Item, service: Service) =>
  service === "transcription"
    ? item.jobId!
    : deterministicProviderOperationId(
        item.jobId!,
        "translation",
        "fixture-translation",
      );
const operationState = async (item: Item, service: Service) =>
  (
    await db.query<{ state: string }>(
      "SELECT state FROM cloud_provider_operations WHERE id = $1",
      [operationOf(item, service)],
    )
  ).rows[0]?.state;
const held = async () =>
  (await readSpending(asCloudDatabase(db), projectId, now())).heldMicros;

/** A worker whose connection drops for good once \`after\` has been sent. The
 * server still gets that request, and goes on with it. */
const cutOff = (after: string) => {
  let sent: Promise<unknown> | undefined;
  const fetcher: typeof fetch = async (url, init) => {
    if (sent) throw new TypeError("fetch failed");
    if (!new URL(String(url)).pathname.endsWith(after))
      return inject(url, init);
    sent = inject(url, init);
    if (after !== "/translate" || !duringTranslation) await sent;
    throw new TypeError("fetch failed");
  };
  return { fetcher, sent: () => sent };
};
const gate = () => {
  let open!: () => void;
  const closed = new Promise<void>((resolve) => (open = resolve));
  return { closed, open };
};
const aborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
beforeEach(async () => {
  duringTranslation = undefined;
  paid.transcription = 0;
  paid.translation = 0;
  for (const service of services) {
    await setPolicy(service, "producers");
  }
  // Nothing an earlier test left may run in this one.
  await db.query("UPDATE jobs SET state='canceled' WHERE state='queued'");
});

// 8 characters, "Bonjour.", at 10 millionths each.
const translationMicros = 80;
const transcriptionMicros = 600;
const plain = { freeTranslator: false } as const;

describe("a paid translation whose worker is cut off (#1021)", () => {
  it("is called once, and the second attempt gets the first one's result", async () => {
    const provider = gate();
    duringTranslation = () => provider.closed;
    const item = await start(await newSource(), ["translation"]);
    const first = cutOff("/translate");
    await expect(work({ ...plain, fetcher: first.fetcher })).resolves.toBe(
      "lease-lost",
    );
    expect(paid.translation).toBe(1);

    // The worker's hold ends while the provider is still working.
    wait(3);
    const second = work(plain);
    await new Promise((resolve) => setTimeout(resolve, 100));
    provider.open();
    await expect(second).resolves.toBe("processed");
    await first.sent();

    expect(paid.translation).toBe(1);
    expect(await charged(item, "translation")).toEqual([translationMicros]);
    expect(await englishProvider(item)).toBe("fixture-translation");
    expect((await read(item)).error).toBeUndefined();
  });

  it("counts as spent when the server dies, is not bought again silently, and blocks nothing", async () => {
    const provider = gate();
    duringTranslation = () => provider.closed;
    const input = await newSource();
    const item = await start(input, ["translation"]);
    const first = cutOff("/translate");
    await expect(work({ ...plain, fetcher: first.fetcher })).resolves.toBe(
      "lease-lost",
    );
    expect(await held()).toBe(translationMicros);

    wait(30);
    await expect(work(plain)).resolves.toBe("failed");
    expect(paid.translation).toBe(1);
    expect(await operationState(item, "translation")).toBe("failed");
    expect(await charged(item, "translation")).toEqual([translationMicros]);
    expect(await held()).toBe(0);

    // A person can start it again, which is a new paid operation.
    duringTranslation = undefined;
    const again = await start(input, ["translation"]);
    expect(again.jobId).not.toBe(item.jobId);
    await expect(work(plain)).resolves.toBe("processed");
    expect(paid.translation).toBe(2);
    expect(await charged(again, "translation")).toEqual([translationMicros]);

    // The first call answering after all is the same charge, not another.
    provider.open();
    await first.sent();
    expect(await charged(item, "translation")).toEqual([translationMicros]);
  });

  it("settles a call no worker came back for", async () => {
    const provider = gate();
    duringTranslation = () => provider.closed;
    const item = await start(await newSource(), ["translation"]);
    const first = cutOff("/translate");
    await work({ ...plain, fetcher: first.fetcher });
    await db.query("UPDATE jobs SET state='failed' WHERE id=$1", [item.jobId]);
    wait(30);
    await expect(work(plain)).resolves.toBe("idle");
    expect(await charged(item, "translation")).toEqual([translationMicros]);
    expect(await held()).toBe(0);
    provider.open();
    await first.sent();
  });

  it("records a provider error as spent, since earlier parts may be billed", async () => {
    duringTranslation = () => {
      throw new Error("The provider stopped answering.");
    };
    const item = await start(await newSource(), ["translation"]);
    await expect(work(plain)).resolves.toBe("failed");
    expect(paid.translation).toBe(1);
    expect(await charged(item, "translation")).toEqual([translationMicros]);
    expect(await held()).toBe(0);
  });
});

it("records both charges if two translation calls ever do happen (#1021)", async () => {
  const provider = gate();
  duringTranslation = () => provider.closed;
  const item = await start(await newSource(), ["translation"]);
  const first = cutOff("/translate");
  await work({ ...plain, fetcher: first.fetcher });
  // What a server without this fix would do: begin and pay for another call.
  const operationId = operationOf(item, "translation");
  await db.query(
    `INSERT INTO cloud_provider_operation_attempts
       (operation_id, attempt, state, progress_percent, started_at)
     VALUES ($1, 2, 'running', 0, $2)`,
    [operationId, now().toISOString()],
  );
  for (const _ of ["reported", "reported again"])
    await control.finishProviderOperation({
      operationId,
      attempt: 2,
      state: "succeeded",
      cleanup: "completed",
      quantity: 8,
    });
  provider.open();
  await first.sent();
  expect(await charged(item, "translation")).toEqual([
    translationMicros,
    translationMicros,
  ]);
});
