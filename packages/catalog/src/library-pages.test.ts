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

async function setup() {
  const db = await createMigratedCloudTestDatabase();
  databases.push(db);
  const store = new MemoryTranscriptObjectStore();
  const catalog = new SharedProjectCatalog(db, store);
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
  const result = await lib.refreshPage(owner, project.id, page.id, command);
  if (!("revision" in result)) throw Error("Refresh cancelled");
  expect(result.head.revision).toBe(3);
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
