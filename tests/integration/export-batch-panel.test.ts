import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  LoggedExportBatchSchema,
  type AuthenticatedActor,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  authenticateDevBearer,
  createCloudApi,
} from "../../apps/cloud-api/src/app.ts";
import { usageLimits } from "../../apps/cloud-api/src/usage-limits.ts";
import {
  previewBatch,
  previewsAtOnce,
} from "../../apps/web/src/export-batch-previews.ts";
import { confirmRightsBasis } from "../fixtures/rights-basis.ts";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";

/**
 * Real API coverage of export batch creation and preview limits (#857).
 * The former unmounted panel is no longer involved.
 */
const actor: AuthenticatedActor = {
  userId: randomUUID(),
  externalSubject: "fixture:batch-owner",
};
const authorization = `Bearer ${actor.userId}|${actor.externalSubject}`;
const previewPath = "/export-settings/preview";
const closers: (() => Promise<unknown>)[] = [];

let catalog: SharedProjectCatalog;
let app: ReturnType<typeof createCloudApi>;
let projectId: string;
let running: number;
let mostRunning: number;

beforeEach(async () => {
  const db = await createMigratedCloudTestDatabase();
  closers.push(() => db.close());
  catalog = new SharedProjectCatalog(db, new MemoryTranscriptObjectStore());
  await catalog.registerUser(actor, "Batch owner");
  projectId = (await catalog.createProject(actor, { name: "Batch" })).id;
  app = createCloudApi({
    catalog,
    authenticate: authenticateDevBearer,
    browserAuth: { routes() {}, register: (() => undefined) as never },
  });
  closers.push(() => app.close());
  running = mostRunning = 0;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) await close();
});

async function addClips(count: number) {
  const ids: string[] = [];
  for (let index = 0; index < count; index++) {
    const trackId = randomUUID();
    const text = `Synthetic passage ${index}`;
    const language = {
      language: "en",
      text,
      trackId,
      trackVersion: 1,
      timingPrecision: "word",
    } as const;
    const clip = await catalog.createClipCandidate(actor, projectId, {
      idempotencyKey: `clip-${index}`,
      video: {
        youtubeVideoId: "M7lc1UVf-VE",
        canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
        title: "Synthetic video",
      },
      selection: {
        trackId,
        transcriptVersion: 1,
        firstSegmentId: randomUUID(),
        lastSegmentId: randomUUID(),
        firstTokenId: randomUUID(),
        lastTokenId: randomUUID(),
        transcriptStartMs: 300 + index * 100,
        transcriptEndMs: 2_900 + index * 100,
        exportStartMs: index * 100,
        exportEndMs: 3_400 + index * 100,
        text,
        timingPrecision: "word",
      },
      languageEvidence: {
        schemaVersion: 2,
        native: { role: "native", ...language },
        english: { role: "english", ...language },
      },
      notes: "",
      tags: [],
    });
    ids.push(clip.id);
  }
  return ids;
}

/** Previews take a moment, as they do over a real connection. */
function slowPreviews(hold: (nth: number) => Promise<unknown>) {
  const real = catalog.previewProjectExportSettings.bind(catalog);
  let nth = 0;
  vi.spyOn(catalog, "previewProjectExportSettings").mockImplementation(
    async (...args) => {
      running++;
      mostRunning = Math.max(mostRunning, running);
      try {
        await hold(++nth);
        return await real(...args);
      } finally {
        running--;
      }
    },
  );
}
const moment = () => new Promise((done) => setTimeout(done, 15));

