import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { CreateSourceRequestSchema } from "@research-video/contracts";
import { refreshConfirmationDigest } from "@research-video/contracts/page-revision";
import { RefreshPageRequestSchema } from "@research-video/contracts/page-library";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { SharedProjectCatalog } from "./index.ts";
import {
  CatalogConflictError,
  CatalogNotFoundError,
} from "./catalog-errors.ts";
import {
  getPage,
  getPageRevision,
  listPages,
  loadPageHistory,
  readPageRaster,
} from "./library-pages.ts";

const databases: PGlite[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(databases.splice(0).map((db) => db.close()));
});

// Two complete 2x2 RGB PNGs, including valid compressed pixel data and CRCs.
const bytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGMQ0bABIgYIBQAMjgHhvJ622QAAAABJRU5ErkJggg==",
  "base64",
);
const newBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGNwC4gCIgYIBQAZ/gPBRxYt5wAAAABJRU5ErkJggg==",
  "base64",
);
const raster = {
  bytes,
  width: 2,
  height: 2,
  intendedPageExtent: true as const,
};
const sourceRequest = (slug: string) =>
  CreateSourceRequestSchema.parse({
    kind: "web_page",
    bibliography: {
      url: { value: "https://example.org/" + slug, state: "confirmed" },
    },
  });

async function setup(now: () => Date = () => new Date()) {
  const db = await createMigratedCloudTestDatabase();
  databases.push(db);
  const store = new MemoryTranscriptObjectStore();
  const catalog = new SharedProjectCatalog(db, store, now);
  const lib = catalog.library;
  const owner = {
    userId: randomUUID(),
    externalSubject: "fixture:direct-page-owner",
  };
  const second = {
    userId: randomUUID(),
    externalSubject: "fixture:direct-page-second",
  };
  await catalog.registerUser(owner, "Owner", "direct_page_owner");
  await catalog.registerUser(second, "Second", "direct_page_second");
  const project = await catalog.createProject(owner, {
    name: "Direct pages",
    kind: "shared",
  });
  await inviteAndAcceptFixtureMember(
    catalog,
    owner,
    project.id,
    second.userId,
    "researcher",
  );
  const source = await lib.createSource(
    owner,
    project.id,
    sourceRequest("direct-page"),
  );
  const capture = await lib.retainPageCapture(
    owner,
    project.id,
    source.id,
    source.version,
    raster,
  );
  const page = await lib.createPage(owner, project.id, source.id, {
    capture,
    expectedSourceVersion: source.version,
    idempotencyKey: "create",
  });
  return {
    db,
    store,
    catalog,
    lib,
    owner,
    second,
    project,
    source,
    capture,
    page,
  };
}

