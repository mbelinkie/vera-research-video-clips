import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  AuthoringClipCatalogPageSchema,
  CreateClipCandidateRequestSchema,
  CreateItemRequestSchema,
  CreateSourceRequestSchema,
  UpdateItemRequestSchema,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { SharedProjectCatalog } from "./index.ts";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";

const opted = { limit: 50, includeLibraryClips: "true" } as const;
const localFile = { sha256: "a".repeat(64), byteSize: 4_000 };
const actor = { userId: randomUUID(), externalSubject: "fixture:clips" };

let db: Awaited<ReturnType<typeof createMigratedCloudTestDatabase>>;
let catalog: SharedProjectCatalog;
let project: string;
beforeEach(async () => {
  db = await createMigratedCloudTestDatabase();
  let tick = Date.parse("2026-12-27T12:00:00.000Z");
  catalog = new SharedProjectCatalog(
    db,
    new MemoryTranscriptObjectStore(),
    () => new Date((tick += 1000)),
  );
  await catalog.registerUser(actor, "Clip reader");
  project = (
    await catalog.createProject(actor, { name: "Clips", kind: "shared" })
  ).id;
});
afterEach(() => db.close());

async function libraryClip() {
  const source = await catalog.library.publishLocalVisual(
    actor,
    project,
    CreateSourceRequestSchema.parse({
      kind: "local_video",
      bibliography: { title: { value: "Harbor reel", state: "confirmed" } },
      details: {
        durationMs: 10_000,
        localFile: { ...localFile, format: "mp4" },
      },
    }),
    Uint8Array.of(1),
    Uint8Array.of(2),
  );
  return catalog.library.createItem(
    actor,
    project,
    CreateItemRequestSchema.parse({
      kind: "clip",
      sourceId: source.id,
      content: { startMs: 1_000, endMs: 2_500, text: "Boats leave." },
      notes: "Opening",
      topics: ["Zulu", "alpha"],
    }),
  );
}

const playerClip = (key: string) =>
  catalog.createClipCandidate(
    actor,
    project,
    CreateClipCandidateRequestSchema.parse({
      idempotencyKey: key,
      video: {
        youtubeVideoId: "M7lc1UVf-VE",
        canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
        title: "Logged video",
      },
      selection: {
        selectionType: "player_time_range",
        sourceStartMs: 1000,
        sourceEndMs: 2000,
        exportStartMs: 1000,
        exportEndMs: 2000,
        origin: "manual_player",
        speechStatus: "transcript_unavailable",
      },
      notes: "Marked by hand",
      tags: ["Weather"],
    }),
  );

it("lists both forms only for a reader that asks, and pages through them", async () => {
  const first = await playerClip("first");
  const before = await catalog.listAuthoringClipCatalog(actor, project, {
    limit: 50,
  });
  const item = await libraryClip();
  const last = await playerClip("last");

  // Today's Authoring gets exactly what it got before.
  const today = await catalog.listAuthoringClipCatalog(actor, project, {
    limit: 50,
  });
  expect(AuthoringClipCatalogPageSchema.parse(today).clips).toEqual([
    expect.objectContaining({ id: last.id }),
    before.clips[0],
  ]);

  const page = await catalog.listAuthoringClipCatalog(actor, project, opted);
  expect(page.clips).toEqual([
    today.clips[0],
    {
      form: "library_item",
      id: item.id,
      projectId: project,
      version: 1,
      source: {
        id: item.sourceId,
        version: 1,
        kind: "local_video",
        title: "Harbor reel",
        durationMs: 10_000,
        localFile,
      },
      startMs: 1_000,
      endMs: 2_500,
      text: "Boats leave.",
      notes: "Opening",
      tags: ["alpha", "Zulu"],
      hidden: false,
      createdBy: actor.userId,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    },
    today.clips[1],
  ]);

  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const next = await catalog.listAuthoringClipCatalog(actor, project, {
      ...opted,
      limit: 1,
      ...(cursor ? { cursor } : {}),
    });
    ids.push(...next.clips.map(({ id }) => id));
    cursor = next.nextCursor ?? undefined;
  } while (cursor && ids.length < 5);
  expect(ids).toEqual([last.id, item.id, first.id]);
});

it("refuses a cursor from before a Library clip changed, or from the other list", async () => {
  await playerClip("one");
  const item = await libraryClip();
  const { nextCursor } = await catalog.listAuthoringClipCatalog(
    actor,
    project,
    { ...opted, limit: 1 },
  );
  const next = { limit: 1, cursor: nextCursor! };
  await expect(
    catalog.listAuthoringClipCatalog(actor, project, next),
  ).rejects.toMatchObject({ statusCode: 400 });
  await catalog.library.updateItem(
    actor,
    project,
    item.id,
    UpdateItemRequestSchema.parse({ expectedVersion: 1, notes: "Edited" }),
  );
  await expect(
    catalog.listAuthoringClipCatalog(actor, project, { ...opted, ...next }),
  ).rejects.toMatchObject({ statusCode: 400 });
});