it("refuses a 25-clip batch without source confirmation and accepts it with confirmation", async () => {
  const ids = await addClips(25);
  const settingsSelection = { base: "context_default", overrides: {} };
  const statuses: number[] = [];
  slowPreviews(moment);
  const previews = await previewBatch(ids, async () => {
    const preview = await app.inject({
      method: "POST",
      url: `/cloud-api/api/projects/${projectId}${previewPath}`,
      headers: { authorization },
      payload: {
        sourceLanguageClass: "confirmed_english",
        selection: settingsSelection,
      },
    });
    statuses.push(preview.statusCode);
    return new Response(preview.body, { status: preview.statusCode });
  });
  expect(statuses).toEqual(Array(25).fill(200));
  expect(mostRunning).toBe(previewsAtOnce);
  expect(previewsAtOnce).toBeLessThan(usageLimits.writes.inFlight.perPerson);
  expect(previews.every(({ snapshot }) => snapshot.resolutionFingerprint)).toBe(
    true,
  );
  const url = `/cloud-api/api/projects/${projectId}/export-batches`;
  const batch = {
    idempotencyKey: "batch-fixture",
    items: ids.map((clipId, index) => ({
      clipId,
      export: {
        idempotencyKey: `batch-fixture:${index}`,
        requestOrigin: "selection_action",
        sourceLanguageClass: "confirmed_english",
        settingsSelection,
        expectedResolutionFingerprint:
          previews[index]!.snapshot.resolutionFingerprint,
      },
    })),
  };
  const refused = await app.inject({
    method: "POST",
    url,
    headers: { authorization },
    payload: batch,
  });
  expect(refused.statusCode).toBe(400);
  expect(refused.body).toContain("sourceRights");
  const saved = await app.inject({
    method: "GET",
    url,
    headers: { authorization },
  });
  expect(saved.json()).toEqual({ batches: [] });

  // The same 25 items with that confirmation, under the same limits, once a
  // Producer has also confirmed the project's rights basis.
  await confirmRightsBasis(catalog, actor, projectId);
  const response = await app.inject({
    method: "POST",
    url,
    headers: { authorization },
    payload: {
      ...batch,
      items: batch.items.map((item) => ({
        ...item,
        export: {
          ...item.export,
          sourceRights: {
            schemaVersion: 1,
            source: "youtube",
            youtubeVideoId: "M7lc1UVf-VE",
            confirmation: "authorized_to_process",
            disclosureVersion: 1,
          },
        },
      })),
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  const accepted = LoggedExportBatchSchema.parse(response.json());
  expect(accepted.summary.total).toBe(25);
  expect(accepted.items).toHaveLength(25);
});

describe("previewBatch against the real API", () => {
  const clips = (count: number) =>
    Array.from({ length: count }, (_, index) => index);
  const statuses: number[] = [];
  const send = async (_clip?: number) => {
    const response = await app.inject({
      method: "POST",
      url: `/cloud-api/api/projects/${projectId}${previewPath}`,
      headers: { authorization },
      payload: {
        sourceLanguageClass: "confirmed_english",
        selection: { base: "context_default", overrides: {} },
      },
    });
    statuses.push(response.statusCode);
    return new Response(response.body, {
      status: response.statusCode,
      headers: response.headers as Record<string, string>,
    });
  };
  beforeEach(() => void statuses.splice(0));

  it("previews 60 clips without one refusal", async () => {
    slowPreviews(moment);
    const result = await previewBatch(clips(60), send);
    expect(statuses).toEqual(Array(60).fill(200));
    expect(result).toHaveLength(60);
    expect(result.every((preview) => preview.snapshot)).toBe(true);
    expect(mostRunning).toBe(previewsAtOnce);
    expect(previewsAtOnce).toBeLessThan(usageLimits.writes.inFlight.perPerson);
  });

  it("lets one slow preview hold up only itself, and still waits for it", async () => {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    slowPreviews((nth) => (nth === 1 ? held : moment()));
    let finished = false;
    const batch = previewBatch(clips(25), send).then((result) => {
      finished = true;
      return result;
    });
    try {
      await expect.poll(() => statuses.length).toBe(24);
      expect(finished).toBe(false);
    } finally {
      release();
    }
    expect(await batch).toHaveLength(25);
    expect(statuses).toEqual(Array(25).fill(200));
  });

  it("stops after a permanent preview refusal without asking again", async () => {
    slowPreviews(moment);
    for (let i = 0; i < usageLimits.writes.count.perPerson - 10; i++)
      await app.inject({
        method: "DELETE",
        url: "/api/extension-connections",
        headers: { authorization },
      });
    const wait = vi.fn(async () => undefined);
    await expect(previewBatch(clips(25), send, wait)).rejects.toThrow(
      /^Nothing was exported\. Clip \d+ of 25 could not be checked: You have made too many changes in a short time\. .*Try again in about 5 minutes\.$/u,
    );
    await expect
      .poll(() => statuses.filter((status) => status === 200).length)
      .toBe(10);
    expect(statuses.length).toBeLessThan(25);
    expect(wait).not.toHaveBeenCalled();
  });

  it("asks again when the person's other work fills the limit, and loses no clip", async () => {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const limit = usageLimits.writes.inFlight.perPerson;
    slowPreviews((nth) => (nth <= limit ? held : moment()));
    const other = Array.from({ length: limit }, () => send());
    await expect.poll(() => running).toBe(limit);
    const waits: number[] = [];
    const batch = previewBatch(clips(25), send, async (ms) => {
      waits.push(ms);
      release();
      await Promise.all(other);
    });
    expect(await batch).toHaveLength(25);
    // The first few were refused once, waited as told, and then succeeded.
    expect(waits).toEqual(Array(previewsAtOnce).fill(5_000));
    expect(statuses.filter((status) => status === 429)).toHaveLength(
      previewsAtOnce,
    );
    expect(statuses.filter((status) => status === 200)).toHaveLength(
      limit + 25,
    );
  });

  it("reports a server that stays busy instead of trying for ever", async () => {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const limit = usageLimits.writes.inFlight.perPerson;
    slowPreviews(() => held);
    const other = Array.from({ length: limit }, () => send());
    await expect.poll(() => running).toBe(limit);
    try {
      await expect(
        previewBatch(clips(25), send, async () => undefined),
      ).rejects.toThrow(
        /^Nothing was exported\. Clip \d of 25 could not be checked: Too many changes are still being saved\./u,
      );
      expect(statuses.length).toBeLessThanOrEqual(3 * previewsAtOnce);
    } finally {
      release();
      await Promise.all(other);
    }
  });

  it("keeps clip order when later previews finish first", async () => {
    const releases: (() => void)[] = [];
    const gates = clips(8).map(
      (clip) => new Promise<void>((done) => (releases[clip] = done)),
    );
    // Each clip asks for its own width, so its preview is recognisable.
    const batch = previewBatch(clips(8), async (clip) => {
      const response = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}${previewPath}`,
        headers: { authorization },
        payload: {
          sourceLanguageClass: "confirmed_english",
          selection: {
            base: "context_default",
            overrides: { maxWidth: 1_000 + clip },
          },
        },
      });
      await gates[clip];
      return new Response(response.body, { status: response.statusCode });
    });
    for (const clip of clips(8).reverse()) {
      releases[clip]!();
      await moment();
    }
    expect(
      (await batch).map(({ snapshot }) => snapshot.settings.maxWidth),
    ).toEqual(clips(8).map((clip) => 1_000 + clip));
  });
});
