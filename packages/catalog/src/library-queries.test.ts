import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import {
  CreateSourceRequestSchema,
  type CatalogKnownRows,
  CreateItemRequestSchema,
  CreateClipCandidateRequestSchema,
  SourceListQuerySchema,
  ItemListQuerySchema,
  ItemSnapshotQuerySchema,
  libraryPageSize,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { SharedProjectCatalog } from "./index.ts";
import { CatalogNotFoundError } from "./catalog-errors.ts";
import {
  listLibrarySources,
  readLibrarySource,
  readLibrarySourceCounts,
  listLibraryItems,
  readLibraryItemCount,
  readLibraryItemRow,
  readLibraryQuoteLocation,
} from "./library-queries.ts";

let database: PGlite | undefined;
afterAll(async () => {
  await database?.close();
});
const confirmed = (value: string) => ({ value, state: "confirmed" as const });
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
const sorted = (...values: string[]) => values.sort();

it("queries real scoped library rows, including hidden, legacy, and page records, with stable ordering and exact counts", async () => {
  const db = (database = await createMigratedCloudTestDatabase());
  let now = new Date("2026-01-01T00:00:00Z");
  const catalog = new SharedProjectCatalog(
    db,
    new MemoryTranscriptObjectStore(),
    () => now,
  );
  const owner = {
    userId: randomUUID(),
    externalSubject: "fixture:query-owner",
  };
  const colleague = {
    userId: randomUUID(),
    externalSubject: "fixture:query-colleague",
  };
  await catalog.registerUser(owner, "Query Owner");
  await catalog.registerUser(colleague, "Query Colleague");
  const a = await catalog.createProject(owner, {
    name: "Query A",
    kind: "shared",
  });
  const b = await catalog.createProject(owner, {
    name: "Query B",
    kind: "shared",
  });
  await inviteAndAcceptFixtureMember(
    catalog,
    owner,
    a.id,
    colleague.userId,
    "researcher",
  );
  const lib = catalog.library;
  const makeSource = (project: string, title: string) =>
    lib.createSource(
      owner,
      project,
      CreateSourceRequestSchema.parse({
        kind: "offline",
        bibliography: { title: confirmed(title) },
        details: { subtype: "book" },
      }),
    );
  const old = await makeSource(a.id, "Alpha 100%_literal");
  now = new Date("2026-01-02T00:00:00Z");
  const recent = await makeSource(a.id, "Beta");
  const tied = await makeSource(a.id, "Empty");
  const unknown = await makeSource(a.id, "Unknown");
  const foreign = await makeSource(b.id, "Alpha 100%_literal");
  // Sources may share the same ID across projects. Exercise the actual
  // compound-key join with a different title, hidden flag and sort time.
  await db.query(
    "INSERT INTO library_sources(project_id,id,kind,bibliography,details,recent_sort_at) VALUES($1,$2,'offline',$3,$4,NULL)",
    [
      b.id,
      old.id,
      JSON.stringify({ title: confirmed("Foreign same ID") }),
      JSON.stringify({ subtype: "book" }),
    ],
  );
  const quote = (
    project: string,
    sourceId: string,
    actor = owner,
    text = "needle",
  ) =>
    lib.createItem(
      actor,
      project,
      CreateItemRequestSchema.parse({
        kind: "quote",
        sourceId,
        content: { text },
        topics: ["Archive", "Zebra"],
        notes: "A note",
      }),
    );
  const q1 = await quote(a.id, old.id);
  const q2 = await quote(a.id, recent.id, colleague, "different text");
  const qb = await quote(b.id, foreign.id);
  const sharedIdForeignItem = await quote(b.id, old.id);
  now = new Date("2026-01-03T00:00:00Z");
  const still = await lib.createItem(
    owner,
    a.id,
    CreateItemRequestSchema.parse({
      kind: "still",
      sourceId: old.id,
      content: { title: "Recent still" },
    }),
  );
  const pageId = randomUUID();
  // A page is a separate library kind, not a logged item. Its row alone
  // is sufficient for the list/count boundary (revision APIs tested separately).
  await db.query(
    "INSERT INTO library_items(id,project_id,source_id,kind,content,created_by,created_at,updated_at) VALUES($1,$2,$3,'page','{}'::jsonb,$4,$5,$5)",
    [pageId, a.id, old.id, owner.userId, now.toISOString()],
  );
  // Seed a genuine legacy clip through the existing catalog entry point.
  const clip = await catalog.createClipCandidate(
    owner,
    a.id,
    CreateClipCandidateRequestSchema.parse({
      idempotencyKey: "queries-legacy",
      video: {
        youtubeVideoId: "M7lc1UVf-VE",
        canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
        title: "Legacy archive",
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
      notes: "Legacy clip notes",
      tags: ["Archive"],
    }),
  );
  const legacyRow = await readLibraryItemRow(db, a.id, clip.id);
  const legacySourceId = legacyRow.item.sourceId;
  expect(legacyRow).toMatchObject({
    legacy: true,
    item: { id: clip.id, kind: "clip", projectId: a.id },
  });
  expect(
    ids(await lib.lookupYouTubeSources(owner, a.id, "M7lc1UVf-VE")),
  ).toEqual([legacySourceId]);
  expect(await lib.lookupYouTubeSources(owner, b.id, "M7lc1UVf-VE")).toEqual(
    [],
  );
  await expect(
    lib.lookupYouTubeSources(colleague, b.id, "M7lc1UVf-VE"),
  ).rejects.toThrow();
  // Search presence is project-scoped even for hidden and unlinked sources.
  const archivedMediaId = "AAAAAAAAAAA";
  const archivedId = randomUUID();
  // An explicit YouTube library source has a registry identity even when
  // it has no project_videos membership (migration 0083).
  await db.query(
    "INSERT INTO videos(id,youtube_video_id,source_provider,provider_media_id) VALUES($1,$2,'youtube',$2)",
    [archivedId, archivedMediaId],
  );
  await db.query(
    "INSERT INTO library_sources(project_id,id,kind,source_identity,hidden_at,hidden_by) VALUES($1,$2,'youtube',$3,now(),$4)",
    [
      a.id,
      archivedId,
      JSON.stringify({
        schemaVersion: 1,
        provider: "youtube",
        providerMediaId: archivedMediaId,
        canonicalUrl: "https://www.youtube.com/watch?v=" + archivedMediaId,
      }),
      owner.userId,
    ],
  );
  await lib.updateSource(owner, a.id, legacySourceId, {
    expectedVersion: (await lib.getSource(owner, a.id, legacySourceId)).version,
    hidden: true,
  });
  const searchIds = [
    "M7lc1UVf-VE",
    archivedMediaId,
    "BBBBBBBBBBB",
    archivedMediaId,
  ];
  expect(
    await catalog.findProjectYouTubeMediaIds(colleague, a.id, searchIds),
  ).toEqual(new Set(["M7lc1UVf-VE", archivedMediaId]));
  expect(
    await catalog.findProjectYouTubeMediaIds(owner, b.id, searchIds),
  ).toEqual(new Set());
  await expect(
    catalog.findProjectYouTubeMediaIds(colleague, b.id, searchIds),
  ).rejects.toThrow();
  // Remove the isolated fixture and restore the legacy row for the existing
  // list/count assertions below.
  await db.query("DELETE FROM library_sources WHERE project_id=$1 AND id=$2", [
    a.id,
    archivedId,
  ]);
  await db.query("DELETE FROM videos WHERE id=$1", [archivedId]);
  await lib.updateSource(owner, a.id, legacySourceId, {
    expectedVersion: (await lib.getSource(owner, a.id, legacySourceId)).version,
    hidden: false,
  });
  // Assign explicit ordering values after the real writes, including ties
  // and the nullable legacy timestamp, independent of trigger behavior.
  await db.query(
    "UPDATE library_sources SET recent_sort_at = CASE WHEN id=$2 THEN '2026-01-01T00:00:00Z'::timestamptz WHEN id=$3 OR id=$4 THEN '2026-01-02T00:00:00Z'::timestamptz WHEN id=$5 THEN '2026-01-03T00:00:00Z'::timestamptz ELSE NULL END WHERE project_id=$1",
    [a.id, old.id, recent.id, tied.id, legacySourceId],
  );
  await lib.updateSource(owner, a.id, recent.id, {
    expectedVersion: recent.version,
    hidden: true,
  });
  await lib.setItemHidden(owner, a.id, q1.id, true);
  const sources = (q: unknown = {}) =>
    listLibrarySources(db, a.id, SourceListQuerySchema.parse(q));
  const items = (q: unknown = {}) =>
    listLibraryItems(db, a.id, ItemListQuerySchema.parse(q));
  const sourceIds = sorted(
    old.id,
    recent.id,
    tied.id,
    unknown.id,
    legacySourceId,
  );
  const recentIds = [
    legacySourceId,
    ...sorted(recent.id, tied.id),
    old.id,
    unknown.id,
  ];
  expect(await readLibrarySourceCounts(db, a.id)).toEqual({
    visible: 4,
    hidden: 1,
  });
  expect(await readLibrarySourceCounts(db, b.id)).toEqual({
    visible: 2,
    hidden: 0,
  });
  expect(
    ids(await sources({ ids: [old.id, recent.id, foreign.id].join(",") })),
  ).toEqual(sorted(old.id, recent.id));
  expect(ids(await sources())).toEqual(sourceIds);
  expect(ids(await sources({ sort: "recent" }))).toEqual(recentIds);
  expect(ids(await sources({ sort: "recent", limit: 2, offset: 1 }))).toEqual(
    recentIds.slice(1, 3),
  );
  expect(ids(await sources({ limit: 2 }))).toEqual(sourceIds.slice(0, 2));
  expect(ids(await sources({ limit: 2, offset: 2 }))).toEqual(
    sourceIds.slice(2, 4),
  );
  expect(ids(await sources({ limit: 2, offset: 4 }))).toEqual(
    sourceIds.slice(4),
  );
  expect(await sources({ offset: 5 })).toEqual([]);
  expect(ids(await sources({ hidden: "only" }))).toEqual([recent.id]);
  expect(ids(await sources({ hidden: "exclude" }))).toEqual(
    sourceIds.filter((id) => id !== recent.id),
  );
  expect(ids(await sources({ kind: "offline", q: "%_LITERAL" }))).toEqual([
    old.id,
  ]);
  // An offline type is chosen before paging, not from whatever is on the page.
  expect(
    ids(await sources({ kind: "offline", subtype: "book", limit: 1 })),
  ).toHaveLength(1);
  expect(await sources({ kind: "offline", subtype: "print_article" })).toEqual(
    [],
  );
  await db.query(
    `UPDATE library_sources SET details = '{"subtype":"print_article"}'::jsonb WHERE project_id=$1 AND id=$2`,
    [a.id, unknown.id],
  );
  expect(
    ids(
      await sources({
        kind: "offline",
        subtype: "print_article",
        sort: "recent",
        limit: 1,
      }),
    ),
  ).toEqual([unknown.id]);
  expect(ids(await sources({ topic: "aRCHive" }))).toEqual(
    sorted(old.id, recent.id, legacySourceId),
  );
  expect(await sources({ q: "Foreign same ID" })).toEqual([]);
  expect(await readLibrarySource(db, a.id, old.id)).toMatchObject({
    projectId: a.id,
    bibliography: { title: confirmed("Alpha 100%_literal") },
    addedAt: "2026-01-01T00:00:00.000Z",
    hidden: false,
  });
  expect(await readLibrarySource(db, a.id, recent.id)).toMatchObject({
    hidden: true,
  });
  expect(await readLibrarySource(db, a.id, unknown.id)).toMatchObject({
    addedAt: null,
  });
  await expect(readLibrarySource(db, a.id, foreign.id)).rejects.toBeInstanceOf(
    CatalogNotFoundError,
  );
  await expect(
    readLibrarySource(db, a.id, randomUUID()),
  ).rejects.toBeInstanceOf(CatalogNotFoundError);

  expect(
    (await sources()).every((source) => source.loggedCounts === undefined),
  ).toBe(true);
  const counted = await sources({
    sort: "recent",
    includeLoggedCounts: "true",
  });
  expect(ids(counted)).toEqual(recentIds);
  expect(
    Object.fromEntries(counted.map((s) => [s.id, s.loggedCounts])),
  ).toEqual({
    [old.id]: [
      { kind: "still", count: 1 },
      { kind: "quote", count: 1 },
    ],
    [recent.id]: [{ kind: "quote", count: 1 }],
    [tied.id]: [],
    [unknown.id]: [],
    [legacySourceId]: [{ kind: "clip", count: 1 }],
  });
  expect(
    await sources({
      sort: "recent",
      includeLoggedCounts: "true",
      limit: 2,
      offset: 2,
    }),
  ).toEqual(counted.slice(2, 4));
  expect(await readLibraryItemCount(db, a.id)).toEqual({ total: 4 });
  expect(await readLibraryItemCount(db, b.id)).toEqual({ total: 2 });
  const itemIds = [...sorted(still.id, clip.id), ...sorted(q1.id, q2.id)];
  expect(ids(await items())).toEqual(itemIds);
  expect(ids(await items({ limit: 2 }))).toEqual(itemIds.slice(0, 2));
  expect(ids(await items({ limit: 2, offset: 2 }))).toEqual(itemIds.slice(2));
  expect(await items({ offset: 4 })).toEqual([]);
  expect(ids(await items({ exportStatus: "not_requested", limit: 1 }))).toEqual(
    [clip.id],
  );
  expect(await items({ exportStatus: "queued" })).toEqual([]);
  expect(await items({ exportStatus: "not_requested", kind: "quote" })).toEqual(
    [],
  );
  expect(await items({ exportStatus: "not_requested", offset: 1 })).toEqual([]);
  expect(
    await items({ exportStatus: "not_requested", topic: "not a topic" }),
  ).toEqual([]);
  expect(
    ids(
      await lib.itemChanges(
        owner,
        a.id,
        ItemListQuerySchema.parse({ exportStatus: "not_requested" }),
        [],
      ),
    ),
  ).toEqual([clip.id]);
  expect(
    ids(
      await lib.itemSnapshot(
        owner,
        a.id,
        ItemSnapshotQuerySchema.parse({ exportStatus: "not_requested" }),
      ),
    ),
  ).toEqual([clip.id]);
  expect(
    ItemListQuerySchema.safeParse({ exportStatus: "unknown" }).success,
  ).toBe(false);
  await db.query(
    "UPDATE clip_candidates SET export_status = 'queued' WHERE project_id = $1 AND id = $2",
    [a.id, clip.id],
  );
  expect(await items({ exportStatus: "not_requested" })).toEqual([]);
  expect(ids(await items({ exportStatus: "queued" }))).toEqual([clip.id]);
  await db.query(
    "UPDATE clip_candidates SET export_status = 'not_requested' WHERE project_id = $1 AND id = $2",
    [a.id, clip.id],
  );

  expect(ids(await items({ hidden: "only" }))).toEqual([q1.id]);
  expect(ids(await items({ hidden: "exclude" }))).toEqual(
    itemIds.filter((id) => id !== q1.id),
  );
  expect(
    ids(
      await items({
        sourceId: recent.id,
        logger: colleague.userId,
        kind: "quote",
      }),
    ),
  ).toEqual([q2.id]);
  expect(
    ids(await items({ topic: "archive", kind: "quote", q: "NEEDLE" })),
  ).toEqual([q1.id]);
  expect(ids(await items({ q: "%_literal" }))).toEqual([still.id, q1.id]);
  expect(ids(await items({ q: "A NOTE" }))).toEqual(sorted(q1.id, q2.id));
  expect(await items({ q: "Foreign same ID" })).toEqual([]);
  const snapshot = await lib.sourceSnapshot(owner, a.id);
  expect(ids(snapshot)).toEqual(sourceIds);
  expect(snapshot.find((row) => row.id === recent.id)).toMatchObject({
    projectId: a.id,
    hidden: true,
  });
  expect(
    snapshot.every((row) => !("bibliography" in row) && !("details" in row)),
  ).toBe(true);
  await expect(lib.sourceSnapshot(colleague, b.id)).rejects.toThrow();
  await expect(lib.itemSnapshot(colleague, b.id, {})).rejects.toThrow();
  const allIdentities = await lib.itemSnapshot(owner, a.id, {});
  expect(ids(allIdentities)).toEqual(itemIds);
  expect(
    allIdentities.every((row) => !("content" in row) && !("notes" in row)),
  ).toBe(true);
  for (const q of [
    { hidden: "only" },
    { hidden: "exclude" },
    { topic: "archive", kind: "quote", q: "NEEDLE" },
    { sourceId: recent.id, logger: colleague.userId },
    { q: "Foreign same ID" },
    { q: "%_literal" },
  ]) {
    expect(
      ids(
        await lib.itemSnapshot(owner, a.id, ItemSnapshotQuerySchema.parse(q)),
      ),
    ).toEqual(ids(await items(q)));
  }
  const known = (rows: { revision: string }[]): CatalogKnownRows =>
    rows.map(({ revision }) => revision);
  const sourceQuery = SourceListQuerySchema.parse({
    sort: "recent",
    includeLoggedCounts: "true",
  });
  const sourcePage = await lib.sourceChanges(owner, a.id, sourceQuery, []);
  expect(sourcePage.map((entry) => entry.row)).toEqual(counted);
  const unchangedSources = await lib.sourceChanges(
    owner,
    a.id,
    sourceQuery,
    known(sourcePage),
  );
  expect(ids(unchangedSources)).toEqual(ids(sourcePage));
  expect(unchangedSources.every((entry) => !entry.row)).toBe(true);

  expect(
    await lib.sourceChanges(
      owner,
      a.id,
      { ...sourceQuery, ids: [recent.id] },
      known(sourcePage),
    ),
  ).toEqual(unchangedSources.filter((entry) => entry.id === recent.id));

  const itemQuery = ItemListQuerySchema.parse({});
  const itemPage = await lib.itemChanges(owner, a.id, itemQuery, []);
  expect(itemPage.map((entry) => entry.row)).toEqual(await items());
  const unchangedItems = await lib.itemChanges(
    owner,
    a.id,
    itemQuery,
    known(itemPage),
  );
  expect(ids(unchangedItems)).toEqual(ids(itemPage));
  expect(unchangedItems.every((entry) => !entry.row)).toBe(true);

  const orders = {
    new: itemIds,
    old: [...sorted(q1.id, q2.id), ...sorted(still.id, clip.id)],
    src: [still.id, q1.id, q2.id, clip.id],
  };
  for (const [sort, expected] of Object.entries(orders)) {
    const paged = [];
    for (const offset of [0, 2]) {
      const query = ItemListQuerySchema.parse({ sort, limit: 2, offset });
      const page = await items(query);
      const changes = await lib.itemChanges(owner, a.id, query, []);
      expect(changes.map((entry) => entry.row)).toEqual(page);
      const cached = await lib.itemChanges(owner, a.id, query, known(itemPage));
      expect(ids(cached)).toEqual(ids(page));
      expect(cached.every((entry) => !entry.row)).toBe(true);
      paged.push(...ids(page));
    }
    expect(paged).toEqual(expected);
    expect(ids(await items({ sort, hidden: "exclude" }))).toEqual(
      expected.filter((id) => id !== q1.id),
    );
    expect(ids(await items({ sort, hidden: "only" }))).toEqual([q1.id]);
    expect(ids(await items({ sort, kind: "quote", topic: "archive" }))).toEqual(
      expected.filter((id) => id === q1.id || id === q2.id),
    );
    expect(
      ids(
        await lib.itemSnapshot(
          owner,
          a.id,
          ItemSnapshotQuerySchema.parse({ sort }),
        ),
      ),
    ).toEqual(expected);
  }
  await db.query(
    "UPDATE library_sources SET bibliography = $3 WHERE project_id = $1 AND id = $2",
    [a.id, old.id, JSON.stringify({ title: confirmed("Zulu") })],
  );
  const renamed = await lib.itemChanges(
    owner,
    a.id,
    ItemListQuerySchema.parse({ sort: "src" }),
    known(itemPage),
  );
  expect(ids(renamed)).toEqual([q2.id, clip.id, still.id, q1.id]);
  expect(renamed.every((entry) => !entry.row)).toBe(true);
  await db.query(
    "UPDATE library_sources SET bibliography = $3 WHERE project_id = $1 AND id = $2",
    [a.id, old.id, JSON.stringify({ title: confirmed("Alpha 100%_literal") })],
  );

  await lib.setItemHidden(owner, a.id, q1.id, false);
  expect(
    (await lib.itemSnapshot(owner, a.id, {})).find((row) => row.id === q1.id),
  ).toMatchObject({ hidden: false, version: q1.version });
  const visibilityChanges = await lib.itemChanges(
    owner,
    a.id,
    itemQuery,
    known(itemPage),
  );
  expect(
    visibilityChanges.flatMap((entry) => (entry.row ? [entry.row] : [])),
  ).toMatchObject([
    { id: q1.id, version: q1.version, hidden: false, hiddenAt: null },
  ]);
  const [selected] = await lib.itemChanges(
    owner,
    a.id,
    itemQuery,
    known(visibilityChanges),
    q1.id,
  );
  expect(selected).toMatchObject({ id: q1.id });
  expect(selected?.row).toBeUndefined();
  await expect(
    lib.itemChanges(colleague, b.id, itemQuery, known(itemPage)),
  ).rejects.toThrow();

  await lib.setItemHidden(owner, a.id, q1.id, true);
  const hidden = await readLibraryItemRow(db, a.id, q1.id);
  expect(hidden).toMatchObject({
    legacy: false,
    item: {
      id: q1.id,
      projectId: a.id,
      sourceId: old.id,
      hidden: true,
      hiddenAt: now.toISOString(),
      topics: ["Archive", "Zebra"],
    },
  });
  expect(await readLibraryItemRow(db, a.id, q2.id)).toMatchObject({
    legacy: false,
    item: { hidden: false, hiddenAt: null },
  });
  await lib.deleteItem(owner, a.id, q2.id, q2.version);
  const sourceChanges = await lib.sourceChanges(
    owner,
    a.id,
    sourceQuery,
    known(sourcePage),
  );
  expect(
    sourceChanges.flatMap((entry) => (entry.row ? [entry.row] : [])),
  ).toMatchObject([{ id: recent.id, loggedCounts: [] }]);
  expect(ids(await lib.itemSnapshot(owner, a.id, {}))).toEqual(
    itemIds.filter((id) => id !== q2.id),
  );
  expect(ids(await lib.itemSnapshot(owner, b.id, {}))).toEqual(
    expect.arrayContaining([qb.id, sharedIdForeignItem.id]),
  );
  for (const id of [qb.id, sharedIdForeignItem.id, pageId, randomUUID()]) {
    await expect(readLibraryItemRow(db, a.id, id)).rejects.toBeInstanceOf(
      CatalogNotFoundError,
    );
  }
  // A deliberately reverse-inserted tie crosses a real UI page boundary.
  // The foreign project has newer rows and must never contribute to rank.
  const seed = async (
    projectId: string,
    sourceId: string,
    prefix: string,
    n: number,
    time: string,
  ) => {
    await db.query(
      `INSERT INTO library_items(id,project_id,source_id,kind,content,created_by,created_at,updated_at)
       SELECT ($3::text || lpad(i::text,12,'0'))::uuid, $1, $2,
         CASE WHEN i % 2 = 0 THEN 'still' ELSE 'quote' END,
         CASE WHEN i % 2 = 0 THEN '{}'::jsonb ELSE '{"text":"Tied quote"}'::jsonb END,
         $4, $5, $5
       FROM generate_series($6::integer,1,-1) AS i`,
      [projectId, sourceId, prefix, owner.userId, time, n],
    );
  };
  const prefix = "019fbd01-1c70-72ea-8dbc-";
  const seededId = (n: number) => prefix + String(n).padStart(12, "0");
  await seed(a.id, old.id, prefix, 32, "2026-01-04T00:00:00Z");
  await seed(
    b.id,
    foreign.id,
    "019fbd01-1c71-72ea-8dbc-",
    32,
    "2026-01-05T00:00:00Z",
  );
  const target = seededId(31);
  const viewer = {
    userId: randomUUID(),
    externalSubject: "fixture:locator-viewer",
  };
  await catalog.registerUser(viewer, "Locator viewer");
  await inviteAndAcceptFixtureMember(
    catalog,
    owner,
    a.id,
    viewer.userId,
    "viewer",
  );
  const parity = async (id: string, page: number, hidden: boolean) => {
    const receipt = await lib.locateQuote(viewer, a.id, id);
    expect(receipt).toMatchObject({
      item: { id, projectId: a.id, hidden, kind: "quote" },
      page,
    });
    const rows = await items({
      sort: "new",
      hidden: hidden ? "only" : "exclude",
      limit: libraryPageSize,
      offset: page * libraryPageSize,
    });
    expect(rows.find((row) => row.id === id)).toEqual(receipt.item);
    return receipt;
  };
  await parity(seededId(29), 0, false);
  const initial = await parity(target, 1, false);
  const querySpy = vi.spyOn(db, "query");
  try {
    expect(await readLibraryQuoteLocation(db, a.id, target)).toEqual(initial);
    expect(querySpy).toHaveBeenCalledTimes(1);
  } finally {
    querySpy.mockRestore();
  }
  // Delete a preceding tied quote, insert a newer quote, then move it out of
  // the visible list. Each fresh receipt must reflect the same list ordering.
  await lib.deleteItem(owner, a.id, seededId(1), 1);
  await parity(target, 0, false);
  now = new Date("2026-01-06T00:00:00Z");
  const inserted = await quote(a.id, old.id);
  await parity(target, 1, false);
  await lib.setItemHidden(owner, a.id, inserted.id, true);
  await parity(target, 0, false);
  // The hidden list has its own independent rank, including mixed kinds.
  await db.query(
    `INSERT INTO library_item_hides(project_id,item_id,hidden_at,hidden_by)
     SELECT project_id,id,$2,$3 FROM library_items
     WHERE project_id=$1 AND id >= $4 AND id <= $5`,
    [a.id, now.toISOString(), owner.userId, seededId(2), seededId(31)],
  );
  await parity(target, 1, true);
  await lib.setItemHidden(owner, a.id, inserted.id, false);
  await parity(target, 0, true);
  await expect(lib.locateQuote(viewer, b.id, qb.id)).rejects.toMatchObject({
    statusCode: 403,
  });
  for (const id of [
    qb.id,
    sharedIdForeignItem.id,
    pageId,
    seededId(30),
    clip.id,
    randomUUID(),
    seededId(1),
  ]) {
    await expect(lib.locateQuote(viewer, a.id, id)).rejects.toBeInstanceOf(
      CatalogNotFoundError,
    );
  }
  await lib.deleteItem(owner, a.id, target, 1);
  await expect(lib.locateQuote(viewer, a.id, target)).rejects.toBeInstanceOf(
    CatalogNotFoundError,
  );
}, 120_000);

it("tracks a distinct Library visit per member and filters all three item reads", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    let now = new Date("2026-12-18T10:00:00.000Z");
    const catalog = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
      () => now,
    );
    const owner = {
      userId: randomUUID(),
      externalSubject: "fixture:seen-owner",
    };
    const editor = {
      userId: randomUUID(),
      externalSubject: "fixture:seen-editor",
    };
    const viewer = {
      userId: randomUUID(),
      externalSubject: "fixture:seen-viewer",
    };
    const outsider = {
      userId: randomUUID(),
      externalSubject: "fixture:seen-outsider",
    };
    for (const actor of [owner, editor, viewer, outsider])
      await catalog.registerUser(actor, actor.externalSubject);
    const project = await catalog.createProject(owner, {
      name: "Seen project",
    });
    const other = await catalog.createProject(owner, { name: "Other project" });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      editor.userId,
      "editor",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      viewer.userId,
      "viewer",
    );
    const lib = catalog.library;
    const source = await lib.createSource(
      owner,
      project.id,
      CreateSourceRequestSchema.parse({
        kind: "offline",
        bibliography: { title: confirmed("Fixture") },
        details: { subtype: "book" },
      }),
    );
    const make = (actor: typeof owner, text: string) =>
      lib.createItem(
        actor,
        project.id,
        CreateItemRequestSchema.parse({
          kind: "quote",
          sourceId: source.id,
          content: { text },
        }),
      );
    const old = await make(editor, "Old");
    const changed = await make(owner, "Own edited");
    now = new Date("2026-12-18T11:00:00.000Z");
    const first = await lib.markLibrarySeen(owner, project.id);
    expect(first).toEqual({ previousSeenAt: null, seenAt: now.toISOString() });
    expect(
      (await lib.markLibrarySeen(owner, other.id)).previousSeenAt,
    ).toBeNull();
    expect(
      (await lib.markLibrarySeen(viewer, project.id)).previousSeenAt,
    ).toBeNull();
    await expect(lib.markLibrarySeen(outsider, project.id)).rejects.toThrow();
    await expect(make(viewer, "Viewer must not write")).rejects.toThrow();
    await expect(
      lib.updateItem(viewer, project.id, changed.id, {
        expectedVersion: changed.version,
        notes: "Viewer must not edit",
      }),
    ).rejects.toThrow();
    await expect(
      lib.setItemHidden(viewer, project.id, old.id, true),
    ).rejects.toThrow();
    now = new Date("2026-12-18T12:00:00.000Z");
    const own = await make(owner, "Own untouched");
    const fresh = await make(editor, "Other new");
    await lib.updateItem(editor, project.id, changed.id, {
      expectedVersion: changed.version,
      notes: "Changed",
    });
    await lib.setItemHidden(owner, project.id, old.id, true);
    await lib.setItemHidden(owner, project.id, old.id, false);
    const visit = await lib.markLibrarySeen(owner, project.id);
    expect(visit).toEqual({
      previousSeenAt: first.seenAt,
      seenAt: now.toISOString(),
    });
    const query = ItemListQuerySchema.parse({
      updatedSince: visit.previousSeenAt,
    });
    const expected = sorted(changed.id, fresh.id);
    expect(ids(await lib.listItems(owner, project.id, query)).sort()).toEqual(
      expected,
    );
    expect(
      ids(await lib.itemChanges(owner, project.id, query, [])).sort(),
    ).toEqual(expected);
    expect(
      ids(await lib.itemSnapshot(owner, project.id, query)).sort(),
    ).toEqual(expected);
    expect(ids(await lib.listItems(viewer, project.id, query)).sort()).toEqual(
      sorted(changed.id, fresh.id, own.id),
    );
    expect(
      await lib.listItems(
        owner,
        project.id,
        ItemListQuerySchema.parse({ updatedSince: visit.seenAt }),
      ),
    ).toEqual([]);
    expect(
      ids(
        await lib.listItems(owner, project.id, ItemListQuerySchema.parse({})),
      ).sort(),
    ).toEqual(sorted(old.id, changed.id, own.id, fresh.id));
    expect((await lib.markLibrarySeen(viewer, project.id)).previousSeenAt).toBe(
      first.seenAt,
    );
    expect((await lib.markLibrarySeen(owner, other.id)).previousSeenAt).toBe(
      first.seenAt,
    );
    await expect(lib.listItems(outsider, project.id, query)).rejects.toThrow();
    // A backwards clock must not move a saved visit backwards.
    now = new Date("2026-12-18T11:30:00.000Z");
    expect(await lib.markLibrarySeen(owner, project.id)).toEqual({
      previousSeenAt: visit.seenAt,
      seenAt: visit.seenAt,
    });
  } finally {
    await db.close();
  }
});