it("scopes direct reads, source-filtered lists and writes even for an owner of both projects", async () => {
  const { db, catalog, lib, owner, project, page, capture, source, store } =
    await setup();
  const other = await catalog.createProject(owner, {
    name: "Other pages",
    kind: "shared",
  });
  const otherSource = await lib.createSource(
    owner,
    other.id,
    sourceRequest("other-page"),
  );
  const otherCapture = await lib.retainPageCapture(
    owner,
    other.id,
    otherSource.id,
    otherSource.version,
    raster,
  );
  const otherPage = await lib.createPage(owner, other.id, otherSource.id, {
    capture: otherCapture,
    expectedSourceVersion: otherSource.version,
    idempotencyKey: "create",
  });
  expect(page.revision).toMatchObject({
    pageId: page.id,
    sourceId: source.id,
    capture,
    revision: 1,
    groups: [],
  });
  expect(await getPage(db, project.id, page.id)).toEqual(page);
  expect(await listPages(db, project.id, { sourceId: source.id })).toEqual([
    page,
  ]);
  expect(await listPages(db, other.id, {})).toEqual([otherPage]);
  expect(await listPages(db, project.id, { sourceId: otherSource.id })).toEqual(
    [],
  );
  expect(await listPages(db, other.id, { sourceId: source.id })).toEqual([]);
  await expect(getPage(db, other.id, page.id)).rejects.toBeInstanceOf(
    CatalogNotFoundError,
  );
  await expect(
    getPageRevision(db, other.id, page.id, 1, page.head.revisionHash),
  ).rejects.toBeInstanceOf(CatalogNotFoundError);
  await expect(loadPageHistory(db, other.id, page.id)).rejects.toBeInstanceOf(
    CatalogNotFoundError,
  );
  await expect(lib.getPage(owner, other.id, page.id)).rejects.toBeInstanceOf(
    CatalogNotFoundError,
  );
  const edit = {
    expected: page.head,
    idempotencyKey: "scoped-edit",
    edit: { kind: "add_group" as const, groupId: randomUUID(), name: "Scoped" },
  };
  await expect(
    lib.editPage(owner, other.id, page.id, edit),
  ).rejects.toBeInstanceOf(CatalogNotFoundError);
  await expect(
    readPageRaster(db, store, other.id, source.id, capture),
  ).rejects.toBeInstanceOf(CatalogNotFoundError);
  expect(await getPage(db, project.id, page.id)).toEqual(page);
  expect((await loadPageHistory(db, project.id, page.id)).revisions).toEqual([
    page.revision,
  ]);
  expect(await getPage(db, other.id, otherPage.id)).toEqual(otherPage);
  expect(
    (
      await db.query(
        "SELECT retry_key FROM library_page_receipts WHERE operation='edit'",
      )
    ).rows,
  ).toEqual([]);
  const edited = await lib.editPage(owner, project.id, page.id, edit);
  expect(await getPage(db, project.id, page.id)).toEqual(edited);
  expect(await listPages(db, project.id, {})).toEqual([edited]);
  expect(
    await getPageRevision(db, project.id, page.id, 1, page.head.revisionHash),
  ).toEqual(page.revision);
  await expect(
    getPageRevision(db, project.id, page.id, 1, edited.head.revisionHash),
  ).rejects.toBeInstanceOf(CatalogNotFoundError);
  expect((await loadPageHistory(db, project.id, page.id)).revisions).toEqual([
    page.revision,
    edited.revision,
  ]);
  expect(await getPage(db, other.id, otherPage.id)).toEqual(otherPage);
});

it("commits exactly one simultaneous same-base edit and no losing receipt", async () => {
  const { db, lib, owner, second, project, page } = await setup();
  const edit = (name: string) => ({
    expected: page.head,
    idempotencyKey: "edit-" + name,
    edit: { kind: "add_group" as const, groupId: randomUUID(), name },
  });
  const a = edit("A"),
    b = edit("B");
  const results = await Promise.allSettled([
    lib.editPage(owner, project.id, page.id, a),
    lib.editPage(second, project.id, page.id, b),
  ]);
  const wins = results.filter((r) => r.status === "fulfilled");
  const losses = results.filter((r) => r.status === "rejected");
  expect(wins).toHaveLength(1);
  expect(losses).toHaveLength(1);
  const winner = wins[0]!,
    loser = losses[0]!;
  expect(loser.reason).toBeInstanceOf(CatalogConflictError);
  expect(loser.reason).toHaveProperty(
    "message",
    "Page edit refused: stale_head",
  );
  const firstWon = results[0].status === "fulfilled";
  const winningRequest = firstWon ? a : b;
  const winningActor = firstWon ? owner : second;
  const winningPage = winner.value;
  expect(winningPage.head.revision).toBe(2);
  expect(winningPage.revision.groups).toEqual([
    {
      id: winningRequest.edit.groupId,
      name: winningRequest.edit.name,
      regions: [],
    },
  ]);
  expect((await loadPageHistory(db, project.id, page.id)).revisions).toEqual([
    page.revision,
    winningPage.revision,
  ]);
  expect(await getPage(db, project.id, page.id)).toEqual(winningPage);
  expect(
    await getPageRevision(db, project.id, page.id, 1, page.head.revisionHash),
  ).toEqual(page.revision);
  expect(
    (
      await db.query(
        "SELECT actor_id,retry_key,revision::int,revision_hash FROM library_page_receipts WHERE project_id=$1 AND page_id=$2 AND operation='edit'",
        [project.id, page.id],
      )
    ).rows,
  ).toEqual([
    {
      actor_id: winningActor.userId,
      retry_key: winningRequest.idempotencyKey,
      revision: 2,
      revision_hash: winningPage.head.revisionHash,
    },
  ]);
  expect(
    (
      await db.query(
        "SELECT revision::int,revision_hash FROM library_page_revisions WHERE project_id=$1 AND page_id=$2 ORDER BY revision",
        [project.id, page.id],
      )
    ).rows,
  ).toEqual(
    [page, winningPage].map((p) => ({
      revision: p.head.revision,
      revision_hash: p.head.revisionHash,
    })),
  );
  expect(
    (
      await db.query(
        "SELECT version,content FROM library_items WHERE project_id=$1 AND id=$2",
        [project.id, page.id],
      )
    ).rows,
  ).toEqual([{ version: 2, content: winningPage.head }]);
  expect(
    await lib.editPage(winningActor, project.id, page.id, winningRequest),
  ).toEqual(winningPage);
});

