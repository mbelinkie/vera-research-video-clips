import { randomUUID } from "node:crypto";
import { act, createElement } from "react";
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
import { ExportBatchPanel } from "../../apps/web/src/export-batch-panel.tsx";
import { renderPanel } from "../../apps/web/src/test-support/render-panel.ts";
import { confirmRightsBasis } from "../fixtures/rights-basis.ts";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";

/**
 * The real panel against the real API with its default write limits (#857).
 * Only the network and the sign-in are stand-ins.
 */
const actor: AuthenticatedActor = {
  userId: randomUUID(),
  externalSubject: "fixture:batch-owner",
};
const authorization = `Bearer ${actor.userId}|${actor.externalSubject}`;
const previewPath = "/export-settings/preview";
const closers: (() => Promise<unknown>)[] = [];

type Sent = { path: string; status: number; body: string };
let catalog: SharedProjectCatalog;
let app: ReturnType<typeof createCloudApi>;
let projectId: string;
let sent: Sent[];
let batches: { items: { clipId: string; export: object }[] }[];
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
  sent = [];
  batches = [];
  running = mostRunning = 0;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) await close();
});

async function addClips(count: number) {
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
    await catalog.createClipCandidate(actor, projectId, {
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
  }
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

async function open() {
  const panel = await renderPanel(
    createElement(ExportBatchPanel, { authorization, projectId }),
  );
  closers.push(panel.unmount);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const response = await app.inject({
      method: init.method as "GET" | "POST",
      url,
      headers: init.headers as Record<string, string>,
      ...(init.body ? { payload: init.body as string } : {}),
    });
    sent.push({ path: url, status: response.statusCode, body: response.body });
    if (init.method === "POST" && url.endsWith("/export-batches"))
      batches.push(JSON.parse(init.body as string));
    return new Response(response.body, {
      status: response.statusCode,
      headers: response.headers as Record<string, string>,
    });
  });
  await act(async () => panel.click(panel.button("Refresh eligible clips")));
  const boxes = () =>
    Array.from(panel.host.querySelectorAll<HTMLInputElement>("input"));
  await expect.poll(() => boxes().length).toBeGreaterThan(0);
  return {
    async exportFirst(count: number) {
      for (const box of boxes().slice(0, count))
        await act(async () => {
          // Linkedom does not toggle a clicked checkbox as a browser does.
          box.checked = true;
          panel.click(box);
        });
      await act(async () =>
        panel.click(panel.button(`Export ${count} selected clips`)),
      );
    },
    message: () => panel.find("[role=status]").textContent,
  };
}
const previews = () => sent.filter(({ path }) => path.endsWith(previewPath));

it("previews all 25 clips of a batch under the current limit, and says the export itself is refused", async () => {
  await addClips(25);
  slowPreviews(moment);
  const panel = await open();
  await panel.exportFirst(25);
  await expect.poll(() => previews().length).toBe(25);
  expect(previews().map(({ status }) => status)).toEqual(Array(25).fill(200));
  await expect.poll(() => batches.length).toBe(1);
  expect(batches[0]!.items).toHaveLength(25);
  expect(mostRunning).toBe(previewsAtOnce);
  expect(previewsAtOnce).toBeLessThan(usageLimits.writes.inFlight.perPerson);
  // The panel cannot finish yet: it has no step where a person confirms the
  // source rights, so the server refuses its request and exports nothing.
  // That step is cut from here and recorded in #900.
  await expect
    .poll(() => panel.message())
    .toBe("Nothing was exported. The batch was not accepted.");
  const request = sent.find(({ path }) => path.endsWith("/export-batches"))!;
  expect(request.status).toBe(400);
  expect(request.body).toContain("sourceRights");
});

it("queues all 25 clips at the server once each has the source-rights confirmation", async () => {
  await addClips(25);
  slowPreviews(moment);
  const panel = await open();
  await panel.exportFirst(25);
  await expect.poll(() => batches.length).toBe(1);
  // The panel's own request was refused, so nothing is saved.
  const saved = await app.inject({
    method: "GET",
    url: `/cloud-api/api/projects/${projectId}/export-batches`,
    headers: { authorization },
  });
  expect(saved.json()).toEqual({ batches: [] });

  // The same 25 items with that confirmation, under the same limits, once a
  // Producer has also confirmed the project's rights basis.
  await confirmRightsBasis(catalog, actor, projectId);
  const response = await app.inject({
    method: "POST",
    url: `/cloud-api/api/projects/${projectId}/export-batches`,
    headers: { authorization },
    payload: {
      ...batches[0]!,
      items: batches[0]!.items.map((item) => ({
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
  const batch = LoggedExportBatchSchema.parse(response.json());
  expect(batch.summary.total).toBe(25);
  expect(batch.items).toHaveLength(25);
});

it("lets one slow preview hold up only itself, and still waits for it", async () => {
  await addClips(25);
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  slowPreviews((nth) => (nth === 1 ? held : moment()));
  const panel = await open();
  await panel.exportFirst(25);
  try {
    // The other 24 all finish while the first is still running.
    await expect.poll(() => previews().length).toBe(24);
    expect(batches).toEqual([]);
  } finally {
    release();
  }
  await expect.poll(() => batches.length).toBe(1);
  expect(previews().map(({ status }) => status)).toEqual(Array(25).fill(200));
  expect(new Set(batches[0]!.items.map(({ clipId }) => clipId)).size).toBe(25);
});

it("tells the person when a preview is really refused, and exports nothing", async () => {
  await addClips(25);
  slowPreviews(moment);
  const panel = await open();
  // Use up the real five-minute allowance, all but ten changes.
  for (let i = 0; i < usageLimits.writes.count.perPerson - 10; i++)
    await app.inject({
      method: "DELETE",
      url: "/api/extension-connections",
      headers: { authorization },
    });
  await panel.exportFirst(25);
  await expect
    .poll(() => panel.message())
    .toMatch(
      /^Nothing was exported\. Clip 11 of 25 could not be checked: You have made too many changes in a short time\. .*Try again in about 5 minutes\.$/u,
    );
  // The refusal shows while previews already accepted are still finishing.
  await expect
    .poll(() => previews().filter(({ status }) => status === 200).length)
    .toBe(10);
  const statuses = previews().map(({ status }) => status);
  // It stops instead of asking for the clips that are left.
  expect(statuses.length).toBeLessThan(25);
  expect(batches).toEqual([]);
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
