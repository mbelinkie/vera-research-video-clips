// #1281: both real apps, real Chromium, real shared catalog and worker.
// Only source media, metadata and provider transports are synthetic. No keys,
// external network, paid provider or actual money is needed.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  deterministicProviderOperationId,
  LanguageServiceControlPlane,
} from "@research-video/catalog/language-services";
import { type CreateTranscriptionBatchResponse } from "@research-video/contracts";
import type { SpeechToTextProvider } from "@research-video/providers";
import {
  AwsTranscribeSpeechToTextProvider,
  DatabaseAwsTranscribeOperationStore,
} from "@research-video/providers/speech-aws-transcribe";
import { normalizeGeneratedTranscript } from "@research-video/transcript";
import { createCloudSpeechToTextResolver } from "../../apps/worker/src/cloud-speech.ts";
import {
  createTranscriptPipelineExecutor,
  HttpTranscriptPublicationClient,
} from "../../apps/worker/src/pipeline.ts";
import { HttpClaimedTranslationClient } from "../../apps/worker/src/translation-cloud.ts";
import {
  ClaimingTranscriptionWorker,
  HttpTranscriptionWorkerControlPlane,
} from "../../apps/worker/src/worker.ts";
import { confirmRightsBasis } from "../../tests/fixtures/rights-basis.ts";
import { canRunStack, startStack, type SignedIn, type Stack } from "./stack.ts";

type Service = "transcription" | "translation";
type Item = CreateTranscriptionBatchResponse["items"][number];
const services = ["transcription", "translation"] as const;
const provider = (service: Service) => "fixture-" + service;
const job = (page: Page) => page.locator("[data-paid-job]");
const act = (page: Page, action: string) =>
  job(page).locator('[data-paid-act="' + action + '"]');
const mode = (page: Page, state: string) =>
  job(page)
    .locator('[data-paid-mode="' + state + '"]')
    .waitFor();

