import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { ExtensionCaptureRequestSchema } from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { fakePageCaptureEngine } from "../../../tests/fixtures/page-capture/engines/fake/index.ts";
import { captureFixtureUrl } from "../../../tests/fixtures/page-capture/pages.ts";
import {
  createRetainedPublicPageCaptureService,
  type RetainedPublicPageCapturePin,
} from "./public-page-capture.ts";
import { SharedProjectCatalog } from "./index.ts";

let db: PGlite | undefined;
afterAll(async () => {
  await db?.close();
});

it("keeps Chrome evidence, persists a retryable claim and publishes only a unique anchored fake capture", async () => {
  const database = (db = await createMigratedCloudTestDatabase());
  const store = new MemoryTranscriptObjectStore();
  const catalog = new SharedProjectCatalog(database, store);
  const actor = {
    userId: randomUUID(),
    externalSubject: "fixture:extension-public-page-queue",
  };
  await catalog.registerUser(actor, "Fixture capture queue");
  const project = await catalog.createProject(actor, {
    name: "Fixture project",
  });
  const other = await catalog.createProject(actor, { name: "Other project" });
  const raster = {
    bytes: Uint8Array.of(1, 2, 3, 4),
    mimeType: "image/png" as const,
    width: 2,
    height: 2,
    normalizedRectangles: [],
    pixelRectangles: [],
  };
  const makeQuote = (overrides: Record<string, unknown> = {}) =>
    ExtensionCaptureRequestSchema.parse({
      kind: "quote",
      requestId: randomUUID(),
      url: captureFixtureUrl("long"),
      metadata: { title: "Capture fixture" },
      quote: {
        text: "element",
        surroundingWords: { before: "Deep", after: "there" },
      },
      publicPageCaptureRequested: true,
      ...overrides,
    });
  const disabled = await catalog.library.createExtensionCapture(
    actor,
    project.id,
    makeQuote(),
    { top: raster },
  );
  expect(disabled.publicPageCapture).toBeUndefined();
  const original = makeQuote();
  const first = await catalog.library.createExtensionCapture(
    actor,
    project.id,
    original,
    { top: raster },
    true,
  );
  expect(first.publicPageCapture).toEqual({ state: "queued" });
  expect(first.assets).toHaveLength(1);
  expect(
    await catalog.library.createExtensionCapture(
      actor,
      project.id,
      original,
      { top: raster },
      true,
    ),
  ).toEqual(first);
  const noEngine = catalog.library.createPublicPageCaptureRunner([]);
  expect(await noEngine()).toBe(true);
  expect(
    (
      await catalog.library.getExtensionCapture(
        actor,
        project.id,
        first.captureId,
      )
    ).publicPageCapture,
  ).toEqual({ state: "queued", reason: "engine_unavailable" });
  expect(await noEngine()).toBe(false);
  // Model a persisted claim whose worker disappeared. A new runner may claim only
  // after its lease expires; the old claim cannot supply the final pin.
  await database.query(
    "UPDATE extension_public_page_capture_jobs SET state='running',claim_token=$3,lease_until=now()-interval '1 second' WHERE project_id=$1 AND capture_id=$2",
    [project.id, first.captureId, randomUUID()],
  );
  const run = catalog.library.createPublicPageCaptureRunner([
    fakePageCaptureEngine(),
  ]);
  expect(await run()).toBe(true);
  const result = await catalog.library.getExtensionCapture(
    actor,
    project.id,
    first.captureId,
  );
  expect(result.publicPageCapture).toMatchObject({
    state: "matched",
    quoteAnchor: { piece: "passage", start: 1, end: 2 },
  });
  expect(result.assets).toEqual(first.assets);
  expect(
    (
      await catalog.library.getExtensionCaptureAsset(
        actor,
        project.id,
        first.captureId,
        "top",
      )
    ).object.bytes,
  ).toEqual(raster.bytes);
  const retained = await database.query<{ pin: RetainedPublicPageCapturePin }>(
    "SELECT pin FROM extension_public_page_capture_jobs WHERE project_id=$1 AND capture_id=$2",
    [project.id, first.captureId],
  );
  const pinned = await createRetainedPublicPageCaptureService(store, []).read(
    project.id,
    first.sourceId,
    retained.rows[0]!.pin,
  );
  expect(pinned.observation.passage!.words[1]!.text).toBe("element");
  await expect(
    catalog.library.getExtensionCapture(actor, other.id, first.captureId),
  ).rejects.toThrow();
  expect(await run()).toBe(false);
  // An editorial change after matching must not advertise the stale word anchor.
  await database.query(
    "UPDATE library_items SET content=jsonb_set(content,'{text}','\"edited quote\"'::jsonb) WHERE project_id=$1 AND id=$2",
    [project.id, first.itemId],
  );
  expect(
    (
      await catalog.library.getExtensionCapture(
        actor,
        project.id,
        first.captureId,
      )
    ).publicPageCapture,
  ).toEqual({ state: "not_matching", reason: "quote_changed" });
  expect(
    (
      await catalog.library.getExtensionCapture(
        actor,
        project.id,
        disabled.captureId,
      )
    ).assets,
  ).toEqual(disabled.assets);

  const cases = [
    {
      request: makeQuote({
        url: captureFixtureUrl("sticky"),
        quote: { text: "absent phrase" },
      }),
      reason: "quote_not_unique",
    },
    {
      request: makeQuote({
        url: captureFixtureUrl("sticky"),
        quote: { text: "Article body" },
        metadata: { title: "Different original title" },
      }),
      reason: "different_page",
    },
    {
      request: makeQuote({ url: captureFixtureUrl("blocked-frame") }),
      reason: "blocked_address",
    },
  ];
  for (const { request, reason } of cases) {
    const queued = await catalog.library.createExtensionCapture(
      actor,
      project.id,
      request,
      { top: raster },
      true,
    );
    expect(await run()).toBe(true);
    const saved = await catalog.library.getExtensionCapture(
      actor,
      project.id,
      queued.captureId,
    );
    expect(saved.publicPageCapture).toEqual({ state: "not_matching", reason });
    expect(saved.assets).toEqual(queued.assets);
  }
  const login = await catalog.library.createExtensionCapture(
    actor,
    project.id,
    makeQuote({
      url: captureFixtureUrl("sticky"),
      quote: { text: "Article body" },
    }),
    { top: raster },
    true,
  );
  const fake = fakePageCaptureEngine();
  const signIn = catalog.library.createPublicPageCaptureRunner([
    {
      ...fake,
      capture: async (...args) => {
        const result = await fake.capture(...args);
        if (result.status === "captured")
          result.observation.hidden.push("sign_in_box");
        return result;
      },
    },
  ]);
  expect(await signIn()).toBe(true);
  const loginResult = await catalog.library.getExtensionCapture(
    actor,
    project.id,
    login.captureId,
  );
  expect(loginResult.publicPageCapture).toEqual({
    state: "not_matching",
    reason: "sign_in_page",
  });
  expect(loginResult.assets).toEqual(login.assets);

  // A collaborator's edit during the capture must veto the pending anchor,
  // not merely hide it later when reading the receipt.
  const edited = await catalog.library.createExtensionCapture(
    actor,
    project.id,
    makeQuote(),
    { top: raster },
    true,
  );
  const editDuringCapture = catalog.library.createPublicPageCaptureRunner([
    {
      ...fake,
      capture: async (...args) => {
        const result = await fake.capture(...args);
        await database.query(
          "UPDATE library_items SET content=jsonb_set(content,'{text}','\"edited during capture\"'::jsonb) WHERE project_id=$1 AND id=$2",
          [project.id, edited.itemId],
        );
        return result;
      },
    },
  ]);
  expect(await editDuringCapture()).toBe(true);
  const editedJob = await database.query(
    "SELECT state,reason,quote_anchor FROM extension_public_page_capture_jobs WHERE project_id=$1 AND capture_id=$2",
    [project.id, edited.captureId],
  );
  expect(editedJob.rows).toEqual([
    { state: "not_matching", reason: "quote_changed", quote_anchor: null },
  ]);
  expect(
    (
      await catalog.library.getExtensionCapture(
        actor,
        project.id,
        edited.captureId,
      )
    ).assets,
  ).toEqual(edited.assets);
});