it("reads the pinned raster byte-identically and fails closed when that object version is deleted", async () => {
  const { db, store, lib, owner, project, page, source, capture } =
    await setup();
  const stored = await readPageRaster(
    db,
    store,
    project.id,
    source.id,
    capture,
    source.version,
  );
  expect(Buffer.from(stored.bytes)).toEqual(bytes);
  expect(capture.rasterDigest).toBe(
    "sha256:" + createHash("sha256").update(bytes).digest("hex"),
  );
  // Even an identical newer object version cannot substitute for the pinned one.
  const replacement = await store.put({
    key: stored.key,
    bytes,
    sha256: stored.sha256,
    contentType: stored.contentType,
  });
  expect(replacement.versionId).not.toBe(stored.versionId);
  expect(
    (
      await lib.getPageRaster(
        owner,
        project.id,
        page.id,
        1,
        page.head.revisionHash,
      )
    ).versionId,
  ).toBe(stored.versionId);
  expect(await store.deleteVersion(stored.key, stored.versionId)).toBe(true);
  expect(await store.get(stored.key)).toEqual(replacement);
  const read = vi.spyOn(store, "getBounded");
  await expect(
    readPageRaster(db, store, project.id, source.id, capture),
  ).rejects.toMatchObject({
    statusCode: 409,
    message: "Pinned Page raster unavailable.",
  });
  expect(read).toHaveBeenCalledExactlyOnceWith(
    stored.key,
    stored.versionId,
    bytes.length,
  );
  read.mockClear();
  await expect(
    readPageRaster(db, store, project.id, source.id, {
      ...capture,
      captureId: randomUUID(),
    }),
  ).rejects.toBeInstanceOf(CatalogNotFoundError);
  expect(read).not.toHaveBeenCalled();
  await expect(
    lib.getPageRaster(owner, project.id, page.id, 1, page.head.revisionHash),
  ).rejects.toBeInstanceOf(CatalogConflictError);
  expect(await getPage(db, project.id, page.id)).toEqual(page);
});