it("reads and builds only the exact version", async () => {
  const item = await libraryClip();
  const logged = await playerClip("logged");
  const read = (id: string, version: number) =>
    catalog.getAuthoringLibraryClip(actor, project, id, { version });
  const build = (
    version: number,
    promotedComments: { commentId: string; expectedVersion: number }[] = [],
  ) =>
    catalog.createAuthoringBuildSnapshot(actor, project, {
      idempotencyKey: randomUUID(),
      clips: [
        { clipId: item.id, expectedClipVersion: version, promotedComments },
        {
          clipId: logged.id,
          expectedClipVersion: logged.version,
          promotedComments: [],
        },
      ],
    });
  expect(await read(item.id.toUpperCase(), 1)).toMatchObject({
    id: item.id,
    version: 1,
  });
  expect((await build(1)).clips).toEqual([
    {
      clipId: item.id,
      clipVersion: 1,
      topics: ["alpha", "Zulu"],
      promotedComments: [],
    },
    {
      clipId: logged.id,
      clipVersion: logged.version,
      topics: ["Weather"],
      promotedComments: [],
    },
  ]);
  // Library items have no comments to promote.
  await expect(
    build(1, [{ commentId: randomUUID(), expectedVersion: 1 }]),
  ).rejects.toMatchObject({ statusCode: 404 });

  await catalog.library.updateItem(
    actor,
    project,
    item.id,
    UpdateItemRequestSchema.parse({
      expectedVersion: 1,
      content: { startMs: 1_500, endMs: 2_500 },
    }),
  );
  await expect(read(item.id, 1)).rejects.toMatchObject({ statusCode: 409 });
  await expect(build(1)).rejects.toMatchObject({ statusCode: 409 });
  expect(await read(item.id, 2)).toMatchObject({ version: 2, startMs: 1_500 });
  expect((await build(2)).clips[0]).toMatchObject({ clipVersion: 2 });
  // A logged clip keeps its own read.
  await expect(read(logged.id, 1)).rejects.toMatchObject({ statusCode: 404 });
});

it("gives an imported copy its own project, ID, version and import mark", async () => {
  const item = await libraryClip();
  const target = (
    await catalog.createProject(actor, { name: "Copy", kind: "shared" })
  ).id;
  const receipt = await catalog.importLibrary(actor, target, {
    originProjectId: project,
    operationId: randomUUID(),
    items: [{ itemId: item.id, version: item.version }],
  });
  const copyId = receipt.items[0]!.targetItemId;
  expect(copyId).not.toBe(item.id);
  const { clips } = await catalog.listAuthoringClipCatalog(
    actor,
    target,
    opted,
  );
  expect(clips).toEqual([
    expect.objectContaining({
      form: "library_item",
      id: copyId,
      projectId: target,
      version: 1,
      source: expect.objectContaining({ title: "Harbor reel", localFile }),
      importProvenance: {
        originProjectId: project,
        originProjectName: "Clips",
        originItemId: item.id,
        originVersion: item.version,
        importedBy: actor.userId,
        importedAt: expect.any(String),
        operationId: receipt.operationId,
        importerDisplayName: "Clip reader",
        originalLoggerDisplayName: "Clip reader",
        originalLoggedAt: expect.any(String),
      },
    }),
  ]);
  expect(
    await catalog.getAuthoringLibraryClip(actor, target, copyId, {
      version: 1,
    }),
  ).toEqual(clips[0]);
  // Neither ID resolves through the other project.
  for (const [projectId, id] of [
    [target, item.id],
    [project, copyId],
  ] as const)
    await expect(
      catalog.getAuthoringLibraryClip(actor, projectId, id, { version: 1 }),
    ).rejects.toMatchObject({ statusCode: 404 });
});

it("refuses a person without access", async () => {
  const item = await libraryClip();
  const outsider = { userId: randomUUID(), externalSubject: "fixture:out" };
  await catalog.registerUser(outsider, "Outsider");
  for (const refused of [
    catalog.listAuthoringClipCatalog(outsider, project, opted),
    catalog.getAuthoringLibraryClip(outsider, project, item.id, { version: 1 }),
    catalog.createAuthoringBuildSnapshot(outsider, project, {
      idempotencyKey: "outsider",
      clips: [
        { clipId: item.id, expectedClipVersion: 1, promotedComments: [] },
      ],
    }),
  ])
    await expect(refused).rejects.toMatchObject({ statusCode: 403 });
});