describe.skipIf(!canRunStack)(
  "paid-job recovery through both real apps (#1281)",
  () => {
    let stack: Stack;
    let browser: Browser;
    let owner: SignedIn;
    let control: LanguageServiceControlPlane;
    let saved: DatabaseAwsTranscribeOperationStore;
    let root: string;
    let sourceNumber = 0;
    const languages = new Map<string, "en" | "fr">();
    // At the stand-in transport boundary, dispatch and accepted charge are
    // separate observations from the application's durable usage ledger.
    const dispatches: Service[] = [];
    const charges: Service[] = [];
    const contexts: BrowserContext[] = [];
    let loseProviderReply = false;

    function accept(service: Service) {
      dispatches.push(service);
      charges.push(service);
    }
    const counts = () => ({
      transcription: dispatches.filter((service) => service === "transcription")
        .length,
      translation: dispatches.filter((service) => service === "translation")
        .length,
    });
    const chargeCounts = () => ({
      transcription: charges.filter((service) => service === "transcription")
        .length,
      translation: charges.filter((service) => service === "translation")
        .length,
    });
    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), "vera-paid-pair-"));
      stack = await startStack(undefined, undefined, {
        paidServices: async (database) => {
          control = new LanguageServiceControlPlane(database);
          saved = new DatabaseAwsTranscribeOperationStore(database);
          await control.synchronizeDeployedProviders(
            services.map((service) => ({
              id: provider(service),
              service,
              displayName: "Synthetic " + service,
              adapterContractVersion: 1,
              configurationRevision: "fixture-v1",
              capabilityRevision: "fixture-v1",
              supportedLanguages: [],
              inputModes: [
                service === "transcription" ? "direct_upload" : "text_segments",
              ],
              disclosure: {
                version: 1,
                title: "Synthetic only",
                summary: "Synthetic inputs only.",
                dataCategories: [
                  service === "transcription"
                    ? "audio_media"
                    : "transcript_text",
                ],
                publishedAt: "2026-08-26T12:00:00.000Z",
              },
              pricing: {
                currency: "USD",
                unit:
                  service === "transcription" ? "audio_seconds" : "characters",
                amountMicros: 10,
                quantity: 1,
                effectiveAt: "2026-08-26T12:00:00.000Z",
              },
              state: "enabled",
            })),
          );
          await database.query(
            "UPDATE language_service_providers SET state='enabled' WHERE id IN ($1,$2)",
            services.map(provider),
          );
          expect(
            (await control.listEnabledProviders())
              .map((entry) => entry.id)
              .sort(),
          ).toEqual(services.map(provider).sort());
          return {
            languageServices: control,
            videoMetadataProvider: {
              resolve: async (videoId) => {
                const sourceLanguage = languages.get(videoId);
                if (!sourceLanguage) throw new Error("Not a synthetic source");
                return {
                  videoId,
                  title: "Synthetic paid source",
                  channel: "Synthetic",
                  durationMs: 60_000,
                  sourceLanguage,
                };
              },
            },
            translationProvider: {
              translate: async (input) => {
                accept("translation");
                return {
                  provider: provider("translation"),
                  segments: input.segments.map((segment) => ({
                    sourceSegmentId: segment.id,
                    text: "Hello from the synthetic translator.",
                  })),
                };
              },
            },
          };
        },
      });
      owner = await stack.signIn("owner");
      // Prove that the worker transport is not a browser-session bypass.
      const claimPath = "/api/transcription-jobs/claim";
      const claim = { executionLocation: "local", leaseSeconds: 120 };
      expect((await stack.call(owner, "POST", claimPath, claim)).status).toBe(
        404,
      );
      expect(
        (
          await fetch(stack.workerHttp!.baseUrl + claimPath, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(claim),
          })
        ).status,
      ).toBe(401);
      const actor = stack.actor("owner", owner);
      await confirmRightsBasis(stack.catalog, actor, stack.projectId);
      for (const service of services)
        await stack.catalog.updateProjectPaidService(
          actor,
          stack.projectId,
          service,
          { policy: "producers", expectedVersion: 0 },
        );
      await stack.catalog.updateProjectPaidServiceLimit(
        actor,
        stack.projectId,
        { limitMicros: 1_000_000, expectedVersion: 0 },
      );
      const executablePath = process.env.VERA_CHROMIUM_PATH;
      browser = await chromium.launch(executablePath ? { executablePath } : {});
    }, 120_000);
    afterEach(async () => {
      for (const context of contexts.splice(0)) await context.close();
    });
    afterAll(async () => {
      await browser?.close();
      await stack?.stop();
      if (root) await rm(root, { recursive: true, force: true });
    }, 60_000);

    async function source(language: "en" | "fr") {
      const youtubeVideoId = "Pair" + String(++sourceNumber).padStart(7, "0");
      languages.set(youtubeVideoId, language);
      const actor = stack.actor("owner", owner);
      const video = await stack.catalog.addVideo(actor, stack.projectId, {
        youtubeVideoId,
        canonicalUrl: "https://www.youtube.com/watch?v=" + youtubeVideoId,
        title: "Synthetic paid source " + sourceNumber,
        durationMs: 60_000,
      });
      await stack.catalog.confirmProjectVideoLanguageDecision(
        actor,
        stack.projectId,
        video.id,
        {
          idempotencyKey: randomUUID(),
          expectedDecisionVersion: 0,
          resolvedLanguage: language,
          basis: "user_confirmation",
        },
      );
      return video.id;
    }
    const base = () => "/api/projects/" + stack.projectId;
    async function lookup(sourceId: string, service: Service) {
      const response = await stack.call(
        owner,
        "GET",
        base() +
          "/paid-service-jobs?" +
          new URLSearchParams({ sourceId, service }),
      );
      expect(response.status).toBe(200);
      return (await response.json()) as {
        job: Item | null;
        blocksStart: boolean;
      };
    }
    async function openPanel(page: Page) {
      await page.locator('#next-frame[data-state="ready"]').waitFor();
      await page.locator("[data-gear]").click();
      await page.locator('[data-set-nav="paid"]').click();
    }
    async function open() {
      stack.next.who = "owner";
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
      contexts.push(context);
      await context.route("**/*", (route) =>
        route
          .request()
          .url()
          .startsWith(stack.origin + "/")
          ? route.continue()
          : route.abort(),
      );
      const page = await context.newPage();
      await page.goto(stack.origin + "/p/" + stack.projectId + "/authoring");
      await openPanel(page);
      return page;
    }
    async function choose(page: Page, sourceId: string, service: Service) {
      await page
        .locator("[data-paid-source]:not(:disabled)")
        .selectOption(sourceId);
      await page.locator("[data-paid-service]").selectOption(service);
    }
    async function prepare(page: Page, sourceId: string, service: Service) {
      await choose(page, sourceId, service);
      await mode(page, "can");
      await act(page, "online").click();
      await mode(page, "confirm");
      await expect
        .poll(() => job(page).innerText())
        .toContain("Synthetic inputs only.");
    }
    const startPath = () => base() + "/transcription-batches";
    const startReply = (page: Page) =>
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === startPath() &&
          response.request().method() === "POST",
      );
    async function start(page: Page) {
      const reply = startReply(page);
      await act(page, "start").click();
      const response = await reply;
      expect(response.status()).toBe(201);
      const batch = (await response.json()) as CreateTranscriptionBatchResponse;
      expect(batch.items).toHaveLength(1);
      return batch.items[0]!;
    }
    async function recover(
      page: Page,
      sourceId: string,
      service: Service,
      item: Item,
      state: string,
    ) {
      await page.reload();
      await openPanel(page);
      const receipt = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === base() + "/paid-service-jobs" &&
          url.searchParams.get("sourceId") === sourceId &&
          url.searchParams.get("service") === service &&
          response.status() === 200
        );
      });
      await choose(page, sourceId, service);
      expect(await (await receipt).json()).toMatchObject({
        blocksStart: true,
        job: { id: item.id, jobId: item.jobId, catalogVideoId: sourceId },
      });
      await mode(page, state);
      expect(await job(page).innerText()).toContain("existing paid job");
      expect(await act(page, "start").count()).toBe(0);
      expect(await act(page, "online").count()).toBe(0);
    }
    async function runWorker(language: "en" | "fr") {
      const workerHttp = stack.workerHttp!;
      const http = {
        ...workerHttp,
        fetcher: (async (url, init) => {
          const target = new URL(String(url));
          if (
            target.origin !== workerHttp.baseUrl ||
            !target.pathname.startsWith("/api/transcription-jobs/") ||
            init?.method !== "POST"
          )
            throw new Error(
              "Worker attempted non-fixture transport: " + target.pathname,
            );
          return fetch(target, { ...init, redirect: "error" });
        }) as typeof fetch,
      };
      const recognize = (id: string): SpeechToTextProvider => ({
        detectLanguage: async () => language,
        checkLanguageSupport: (sourceLanguage) => ({
          state: "supported",
          provider: id,
          operation: "speech_to_text",
          sourceLanguage,
          version: "fixture-v1",
        }),
        transcribe: async ({ videoId }) =>
          normalizeGeneratedTranscript({
            videoId,
            language,
            provider: id,
            model: "synthetic",
            segments: [
              {
                startMs: 0,
                endMs: 60_000,
                text: language === "fr" ? "Bonjour." : "Hello.",
              },
            ],
          }),
      });
      // A real durable AWS adapter with *all* transports replaced, including S3.
      // The accepted start can lose its reply; get recovers the same remote job.
      const asr = Object.assign(
        new AwsTranscribeSpeechToTextProvider({
          region: "fixture",
          storageBucket: "fixture-bucket",
          operationStore: saved,
          maxPollAttempts: 1,
          transcribeSender: {
            start: async () => {
              accept("transcription");
              if (loseProviderReply) {
                loseProviderReply = false;
                throw new Error("Synthetic connection reset after acceptance");
              }
            },
            get: async () => ({ status: "completed" as const }),
            delete: async () => undefined,
          },
          s3Sender: {
            put: async () => undefined,
            delete: async () => undefined,
            get: async () =>
              new TextEncoder().encode(
                JSON.stringify({
                  results: {
                    language_code: language,
                    items: [
                      {
                        type: "pronunciation",
                        start_time: "0",
                        end_time: "60",
                        alternatives: [
                          { content: language === "fr" ? "Bonjour" : "Hello" },
                        ],
                      },
                    ],
                  },
                }),
              ),
          },
        }),
        {
          checkLanguageSupport: recognize(provider("transcription"))
            .checkLanguageSupport!,
        },
      );
      return new ClaimingTranscriptionWorker(
        new HttpTranscriptionWorkerControlPlane({
          ...http,
          executionLocation: "local",
        }),
        createTranscriptPipelineExecutor({
          scratchRoot: root,
          publication: new HttpTranscriptPublicationClient(http),
          media: {
            acquireAuthorizedSource: async (videoId, scratch) => {
              if (!languages.has(videoId))
                throw new Error("Not a synthetic source");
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
            database: stack.database,
            operations: control,
            defaultRegion: "fixture",
            resolveProvider: (id) => {
              if (id !== provider("transcription"))
                throw new Error("Not a synthetic provider");
              return asr;
            },
            savedResult: (id) => saved.savedResult(id),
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
        }),
      ).runOnce();
    }
    async function exactlyOne(
      item: Item,
      service: Service,
      before: ReturnType<typeof counts>,
    ) {
      const expected = { ...before, [service]: before[service] + 1 };
      expect(counts()).toEqual(expected);
      expect(chargeCounts()).toEqual(expected);
      const operation =
        service === "transcription"
          ? item.jobId!
          : deterministicProviderOperationId(
              item.jobId!,
              "translation",
              provider(service),
            );
      const { rows } = await stack.database.query<{ micros: string }>(
        "SELECT estimated_cost_micros AS micros FROM cloud_provider_usage WHERE operation_id=$1",
        [operation],
      );
      expect(rows).toHaveLength(1);
      expect(Number(rows[0]!.micros)).toBeGreaterThan(0);
      expect(await runWorker(service === "translation" ? "fr" : "en")).toBe(
        "idle",
      );
      expect(counts()).toEqual(expected);
      expect(chargeCounts()).toEqual(expected);
    }

    it.each(["received", "dropped"] as const)(
      "recovers a %s Start reply after reload and pays once",
      async (reply) => {
        const before = counts();
        const sourceId = await source("en");
        const page = await open();
        await prepare(page, sourceId, "transcription");
        let item: Item;
        if (reply === "received") {
          item = await start(page);
          await mode(page, "running");
        } else {
          let arrived:
            | { status: number; batch: CreateTranscriptionBatchResponse }
            | undefined;
          await page.route(
            "**/transcription-batches",
            async (route) => {
              const response = await route.fetch();
              arrived = {
                status: response.status(),
                batch: await response.json(),
              };
              // The write reached Research, but this page receives neither the reply
              // nor a same-page recovery. Only a new page can recover the receipt.
              await page.route(
                "**/paid-service-jobs?*",
                (lookupRoute) => lookupRoute.abort(),
                { times: 1 },
              );
              await route.abort();
            },
            { times: 1 },
          );
          await act(page, "start").click();
          await mode(page, "lookup-error");
          expect(arrived?.status).toBe(201);
          expect(arrived?.batch.items).toHaveLength(1);
          item = arrived!.batch.items[0]!;
        }
        await recover(page, sourceId, "transcription", item, "running");
        expect(await runWorker("en")).toBe("processed");
        await recover(page, sourceId, "transcription", item, "done");
        await exactlyOne(item, "transcription", before);
      },
      60_000,
    );

    it("rejects a stale second tab without a second dispatch or charge", async () => {
      const before = counts();
      const sourceId = await source("fr");
      const stale = await open();
      await prepare(stale, sourceId, "translation");
      const other = await open();
      await prepare(other, sourceId, "translation");
      const item = await start(other);
      await mode(other, "running");
      const response = startReply(stale);
      await act(stale, "start").click();
      expect((await response).status()).toBe(409);
      await mode(stale, "running");
      expect(await act(stale, "start").count()).toBe(0);
      expect(await runWorker("fr")).toBe("processed");
      await recover(stale, sourceId, "translation", item, "done");
      await exactlyOne(item, "translation", before);
    }, 60_000);

    it("does not hide the first paid service behind a newer different service", async () => {
      const before = counts();
      const sourceId = await source("fr");
      const page = await open();
      await prepare(page, sourceId, "translation");
      const first = await start(page);
      expect(await runWorker("fr")).toBe("processed");
      await recover(page, sourceId, "translation", first, "done");
      await exactlyOne(first, "translation", before);
      const afterFirst = counts();
      await prepare(page, sourceId, "transcription");
      const second = await start(page);
      expect(second.jobId).not.toBe(first.jobId);
      await recover(page, sourceId, "translation", first, "done");
      expect(await runWorker("fr")).toBe("actionable");
      expect(await lookup(sourceId, "transcription")).toMatchObject({
        job: { id: second.id },
      });
      await recover(page, sourceId, "translation", first, "done");
      await exactlyOne(second, "transcription", afterFirst);
      expect(await lookup(sourceId, "translation")).toMatchObject({
        job: { id: first.id },
      });
    }, 60_000);

    it("preserves a legitimate retry of failed paid work", async () => {
      const before = counts();
      const sourceId = await source("en");
      const page = await open();
      await prepare(page, sourceId, "transcription");
      const item = await start(page);
      loseProviderReply = true;
      expect(await runWorker("en")).toBe("failed");
      await recover(page, sourceId, "transcription", item, "stopped");
      const failed = (await lookup(sourceId, "transcription")).job!;
      expect(failed.error).toMatchObject({ retryable: true });
      // The panel explicitly directs a blocking failed job to Research for
      // recovery; it must not offer another Start with a new paid identity.
      const retry = await stack.call(
        owner,
        "POST",
        startPath() + "/" + item.batchId + "/items/" + item.id + "/retry",
        {
          idempotencyKey: randomUUID(),
          expectedVersion: failed.version,
        },
      );
      expect(retry.status).toBe(200);
      await recover(page, sourceId, "transcription", item, "running");
      expect(await runWorker("en")).toBe("processed");
      await recover(page, sourceId, "transcription", item, "done");
      await exactlyOne(item, "transcription", before);
    }, 60_000);
  },
);