it("saves a reviewed redraw with a new raster and geometry while retaining exact history", async () => {
  const { db, lib, owner, second, project, source, page, capture } =
    await setup();
  const groupId = randomUUID(),
    regionId = randomUUID();
  const oldBox = { x: 0, y: 0, width: 1, height: 1 };
  const newBox = { x: 1, y: 1, width: 1, height: 1 };
  const edited = await lib.editPage(owner, project.id, page.id, {
    expected: page.head,
    idempotencyKey: "add-region",
    edit: {
      kind: "add_group",
      groupId,
      name: "Box",
      region: { id: regionId, kind: "box", shape: "box", box: oldBox },
    },
  });
  const newer = await lib.retainPageCapture(
    owner,
    project.id,
    source.id,
    source.version,
    { ...raster, bytes: newBytes },
  );
  expect(newer.captureId).not.toBe(capture.captureId);
  expect(newer.rasterDigest).not.toBe(capture.rasterDigest);
  const prep = {
    expected: edited.head,
    expectedSourceVersion: source.version,
    capture: newer,
  };
  const review = await lib.preparePageRefresh(owner, project.id, page.id, prep);
  expect(review.review.baseHead).toEqual(edited.head);
  expect(review.review.capture).toEqual(newer);
  expect(review.review.regions).toEqual([{ regionId, outcome: "missing" }]);
  expect(await getPage(db, project.id, page.id)).toEqual(edited);
  expect(await lib.getOwnPageReview(owner, project.id, page.id)).toEqual({
    projectId: project.id,
    pageId: page.id,
    sourceId: source.id,
    ...review,
  });
  expect(await lib.getOwnPageReview(second, project.id, page.id)).toBeNull();
  const decisions = [{ regionId, decision: "redraw" as const, box: newBox }];
  const command = RefreshPageRequestSchema.parse({
    action: "save",
    ...prep,
    reviewId: review.reviewId,
    decisions,
    confirmationDigest: refreshConfirmationDigest(review.review, decisions),
    idempotencyKey: "refresh",
  });
  await expect(
    lib.refreshPage(second, project.id, page.id, command),
  ).rejects.toBeInstanceOf(CatalogNotFoundError);
  expect(await getPage(db, project.id, page.id)).toEqual(edited);
  await lib.setPendingPageCapture(second, project.id, page.id, prep);
  const result = await lib.refreshPage(owner, project.id, page.id, command);
  if (!("revision" in result)) throw Error("Refresh cancelled");
  expect(result.head.revision).toBe(3);
  expect(await lib.getOwnPageReview(owner, project.id, page.id)).toBeNull();
  expect(await lib.getOwnPageReview(second, project.id, page.id)).toBeNull();
  expect(result.revision).toMatchObject({
    capture: newer,
    parentRevision: 2,
    parentHash: edited.head.revisionHash,
    groups: [
      {
        id: groupId,
        name: "Box",
        regions: [{ id: regionId, kind: "box", shape: "box", box: newBox }],
      },
    ],
  });
  expect((await loadPageHistory(db, project.id, page.id)).revisions).toEqual([
    page.revision,
    edited.revision,
    result.revision,
  ]);
  expect(
    await getPageRevision(db, project.id, page.id, 2, edited.head.revisionHash),
  ).toEqual(edited.revision);
  expect(edited.revision.groups[0]?.regions[0]?.box).toEqual(oldBox);
  expect(await listPages(db, project.id, {})).toEqual([result]);
  for (const historical of [page, edited, result]) {
    const stored = await lib.getPageRaster(
      owner,
      project.id,
      page.id,
      historical.head.revision,
      historical.head.revisionHash,
    );
    expect(Buffer.from(stored.bytes)).toEqual(
      historical === result ? newBytes : bytes,
    );
  }
  expect(await lib.refreshPage(owner, project.id, page.id, command)).toEqual(
    result,
  );
  expect(
    (
      await db.query(
        "SELECT review_id FROM library_page_reviews WHERE project_id=$1 AND page_id=$2",
        [project.id, page.id],
      )
    ).rows,
  ).toEqual([]);
  expect(
    (
      await db.query(
        "SELECT actor_id,retry_key,revision::int,revision_hash FROM library_page_receipts WHERE project_id=$1 AND page_id=$2 AND operation='refresh'",
        [project.id, page.id],
      )
    ).rows,
  ).toEqual([
    {
      actor_id: owner.userId,
      retry_key: "refresh",
      revision: 3,
      revision_hash: result.head.revisionHash,
    },
  ]);
  expect(
    (
      await db.query(
        "SELECT version,content FROM library_items WHERE project_id=$1 AND id=$2",
        [project.id, page.id],
      )
    ).rows,
  ).toEqual([{ version: 3, content: result.head }]);
});

