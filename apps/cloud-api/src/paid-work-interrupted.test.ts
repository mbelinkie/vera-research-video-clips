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
import {
  AwsTranscribeSpeechToTextProvider,
  DatabaseAwsTranscribeOperationStore,
} from "@research-video/providers/speech-aws-transcribe";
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
import { confirmRightsBasis } from "../../../tests/fixtures/rights-basis.ts";
import { createCloudApi } from "./app.ts";

// Paid work cut off partway (#1021, #1022, #1023): the real API, catalog and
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
const editor: AuthenticatedActor = {
  userId: randomUUID(),
  externalSubject: "fixture:editor",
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
  authenticate: async (request) =>
    request.headers.authorization === "fixture-editor" ? editor : owner,
  translationProvider: translator("fixture-translation", () => {
    paid.translation += 1;
    return duringTranslation?.();
  }),
  videoMetadataProvider: {
    resolve: async (videoId) => ({
      videoId,
      title: "Waiting fixture",
      channel: "Fixture channel",
      ...(reportedLanguage ? { sourceLanguage: reportedLanguage } : {}),
      durationMs: 60_000,
    }),
  },
});
/** What happens while the paid translator works. */
let reportedLanguage: "en" | "fr" | undefined = "fr";
let duringTranslation: (() => unknown) | undefined;
const services = ["transcription", "translation"] as const;
type Service = (typeof services)[number];
let projectId = "";
let scratchRoot = "";
let sources = 0;
/** A video, optionally with its language already confirmed. */
const newSource = async (
  language: "en" | "fr" | null = "fr",
  youtubeVideoId = `Waiting${String(++sources).padStart(4, "0")}`,
) => {
  const video = await catalog.addVideo(owner, projectId, {
    youtubeVideoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${youtubeVideoId}`,
    title: "Waiting fixture",
    durationMs: 60_000,
  });
  if (language)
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

const post = async (path: string, payload: object, asEditor = false) => {
  const response = await app.inject({
    method: "POST",
    url: `/api/projects/${projectId}/${path}`,
    payload,
    ...(asEditor ? { headers: { authorization: "fixture-editor" } } : {}),
  });
  return { status: response.statusCode, body: response.json() };
};
const batchOptions = (
  using: readonly Service[],
  disclosure: number | Record<Service, number> = 1,
) => {
  const accepted = (service: Service) =>
    typeof disclosure === "number" ? disclosure : disclosure[service];
  return {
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
  };
};
const start = async (
  input: string,
  using: readonly Service[],
  disclosure?: number | Record<Service, number>,
) => {
  const response = await post("transcription-batches", {
    name: "Waiting fixture",
    inputs: [input],
    acceptedEstimateMicros: 1_000_000,
    ...batchOptions(using, disclosure),
  });
  expect(response.status).toBe(201);
  return one(response.body);
};
const one = (batch: CreateTranscriptionBatchResponse) => batch.items[0]!;
type Item = ReturnType<typeof one>;
const read = async (item: Item) =>
  one(await catalog.getTranscriptionBatch(owner, projectId, item.batchId));
/** The worker's heartbeat may change the item first, so this reloads it. */
const cancel = (item: Item) =>
  expect
    .poll(async () => {
      const { version } = await read(item);
      const response = await post(
        `transcription-batches/${item.batchId}/items/${item.id}/cancel`,
        { idempotencyKey: randomUUID(), expectedVersion: version },
      );
      return response.status;
    })
    .toBe(200);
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
    recognizer?: SpeechToTextProvider;
    audio?: string;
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
          await writeFile(scratchPath, options.audio ?? "fixture audio");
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
        resolveProvider: (id) => options.recognizer ?? paidRecognizer(id),
        savedResult: (jobId) => savedResults.savedResult(jobId),
      }),
      finishCloudSpeechToText: (outcome) =>
        control.finishProviderOperation({
          ...outcome,
          cleanup: outcome.cleanup ?? "completed",
        }),
      claimedTranslation: new HttpClaimedTranslationClient({
        ...http,
        retryDelaysMs: [1, 1],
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
  projectId = (await catalog.createProject(owner, { name: "Harbor" })).id;
  await confirmRightsBasis(catalog, owner, projectId);
  await catalog.registerUser(editor, "Editor", "fixture_editor");
  await db.query(
    "INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'editor')",
    [projectId, editor.userId],
  );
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
  reportedLanguage = "fr";
  duringTranslation = undefined;
  paid.transcription = 0;
  paid.translation = 0;
  for (const service of services) {
    await setPolicy(service, "producers");
  }
  // Nothing an earlier test left may run in this one.
  await db.query(
    "UPDATE jobs SET state='canceled' WHERE state IN ('queued','claimed','processing')",
  );
  await db.query(
    "UPDATE cloud_provider_operations SET state='canceled',terminal_at=now() WHERE state='running'",
  );
});

// 8 characters, "Bonjour.", at 10 millionths each.
const translationMicros = 80;
const transcriptionMicros = 600;
const plain = { freeTranslator: false } as const;

const clearTranslationEstimate = (item: Item) =>
  db.query(
    `UPDATE cloud_provider_launch_grants SET accepted_estimate_micros = NULL
     WHERE id = (SELECT translation_grant_id FROM transcription_batches WHERE id = $1)`,
    [item.batchId],
  );

function fakeTranscribe() {
  const put = vi.fn(async (): Promise<void> => {});
  const send = vi.fn(async () => undefined);
  const get = vi.fn(async (): Promise<{ status: "running" | "completed" }> => ({
    status: "completed",
  }));
  const recognizer = Object.assign(
    new AwsTranscribeSpeechToTextProvider({
      region: "fixture",
      storageBucket: "fixture-bucket",
      operationStore: savedResults,
      maxPollAttempts: 1,
      transcribeSender: { start: send, get, delete: async () => undefined },
      s3Sender: {
        put,
        delete: async () => undefined,
        get: async () =>
          new TextEncoder().encode(
            JSON.stringify({
              results: {
                language_code: "en",
                items: [
                  {
                    type: "pronunciation",
                    start_time: "0",
                    end_time: "60",
                    alternatives: [{ content: "Hello" }],
                  },
                ],
              },
            }),
          ),
      },
    }),
    {
      checkLanguageSupport: (sourceLanguage: string) => ({
        state: "supported" as const,
        provider: "fixture-transcription",
        operation: "speech_to_text" as const,
        sourceLanguage,
        version: "fixture-v1",
      }),
    },
  );
  return { recognizer, send, get, put };
}

it.each([
  "reserved",
  "staged only",
  "accepted before crash",
  "running",
] as const)(
  "after Off, retries only work Amazon already has (%s)",
  async (stage) => {
    const fake = fakeTranscribe();
    const item = await start(await newSource("en"), ["transcription"]);
    if (stage === "reserved") {
      const begin = control.beginProviderOperation.bind(control);
      vi.spyOn(control, "beginProviderOperation").mockImplementationOnce(
        async (input) => {
          await begin(input);
          throw new Error("Worker stopped after reservation.");
        },
      );
    } else {
      fake.get.mockResolvedValueOnce({ status: "running" });
    }
    try {
      await expect(work(fake)).resolves.toBe("failed");
    } finally {
      vi.restoreAllMocks();
    }
    expect(await held()).toBe(transcriptionMicros);
    if (stage === "staged only" || stage === "accepted before crash") {
      // The last durable write was the upload. Only a status read can
      // distinguish a crash just before Start from one just after it.
      await db.query(
        "UPDATE amazon_transcribe_operations SET state='staged' WHERE work_id=$1",
        [item.jobId],
      );
      if (stage === "staged only")
        fake.get.mockRejectedValueOnce({ name: "NotFoundException" });
    }
    const failed = await read(item);
    const retried = await post(
      `transcription-batches/${item.batchId}/items/${item.id}/retry`,
      { idempotencyKey: randomUUID(), expectedVersion: failed.version },
    );
    expect(retried.status).toBe(200);
    await setPolicy("transcription", "off");
    const outcome = await work(fake);
    const recover = stage === "running" || stage === "accepted before crash";
    expect(fake.send).toHaveBeenCalledTimes(stage === "reserved" ? 0 : 1);
    expect(outcome).toBe(recover ? "processed" : "failed");
    expect(await charged(item, "transcription")).toEqual(
      recover ? [transcriptionMicros] : [],
    );
  },
);

async function retry(item: Item) {
  const failed = await read(item);
  const response = await post(
    `transcription-batches/${item.batchId}/items/${item.id}/retry`,
    { idempotencyKey: randomUUID(), expectedVersion: failed.version },
  );
  expect(response.status).toBe(200);
}

async function stopAfterReservation(item: Item) {
  const begin = control.beginProviderOperation.bind(control);
  const spy = vi
    .spyOn(control, "beginProviderOperation")
    .mockImplementationOnce(async (input) => {
      await begin(input);
      throw new Error("Worker stopped after reservation.");
    });
  try {
    await expect(work()).resolves.toBe("failed");
  } finally {
    spy.mockRestore();
  }
  await retry(item);
}

it("checks Off after a replacement worker stages the audio", async () => {
  const item = await start(await newSource("en"), ["transcription"]);
  await stopAfterReservation(item);
  const fake = fakeTranscribe();
  let saved;
  fake.put.mockImplementationOnce(async () => {
    saved = (
      await app.inject({
        method: "PUT",
        url: `/api/projects/${projectId}/paid-services/transcription`,
        payload: { policy: "off", expectedVersion: 1 },
      })
    ).statusCode;
  });
  const outcome = await work(fake);
  expect(saved).toBe(200);
  expect(fake.send).not.toHaveBeenCalled();
  expect(outcome).toBe("failed");
  expect(await charged(item, "transcription")).toEqual([]);
  expect(await held()).toBe(0);
});

it("recovers the same accepted Start after its reply is lost", async () => {
  const item = await start(await newSource("en"), ["transcription"]);
  const fake = fakeTranscribe();
  fake.send.mockRejectedValueOnce(
    new Error("Connection reset after acceptance"),
  );
  await expect(work(fake)).resolves.toBe("failed");
  await retry(item);
  expect(fake.get).toHaveBeenCalledWith(
    expect.objectContaining({
      jobName: (await savedResults.findForWork(item.jobId!))!.jobName,
    }),
  );
  expect(await held()).toBe(transcriptionMicros);
  await setPolicy("transcription", "off");
  await expect(work(fake)).resolves.toBe("processed");
  expect(fake.send).toHaveBeenCalledTimes(1);
  expect(await charged(item, "transcription")).toEqual([transcriptionMicros]);
  expect(await held()).toBe(0);
});

it("counts the hold when an unclear Start can no longer be recovered", async () => {
  const item = await start(await newSource("en"), ["transcription"]);
  const fake = fakeTranscribe();
  fake.send.mockRejectedValueOnce(new Error("Connection reset"));
  fake.get.mockRejectedValue({ name: "NotFoundException" });
  await expect(work(fake)).resolves.toBe("failed");
  expect(await charged(item, "transcription")).toEqual([transcriptionMicros]);
  expect(await held()).toBe(0);
});

it("charges only the owner while another project finds the accepted job still staged", async () => {
  const fake = fakeTranscribe();
  const source = await newSource("en");
  const first = await start(source, ["transcription"]);
  const accepted = gate();
  const reply = gate();
  fake.send
    .mockImplementationOnce(async () => {
      accepted.open();
      await reply.closed;
      return undefined;
    })
    .mockRejectedValue({ name: "ConflictException" });
  const original = projectId;
  const firstPass = work(fake);
  await accepted.closed;
  try {
    projectId = (await catalog.createProject(owner, { name: "Second" })).id;
    await confirmRightsBasis(catalog, owner, projectId);
    await setPolicy("transcription", "producers");
    const second = await start(await newSource("en", source), [
      "transcription",
    ]);
    await expect(work(fake)).resolves.toBe("processed");
    reply.open();
    await expect(firstPass).resolves.toBe("processed");
    expect(await charged(first, "transcription")).toEqual([
      transcriptionMicros,
    ]);
    expect(await charged(second, "transcription")).toEqual([]);
    expect(await held()).toBe(0);
    expect(fake.send).toHaveBeenCalledTimes(1);
    expect((await savedResults.findForWork(first.jobId!))?.state).toBe(
      "succeeded",
    );
  } finally {
    projectId = original;
    reply.open();
    await firstPass;
  }
});

it("recovers a reused result when the settlement reply is lost", async () => {
  const fake = fakeTranscribe();
  const source = await newSource("en");
  const first = await start(source, services);
  await expect(work(fake)).resolves.toBe("processed");
  wait(1);
  const second = await start(source, ["transcription"]);
  const finish = control.finishProviderOperation.bind(control);
  const spy = vi
    .spyOn(control, "finishProviderOperation")
    .mockImplementationOnce(async (input) => {
      await finish(input);
      throw new Error("Settlement response lost");
    });
  try {
    await expect(work(fake)).resolves.toBe("failed");
  } finally {
    spy.mockRestore();
  }
  expect(await operationState(second, "transcription")).toBe("succeeded");
  await retry(second);
  await setPolicy("transcription", "off");
  await expect(work(fake)).resolves.toBe("processed");
  expect(fake.send).toHaveBeenCalledTimes(1);
  expect(await charged(first, "transcription")).toEqual([transcriptionMicros]);
  expect(await charged(second, "transcription")).toEqual([]);
  expect(await held()).toBe(0);
});

it.each(["running", "staged", "different audio", "missing"] as const)(
  "recovers only an exact legacy operation after Off (%s)",
  async (stage) => {
    const fake = fakeTranscribe();
    const item = await start(await newSource("en"), ["transcription"]);
    fake.get.mockResolvedValueOnce({ status: "running" });
    await expect(work(fake)).resolves.toBe("failed");
    await db.query(
      "UPDATE amazon_transcribe_operations SET work_id=NULL, state=$2 WHERE work_id=$1",
      [
        item.jobId,
        stage === "running" || stage === "different audio"
          ? "running"
          : "staged",
      ],
    );
    await retry(item);
    await setPolicy("transcription", "off");
    if (stage === "missing")
      fake.get.mockRejectedValueOnce({ name: "NotFoundException" });
    const recover = stage === "running" || stage === "staged";
    const outcome = await work({
      ...fake,
      ...(stage === "different audio" ? { audio: "changed audio" } : {}),
    });
    expect(fake.send).toHaveBeenCalledTimes(1);
    expect(fake.put).toHaveBeenCalledTimes(1);
    expect(outcome).toBe(recover ? "processed" : "failed");
    expect(await charged(item, "transcription")).toEqual(
      recover ? [transcriptionMicros] : [],
    );
    if (recover)
      expect(await savedResults.savedResult(item.jobId!)).toBeDefined();
  },
);

it("raises a replacement worker's hold before uploading longer audio", async () => {
  const item = await start(await newSource("en"), ["transcription"]);
  const duration = (seconds: number) =>
    db.query(
      "UPDATE transcription_batch_items SET duration_ms=$1 WHERE job_id=$2",
      [seconds * 1_000, item.jobId],
    );
  await duration(30);
  await stopAfterReservation(item);
  expect(await held()).toBe(300);
  await duration(60);
  const fake = fakeTranscribe();
  let atUpload;
  fake.put.mockImplementationOnce(async () => {
    atUpload = await held();
  });
  await expect(work(fake)).resolves.toBe("processed");
  expect(atUpload).toBe(transcriptionMicros);
  expect(await held()).toBe(0);
  expect(await charged(item, "transcription")).toEqual([transcriptionMicros]);
});

it.each([false, true])(
  "counts the original purchase once when a new job gets the same Amazon transcript (legacy %s)",
  async (legacy) => {
    const fake = fakeTranscribe();
    const source = await newSource("en");
    const first = await start(source, services);
    await expect(work(fake)).resolves.toBe("processed");
    if (legacy)
      await db.query(
        "UPDATE amazon_transcribe_operations SET work_id=NULL WHERE work_id=$1",
        [first.jobId],
      );
    wait(1);
    const second = await start(source, ["transcription"]);
    expect(second.jobId).not.toBe(first.jobId);
    await expect(work(fake)).resolves.toBe("processed");
    expect(fake.send).toHaveBeenCalledTimes(1);
    expect(await charged(first, "transcription")).toEqual([
      transcriptionMicros,
    ]);
    expect(await charged(second, "transcription")).toEqual([]);
    expect(await held()).toBe(0);
    expect(await operationState(second, "transcription")).toBe("succeeded");
  },
);

it("settles at the reserved price even if the provider price changes mid-call", async () => {
  const item = await start(await newSource(), ["translation"]);
  const setRate = (amount: number) =>
    db.query(
      `UPDATE language_service_providers
       SET pricing = jsonb_set(pricing, '{amountMicros}', to_jsonb($1::int))
       WHERE id = 'fixture-translation'`,
      [amount],
    );
  duringTranslation = async () => {
    expect(await held()).toBe(translationMicros);
    await setRate(20);
  };
  try {
    await expect(work(plain)).resolves.toBe("processed");
    expect(await charged(item, "translation")).toEqual([translationMicros]);
    expect(
      (
        await db.query(
          "SELECT pricing_snapshot FROM cloud_provider_usage WHERE operation_id=$1",
          [operationOf(item, "translation")],
        )
      ).rows,
    ).toMatchObject([{ pricing_snapshot: { amountMicros: 10 } }]);
    duringTranslation = undefined;
    const later = await start(await newSource(), ["translation"]);
    await expect(work(plain)).resolves.toBe("processed");
    expect(await charged(later, "translation")).toEqual([
      2 * translationMicros,
    ]);
  } finally {
    await setRate(10);
  }
});

describe("accepting a direct translation estimate", () => {
  it("cannot pay for translation alone when no estimate was available", async () => {
    reportedLanguage = "en";
    const input = await newSource();
    const request = { inputs: [input], ...batchOptions(["translation"]) };
    const review = await post("videos/preflight", request);
    expect(review.status).toBe(200);
    expect(review.body.paidEstimate).toBeNull();
    const refused = await post("transcription-batches", {
      ...request,
      name: "Translation only",
      reviewId: review.body.reviewId,
    });
    if (refused.status === 201) await work();
    expect(paid.translation).toBe(0);
    expect(refused).toMatchObject({
      status: 409,
      body: { error: { code: "paid_estimate_unavailable" } },
    });
  });

  it("withholds a first paid call from an old queued job until a fresh Start", async () => {
    const input = await newSource();
    const old = await start(input, ["translation"]);
    await clearTranslationEstimate(old);

    // Start again before the old job runs. The new acceptance belongs to
    // new work, so it cannot authorize the old job or any of its batch mates.
    wait(1);
    const fresh = await start(input, ["translation"]);
    expect(fresh.jobId).not.toBe(old.jobId);
    await expect(work()).resolves.toBe("processed");
    expect(paid.translation).toBe(0);
    expect(await operationState(old, "translation")).toBeUndefined();
    expect((await read(old)).error).toMatchObject({
      code: "paid_translation_missed",
      message: expect.stringContaining(
        "Paid translation did not run because its cost could not be estimated.",
      ),
    });

    await expect(work()).resolves.toBe("processed");
    expect(paid.translation).toBe(1);
    expect(await englishProvider(fresh)).toBe("fixture-translation");
  });
  it("cannot use a transcription-only estimate for both paid services", async () => {
    reportedLanguage = "en";
    const input = await newSource();
    const request = { inputs: [input], ...batchOptions(services) };
    const review = await post("videos/preflight", request);
    expect(review.status).toBe(200);
    const create = (acceptedEstimateMicros: number) =>
      post("transcription-batches", {
        ...request,
        name: "Both services",
        reviewId: review.body.reviewId,
        acceptedEstimateMicros,
      });
    const refused = await create(transcriptionMicros);
    if (refused.status === 201) await work();
    expect(paid.translation).toBe(0);
    expect(refused).toMatchObject({
      status: 409,
      body: { error: { code: "paid_estimate_changed" } },
    });
    expect(review.body.paidEstimate.estimateMicros).toBe(15_600);
    expect((await create(15_600)).status).toBe(201);
    await expect(work()).resolves.toBe("processed");
    expect(paid).toEqual({ transcription: 1, translation: 1 });
  });

  it.each([["translation"], ["transcription", "translation"]] as const)(
    "reuses a transcript another member published after preflight with %s selected",
    async (...using) => {
      for (const service of using)
        await setPolicy(service, "producers_and_editors");
      const input = await newSource("en");
      const request = {
        inputs: [input],
        ...batchOptions(using),
        sourcePolicy: "prefer-existing",
      };
      const review = await post("videos/preflight", request, true);
      expect(review.status).toBe(200);
      expect(review.body.paidEstimate.estimateMicros).toBe(
        using.length === 1 ? 15_000 : 15_600,
      );
      const free = await start(input, []);
      await expect(work()).resolves.toBe("processed");
      const reused = await post(
        "transcription-batches",
        {
          ...request,
          name: "Reuse a published transcript",
          acceptedEstimateMicros: review.body.paidEstimate.estimateMicros,
          reviewId: review.body.reviewId,
        },
        true,
      );
      expect(reused.status).toBe(201);
      expect(one(reused.body)).toMatchObject({
        state: "ready_for_review",
        activeTranscriptVersionId: (await read(free)).activeTranscriptVersionId,
      });
      expect(
        (
          await db.query(
            "SELECT transcription_grant_id, translation_grant_id FROM transcription_batches WHERE id=$1",
            [reused.body.batch.id],
          )
        ).rows[0],
      ).toEqual({
        transcription_grant_id: null,
        translation_grant_id: null,
      });
      await expect(work()).resolves.toBe("idle");
      expect(paid.translation).toBe(0);
    },
  );
});

describe("paid job recovery by source and service (#1281)", () => {
  const lookup = async (sourceId: string, service: Service) => {
    const response = await app.inject({
      method: "GET",
      url: `/api/projects/${projectId}/paid-service-jobs?sourceId=${sourceId}&service=${service}`,
    });
    expect(response.statusCode).toBe(200);
    return response.json();
  };
  it("recovers a failed paid job and preserves its legitimate Retry", async () => {
    const input = await newSource("en");
    const item = await start(input, ["transcription"]);
    const sourceId = item.catalogVideoId!;
    const fake = fakeTranscribe();
    fake.send.mockRejectedValueOnce(
      new Error("Connection reset after acceptance"),
    );
    await expect(work(fake)).resolves.toBe("failed");
    expect(await lookup(sourceId, "transcription")).toMatchObject({
      blocksStart: true,
      job: {
        id: item.id,
        jobId: item.jobId,
        state: "failed",
        error: { retryable: true },
      },
    });
    await retry(item);
    expect(await lookup(sourceId, "transcription")).toMatchObject({
      blocksStart: true,
      job: { id: item.id, jobId: item.jobId, state: "queued" },
    });
    await expect(work(fake)).resolves.toBe("processed");
    expect(fake.send).toHaveBeenCalledTimes(1);
    expect(await charged(item, "transcription")).toEqual([transcriptionMicros]);
  });
  it("allows Start after canceling the worker's unpaid language question", async () => {
    reportedLanguage = undefined;
    const input = await newSource(null);
    const payload = {
      name: "Paid transcription needing language confirmation",
      inputs: [input],
      acceptedEstimateMicros: 1_000_000,
      ...batchOptions(["transcription"]),
      sourcePolicy: "prefer-existing",
      submissionId: randomUUID(),
    };
    const first = await post("transcription-batches", payload);
    expect(first.status).toBe(201);
    const item = one(first.body);
    const sourceId = item.catalogVideoId!;
    expect(item.jobId).toBeDefined();
    await expect(work()).resolves.toBe("actionable");
    expect(await lookup(sourceId, "transcription")).toMatchObject({
      blocksStart: true,
      job: { id: item.id, state: "needs_language_confirmation" },
    });
    expect(paid.transcription).toBe(0);
    const fresh = { ...payload, submissionId: randomUUID() };
    expect((await post("transcription-batches", fresh)).status).toBe(409);
    await cancel(item);
    expect(await lookup(sourceId, "transcription")).toMatchObject({
      blocksStart: false,
      job: { id: item.id, state: "canceled" },
    });
    const second = await post("transcription-batches", fresh);
    expect(second.status).toBe(201);
    const next = one(second.body);
    expect(next.id).not.toBe(item.id);
    expect(next.state).toBe("needs_language_confirmation");
    expect(await lookup(sourceId, "transcription")).toMatchObject({
      blocksStart: true,
      job: { id: next.id },
    });
    expect(paid.transcription).toBe(0);
    await catalog.confirmProjectVideoLanguageDecision(
      owner,
      projectId,
      sourceId,
      {
        idempotencyKey: randomUUID(),
        expectedDecisionVersion:
          next.languageGate?.decision?.decisionVersion ?? 0,
        resolvedLanguage: "en",
        basis: "user_confirmation",
        batchItemId: next.id,
        expectedBatchItemVersion: next.version,
      },
    );
    const resumed = await read(next);
    expect(resumed.jobId).toBeDefined();
    await expect(work()).resolves.toBe("processed");
    expect(paid.transcription).toBe(1);
    expect(await charged(resumed, "transcription")).toEqual([
      transcriptionMicros,
    ]);
  });

  it("allows a fresh Start after canceling paid work awaiting an answer", async () => {
    const input = await newSource("fr");
    const payload = {
      name: "Paid transcription awaiting an answer",
      inputs: [input],
      acceptedEstimateMicros: 1_000_000,
      ...batchOptions(["transcription"]),
      submissionId: randomUUID(),
    };
    const first = await post("transcription-batches", payload);
    expect(first.status).toBe(201);
    const item = one(first.body);
    const sourceId = item.catalogVideoId!;
    await expect(work()).resolves.toBe("actionable");
    expect(await lookup(sourceId, "transcription")).toMatchObject({
      blocksStart: true,
      job: { id: item.id, state: "blocked" },
    });
    const fresh = { ...payload, submissionId: randomUUID() };
    expect((await post("transcription-batches", fresh)).status).toBe(409);
    await cancel(item);
    expect(await lookup(sourceId, "transcription")).toMatchObject({
      blocksStart: false,
      job: { id: item.id, state: "canceled" },
    });
    const next = await post("transcription-batches", fresh);
    expect(next.status).toBe(201);
    const resumed = one(next.body);
    expect(resumed.id).not.toBe(item.id);
    expect((await lookup(sourceId, "transcription")).blocksStart).toBe(true);
    const replay = await post("transcription-batches", fresh);
    expect(replay.status).toBe(201);
    expect(one(replay.body).id).toBe(resumed.id);
    // The already paid original can be reused; admission never buys it again.
    expect(paid.transcription).toBe(1);
    expect(await charged(item, "transcription")).toEqual([transcriptionMicros]);
    expect(await work()).toBe("idle");
    expect(paid.transcription).toBe(1);
  });
  it.each(["received", "dropped"] as const)(
    "recovers the same paid job after a %s Start response without paying twice",
    async (reply) => {
      const input = await newSource();
      const sourceId = (
        await db.query<{ id: string }>(
          "SELECT id FROM videos WHERE youtube_video_id=$1",
          [input],
        )
      ).rows[0]!.id;
      expect(await lookup(sourceId, "translation")).toEqual({
        job: null,
        blocksStart: false,
      });
      const payload = {
        name: "Paid translation",
        inputs: [input],
        acceptedEstimateMicros: 1_000_000,
        ...batchOptions(["translation"]),
        submissionId: randomUUID(),
      };
      const response = await post("transcription-batches", payload);
      expect(response.status).toBe(201);
      // A dropped response supplies no receipt to the next page. It recovers
      // by source and service alone, exactly as the successful-response reload.
      const prior = await lookup(sourceId, "translation");
      expect(prior).toMatchObject({
        blocksStart: true,
        job: { catalogVideoId: sourceId, state: "queued" },
      });
      const item: Item = prior.job;
      if (reply === "received")
        expect(item.jobId).toBe(one(response.body).jobId);
      const replay = await post("transcription-batches", payload);
      expect(replay.status).toBe(201);
      expect(one(replay.body).jobId).toBe(item.jobId);
      const stale = () =>
        post("transcription-batches", {
          ...payload,
          submissionId: randomUUID(),
        });
      expect((await stale()).status).toBe(409);
      await expect(work()).resolves.toBe("processed");
      expect(await lookup(sourceId, "translation")).toMatchObject({
        blocksStart: true,
        job: { id: item.id, jobId: item.jobId, state: "ready_for_review" },
      });
      wait(1);
      const other = await start(input, ["transcription"]);
      expect(other.jobId).not.toBe(item.jobId);
      expect(await lookup(sourceId, "transcription")).toMatchObject({
        job: { jobId: other.jobId },
      });
      expect(await lookup(sourceId, "translation")).toMatchObject({
        job: { jobId: item.jobId },
      });
      expect((await stale()).status).toBe(409);
      // The new job paid for French speech, but did not authorize English
      // translation. The worker keeps its original and asks for a decision.
      await expect(work()).resolves.toBe("actionable");
      await expect(work()).resolves.toBe("idle");
      expect(await lookup(sourceId, "translation")).toMatchObject({
        blocksStart: true,
        job: { id: item.id, jobId: item.jobId, state: "ready_for_review" },
      });
      expect(paid.translation).toBe(1);
      expect(await charged(item, "translation")).toEqual([translationMicros]);
      expect(paid.transcription).toBe(1);
      expect(await charged(other, "transcription")).toEqual([
        transcriptionMicros,
      ]);
    },
  );
});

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
    await clearTranslationEstimate(item);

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

describe("a finished paid translation that was not saved (#1022)", () => {
  const changeProject = async (command: "archive" | "restore") =>
    catalog.changeProjectState(owner, projectId, command, {
      expectedVersion: (await catalog.getProject(owner, projectId)).version,
      idempotencyKey: randomUUID(),
    });

  it("is used after the project was archived before the save, then restored", async () => {
    duringTranslation = () => changeProject("archive");
    const item = await start(await newSource(), ["translation"]);
    await expect(work()).resolves.not.toBe("processed");
    expect(await charged(item, "translation")).toEqual([translationMicros]);

    duringTranslation = undefined;
    await changeProject("restore");
    wait(3);
    // The free translator is there, and must not replace what was paid for.
    await expect(work()).resolves.toBe("processed");
    expect(paid.translation).toBe(1);
    expect(await charged(item, "translation")).toEqual([translationMicros]);
    expect(await englishProvider(item)).toBe("fixture-translation");
  });

  it("is returned when only the reply was lost, though the source is uploaded again", async () => {
    const item = await start(await newSource(), ["translation"]);
    const first = cutOff("/translate");
    await expect(work({ fetcher: first.fetcher })).resolves.toBe("lease-lost");
    wait(3);
    await expect(work()).resolves.toBe("processed");
    expect(paid.translation).toBe(1);
    expect(await charged(item, "translation")).toEqual([translationMicros]);
    expect(await englishProvider(item)).toBe("fixture-translation");
  });

  it("is asked for again at once when one reply is lost", async () => {
    const item = await start(await newSource(), ["translation"]);
    let lost = 0;
    await expect(
      work({
        fetcher: async (url, init) => {
          const response = await inject(url, init);
          if (String(url).endsWith("/translate") && ++lost === 1)
            throw new TypeError("fetch failed");
          return response;
        },
      }),
    ).resolves.toBe("processed");
    expect(lost).toBe(2);
    expect(paid.translation).toBe(1);
    expect(await charged(item, "translation")).toEqual([translationMicros]);
    expect(await englishProvider(item)).toBe("fixture-translation");
  });

  it("is kept, not replaced by the free translator, when saving it fails", async () => {
    const item = await start(await newSource(), ["translation"]);
    const put = objects.put.bind(objects);
    const store = vi.spyOn(objects, "put").mockImplementation((input) => {
      if (input.key.includes("english")) throw new Error("Storage is down.");
      return put(input);
    });
    try {
      await expect(work()).resolves.toBe("failed");
    } finally {
      store.mockRestore();
    }
    const failed = await read(item);
    expect(failed).toMatchObject({ state: "failed" });
    expect(failed.error).toMatchObject({ retryable: true });
    const retried = await post(
      `transcription-batches/${item.batchId}/items/${item.id}/retry`,
      { idempotencyKey: randomUUID(), expectedVersion: failed.version },
    );
    expect(retried.status).toBe(200);
    await expect(work()).resolves.toBe("processed");
    expect(paid.translation).toBe(1);
    expect(await charged(item, "translation")).toEqual([translationMicros]);
    expect(await englishProvider(item)).toBe("fixture-translation");
  });

  it("settles and recovers an already-started translation without a confirmed basis", async () => {
    const item = await start(await newSource(), ["translation"]);
    const put = objects.put.bind(objects);
    const store = vi.spyOn(objects, "put").mockImplementation((input) => {
      if (input.key.includes("english")) throw new Error("Storage is down.");
      return put(input);
    });
    const setVersion = (version: number) =>
      db.query("UPDATE projects SET rights_basis_version = $1 WHERE id = $2", [
        version,
        projectId,
      ]);
    // Simulate a provider call started before the rights migration. The
    // current schema requires confirmation to start a call through the API.
    duringTranslation = () => setVersion(0);
    try {
      await expect(work()).resolves.toBe("failed");
      expect(
        await catalog.getProjectRightsBasis(owner, projectId),
      ).toMatchObject({
        state: "not_confirmed",
        version: 0,
      });
      expect(await charged(item, "translation")).toEqual([translationMicros]);
      store.mockRestore();
      const failed = await read(item);
      const retried = await post(
        `transcription-batches/${item.batchId}/items/${item.id}/retry`,
        { idempotencyKey: randomUUID(), expectedVersion: failed.version },
      );
      expect(retried.status).toBe(200);
      await expect(work()).resolves.toBe("processed");
      expect(paid.translation).toBe(1);
      expect(await charged(item, "translation")).toEqual([translationMicros]);
      expect(await englishProvider(item)).toBe("fixture-translation");
    } finally {
      store.mockRestore();
      await setVersion(1);
    }
  });

  /** What Research would hand this worker for the job it holds. */
  const paidResult = async (
    item: Item,
    body: { attempt: number; sourceArtifact: { sha256: string } },
  ) => {
    const { rows } = await db.query<{ grant_id: string }>(
      "SELECT translation_grant_id AS grant_id FROM transcription_batches WHERE id=$1",
      [item.batchId],
    );
    return control.readPaidTranslation({
      operationId: operationOf(item, "translation"),
      grantId: rows[0]!.grant_id,
      jobId: item.jobId!,
      attempt: body.attempt,
      workerId: owner.userId,
      sourceSha256: body.sourceArtifact.sha256,
      targetLanguage: "en",
    });
  };

  it.each(["saved", "only paid for"] as const)(
    "conflicts with a different source and is hidden from a removed person when %s",
    async (stage) => {
      if (stage === "only paid for")
        duringTranslation = () => changeProject("archive");
      const item = await start(await newSource(), ["translation"]);
      await work({ ...plain, fetcher: cutOff("/translate").fetcher });
      if (stage === "only paid for") {
        await vi.waitFor(async () =>
          expect(await operationState(item, "translation")).toBe("succeeded"),
        );
        await changeProject("restore");
      }
      duringTranslation = undefined;
      wait(3);
      const answers: Array<{ status: number; body: string }> = [];
      const ask = async (url: string | URL | Request, body: object) => {
        const response = await inject(url as string, {
          body: JSON.stringify(body),
        });
        answers.push({ status: response.status, body: await response.text() });
      };
      await expect(
        work({
          fetcher: async (url, init) => {
            const path = new URL(String(url)).pathname;
            if (path.endsWith("/translate") && answers.length === 0) {
              const body = JSON.parse(String(init?.body));
              // Another transcript of the same video, uploaded the same way.
              const stored = await objects.get(body.sourceArtifact.objectKey);
              const other = JSON.parse(new TextDecoder().decode(stored!.bytes));
              other.segments[0].text = "Bonsoir.";
              const bytes = new TextEncoder().encode(JSON.stringify(other));
              const sha256 = createHash("sha256").update(bytes).digest("hex");
              const { versionId } = await objects.put({
                key: body.sourceArtifact.objectKey,
                contentType: "application/json",
                bytes,
                sha256,
              });
              await ask(url as string, {
                ...body,
                sourceArtifact: {
                  ...body.sourceArtifact,
                  objectVersionId: versionId,
                  byteSize: bytes.byteLength,
                  sha256,
                },
              });
              const paidFor = () => paidResult(item, body);
              expect(await paidFor()).toBeDefined();
              // Removed from the project, still holding the job.
              const { rows } = await db.query<{
                role: string;
                created_at: Date;
              }>(
                "DELETE FROM project_members WHERE project_id=$1 RETURNING role, created_at",
                [projectId],
              );
              await ask(url as string, body);
              expect(await paidFor()).toBeUndefined();
              await db.query(
                `INSERT INTO project_members (project_id, user_id, role, created_at)
                 VALUES ($1, $2, $3, $4)`,
                [projectId, owner.userId, rows[0]!.role, rows[0]!.created_at],
              );
            }
            return inject(url, init);
          },
        }),
      ).resolves.toBe("processed");
      expect(answers.map(({ status }) => status)).toEqual([409, 403]);
      for (const { body } of answers)
        expect(body).not.toContain("English from");
      expect(paid.translation).toBe(1);
      expect(await charged(item, "translation")).toEqual([translationMicros]);
      expect(await englishProvider(item)).toBe("fixture-translation");
    },
  );
});

describe("a canceled paid transcription whose worker never settles it (#1023)", () => {
  /** Cancels while the provider works, then loses the worker one way. */
  const cancelWhileRunning = async (
    item: Item,
    how: "reply lost" | "app quits",
  ) => {
    let canceled = false;
    const fetcher: typeof fetch = async (url, init) => {
      if (!canceled) return inject(url, init);
      if (how === "reply lost") await inject(url, init);
      throw new TypeError("fetch failed");
    };
    await expect(
      work({
        fetcher,
        duringTranscription: async (signal) => {
          await cancel(item);
          canceled = true;
          await aborted(signal);
        },
      }),
    ).resolves.toBe("lease-lost");
  };

  it.each(["reply lost", "app quits"] as const)(
    "is recorded as spent once after the %s, and the video can be started as paid again",
    async (how) => {
      const input = await newSource("en");
      const item = await start(input, ["transcription"]);
      await cancelWhileRunning(item, how);
      expect(await held()).toBe(transcriptionMicros);

      // The worker's hold has expired, and any worker asks for work.
      wait(3);
      await expect(work()).resolves.toBe("idle");
      expect((await read(item)).state).toBe("canceled");
      // It is not settled over a worker that may still report the real cost.
      expect(await held()).toBe(transcriptionMicros);

      const again = await start(input, ["transcription"]);
      expect(again).toMatchObject({ state: "queued" });
      expect(again.jobId).not.toBe(item.jobId);
      wait(6);
      await expect(work()).resolves.toBe("processed");
      expect(paid.transcription).toBe(2);
      expect((await read(again)).state).toBe("ready_for_review");

      await expect(work()).resolves.toBe("idle");
      expect(await operationState(item, "transcription")).toBe("canceled");
      expect(await charged(item, "transcription")).toEqual([
        transcriptionMicros,
      ]);
      expect(await charged(again, "transcription")).toEqual([
        transcriptionMicros,
      ]);
      expect(await held()).toBe(0);

      // The lost worker reporting much later changes nothing.
      await control.finishProviderOperation({
        operationId: item.jobId!,
        attempt: 1,
        state: "canceled",
        cleanup: "completed",
        billed: true,
        quantity: 60,
      });
      expect(await charged(item, "transcription")).toHaveLength(1);
    },
  );

  it("frees the held money when a new paid Start comes before any worker", async () => {
    const input = await newSource("en");
    const item = await start(input, ["transcription"]);
    await cancelWhileRunning(item, "reply lost");
    wait(6);
    const again = await start(input, ["transcription"]);
    expect(again.jobId).not.toBe(item.jobId);
    expect(await held()).toBe(0);
    expect(await charged(item, "transcription")).toEqual([transcriptionMicros]);
  });

  it("cannot begin paid work once it is canceled", async () => {
    const item = await start(await newSource("en"), ["transcription"]);
    await cancel(item);
    const { rows } = await db.query<{ grant_id: string }>(
      "SELECT transcription_grant_id AS grant_id FROM transcription_batches WHERE id=$1",
      [item.batchId],
    );
    await expect(
      control.beginProviderOperation({
        operationId: item.jobId!,
        jobId: item.jobId!,
        projectId,
        providerId: "fixture-transcription",
        service: "transcription",
        grantId: rows[0]!.grant_id,
        attempt: 1,
        policySnapshot: {},
        inputMode: "direct_upload",
        estimatedQuantity: 60,
        quantityMeasured: true,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await operationState(item, "transcription")).toBeUndefined();
  });

  it("still records a charge a worker reports after its work was settled as free", async () => {
    const item = await start(await newSource("en"), ["transcription"]);
    await expect(
      work({
        duringTranscription: async () => {
          throw new Error("Still running at the provider.");
        },
      }),
    ).resolves.toBe("failed");
    const settle = (billed: boolean) =>
      control.finishProviderOperation({
        operationId: item.jobId!,
        attempt: 1,
        state: "canceled",
        cleanup: "completed",
        ...(billed ? { billed: true, quantity: 60 } : {}),
      });
    await settle(false);
    expect(await charged(item, "transcription")).toEqual([]);
    for (const _ of [1, 2]) await settle(true);
    expect(await charged(item, "transcription")).toEqual([transcriptionMicros]);
  });
});