it("keeps current regions and exact history while attaching, replacing and discarding a pending capture", async () => {
  let now = new Date("2026-01-01T10:00:00.000Z");
  const { db, lib, owner, second, project, source, page, capture, store } =
    await setup(() => now);
  const edit = {
    expected: page.head,
    idempotencyKey: "pending-region",
    edit: {
      kind: "add_group" as const,
      groupId: randomUUID(),
      name: "Current",
      region: {
        id: randomUUID(),
        kind: "box" as const,
        shape: "box" as const,
        box: { x: 0, y: 0, width: 1, height: 1 },
      },
    },
  };
  const current = await lib.editPage(owner, project.id, page.id, edit);
  now = new Date("2026-01-02T11:22:33.456Z");
  const firstTime = now.toISOString();
  const b = await lib.retainPageCapture(
    owner,
    project.id,
    source.id,
    source.version,
    { ...raster, bytes: newBytes },
  );
  now = new Date("2026-01-03T12:34:56.789Z");
  const secondTime = now.toISOString();
  const c = await lib.retainPageCapture(
    second,
    project.id,
    source.id,
    source.version,
    raster,
  );
  now = new Date("2026-01-04T00:00:00.000Z");
  const unchanged = async () =>
    Promise.all(
      [
        "library_items",
        "library_sources",
        "library_page_heads",
        "library_page_revisions",
        "library_page_receipts",
        "library_page_captures",
      ].map(
        async (table) =>
          (
            await db.query(
              `SELECT * FROM ${table} t WHERE project_id=$1 ORDER BY to_jsonb(t)::text`,
              [project.id],
            )
          ).rows,
      ),
    );
  const before = await unchanged();
  const deleteKey = vi.spyOn(store, "delete");
  const deleteVersion = vi.spyOn(store, "deleteVersion");
  const attach = {
    expected: current.head,
    expectedSourceVersion: source.version,
    capture: b,
  };
  const withB = {
    ...current,
    pendingCapture: {
      capture: b,
      capturedAt: firstTime,
      baseHead: current.head,
      sourceVersion: source.version,
    },
  };
  expect(
    await lib.setPendingPageCapture(owner, project.id, page.id, attach),
  ).toEqual(withB);
  expect(
    await lib.setPendingPageCapture(second, project.id, page.id, attach),
  ).toEqual(withB);
  expect(await lib.getPage(second, project.id, page.id)).toEqual(withB);
  expect(
    await lib.listPages(owner, project.id, { sourceId: source.id }),
  ).toEqual([withB]);
  expect(await lib.editPage(owner, project.id, page.id, edit)).toEqual(current);
  expect(
    await lib.createPage(owner, project.id, source.id, {
      capture,
      expectedSourceVersion: source.version,
      idempotencyKey: "create",
    }),
  ).toEqual(page);
  expect(
    await getPageRevision(
      db,
      project.id,
      page.id,
      current.head.revision,
      current.head.revisionHash,
    ),
  ).toEqual(current.revision);
  expect(
    Buffer.from(
      (
        await lib.getPageRaster(
          owner,
          project.id,
          page.id,
          current.head.revision,
        )
      ).bytes,
    ),
  ).toEqual(bytes);
  const withC = {
    ...current,
    pendingCapture: {
      ...withB.pendingCapture,
      capture: c,
      capturedAt: secondTime,
    },
  };
  expect(
    await lib.setPendingPageCapture(second, project.id, page.id, {
      ...attach,
      capture: c,
    }),
  ).toEqual(withC);
  expect(
    (
      await db.query(
        "SELECT capture_id FROM library_page_pending_captures WHERE project_id=$1 AND page_id=$2",
        [project.id, page.id],
      )
    ).rows,
  ).toEqual([{ capture_id: c.captureId }]);
  await expect(
    lib.discardPendingPageCapture(owner, project.id, page.id, {
      expected: current.head,
      captureId: b.captureId,
    }),
  ).rejects.toBeInstanceOf(CatalogConflictError);
  expect(await lib.getPage(owner, project.id, page.id)).toEqual(withC);
  expect(await unchanged()).toEqual(before);
  const discard = { expected: current.head, captureId: c.captureId };
  expect(
    await lib.discardPendingPageCapture(owner, project.id, page.id, discard),
  ).toEqual(current);
  expect(
    await lib.discardPendingPageCapture(second, project.id, page.id, discard),
  ).toEqual(current);
  expect(await lib.getPage(owner, project.id, page.id)).toEqual(current);
  expect(await lib.listPages(owner, project.id, {})).toEqual([current]);
  expect(await unchanged()).toEqual(before);
  expect(
    Buffer.from(
      (await readPageRaster(db, store, project.id, source.id, b)).bytes,
    ),
  ).toEqual(newBytes);
  expect(deleteKey).not.toHaveBeenCalled();
  expect(deleteVersion).not.toHaveBeenCalled();
});

it("refuses wrong head number/hash, source version, capture identity and role without mutating pending state", async () => {
  const { db, catalog, lib, owner, project, source, page, capture, store } =
    await setup();
  const viewer = {
    userId: randomUUID(),
    externalSubject: "fixture:pending-viewer",
  };
  await catalog.registerUser(viewer, "Viewer", "pending_viewer");
  await inviteAndAcceptFixtureMember(
    catalog,
    owner,
    project.id,
    viewer.userId,
    "viewer",
  );
  const retain = () =>
    lib.retainPageCapture(owner, project.id, source.id, source.version, {
      ...raster,
      bytes: newBytes,
    });
  const b = await retain();
  const c = await retain();
  const foreignSource = await lib.createSource(
    owner,
    project.id,
    sourceRequest("foreign-pending"),
  );
  const foreign = await lib.retainPageCapture(
    owner,
    project.id,
    foreignSource.id,
    foreignSource.version,
    raster,
  );
  const attach = {
    expected: page.head,
    expectedSourceVersion: source.version,
    capture: b,
  };
  const pending = await lib.setPendingPageCapture(
    owner,
    project.id,
    page.id,
    attach,
  );
  const discard = { expected: page.head, captureId: b.captureId };
  const snapshot = async () =>
    Promise.all(
      [
        "library_items",
        "library_sources",
        "library_page_heads",
        "library_page_revisions",
        "library_page_receipts",
        "library_page_pending_captures",
        "library_page_captures",
      ].map(
        async (table) =>
          (
            await db.query(
              `SELECT * FROM ${table} t WHERE project_id=$1 ORDER BY to_jsonb(t)::text`,
              [project.id],
            )
          ).rows,
      ),
    );
  const pinned = await readPageRaster(db, store, project.id, source.id, c);
  await store.deleteVersion(pinned.key, pinned.versionId);
  const before = await snapshot();
  for (const expected of [
    { ...page.head, revision: page.head.revision + 1 },
    { ...page.head, revisionHash: "sha256:" + "f".repeat(64) },
  ]) {
    await expect(
      lib.setPendingPageCapture(owner, project.id, page.id, {
        ...attach,
        expected,
      }),
    ).rejects.toBeInstanceOf(CatalogConflictError);
    await expect(
      lib.discardPendingPageCapture(owner, project.id, page.id, {
        ...discard,
        expected,
      }),
    ).rejects.toBeInstanceOf(CatalogConflictError);
  }
  for (const input of [
    { ...attach, expectedSourceVersion: source.version + 1 },
    { ...attach, capture },
    { ...attach, capture: { ...b, width: b.width + 1 } },
    { ...attach, capture: c },
  ])
    await expect(
      lib.setPendingPageCapture(owner, project.id, page.id, input),
    ).rejects.toBeInstanceOf(CatalogConflictError);
  await expect(
    lib.setPendingPageCapture(owner, project.id, page.id, {
      ...attach,
      capture: foreign,
    }),
  ).rejects.toBeInstanceOf(CatalogNotFoundError);
  expect(await lib.getPage(viewer, project.id, page.id)).toEqual(pending);
  await expect(
    lib.setPendingPageCapture(viewer, project.id, page.id, attach),
  ).rejects.toMatchObject({ statusCode: 403 });
  await expect(
    lib.discardPendingPageCapture(viewer, project.id, page.id, discard),
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(await snapshot()).toEqual(before);
  expect(await lib.getPage(owner, project.id, page.id)).toEqual(pending);
  const edited = await lib.editPage(owner, project.id, page.id, {
    expected: page.head,
    idempotencyKey: "edit-with-pending",
    edit: { kind: "add_group", groupId: randomUUID(), name: "New group" },
  });
  expect(await lib.getPage(owner, project.id, page.id)).toEqual({
    ...edited,
    pendingCapture: pending.pendingCapture,
  });
  await expect(
    lib.discardPendingPageCapture(owner, project.id, page.id, discard),
  ).rejects.toBeInstanceOf(CatalogConflictError);
  expect(
    await lib.discardPendingPageCapture(owner, project.id, page.id, {
      ...discard,
      expected: edited.head,
    }),
  ).toEqual(edited);
});

it("hides stale source reviews and fails closed on corrupt stored review identity or raster", async () => {
  const { db, lib, owner, second, project, source, page, store } =
    await setup();
  const capture = await lib.retainPageCapture(
    owner,
    project.id,
    source.id,
    source.version,
    { ...raster, bytes: newBytes },
  );
  const prep = {
    expected: page.head,
    expectedSourceVersion: source.version,
    capture,
  };
  const review = await lib.preparePageRefresh(owner, project.id, page.id, prep);
  const scope = [project.id, page.id, review.reviewId];
  const read = () => lib.getOwnPageReview(owner, project.id, page.id);
  const pixels = () =>
    lib.getOwnPageReviewRaster(owner, project.id, page.id, review.reviewId);
  expect(await read()).toEqual({
    projectId: project.id,
    pageId: page.id,
    sourceId: source.id,
    ...review,
  });
  expect(await lib.getOwnPageReview(second, project.id, page.id)).toBeNull();
  expect(Buffer.from((await pixels()).bytes)).toEqual(newBytes);
  const change = (body: unknown) =>
    db.query(
      "UPDATE library_page_reviews SET body=$4 WHERE project_id=$1 AND page_id=$2 AND review_id=$3",
      [...scope, JSON.stringify(body)],
    );
  for (const body of [
    {
      ...review.review,
      baseHead: { ...page.head, revisionHash: "sha256:" + "0".repeat(64) },
    },
    { ...review.review, capture: page.revision.capture },
    { ...review.review, capture: { ...capture, width: capture.width + 1 } },
    {
      ...review.review,
      regions: [{ regionId: randomUUID(), outcome: "missing" }],
    },
  ]) {
    await change(body);
    await expect(read()).rejects.toBeInstanceOf(CatalogConflictError);
    await expect(pixels()).rejects.toBeInstanceOf(CatalogConflictError);
  }
  await change(review.review);
  const pinned = await pixels();
  await store.deleteVersion(pinned.key, pinned.versionId);
  await expect(pixels()).rejects.toBeInstanceOf(CatalogConflictError);
  await db.query(
    "UPDATE library_sources SET version=version+1 WHERE project_id=$1 AND id=$2",
    [project.id, source.id],
  );
  expect(await read()).toBeNull();
  await expect(pixels()).rejects.toBeInstanceOf(CatalogNotFoundError);
  // Stale review remains stored, not silently consumed by a read.
  expect(
    (
      await db.query(
        "SELECT review_id FROM library_page_reviews WHERE project_id=$1 AND page_id=$2 AND review_id=$3",
        scope,
      )
    ).rows,
  ).toHaveLength(1);
  expect(await lib.getPage(owner, project.id, page.id)).toEqual(page);
});

it("keeps own review reads nonmutating across sole cancellation and a head-only advance", async () => {
  const { db, store, lib, owner, second, project, source, page } =
    await setup();
  const capture = await lib.retainPageCapture(
    owner,
    project.id,
    source.id,
    source.version,
    { ...raster, bytes: newBytes },
  );
  const prep = {
    expected: page.head,
    expectedSourceVersion: source.version,
    capture,
  };
  const snapshot = async () => ({
    rows: await Promise.all(
      [
        "library_sources",
        "library_items",
        "library_page_captures",
        "library_page_heads",
        "library_page_revisions",
        "library_page_receipts",
        "library_page_reviews",
        "library_page_pending_captures",
      ].map(
        async (table) =>
          (
            await db.query(
              `SELECT to_jsonb(t) AS row FROM ${table} t WHERE project_id=$1 ORDER BY to_jsonb(t)::text`,
              [project.id],
            )
          ).rows,
      ),
    ),
    keys: await store.list(""),
  });
  const read = () => lib.getOwnPageReview(owner, project.id, page.id);
  const before = await snapshot();
  expect(await read()).toBeNull();
  const first = await lib.preparePageRefresh(owner, project.id, page.id, prep);
  const preparedSnapshot = await snapshot();
  expect(await read()).toEqual({
    projectId: project.id,
    pageId: page.id,
    sourceId: source.id,
    ...first,
  });
  expect(await lib.getOwnPageReview(second, project.id, page.id)).toBeNull();
  expect(await lib.getPage(owner, project.id, page.id)).toEqual(page);
  expect(await snapshot()).toEqual(preparedSnapshot);
  expect(
    await lib.refreshPage(owner, project.id, page.id, {
      action: "cancel",
      reviewId: first.reviewId,
    }),
  ).toEqual({ cancelled: true });
  expect(await read()).toBeNull();
  expect(await lib.getPage(owner, project.id, page.id)).toEqual(page);
  expect(await snapshot()).toEqual(before);

  const stale = await lib.preparePageRefresh(owner, project.id, page.id, prep);
  const advanced = await lib.editPage(second, project.id, page.id, {
    expected: page.head,
    idempotencyKey: "unrelated-edit",
    edit: { kind: "add_group", groupId: randomUUID(), name: "New group" },
  });
  expect(advanced.head.revision).toBe(page.head.revision + 1);
  expect(advanced.head.revisionHash).not.toBe(page.head.revisionHash);
  expect(advanced.revision.capture).toEqual(page.revision.capture);
  expect((await lib.getSource(owner, project.id, source.id)).version).toBe(
    source.version,
  );
  const baseline = await snapshot();
  expect(await read()).toBeNull();
  expect(await lib.getOwnPageReview(second, project.id, page.id)).toBeNull();
  await expect(
    lib.getOwnPageReview(owner, project.id, randomUUID()),
  ).rejects.toBeInstanceOf(CatalogNotFoundError);
  const refused = lib.refreshPage(owner, project.id, page.id, {
    action: "save",
    ...prep,
    reviewId: stale.reviewId,
    decisions: [],
    confirmationDigest: refreshConfirmationDigest(stale.review, []),
    idempotencyKey: "stale-head",
  });
  await expect(refused).rejects.toBeInstanceOf(CatalogConflictError);
  await expect(refused).rejects.toThrow("Page head changed.");
  expect(await lib.getPage(owner, project.id, page.id)).toEqual(advanced);
  expect(await snapshot()).toEqual(baseline);
  expect(
    (
      await db.query(
        "SELECT review_id,body FROM library_page_reviews WHERE project_id=$1 AND page_id=$2",
        [project.id, page.id],
      )
    ).rows,
  ).toEqual([{ review_id: stale.reviewId, body: stale.review }]);
});
