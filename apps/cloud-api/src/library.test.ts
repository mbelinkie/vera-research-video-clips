import { inviteAndAcceptHttpFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";

import { SharedProjectCatalog } from "@research-video/catalog";
import {
  CreateSourceRequestSchema,
  LibrarySourceSchema,
  ResearchSearchPageSchema,
  DialogImportSearchPageSchema,
  UpdateSourceRequestSchema,
} from "@research-video/contracts";
import { canonicalWebLink, runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";

import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";

import { authenticateDevBearer, createCloudApi } from "./app.ts";

const fixtures: { app: ReturnType<typeof createCloudApi>; database: PGlite }[] =
  [];

afterEach(async () => {
  for (const { app, database } of fixtures.splice(0)) {
    await app.close();
    await database.close();
  }
});

function createFixture(database: PGlite, now?: () => Date) {
  const app = createCloudApi({
    catalog: new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      now,
    ),
    authenticate: authenticateDevBearer,
  });
  fixtures.push({ app, database });
  return {
    database,
    async register(label: string) {
      const id = randomUUID();
      const headers = { authorization: `Bearer ${id}|fixture:${label}` };
      const request = (
        method: "POST" | "GET" | "PATCH" | "PUT" | "DELETE",
        url: string,
        payload?: Record<string, unknown> | string[],
      ) =>
        app.inject({
          method,
          url,
          headers,
          ...(payload === undefined ? {} : { payload }),
        });
      expect(
        (await request("POST", "/api/session/register", { displayName: label }))
          .statusCode,
      ).toBe(200);
      const read = async <T = VersionedRecord>(
        method: "POST" | "GET" | "PATCH" | "PUT",
        url: string,
        payload?: Record<string, unknown>,
      ) => {
        const result = await request(method, url, payload);
        expect(result.statusCode, result.body).toBe(
          method === "POST" ? 201 : 200,
        );
        return result.json<T>();
      };
      return { id, read, request };
    },
  };
}

// Adding a source the project already has answers 200, not 201.
async function reusedSource(
  actor: {
    request: (
      method: "POST",
      url: string,
      payload: Record<string, unknown>,
    ) => PromiseLike<{ statusCode: number; body: string; json: () => unknown }>;
  },
  url: string,
  payload: Record<string, unknown>,
) {
  const result = await actor.request("POST", url, payload);
  expect(result.statusCode, result.body).toBe(200);
  return result.json();
}

async function createMigratedFixture(now?: () => Date) {
  return createFixture(await createMigratedCloudTestDatabase(), now);
}

type VersionedRecord = { id: string; version: number };

function confirmed(value: string) {
  return { value, state: "confirmed" };
}

const sourceIdentity = {
  schemaVersion: 1,
  provider: "youtube",
  providerMediaId: "M7lc1UVf-VE",
  canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
};

function clipFixture(idempotencyKey: string, identity = sourceIdentity) {
  const nativeTrackId = randomUUID();
  const englishTrackId = randomUUID();
  const selection = {
    trackId: englishTrackId,
    transcriptVersion: 1,
    firstSegmentId: randomUUID(),
    lastSegmentId: randomUUID(),
    transcriptStartMs: 300,
    transcriptEndMs: 2_900,
    exportStartMs: 0,
    exportEndMs: 3_400,
    text: "Preserve the selected transcript",
    timingPrecision: "cue",
  };
  const originalText = "Garder le passage sélectionné";
  return {
    idempotencyKey,
    video: {
      youtubeVideoId: identity.providerMediaId,
      canonicalUrl: identity.canonicalUrl,
      title: "Fixture interview",
      channel: "Fixture archive",
    },
    selection,
    languageEvidence: {
      schemaVersion: 2 as const,
      native: {
        role: "native" as const,
        language: "fr",
        text: originalText,
        trackId: nativeTrackId,
        trackVersion: 1,
        timingPrecision: "cue" as const,
      },
      english: {
        role: "english" as const,
        language: "en",
        text: selection.text,
        trackId: englishTrackId,
        trackVersion: 1,
        sourceTrackId: nativeTrackId,
        timingPrecision: "cue" as const,
      },
    },
    notes: "Original notes",
    tags: ["Opening"],
  };
}

// Today's API asks for the project's state (#286). Like added_by, these historical
// fixtures borrow the column and drop it again before migrating.
const addProjectState =
  "ALTER TABLE projects ADD COLUMN state text NOT NULL DEFAULT 'active'";

// A server never answers on a schema this old: a standalone one migrates before
// it listens and a shared one refuses to start (runtime.test.ts,
// shared-research-database.test.ts). These fixtures ask today's API to read a
// clip there anyway, so they lend it 0074's column for just that read.
async function readBeforeRangeRevisions<T>(
  database: PGlite,
  read: () => Promise<T>,
): Promise<T> {
  await database.exec(
    "ALTER TABLE clip_candidates ADD COLUMN range_revision integer NOT NULL DEFAULT 1",
  );
  const result = await read();
  await database.exec("ALTER TABLE clip_candidates DROP COLUMN range_revision");
  return result;
}

async function migrateBefore(database: PGlite, upperExclusive: string) {
  const migrations = fileURLToPath(
    new URL("../../../packages/db-cloud/migrations/", import.meta.url),
  );
  const dir = await mkdtemp(join(tmpdir(), "source-recent-history-"));
  try {
    const names = (await readdir(migrations)).filter(
      (name) =>
        /^\d{4}_.*\.sql$/u.test(name) &&
        (name < upperExclusive ||
          name === "0073_pilot_subject_admission.sql" ||
          name === "0092_people_profile_pending.sql"),
    );
    // These fixtures use today's catalog API to write historical Library
    // data. Its registration checks require the independent admission schema
    // (users, memberships and invitations) and profile onboarding, even
    // before the Library exists. Apply those real migrations without advancing
    // the Library migrations under test; the normal runner records each once.
    for (const name of names) {
      await copyFile(join(migrations, name), join(dir, name));
    }
    return await runCloudMigrations(database, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("cross-project research search", () => {
  it("returns card-ready matching items across current memberships, with stable pages", async () => {
    const { register } = await createMigratedFixture();
    const owner = await register("search-owner");
    const reader = await register("search-reader");
    const projects = [];
    for (const name of ["Research A", "Research B", "Research C"]) {
      const project = await owner.read("POST", "/api/projects", { name });
      const path = `/api/projects/${project.id}`;
      if (name !== "Research C")
        await inviteAndAcceptHttpFixtureMember(
          owner.request,
          reader.request,
          path,
          "viewer",
        );
      const source = await owner.read("POST", path + "/sources", {
        kind: "offline",
        bibliography: { title: confirmed("Shared archive") },
        details: { subtype: "book" },
      });
      const items = [];
      for (const [kind, content] of [
        ["quote", { text: "Research excerpt" }],
        ["still", { title: "Research photo" }],
        ["audio", { startMs: 0, endMs: 1000 }],
        ["clip", { startMs: 0, endMs: 1000 }],
      ] as const) {
        items.push(
          await owner.read("POST", path + "/items", {
            kind,
            sourceId: source.id,
            content,
            notes: "Research match",
            topics: ["Archive"],
          }),
        );
      }
      projects.push({ project, path, name, source, items });
    }
    const [a, b, c] = projects;
    if (!a || !b || !c) throw new Error("Missing search fixtures");
    const url = "/api/research/search";
    const search = async (query = "") => {
      const response = await reader.request("GET", url + query);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      return ResearchSearchPageSchema.parse(response.json());
    };
    const all = await search("?q=shared%20ARCHIVE");
    expect(all.hasMore).toBe(false);
    expect(all.results.map(({ item }) => item.id).sort()).toEqual(
      [...a.items, ...b.items].map(({ id }) => id).sort(),
    );
    for (const result of all.results) {
      const fixture = result.project.id === a.project.id ? a : b;
      expect(result.project).toEqual({
        id: fixture.project.id,
        name: fixture.name,
      });
      expect(result.item.projectId).toBe(fixture.project.id);
      expect(result.item.sourceId).toBe(fixture.source.id);
      expect(result.item.topics).toEqual(["Archive"]);
      expect(result.source).toMatchObject({
        id: fixture.source.id,
        projectId: fixture.project.id,
        bibliography: { title: confirmed("Shared archive") },
      });
    }
    const first = await search("?limit=3");
    const second = await search("?limit=3&offset=3");
    const last = await search("?limit=3&offset=6");
    expect([first.hasMore, second.hasMore, last.hasMore]).toEqual([
      true,
      true,
      false,
    ]);
    expect([...first.results, ...second.results, ...last.results]).toEqual(
      all.results,
    );
    expect(
      await search("?kind=quote&q=excerpt&projectId=" + b.project.id),
    ).toMatchObject({
      results: [{ item: { id: b.items[0]!.id, kind: "quote" } }],
      hasMore: false,
    });
    expect(await search("?q=no-match")).toEqual({
      results: [],
      hasMore: false,
    });
    expect(await search("?projectId=" + c.project.id)).toEqual({
      results: [],
      hasMore: false,
    });
    // RS#292: target scope, viewer permissions and hide filtering are checked
    // by the real server before paging, not by the renderer after the response.
    const dialogPath = a.path + "/library/import-search";
    const dialog = async (query = "") => {
      const response = await reader.request("GET", dialogPath + query);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      return DialogImportSearchPageSchema.parse(response.json());
    };
    expect(await dialog("?limit=1")).toMatchObject({
      targetProjectId: a.project.id,
      targetRole: "viewer",
      projects: [{ id: b.project.id, name: b.name, role: "viewer" }],
      hasMore: true,
      results: [
        { project: { id: b.project.id, role: "viewer" }, canImport: false },
      ],
    });
    expect((await dialog("?originProjectId=" + c.project.id)).results).toEqual(
      [],
    );
    expect((await dialog("?originProjectId=" + a.project.id)).results).toEqual(
      [],
    );
    expect(
      (await reader.request("GET", c.path + "/library/import-search"))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await reader.request(
          "GET",
          "/api/projects/" + randomUUID() + "/library/import-search",
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (await reader.request("GET", dialogPath + "?targetRole=owner"))
        .statusCode,
    ).toBe(400);
    const hiddenPath = b.path + "/items/" + b.items[0]!.id + "/hidden";
    expect(
      (await owner.request("PUT", hiddenPath, { hidden: true })).statusCode,
    ).toBe(200);
    const visible = await dialog("?limit=3");
    expect(visible.hasMore).toBe(false);
    expect(visible.results.map((x) => x.item.id).sort()).toEqual(
      b.items
        .slice(1)
        .map((x) => x.id)
        .sort(),
    );
    expect(
      (await search()).results.some((x) => x.item.id === b.items[0]!.id),
    ).toBe(true);
    expect(
      (await owner.request("PUT", hiddenPath, { hidden: false })).statusCode,
    ).toBe(200);
    const roster = await owner.read<{ userId: string; version: number }[]>(
      "GET",
      a.path + "/members",
    );
    expect(
      (
        await owner.request("DELETE", a.path + "/members/" + reader.id, {
          expectedVersion: roster.find(({ userId }) => userId === reader.id)!
            .version,
        })
      ).statusCode,
    ).toBe(204);
    expect((await search()).results.map(({ item }) => item.id).sort()).toEqual(
      b.items.map(({ id }) => id).sort(),
    );
  });
});

describe("project Library API", () => {
  it("orders historical sources by surviving project evidence, not the migration timestamp", async () => {
    const { database, register } = createFixture(new PGlite());
    await migrateBefore(database, "0053_");
    // The current clip writer needs the transport column. Discard it before
    // migrating so the fixture has exactly the historical schema and evidence.
    await database.exec("ALTER TABLE project_videos ADD COLUMN added_by uuid");
    await database.exec(addProjectState);
    const owner = await register("recent-history-fixture");
    const project = await owner.read("POST", "/api/projects", {
      name: "Chronology fixture",
    });
    const other = await owner.read("POST", "/api/projects", {
      name: "Other chronology fixture",
    });
    const base = `/api/projects/${project.id}`;
    const legacy = await owner.read(
      "POST",
      `${base}/clips`,
      clipFixture("chronology:unlinked"),
    );
    const {
      rows: [clip],
    } = await database.query<{ video_id: string }>(
      "SELECT video_id FROM clip_candidates WHERE id=$1",
      [legacy.id],
    );
    if (!clip) throw new Error("Missing legacy fixture");
    const unlinked = clip.video_id;
    await database.query(
      "UPDATE clip_candidates SET created_at='2019-01-01T00:00:00Z', updated_at='2025-01-01T00:00:00Z' WHERE id=$1",
      [legacy.id],
    );
    await database.query(
      "DELETE FROM project_videos WHERE project_id=$1 AND video_id=$2",
      [project.id, unlinked],
    );
    await database.exec("ALTER TABLE project_videos DROP COLUMN added_by");
    await database.exec("ALTER TABLE projects DROP COLUMN state");
    await migrateBefore(database, "0063_");
    const id = (n: number) =>
      `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const old = id(1),
      recent = id(2),
      unknown = id(3),
      tied = id(4),
      late = id(5);
    const capture = id(6),
      submission = id(7),
      moment = id(8),
      reason = id(9),
      linked = id(10),
      freshVideo = id(11);
    const historical = [
      old,
      recent,
      unknown,
      tied,
      late,
      capture,
      submission,
      moment,
      reason,
      linked,
      unlinked,
    ];
    const addSource = async (
      sourceId: string,
      kind: string,
      title: string,
      projectId = project.id,
    ) => {
      await database.query(
        "INSERT INTO library_sources(project_id,id,kind,bibliography,details) VALUES($1,$2,$3,$4,$5)",
        [
          projectId,
          sourceId,
          kind,
          JSON.stringify({
            title: confirmed(title),
            ...(kind === "web_page"
              ? { url: confirmed("https://example.org/history") }
              : {}),
          }),
          JSON.stringify(kind === "offline" ? { subtype: "book" } : {}),
        ],
      );
    };
    for (const [sourceId, kind, title] of [
      [old, "offline", "Older"],
      [recent, "offline", "More recent"],
      [unknown, "offline", "Unknown"],
      [tied, "offline", "Tied"],
      [late, "offline", "Late only"],
      [capture, "web_page", "Captured page"],
      [submission, "youtube", "Submitted video"],
      [moment, "youtube", "Video moment"],
      [reason, "youtube", "Video reason"],
    ] as const)
      await addSource(sourceId, kind, title);
    await addSource(unknown, "offline", "Other project known", other.id);
    const quote = async (
      sourceId: string,
      date: string,
      projectId = project.id,
    ) => {
      const itemId = randomUUID();
      await database.query(
        `INSERT INTO library_items(id,project_id,source_id,kind,content,created_by,created_at,updated_at)
         VALUES($1,$2,$3,'quote',$4,$5,$6,'2025-01-01T00:00:00Z')`,
        [
          itemId,
          projectId,
          sourceId,
          JSON.stringify({ text: "Synthetic quotation" }),
          owner.id,
          date,
        ],
      );
      return itemId;
    };
    const oldItem = await quote(old, "2020-01-01T00:00:00Z");
    const recentItem = await quote(recent, "2021-01-01T00:00:00Z");
    const tiedItem = await quote(tied, "2021-01-01T00:00:00Z");
    await quote(unknown, "2010-01-01T00:00:00Z", other.id);
    const tagId = randomUUID();
    await database.query(
      "INSERT INTO clip_tags(id,project_id,name,normalized_name) VALUES($1,$2,'Archive','archive')",
      [tagId, project.id],
    );
    for (const itemId of [oldItem, recentItem, tiedItem])
      await database.query(
        "INSERT INTO library_item_topics(project_id,item_id,tag_id) VALUES($1,$2,$3)",
        [project.id, itemId, tagId],
      );
    const addVideo = async (videoId: string, mediaId: string) => {
      await database.query(
        "INSERT INTO videos(id,youtube_video_id,source_provider,provider_media_id,canonical_url,title,created_at) VALUES($1,$2,'youtube',$2,$3,'Linked fixture','2001-01-01T00:00:00Z')",
        [videoId, mediaId, `https://www.youtube.com/watch?v=${mediaId}`],
      );
    };
    const linkVideo = async (
      projectId: string,
      videoId: string,
      date?: string,
    ) => {
      await database.query(
        "INSERT INTO project_videos(project_id,video_id,created_at) VALUES($1,$2,COALESCE($3::timestamptz,now()))",
        [projectId, videoId, date ?? null],
      );
    };
    await addVideo(linked, "F1xTur3A-03");
    await linkVideo(project.id, linked, "2018-01-01T00:00:00Z");
    await linkVideo(other.id, linked, "2009-01-01T00:00:00Z");
    const pageReceipt = async (sourceId: string, date: string) =>
      database.query(
        `INSERT INTO extension_captures(project_id,capture_id,actor_id,kind,request_fingerprint,source_id,page_url,created_at)
         VALUES($1,$2,$3,'page',$4,$5,'https://example.org/history',$6)`,
        [project.id, randomUUID(), owner.id, "a".repeat(64), sourceId, date],
      );
    await pageReceipt(capture, "2022-01-01T00:00:00Z");
    await pageReceipt(old, "2024-01-01T00:00:00Z"); // earliest evidence wins across receipt types
    const batchId = randomUUID();
    await database.query(
      "INSERT INTO transcription_batches(id,project_id,name,execution_location,created_by) VALUES($1,$2,'Synthetic batch','local',$3)",
      [batchId, project.id, owner.id],
    );
    await database.query(
      "INSERT INTO chrome_video_submissions(id,project_id,source_id,created_by,request_id,batch_id,created_at) VALUES($1,$2,$3,$4,$5,$6,'2023-01-01T00:00:00Z')",
      [randomUUID(), project.id, submission, owner.id, randomUUID(), batchId],
    );
    await database.query(
      "INSERT INTO youtube_source_moments(id,project_id,source_id,timecode_ms,created_by,created_at) VALUES($1,$2,$3,500,$4,'2017-01-01T00:00:00Z')",
      [randomUUID(), project.id, moment, owner.id],
    );
    await database.query(
      "UPDATE library_sources SET youtube_reason='Fixture reason',youtube_reason_updated_by=$3,youtube_reason_updated_at='2016-01-01T00:00:00Z' WHERE project_id=$1 AND id=$2",
      [project.id, reason, owner.id],
    );
    await migrateBefore(database, "0065_");
    expect(
      (
        await database.query(
          `SELECT count(*)::int AS n FROM library_sources s
       JOIN schema_migrations m ON m.version='0063_research_source_workspace'
       WHERE s.created_at=m.applied_at`,
        )
      ).rows,
    ).toEqual([{ n: historical.length + 2 }]);
    // Written as the app wrote them before 0065: today's code reads columns
    // this older schema does not have yet.
    const newer = { id: randomUUID() };
    await addSource(newer.id, "offline", "Newer source");
    await database.query(
      `INSERT INTO library_items(id,project_id,source_id,kind,content,created_by,created_at,updated_at)
       SELECT $1,$2,$3,'quote',$4,$5,applied_at,applied_at FROM schema_migrations WHERE version='0063_research_source_workspace'`,
      [
        randomUUID(),
        project.id,
        late,
        JSON.stringify({ text: "At marker only" }),
        owner.id,
      ],
    );
    await database.query(
      `INSERT INTO library_items(id,project_id,source_id,kind,content,created_by,created_at,updated_at)
       VALUES($1,$2,$3,'quote',$4,$5,now(),now())`,
      [
        randomUUID(),
        project.id,
        late,
        JSON.stringify({ text: "After marker only" }),
        owner.id,
      ],
    );
    expect(
      (
        await database.query(
          `SELECT s.created_at > m.applied_at AS later FROM library_sources s
       JOIN schema_migrations m ON m.version='0063_research_source_workspace'
       WHERE s.project_id=$1 AND s.id=$2`,
          [project.id, newer.id],
        )
      ).rows,
    ).toEqual([{ later: true }]);
    const snapshot = async () => ({
      sources: (
        await database.query(
          // Preserve every original column. Check the later migration fields separately.
          "SELECT (to_jsonb(s)-'recent_sort_at'-'hidden_at'-'hidden_by'-'added_by'-'editorial_actor_id'-'editorial_version'-'youtube_reason_version'-'web_url_raw'-'web_url_canonical'-'web_url_sha256'-'explicit_youtube_provider'-'explicit_youtube_media_id')::text AS row FROM library_sources s ORDER BY project_id,id",
        )
      ).rows,
      items: (
        await database.query(
          "SELECT (to_jsonb(i)-'editorial_actor_id'-'editorial_version'-'pdf_page_number'-'pdf_typed_page_number')::text AS row FROM library_items i ORDER BY id",
        )
      ).rows,
      clips: (
        await database.query(
          // Migration 0074 adds the range-revision columns and 0075 the editorial
          // columns; every pre-existing column must be untouched (the new ones
          // are checked below).
          `SELECT (to_jsonb(c) - 'range_revision' - 'range_revision_first_version'
                   - 'range_revised_by' - 'range_revised_at'
                   - 'editorial_actor_id' - 'editorial_version')::text AS row
           FROM clip_candidates c ORDER BY id`,
        )
      ).rows,
      captures: (
        await database.query(
          "SELECT (to_jsonb(c)-'source_disposition'-'page_note')::text AS row FROM extension_captures c ORDER BY project_id,capture_id",
        )
      ).rows,
      submissions: (
        await database.query(
          "SELECT (to_jsonb(v)-'source_disposition')::text AS row FROM chrome_video_submissions v ORDER BY id",
        )
      ).rows,
      moments: (
        await database.query(
          "SELECT to_jsonb(m)::text AS row FROM youtube_source_moments m ORDER BY id",
        )
      ).rows,
    });
    const before = await snapshot();
    // The item API needs the hide table (0071), so items are read through it
    // only after migrating; the snapshot above proves the rows are unchanged.
    await runCloudMigrations(database);
    const itemsAfter = await owner.read<
      (VersionedRecord & { hidden: boolean })[]
    >("GET", `${base}/items`);
    expect(itemsAfter.map(({ id }) => id).slice(-4)).toEqual([
      ...[recentItem, tiedItem].sort(),
      oldItem,
      legacy.id,
    ]);
    expect(itemsAfter.every(({ hidden }) => hidden === false)).toBe(true);
    expect(await snapshot()).toEqual(before);
    // 0136 must not invent a note for a page saved before notes existed.
    const { rows: pageNotes } = await database.query<{
      page_note: string | null;
    }>("SELECT page_note FROM extension_captures");
    expect(pageNotes.length).toBeGreaterThan(0);
    expect(pageNotes.every(({ page_note }) => page_note === null)).toBe(true);
    // 0070 must not invent editors for historical rows or lose Why history.
    const assertHistoricalAttribution = async () => {
      for (const table of [
        "library_sources",
        "library_items",
        "clip_candidates",
      ]) {
        expect(
          (
            await database.query(
              `SELECT count(*)::int AS n FROM ${table} WHERE editorial_actor_id IS NOT NULL OR editorial_version IS NOT NULL`,
            )
          ).rows,
        ).toEqual([{ n: 0 }]);
      }
      expect(
        (
          await database.query(
            "SELECT count(*)::int AS n FROM library_sources WHERE youtube_reason_version IS DISTINCT FROM CASE WHEN youtube_reason_updated_by IS NULL THEN 0 ELSE 1 END",
          )
        ).rows,
      ).toEqual([{ n: 0 }]);
      expect(
        (
          await database.query(
            "SELECT youtube_reason_version FROM library_sources WHERE project_id=$1 AND id=$2",
            [project.id, reason],
          )
        ).rows,
      ).toEqual([{ youtube_reason_version: 1 }]);
    };
    await assertHistoricalAttribution();
    expect(
      (
        await database.query(
          `SELECT count(*)::int AS n FROM clip_candidates
           WHERE range_revision <> 1 OR range_revision_first_version <> 1
              OR range_revised_by IS NOT NULL OR range_revised_at IS NOT NULL`,
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
    expect(
      (
        await database.query(
          "SELECT count(*)::int AS n FROM library_sources WHERE hidden_at IS NOT NULL OR hidden_by IS NOT NULL",
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
    const listIds = async (query: string) =>
      (
        await owner.read<VersionedRecord[]>("GET", `${base}/sources?${query}`)
      ).map(({ id }) => id);
    const expected = [
      newer.id,
      submission,
      capture,
      recent,
      tied,
      old,
      unlinked,
      linked,
      moment,
      reason,
      unknown,
      late,
    ];
    expect(await listIds("sort=recent")).toEqual(expected);
    expect(await listIds("sort=recent&limit=3&offset=3")).toEqual([
      recent,
      tied,
      old,
    ]);
    expect(await listIds("sort=recent&kind=offline")).toEqual([
      newer.id,
      recent,
      tied,
      old,
      unknown,
      late,
    ]);
    expect(await listIds("sort=recent&topic=archive")).toEqual([
      recent,
      tied,
      old,
    ]);
    expect(await listIds("sort=recent&q=recent")).toEqual([recent]);
    expect(await listIds("")).toEqual([...expected].sort());
    const dates: [string, string | null][] = [
      [old, "2020-01-01T00:00:00Z"],
      [recent, "2021-01-01T00:00:00Z"],
      [tied, "2021-01-01T00:00:00Z"],
      [unknown, null],
      [late, null],
      [capture, "2022-01-01T00:00:00Z"],
      [submission, "2023-01-01T00:00:00Z"],
      [unlinked, "2019-01-01T00:00:00Z"],
      [linked, "2018-01-01T00:00:00Z"],
      [moment, "2017-01-01T00:00:00Z"],
      [reason, "2016-01-01T00:00:00Z"],
    ];
    for (const [sourceId, date] of dates) {
      expect(
        (
          await database.query(
            "SELECT recent_sort_at IS NOT DISTINCT FROM $3::timestamptz AS correct FROM library_sources WHERE project_id=$1 AND id=$2",
            [project.id, sourceId, date],
          )
        ).rows,
      ).toEqual([{ correct: true }]);
    }
    // The API reports the same added date, and null when it is unknown.
    const listed = new Map(
      (
        await owner.read<(VersionedRecord & { addedAt: string | null })[]>(
          "GET",
          `${base}/sources?sort=recent`,
        )
      ).map((source) => [source.id, source.addedAt]),
    );
    for (const [sourceId, date] of dates)
      expect(listed.get(sourceId)).toBe(
        date === null ? null : new Date(date).toISOString(),
      );
    expect(
      (
        await owner.read<{ addedAt: string | null }>(
          "GET",
          `${base}/sources/${unknown}`,
        )
      ).addedAt,
    ).toBeNull();
    expect(
      (
        await owner.read<{ addedAt: string | null }>(
          "GET",
          `${base}/sources/${old}`,
        )
      ).addedAt,
    ).toBe(new Date("2020-01-01T00:00:00Z").toISOString());
    expect(
      (
        await database.query(
          "SELECT id,recent_sort_at=CASE WHEN id=$2 THEN '2009-01-01T00:00:00Z'::timestamptz ELSE '2010-01-01T00:00:00Z'::timestamptz END AS correct FROM library_sources WHERE project_id=$1 ORDER BY id",
          [other.id, linked],
        )
      ).rows,
    ).toEqual([
      { id: unknown, correct: true },
      { id: linked, correct: true },
    ]);
    const rankSnapshot = async () =>
      (
        await database.query(
          "SELECT project_id,id,created_at::text,recent_sort_at::text FROM library_sources ORDER BY project_id,id",
        )
      ).rows;
    const ranks = await rankSnapshot();
    expect(await runCloudMigrations(database)).toEqual([]);
    expect(await rankSnapshot()).toEqual(ranks);
    expect(await snapshot()).toEqual(before);
    await assertHistoricalAttribution();
    const fresh = await owner.read("POST", `${base}/sources`, {
      kind: "offline",
      details: { subtype: "book" },
    });
    await addVideo(freshVideo, "F1xTur3A-04");
    await linkVideo(project.id, freshVideo);
    expect(
      (
        await database.query(
          "SELECT id,recent_sort_at=created_at AS correct FROM library_sources WHERE project_id=$1 AND id=ANY($2::uuid[]) ORDER BY id",
          [project.id, [newer.id, fresh.id, freshVideo]],
        )
      ).rows,
    ).toEqual(
      [newer.id, fresh.id, freshVideo]
        .sort()
        .map((id) => ({ id, correct: true })),
    );
    expect(await listIds("sort=recent")).toEqual([
      freshVideo,
      fresh.id,
      ...expected,
    ]);
    const articleInput = {
      kind: "web_page",
      bibliography: {
        url: confirmed("https://example.org/history?utm_source=fixture"),
      },
      idempotencyKey: "history-reuse",
    };
    const reuseHistorical = async () => {
      const response = await owner.request(
        "POST",
        `${base}/sources`,
        articleInput,
      );
      expect(response.statusCode, response.body).toBe(200);
      return LibrarySourceSchema.parse(response.json());
    };
    expect((await reuseHistorical()).id).toBe(capture);
    await owner.read("PATCH", `${base}/sources/${capture}`, {
      expectedVersion: 1,
      bibliography: { title: confirmed("Edited page") },
    });
    expect((await reuseHistorical()).id).toBe(capture);
    await owner.read("POST", `${base}/items`, {
      sourceId: old,
      kind: "quote",
      content: { text: "New item, old source" },
    });
    expect(await listIds("sort=recent")).toEqual([
      freshVideo,
      fresh.id,
      ...expected,
    ]);
    expect(
      (
        await database.query(
          "SELECT project_id,id,created_at::text,recent_sort_at::text FROM library_sources WHERE NOT (project_id=$1 AND id=ANY($2::uuid[])) ORDER BY project_id,id",
          [project.id, [fresh.id, freshVideo]],
        )
      ).rows,
    ).toEqual(ranks);
  }, 120_000);

  it("keeps historical creators unknown even with a create receipt or a later video link", async () => {
    const { database, register } = createFixture(new PGlite());
    await migrateBefore(database, "0069_");
    const owner = await register("historical-creator");
    // Seeded: today's create needs a project state, which came later (0108).
    const project = { id: randomUUID() };
    await database.query(
      "INSERT INTO projects(id,name,created_by,kind,visibility) VALUES($1,'Historical creators',$2,'shared','invitation_only')",
      [project.id, owner.id],
    );
    await database.query(
      "INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'owner')",
      [project.id, owner.id],
    );
    const base = `/api/projects/${project.id}`;
    const historical = randomUUID();
    const article = randomUUID();
    const linked = randomUUID();
    const date = "2015-04-03T02:01:00.000Z";
    await database.query("SELECT library_youtube_id($1,$2,$3)", [
      historical,
      sourceIdentity.providerMediaId,
      sourceIdentity.canonicalUrl,
    ]);
    await database.query(
      `INSERT INTO library_sources(project_id,id,kind,source_identity,create_actor_id,create_idempotency_key,create_fingerprint,created_at,recent_sort_at)
       VALUES($1,$2,'youtube',$3,$4,'historical-receipt','old-fingerprint',$5,$5)`,
      [project.id, historical, JSON.stringify(sourceIdentity), owner.id, date],
    );
    const articleUrl = "https://example.org/old-creator";
    await database.query(
      "INSERT INTO library_sources(project_id,id,kind,bibliography) VALUES($1,$2,'web_page',$3)",
      [project.id, article, JSON.stringify({ url: confirmed(articleUrl) })],
    );
    await database.query("SELECT library_youtube_id($1,$2,$3)", [
      linked,
      "oldVideo001",
      "https://www.youtube.com/watch?v=oldVideo001",
    ]);
    await database.query(
      "INSERT INTO project_videos(project_id,video_id,created_at) VALUES($1,$2,$3)",
      [project.id, linked, date],
    );
    await runCloudMigrations(database);
    expect(await runCloudMigrations(database)).toEqual([]);
    expect(
      (
        await database.query(
          "SELECT added_by FROM library_sources WHERE project_id=$1",
          [project.id],
        )
      ).rows,
    ).toEqual([{ added_by: null }, { added_by: null }, { added_by: null }]);
    expect(
      (
        await database.query(
          "SELECT added_by FROM project_videos WHERE project_id=$1",
          [project.id],
        )
      ).rows,
    ).toEqual([{ added_by: null }]);
    const get = (id: string) => owner.read("GET", `${base}/sources/${id}`);
    expect(await get(historical)).toMatchObject({
      addedBy: null,
      addedAt: date,
    });
    expect(await get(linked)).toMatchObject({ addedBy: null, addedAt: date });
    const articleInput = {
      kind: "web_page",
      bibliography: { url: confirmed(articleUrl) },
      idempotencyKey: "new-reuse",
    };
    for (let i = 0; i < 2; i++)
      expect(
        await reusedSource(owner, `${base}/sources`, articleInput),
      ).toMatchObject({ id: article, addedBy: null });
    await owner.read("POST", `${base}/videos`, {
      youtubeVideoId: sourceIdentity.providerMediaId,
      canonicalUrl: sourceIdentity.canonicalUrl,
      title: "New link",
    });
    expect(await get(historical)).toMatchObject({
      addedBy: null,
      addedAt: date,
    });
    expect(
      (
        await database.query(
          "SELECT added_by,create_actor_id,legacy_video_id FROM library_sources WHERE project_id=$1 AND id=$2",
          [project.id, historical],
        )
      ).rows,
    ).toEqual([
      {
        added_by: null,
        create_actor_id: owner.id,
        legacy_video_id: historical,
      },
    ]);
    const list = await owner.read<{ id: string; addedBy: string | null }[]>(
      "GET",
      `${base}/sources`,
    );
    expect(list.map((row) => row.addedBy)).toEqual([null, null, null]);
  }, 120_000);

  it("records the first authenticated creator, not a reuse actor or another project's creator", async () => {
    const { database, register } = await createMigratedFixture();
    const owner = await register("source-creator");
    const researcher = await register("source-reuser");
    const outsider = await register("source-outsider");
    const viewer = await register("source-viewer");
    const project = await owner.read("POST", "/api/projects", {
      name: "Creator fixture",
    });
    const other = await researcher.read("POST", "/api/projects", {
      name: "Other creator fixture",
    });
    const base = `/api/projects/${project.id}`;
    const otherBase = `/api/projects/${other.id}`;
    await inviteAndAcceptHttpFixtureMember(
      owner.request,
      researcher.request,
      base,
      "researcher",
    );
    await inviteAndAcceptHttpFixtureMember(
      owner.request,
      viewer.request,
      base,
      "viewer",
    );
    const direct = await owner.read("POST", `${base}/sources`, {
      kind: "youtube",
      sourceIdentity,
    });
    expect(direct).toMatchObject({ addedBy: owner.id });
    expect(
      (
        await database.query(
          "SELECT added_by,create_actor_id FROM library_sources WHERE project_id=$1 AND id=$2",
          [project.id, direct.id],
        )
      ).rows,
    ).toEqual([{ added_by: owner.id, create_actor_id: null }]);
    const videoInput = {
      youtubeVideoId: sourceIdentity.providerMediaId,
      canonicalUrl: sourceIdentity.canonicalUrl,
      title: "Shared video",
    };
    await researcher.read("POST", `${base}/videos`, videoInput);
    await researcher.read("POST", `${otherBase}/videos`, videoInput);
    expect(
      await researcher.read("GET", `${base}/sources/${direct.id}`),
    ).toMatchObject({ addedBy: owner.id });
    expect(
      await researcher.read("GET", `${otherBase}/sources/${direct.id}`),
    ).toMatchObject({ addedBy: researcher.id });
    expect(
      (
        await database.query(
          "SELECT added_by FROM project_videos WHERE project_id=$1 AND video_id=$2",
          [other.id, direct.id],
        )
      ).rows,
    ).toEqual([{ added_by: researcher.id }]);
    const articleInput = {
      kind: "web_page",
      bibliography: { url: confirmed("https://example.org/creator") },
      idempotencyKey: "creator-retry",
    };
    const article = await owner.read("POST", `${base}/sources`, articleInput);
    expect(article).toMatchObject({ addedBy: owner.id });
    expect(
      await owner.read("POST", `${base}/sources`, articleInput),
    ).toMatchObject({ id: article.id, addedBy: owner.id });
    const reuseInput = { ...articleInput, idempotencyKey: "reuse-retry" };
    for (let i = 0; i < 2; i++)
      expect(
        await reusedSource(researcher, `${base}/sources`, reuseInput),
      ).toMatchObject({ id: article.id, addedBy: owner.id });
    expect(
      await researcher.read("PATCH", `${base}/sources/${article.id}`, {
        expectedVersion: article.version,
        bibliography: { title: confirmed("Edited") },
      }),
    ).toMatchObject({ addedBy: owner.id });
    expect(await researcher.read("GET", `${base}/sources`)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: direct.id, addedBy: owner.id }),
        expect.objectContaining({ id: article.id, addedBy: owner.id }),
      ]),
    );
    expect(await researcher.read("GET", `${otherBase}/sources`)).toEqual([
      expect.objectContaining({ id: direct.id, addedBy: researcher.id }),
    ]);
    expect(
      (await researcher.request("GET", `${otherBase}/sources/${article.id}`))
        .statusCode,
    ).toBe(404);
    const otherArticle = await researcher.read(
      "POST",
      `${otherBase}/sources`,
      articleInput,
    );
    expect(otherArticle.id).not.toBe(article.id);
    expect(otherArticle).toMatchObject({ addedBy: researcher.id });
    expect((await outsider.request("GET", `${base}/sources`)).statusCode).toBe(
      403,
    );
    expect(
      (await viewer.request("POST", `${base}/sources`, { kind: "offline" }))
        .statusCode,
    ).toBe(403);
    expect(
      (await outsider.request("GET", `${base}/sources/${article.id}`))
        .statusCode,
    ).toBe(403);
    expect(
      (await outsider.request("POST", `${base}/sources`, { kind: "offline" }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await researcher.request("POST", `${base}/sources`, {
          kind: "offline",
          addedBy: owner.id,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await researcher.request("PATCH", `${base}/sources/${article.id}`, {
          expectedVersion: article.version + 1,
          bibliography: { title: confirmed("Forged") },
          addedBy: researcher.id,
        })
      ).statusCode,
    ).toBe(400);
    const parsed = LibrarySourceSchema.parse(article);
    expect(parsed.addedBy).toBe(owner.id);
    const { addedBy: _omitted, ...oldPayload } = parsed;
    expect(LibrarySourceSchema.safeParse(oldPayload).success).toBe(true);
    expect(
      LibrarySourceSchema.safeParse({ ...oldPayload, addedBy: null }).success,
    ).toBe(true);
    expect(
      LibrarySourceSchema.safeParse({ ...oldPayload, addedBy: "not-a-uuid" })
        .success,
    ).toBe(false);
    expect(
      CreateSourceRequestSchema.safeParse({
        kind: "offline",
        addedBy: owner.id,
      }).success,
    ).toBe(false);
    expect(
      UpdateSourceRequestSchema.safeParse({
        expectedVersion: 1,
        hidden: true,
        addedBy: owner.id,
      }).success,
    ).toBe(false);
  }, 120_000);

  it("persists typed entry through create, replay, detail, list, changes and versioned details edits", async () => {
    const { register } = await createMigratedFixture();
    const actor = await register("Typed creator");
    const project = await actor.read("POST", "/api/projects", {
      name: "Typed evidence",
    });
    const base = `/api/projects/${project.id}/sources`;
    const body = {
      kind: "offline",
      idempotencyKey: randomUUID(),
      bibliography: { title: confirmed("Printed article") },
      details: { subtype: "print_article", entry: "typed" },
    };
    const saved = LibrarySourceSchema.parse(
      await actor.read("POST", base, body),
    );
    expect(saved.details).toEqual(body.details);
    expect(saved.addedBy).toBe(actor.id);
    const path = `${base}/${saved.id}`;
    const get = async () =>
      LibrarySourceSchema.parse(await actor.read("GET", path));
    const assertReads = async (expected: typeof saved) => {
      expect(await get()).toMatchObject(expected);
      expect(await actor.read("GET", base)).toEqual(
        expect.arrayContaining([expect.objectContaining(expected)]),
      );
      expect(await actor.read("GET", base + "?known=")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: expected.id,
            row: expect.objectContaining(expected),
          }),
        ]),
      );
      expect(await actor.read("POST", base, body)).toMatchObject(expected);
    };
    await assertReads(saved);
    const edit = async (version: number, details: Record<string, unknown>) =>
      LibrarySourceSchema.parse(
        await actor.read("PATCH", path, {
          expectedVersion: version,
          details,
        }),
      );
    const changed = await edit(saved.version, {
      subtype: "print_article",
      notes: "Corrected note",
    });
    expect(changed.details).toEqual({
      subtype: "print_article",
      notes: "Corrected note",
      entry: "typed",
    });
    expect(changed.version).toBe(saved.version + 1);
    expect(changed.addedBy).toBe(actor.id);
    await assertReads(changed);
    const emptied = await edit(changed.version, {});
    expect(emptied.details).toEqual({ entry: "typed" });
    const explicit = await edit(emptied.version, body.details);
    expect(explicit.details).toEqual(body.details);
    expect(explicit.version).toBe(emptied.version + 1);
    const stale = await actor.request("PATCH", path, {
      expectedVersion: saved.version,
      details: {},
    });
    expect(stale.statusCode).toBe(409);
    await assertReads(explicit);
  }, 120_000);

  it("keeps unmarked offline sources unmarked and refuses retroactive typed entry", async () => {
    const { register } = await createMigratedFixture();
    const actor = await register("Offline creator");
    const project = await actor.read("POST", "/api/projects", {
      name: "Offline evidence",
    });
    const base = `/api/projects/${project.id}/sources`;
    const body = {
      kind: "offline",
      idempotencyKey: randomUUID(),
      bibliography: { title: confirmed("Existing article") },
      details: { subtype: "print_article" },
    };
    const saved = LibrarySourceSchema.parse(
      await actor.read("POST", base, body),
    );
    expect(saved.details).toEqual(body.details);
    expect(saved.addedBy).toBe(actor.id);
    const path = `${base}/${saved.id}`;
    const updated = LibrarySourceSchema.parse(
      await actor.read("PATCH", path, {
        expectedVersion: saved.version,
        details: { subtype: "print_article", notes: "Edited" },
      }),
    );
    expect(updated.details).toEqual({
      subtype: "print_article",
      notes: "Edited",
    });
    const rejected = await actor.request("PATCH", path, {
      expectedVersion: updated.version,
      details: { ...updated.details, entry: "typed" },
    });
    expect(rejected.statusCode, rejected.body).toBe(409);
    expect(await actor.read("GET", path)).toMatchObject(updated);
    expect(await actor.read("POST", base, body)).toMatchObject(updated);
  }, 120_000);

  it("dates a video added through project ingest by the catalog clock", async () => {
    let clock = new Date("2011-03-04T05:06:07.000Z");
    const { register } = await createMigratedFixture(() => clock);
    const owner = await register("ingest-clock-owner");
    const project = await owner.read("POST", "/api/projects", {
      name: "Ingest clock fixture",
    });
    const base = `/api/projects/${project.id}`;
    await owner.read("POST", `${base}/videos`, {
      youtubeVideoId: "clockVid001",
      canonicalUrl: "https://www.youtube.com/watch?v=clockVid001",
      title: "Clock fixture video",
    });
    clock = new Date("2011-03-05T05:06:07.000Z");
    const later = await owner.read("POST", `${base}/sources`, {
      kind: "offline",
    });
    const listed = await owner.read<
      { id: string; kind: string; addedAt: string | null }[]
    >("GET", `${base}/sources?sort=recent`);
    expect(
      listed.map(({ id, kind, addedAt }) => [id === later.id, kind, addedAt]),
    ).toEqual([
      [true, "offline", "2011-03-05T05:06:07.000Z"],
      [false, "youtube", "2011-03-04T05:06:07.000Z"],
    ]);
  }, 120_000);

  it("lets producers hide a source from the Sources list for the whole project, and show it again", async () => {
    const { register } = await createMigratedFixture();
    const owner = await register("hide-owner");
    const viewer = await register("hide-viewer");
    const researcher = await register("hide-researcher");
    const producer = await register("hide-producer");
    const project = await owner.read("POST", "/api/projects", {
      name: "Hide fixture",
    });
    const base = `/api/projects/${project.id}`;
    await inviteAndAcceptHttpFixtureMember(
      owner.request,
      viewer.request,
      base,
      "viewer",
    );
    await inviteAndAcceptHttpFixtureMember(
      owner.request,
      researcher.request,
      base,
      "researcher",
    );
    // The product's Producer role is stored as "administrator".
    await inviteAndAcceptHttpFixtureMember(
      owner.request,
      producer.request,
      base,
      "administrator",
    );
    type Shown = VersionedRecord & { hidden: boolean };
    const kept = await owner.read<Shown>("POST", `${base}/sources`, {
      kind: "web_page",
    });
    const hidden = await owner.read<Shown>("POST", `${base}/sources`, {
      kind: "offline",
    });
    const ids = async (reader: typeof owner, query: string) =>
      (
        await reader.read<{ id: string }[]>("GET", `${base}/sources?${query}`)
      ).map(({ id }) => id);
    expect(kept.hidden).toBe(false);

    expect(
      (
        await viewer.request("PATCH", `${base}/sources/${hidden.id}`, {
          expectedVersion: hidden.version,
          hidden: true,
        })
      ).statusCode,
    ).toBe(403);
    // Researchers edit sources, but hiding one is the Owner's or a Producer's call.
    expect(
      (
        await researcher.request("PATCH", `${base}/sources/${hidden.id}`, {
          expectedVersion: hidden.version,
          hidden: true,
        })
      ).statusCode,
    ).toBe(403);
    expect((await ids(researcher, "hidden=exclude")).includes(hidden.id)).toBe(
      true,
    );
    const saved = await owner.read<Shown>(
      "PATCH",
      `${base}/sources/${hidden.id}`,
      {
        expectedVersion: hidden.version,
        hidden: true,
      },
    );
    expect(saved).toMatchObject({
      id: hidden.id,
      hidden: true,
      version: hidden.version + 1,
    });
    // Everyone in the project sees it hidden.
    expect(await ids(viewer, "hidden=exclude")).toEqual([kept.id]);
    expect(await ids(viewer, "hidden=only")).toEqual([hidden.id]);
    expect((await ids(viewer, "")).sort()).toEqual([kept.id, hidden.id].sort());
    expect(
      (await viewer.read<Shown>("GET", `${base}/sources/${hidden.id}`)).hidden,
    ).toBe(true);
    // A stale version is refused, as for any source edit.
    expect(
      (
        await owner.request("PATCH", `${base}/sources/${hidden.id}`, {
          expectedVersion: hidden.version,
          hidden: false,
        })
      ).statusCode,
    ).toBe(409);
    // #303: the Owner can restore, then hide again for the existing Producer check.
    const ownerRestored = await owner.read<Shown>(
      "PATCH",
      `${base}/sources/${hidden.id}`,
      { expectedVersion: saved.version, hidden: false },
    );
    expect(ownerRestored.hidden).toBe(false);
    expect((await ids(owner, "hidden=exclude")).sort()).toEqual(
      [kept.id, hidden.id].sort(),
    );
    const ownerRehid = await owner.read<Shown>(
      "PATCH",
      `${base}/sources/${hidden.id}`,
      { expectedVersion: ownerRestored.version, hidden: true },
    );
    expect(ownerRehid.hidden).toBe(true);
    // A Producer can show it again, and hide and show sources themself.
    const shown = await producer.read<Shown>(
      "PATCH",
      `${base}/sources/${hidden.id}`,
      {
        expectedVersion: ownerRehid.version,
        hidden: false,
      },
    );
    expect(shown.hidden).toBe(false);
    expect((await ids(owner, "hidden=exclude")).sort()).toEqual(
      [kept.id, hidden.id].sort(),
    );
    expect(await ids(owner, "hidden=only")).toEqual([]);
    const producerHid = await producer.read<Shown>(
      "PATCH",
      `${base}/sources/${kept.id}`,
      { expectedVersion: kept.version, hidden: true },
    );
    expect(producerHid.hidden).toBe(true);
    expect(await ids(researcher, "hidden=only")).toEqual([kept.id]);
    expect(
      (
        await producer.read<Shown>("PATCH", `${base}/sources/${kept.id}`, {
          expectedVersion: producerHid.version,
          hidden: false,
        })
      ).hidden,
    ).toBe(false);
    expect(await ids(owner, "hidden=only")).toEqual([]);
  }, 120_000);

  it("globally orders Library pages and known rows by the selected sort", async () => {
    let now = new Date("2026-12-01T00:00:00Z");
    const { register } = await createMigratedFixture(() => now);
    const owner = await register("sort-owner");
    const outsider = await register("sort-outsider");
    const project = await owner.read("POST", "/api/projects", {
      name: "Library order",
    });
    const base = `/api/projects/${project.id}`;
    const makeSource = (bibliography: Record<string, unknown>) =>
      owner.read("POST", `${base}/sources`, { kind: "offline", bibliography });
    const zulu = await makeSource({ title: confirmed("Zulu") });
    const alpha = await makeSource({ title: confirmed("alpha") });
    const fallback = await makeSource({});
    const url = await makeSource({
      url: confirmed("https://example.org/archive"),
    });
    const quote = (sourceId: string) =>
      owner.read("POST", `${base}/items`, {
        kind: "quote",
        sourceId,
        content: { text: "Order evidence" },
      });
    const z = await quote(zulu.id);
    const a = await quote(alpha.id);
    now = new Date("2026-12-02T00:00:00Z");
    const f = await quote(fallback.id);
    const u = await quote(url.id);
    const newest = [f.id, u.id].sort().concat([z.id, a.id].sort());
    const oldest = [z.id, a.id].sort().concat([f.id, u.id].sort());
    const sourceOrder = [a.id, u.id, f.id, z.id];
    type Entry = { id: string; revision: string; row?: VersionedRecord };
    const list = (query: string) =>
      owner.read<VersionedRecord[]>("GET", `${base}/items?${query}`);
    const feed = (query: string) =>
      owner.read<Entry[]>("GET", `${base}/items?${query}`);
    const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
    const known = (await feed("known="))
      .map((entry) => entry.revision)
      .join(".");
    expect(ids(await list(""))).toEqual(newest);
    for (const [sort, expected] of Object.entries({
      new: newest,
      old: oldest,
      src: sourceOrder,
    })) {
      for (const offset of [0, 2]) {
        const query = `sort=${sort}&offset=${offset}&limit=2`;
        const page = await list(query);
        expect(ids(page)).toEqual(expected.slice(offset, offset + 2));
        expect(
          (await feed(query + "&known=")).map((entry) => entry.row),
        ).toEqual(page);
        const cached = await feed(query + "&known=" + known);
        expect(ids(cached)).toEqual(ids(page));
        expect(cached.every((entry) => !entry.row)).toBe(true);
      }
    }
    expect(
      (await owner.request("GET", `${base}/items?sort=invalid`)).statusCode,
    ).toBe(400);
    expect(
      (await outsider.request("GET", `${base}/items?sort=src&known=`))
        .statusCode,
    ).toBe(403);
    await owner.read("PATCH", `${base}/sources/${zulu.id}`, {
      expectedVersion: zulu.version,
      bibliography: { title: confirmed("Aardvark") },
    });
    const renamed = await feed("sort=src&known=" + known);
    expect(ids(renamed)).toEqual([z.id, a.id, u.id, f.id]);
    expect(renamed.every((entry) => !entry.row)).toBe(true);
    await owner.read("PUT", `${base}/items/${a.id}/hidden`, { hidden: true });
    expect(ids(await list("sort=src&hidden=only"))).toEqual([a.id]);
    expect(
      ids(await list("sort=src&hidden=exclude&q=Order&kind=quote")),
    ).toEqual([z.id, u.id, f.id]);
  }, 120_000);

  it("lets all Research writers hide a Library item for the whole project; everyone can list hidden items", async () => {
    const { register } = await createMigratedFixture();
    const owner = await register("item-hide-owner");
    const researcher = await register("item-hide-researcher");
    const producer = await register("item-hide-producer");
    const editor = await register("item-hide-editor");
    const viewer = await register("item-hide-viewer");
    const outsider = await register("item-hide-outsider");
    const project = await owner.read("POST", "/api/projects", {
      name: "Item hide fixture",
    });
    const base = `/api/projects/${project.id}`;
    for (const [member, role] of [
      [researcher, "researcher"],
      [producer, "administrator"],
      [editor, "editor"],
      [viewer, "viewer"],
    ] as const)
      await inviteAndAcceptHttpFixtureMember(
        owner.request,
        member.request,
        base,
        role,
      );
    const source = await owner.read("POST", `${base}/sources`, {
      kind: "offline",
    });
    type Item = VersionedRecord & { hidden: boolean };
    const quote = (text: string) =>
      owner.read<Item>("POST", `${base}/items`, {
        sourceId: source.id,
        kind: "quote",
        content: { text },
      });
    const kept = await quote("Kept in Library");
    const hidden = await quote("Hidden from Library");
    // A transcript clip logged before the Library (clip_candidates) hides too.
    const legacy = await owner.read<Item>(
      "POST",
      `${base}/clips`,
      clipFixture("item-hide:legacy"),
    );
    const ids = async (reader: typeof owner, query: string) =>
      (await reader.read<{ id: string }[]>("GET", `${base}/items?${query}`))
        .map(({ id }) => id)
        .sort();
    const all = [kept.id, hidden.id, legacy.id].sort();
    expect(kept.hidden).toBe(false);
    expect(await ids(owner, "hidden=only")).toEqual([]);

    const put = (member: typeof owner, id: string, on: boolean) =>
      member.request("PUT", `${base}/items/${id}/hidden`, { hidden: on });
    for (const member of [viewer, outsider]) {
      expect((await put(member, hidden.id, true)).statusCode).toBe(403);
    }
    expect(await ids(researcher, "hidden=exclude")).toEqual(all);

    const saved = await researcher.read<Item>(
      "PUT",
      `${base}/items/${hidden.id}/hidden`,
      { hidden: true },
    );
    // The hide is the project's view state, not an edit: the version stays.
    expect(saved).toMatchObject({
      id: hidden.id,
      hidden: true,
      version: hidden.version,
    });
    // Repeating it (a retried request) changes nothing.
    expect((await put(owner, hidden.id, true)).statusCode).toBe(200);
    expect((await put(producer, legacy.id, true)).statusCode).toBe(200);
    // Everyone in the project sees the hide and can list hidden items.
    expect(await ids(researcher, "hidden=exclude")).toEqual([kept.id]);
    expect(await ids(researcher, "hidden=only")).toEqual(
      [hidden.id, legacy.id].sort(),
    );
    expect(await ids(researcher, "")).toEqual(all);
    expect(
      (await researcher.read<Item>("GET", `${base}/items/${legacy.id}`)).hidden,
    ).toBe(true);
    // An edit keeps the hide.
    const edited = await owner.read<Item>(
      "PATCH",
      `${base}/items/${hidden.id}`,
      {
        expectedVersion: hidden.version,
        notes: "Still hidden",
      },
    );
    expect(edited.hidden).toBe(true);

    expect((await put(viewer, hidden.id, false)).statusCode).toBe(403);
    expect((await put(editor, hidden.id, false)).statusCode).toBe(200);
    expect(
      (await put(owner, "00000000-0000-4000-8000-000000000000", true))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await producer.read<Item>("PUT", `${base}/items/${hidden.id}/hidden`, {
          hidden: false,
        })
      ).hidden,
    ).toBe(false);
    expect((await put(owner, legacy.id, false)).statusCode).toBe(200);
    expect(await ids(owner, "hidden=exclude")).toEqual(all);
    expect(await ids(owner, "hidden=only")).toEqual([]);
  }, 120_000);

  it("refuses an item hide Undo when a later hide replaced the one it would undo", async () => {
    const { register } = await createMigratedFixture(
      () => new Date(Date.UTC(2026, 11, 1)),
    );
    const owner = await register("undo-owner");
    const producer = await register("undo-producer");
    const project = await owner.read("POST", "/api/projects", {
      name: "Item undo fixture",
    });
    const base = `/api/projects/${project.id}`;
    await inviteAndAcceptHttpFixtureMember(
      owner.request,
      producer.request,
      base,
      "administrator",
    );
    const source = await owner.read("POST", `${base}/sources`, {
      kind: "offline",
    });
    const quote = await owner.read<{ id: string }>("POST", `${base}/items`, {
      sourceId: source.id,
      kind: "quote",
      content: { text: "Hidden quote" },
    });
    const path = `${base}/items/${quote.id}/hidden`;
    type Item = { hidden: boolean; hiddenAt: string | null };
    type Receipt = { item: Item; hideId: string | null };
    const hide = { hidden: true, includeHideReceipt: true };
    const first = await owner.read<Receipt>("PUT", path, hide);
    expect(first.hideId).toEqual(expect.any(String));
    expect(first.item.hiddenAt).toEqual(expect.any(String));
    const explicit = await producer.read<Item>("PUT", path, { hidden: false });
    expect(explicit.hidden).toBe(false);
    expect(explicit).not.toHaveProperty("hideId");
    const second = await producer.read<Receipt>("PUT", path, hide);
    expect(second.item.hiddenAt).toBe(first.item.hiddenAt);
    expect(second.hideId).toEqual(expect.any(String));
    expect(second.hideId).not.toBe(first.hideId);
    expect(await owner.read<Receipt>("PUT", path, hide)).toMatchObject({
      item: { hidden: true },
      hideId: null,
    });
    const legacy = await owner.request("PUT", path, {
      hidden: false,
      undoHiddenAt: first.item.hiddenAt,
    });
    expect(legacy.statusCode, legacy.body).toBe(409);
    expect(legacy.body).toContain("Reload the Library");
    const stale = await owner.request("PUT", path, {
      hidden: false,
      undoHideId: first.hideId,
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.body).toContain("hid this item again");
    expect(
      (await owner.read<Item>("GET", `${base}/items/${quote.id}`)).hidden,
    ).toBe(true);
    const fresh = await owner.read<Item>("PUT", path, {
      hidden: false,
      undoHideId: second.hideId,
    });
    expect(fresh.hidden).toBe(false);
  }, 120_000);

  it("keeps source discussion counts, read receipts and reply rights scoped by actor and source", async () => {
    const { register } = await createMigratedFixture();
    const owner = await register("discussion-owner");
    const viewer = await register("discussion-viewer");
    const outsider = await register("discussion-outsider");
    const project = await owner.read("POST", "/api/projects", {
      name: "Discussion fixture",
    });
    const otherProject = await owner.read("POST", "/api/projects", {
      name: "Other discussion fixture",
    });
    const base = `/api/projects/${project.id}`;
    await inviteAndAcceptHttpFixtureMember(
      owner.request,
      viewer.request,
      base,
      "viewer",
    );
    const article = await owner.read("POST", `${base}/sources`, {
      kind: "web_page",
    });
    const video = await owner.read("POST", `${base}/sources`, {
      kind: "youtube",
      sourceIdentity,
    });
    const path = `${base}/sources/${article.id}/discussion`;
    const videoPath = `${base}/sources/${video.id}/discussion`;
    const first = { id: randomUUID(), body: "First reply" };
    const second = { id: randomUUID(), body: "Second reply" };

    expect(await owner.read("POST", path, first)).toEqual({ id: first.id });
    expect(await owner.read("POST", path, first)).toEqual({ id: first.id });
    expect(
      (await owner.request("POST", path, { ...first, body: "Different reply" }))
        .statusCode,
    ).toBe(409);
    await owner.read("POST", path, second);
    await owner.read("POST", videoPath, {
      id: first.id,
      body: "YouTube reply",
    });

    expect(
      (
        await viewer.request("POST", path, {
          id: randomUUID(),
          body: "Forbidden",
        })
      ).statusCode,
    ).toBe(403);
    expect((await outsider.request("GET", path)).statusCode).toBe(403);
    expect(
      (
        await owner.request(
          "GET",
          `/api/projects/${otherProject.id}/sources/${article.id}/discussion`,
        )
      ).statusCode,
    ).toBe(404);

    const readResult = await viewer.request("POST", `${path}/read`, [first.id]);
    expect(readResult.statusCode, readResult.body).toBe(200);
    expect(readResult.json()).toEqual({
      [article.id]: { total: 2, unread: 1 },
    });
    const countsPath = `${base}/source-discussion-counts?ids=${article.id},${video.id}`;
    expect(await viewer.read("GET", countsPath)).toEqual({
      [article.id]: { total: 2, unread: 1 },
      [video.id]: { total: 1, unread: 1 },
    });
    expect(await viewer.read("GET", path)).toMatchObject({
      canReply: false,
      comments: [
        { id: first.id, authorName: "discussion-owner", unread: false },
        { id: second.id, unread: true },
      ],
    });
    expect(await owner.read("GET", path)).toMatchObject({
      canReply: true,
      comments: [
        { id: first.id, unread: false },
        { id: second.id, unread: false },
      ],
    });
  });

  it("stores exact offline quotes and edits display text independently through deletion", async () => {
    const { register } = await createMigratedFixture();
    const { id: logger, request, read } = await register("quote-logger");
    const viewer = await register("quote-viewer");
    const { id: projectId } = await read("POST", "/api/projects", {
      name: "Quote fixture",
    });
    const base = `/api/projects/${projectId}`;
    const otherProject = await read("POST", "/api/projects", {
      name: "Other project",
    });
    await inviteAndAcceptHttpFixtureMember(
      request,
      viewer.request,
      base,
      "viewer",
    );
    const { id: sourceId } = await read("POST", `${base}/sources`, {
      kind: "offline",
      details: { subtype: "book" },
    });
    const text = "  “A first line.”\nThe next line.  ";
    const content = {
      text,
      location: "p. 42, second paragraph",
      surroundingWords: { before: "Before ", after: " after" },
      highlight: {
        page: 42,
        rectangles: [{ x: 0.2, y: 0.3, width: 0.5, height: 0.1 }],
      },
      citationOverride: "Example, p. 42.",
    };
    const input = {
      sourceId,
      kind: "quote",
      content,
      topics: ["Archive"],
      notes: "Use in opening.",
    };
    const quote = await read("POST", `${base}/items`, input);
    const item = `${base}/items/${quote.id}`;
    expect(await read("GET", item)).toMatchObject({
      ...input,
      createdBy: logger,
    });
    expect(quote).toHaveProperty("content", content);
    expect(
      (
        await request("POST", `${base}/items`, {
          ...input,
          content: { text: "  \n" },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await request("POST", `${base}/items`, {
          ...input,
          content: { text, latestDisplayText: "Injected on create" },
        })
      ).statusCode,
    ).toBe(400);

    const display = {
      expectedVersion: 1,
      latestDisplayText: "  A shortened line.  ",
    };
    expect((await viewer.request("PATCH", item, display)).statusCode).toBe(403);
    expect(
      (
        await request("PATCH", item, {
          ...display,
          content: { text: "Overwrite" },
        })
      ).statusCode,
    ).toBe(400);
    expect(await read("PATCH", item, display)).toMatchObject({
      version: 2,
      content: { ...content, latestDisplayText: display.latestDisplayText },
    });
    expect((await request("PATCH", item, display)).statusCode).toBe(409);
    const speakerOnly = { ...content, speaker: "Ada Example" };
    expect(
      await read("PATCH", item, { expectedVersion: 2, content: speakerOnly }),
    ).toMatchObject({
      version: 3,
      content: { ...speakerOnly, latestDisplayText: display.latestDisplayText },
    });
    const attributed = { ...speakerOnly, speakerTitle: "Archivist" };
    expect(
      await read("PATCH", item, { expectedVersion: 3, content: attributed }),
    ).toMatchObject({
      version: 4,
      content: { ...attributed, latestDisplayText: display.latestDisplayText },
    });
    const list = `${base}/items?kind=quote&sourceId=${sourceId}&logger=${logger}&topic=archive&q=Archivist`;
    expect(await viewer.read("GET", list)).toEqual([
      expect.objectContaining({
        id: quote.id,
        content: {
          ...attributed,
          latestDisplayText: display.latestDisplayText,
        },
      }),
    ]);
    expect(
      await read("GET", `${base}/items?kind=quote&sourceId=${randomUUID()}`),
    ).toEqual([]);
    expect(
      (await viewer.request("DELETE", item, { expectedVersion: 4 })).statusCode,
    ).toBe(403);
    expect(
      (
        await request(
          "DELETE",
          `/api/projects/${otherProject.id}/items/${quote.id}`,
          { expectedVersion: 4 },
        )
      ).statusCode,
    ).toBe(404);
    expect(
      (await request("DELETE", item, { expectedVersion: 3 })).statusCode,
    ).toBe(409);
    const still = await read("POST", `${base}/items`, {
      kind: "still",
      sourceId,
      content: {},
    });
    expect(
      (
        await request("DELETE", `${base}/items/${still.id}`, {
          expectedVersion: 1,
        })
      ).statusCode,
    ).toBe(503);
    expect(
      (await request("DELETE", item, { expectedVersion: 4 })).statusCode,
    ).toBe(204);
    expect((await request("GET", item)).statusCode).toBe(404);
    expect(await read("GET", list)).toEqual([]);
    expect((await read("GET", `${base}/sources/${sourceId}`)).id).toBe(
      sourceId,
    );
  });

  it("locates exactly one authorized quote while preserving existing detail modes", async () => {
    const { register } = await createMigratedFixture();
    const owner = await register("locator-owner");
    const viewer = await register("locator-viewer");
    const outsider = await register("locator-outsider");
    const project = await owner.read("POST", "/api/projects", {
      name: "Locator",
    });
    const other = await owner.read("POST", "/api/projects", { name: "Other" });
    const base = `/api/projects/${project.id}`;
    await inviteAndAcceptHttpFixtureMember(
      owner.request,
      viewer.request,
      base,
      "viewer",
    );
    const source = await owner.read("POST", `${base}/sources`, {
      kind: "offline",
      details: { subtype: "book" },
    });
    const quote = await owner.read("POST", `${base}/items`, {
      kind: "quote",
      sourceId: source.id,
      content: { text: "Locator quote" },
    });
    const still = await owner.read("POST", `${base}/items`, {
      kind: "still",
      sourceId: source.id,
      content: {},
    });
    const item = `${base}/items/${quote.id}`;
    const path = item + "?locate=true";
    const ordinary = await viewer.read("GET", item);
    const response = await viewer.request("GET", path);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.json()).toEqual({ item: ordinary, page: 0 });
    expect(await viewer.read("GET", item + "?known=")).toEqual([
      expect.objectContaining({
        id: quote.id,
        row: ordinary,
        revision: expect.any(String),
      }),
    ]);
    await owner.read("PUT", item + "/hidden", { hidden: true });
    expect(await viewer.read("GET", path)).toEqual({
      item: await viewer.read("GET", item),
      page: 0,
    });
    expect(await viewer.read("GET", path)).toMatchObject({
      item: { hidden: true },
    });
    expect((await outsider.request("GET", path)).statusCode).toBe(403);
    expect(
      (
        await owner.request(
          "GET",
          `/api/projects/${other.id}/items/${quote.id}?locate=true`,
        )
      ).statusCode,
    ).toBe(404);
    expect(
      (await viewer.request("GET", `${base}/items/${still.id}?locate=true`))
        .statusCode,
    ).toBe(404);
    for (const query of [
      "locate=false",
      "locate=true&known=",
      "locate=true&locate=true",
      "locate=true&sort=new",
    ]) {
      expect((await viewer.request("GET", item + "?" + query)).statusCode).toBe(
        400,
      );
    }
    expect(
      (await owner.request("GET", `${base}/items/invalid?locate=true`))
        .statusCode,
    ).toBe(400);
    const roster = (await owner.read("GET", `${base}/members`)) as {
      userId: string;
      version: number;
    }[];
    expect(
      (
        await owner.request("DELETE", `${base}/members/${viewer.id}`, {
          expectedVersion: roster.find((row) => row.userId === viewer.id)!
            .version,
        })
      ).statusCode,
    ).toBe(204);
    expect((await viewer.request("GET", path)).statusCode).toBe(403);
    expect(
      (await owner.request("DELETE", item, { expectedVersion: quote.version }))
        .statusCode,
    ).toBe(204);
    expect((await owner.request("GET", path)).statusCode).toBe(404);
  });

  it("reuses legacy and concurrent article sources within a project and honors URL edits", async () => {
    const { database, register } = await createMigratedFixture();
    const { read, request } = await register("article-logger");
    const colleague = await register("second article logger");
    const { id } = await read("POST", "/api/projects", {
      name: "Article fixture",
    });
    const { id: otherProject } = await read("POST", "/api/projects", {
      name: "Other articles",
    });
    const base = `/api/projects/${id}`;
    await inviteAndAcceptHttpFixtureMember(
      request,
      colleague.request,
      base,
      "researcher",
    );
    const sourceRequest = (
      url: string,
      idempotencyKey?: string,
      title = "Incoming title",
    ) => ({
      kind: "web_page",
      bibliography: { url: confirmed(url), title: confirmed(title) },
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });
    const addSource = async (url: string, key?: string, status = 201) => {
      const response = await request(
        "POST",
        `${base}/sources`,
        sourceRequest(url, key),
      );
      expect(response.statusCode, response.body).toBe(status);
      return LibrarySourceSchema.parse(response.json());
    };
    const url =
      "https://example.org/article?edition=2&section=a&section=b#intro";
    const originalUrl = url.replace("#", "&utm_medium=email#");
    const legacyId = randomUUID();
    const binding = canonicalWebLink(originalUrl);
    await database.query(
      "INSERT INTO library_sources (project_id,id,kind,bibliography,web_url_raw,web_url_canonical,web_url_sha256) VALUES($1,$2,'web_page',$3,$4,$5,$6)",
      [
        id,
        legacyId,
        JSON.stringify({
          url: confirmed(originalUrl),
          title: confirmed("Saved title"),
        }),
        binding.raw,
        binding.canonical,
        binding.digest,
      ],
    );
    const captured = url.replace("#", "&%75tm_source=one&fbclid=two#");
    expect(await addSource(captured, "capture-retry", 200)).toMatchObject({
      id: legacyId,
      bibliography: {
        title: confirmed("Saved title"),
        url: confirmed(originalUrl),
      },
    });
    const laterCapture = url.replace("#", "&gclid=three#");
    expect((await addSource(laterCapture, undefined, 200)).id).toBe(legacyId);
    for (const [index, locator] of [captured, laterCapture].entries()) {
      const source = await addSource(locator, undefined, 200);
      await read("POST", `${base}/items`, {
        sourceId: source.id,
        kind: "quote",
        content: { text: `Quote ${index + 1}` },
      });
    }
    expect(
      await read("GET", `${base}/items?kind=quote&sourceId=${legacyId}`),
    ).toHaveLength(2);
    const distinct = await addSource(url.replace("edition=2", "edition=3"));
    expect(distinct.id).not.toBe(legacyId);
    expect(
      (
        await addSource(
          url.replace("section=a&section=b", "section=b&section=a"),
        )
      ).id,
    ).not.toBe(legacyId);
    expect(
      (
        await read(
          "POST",
          `/api/projects/${otherProject}/sources`,
          sourceRequest(captured),
        )
      ).id,
    ).not.toBe(legacyId);

    const requests = [request, colleague.request];
    const payloads = [
      sourceRequest(
        "https://example.org/new?utm_medium=email",
        "same-actor-scoped-key",
        "First title",
      ),
      sourceRequest(
        "https://example.org/new?utm_source=search",
        "same-actor-scoped-key",
        "Second title",
      ),
    ];
    const results = await Promise.all(
      requests.map((send, i) => send("POST", `${base}/sources`, payloads[i]!)),
    );
    expect(results.map((result) => result.statusCode).sort()).toEqual([
      200, 201,
    ]);
    const sources = results.map((result) =>
      LibrarySourceSchema.parse(result.json()),
    );
    expect(sources[0]!.id).toBe(sources[1]!.id);
    const winnerIndex = results.findIndex(
      (result) => result.statusCode === 201,
    );
    expect(sources[0]!.bibliography.title).toEqual(
      payloads[winnerIndex]!.bibliography.title,
    );
    expect(sources[1]!).toEqual(sources[0]!);
    const isolated = await read(
      "POST",
      `/api/projects/${otherProject}/sources`,
      payloads[0]!,
    );
    expect(isolated.id).not.toBe(sources[0]!.id);
    const updated = await read("PATCH", `${base}/sources/${sources[0]!.id}`, {
      expectedVersion: sources[0]!.version,
      bibliography: { url: confirmed("https://example.org/new-corrected") },
    });
    for (const [i, send] of requests.entries()) {
      const replay = await send(
        "POST",
        `/api/projects/${id.toUpperCase()}/sources`,
        payloads[i]!,
      );
      expect(replay.statusCode).toBe(results[i]!.statusCode);
      expect(LibrarySourceSchema.parse(replay.json())).toMatchObject(updated);
      const changed = await send("POST", `${base}/sources`, {
        ...payloads[i]!,
        bibliography: {
          ...payloads[i]!.bibliography,
          title: confirmed("Changed title"),
        },
      });
      expect(changed.statusCode).toBe(409);
    }
    expect(
      (
        await request("PATCH", `${base}/sources/${distinct.id}`, {
          expectedVersion: 1,
          bibliography: { url: confirmed(captured) },
        })
      ).statusCode,
    ).toBe(409);

    const corrected = "https://example.org/corrected?edition=2";
    await read("PATCH", `${base}/sources/${legacyId}`, {
      expectedVersion: 1,
      bibliography: { url: confirmed(corrected) },
    });
    expect(
      (await addSource(corrected + "&utm_source=bar", undefined, 200)).id,
    ).toBe(legacyId);
    expect((await addSource(captured, "capture-retry", 200)).id).toBe(legacyId);
    expect(
      (
        await request(
          "POST",
          `${base}/sources`,
          sourceRequest(corrected, "capture-retry"),
        )
      ).statusCode,
    ).toBe(409);
    expect((await addSource(captured)).id).not.toBe(legacyId);
    const removed = await read("PATCH", `${base}/sources/${legacyId}`, {
      expectedVersion: 2,
      bibliography: { url: null },
    });
    expect(removed.version).toBe(3);
    expect((await addSource(corrected)).id).not.toBe(legacyId);
    const replacement = "https://example.org/replaced?edition=2";
    const relinked = await read("PATCH", `${base}/sources/${legacyId}`, {
      expectedVersion: removed.version,
      bibliography: { url: confirmed(replacement) },
    });
    expect(relinked.version).toBe(4);
    expect(
      (await addSource(replacement + "&utm_medium=email", undefined, 200)).id,
    ).toBe(legacyId);
  });

  it("finds existing sources by saved bibliography and submitted URLs", async () => {
    const { register } = await createMigratedFixture();
    const owner = await register("URL search owner");
    const project = await owner.read("POST", "/api/projects", {
      name: "URL search project",
    });
    const other = await owner.read("POST", "/api/projects", {
      name: "Other URL search project",
    });
    const base = `/api/projects/${project.id}`;
    const offlineInput = {
      kind: "offline",
      bibliography: {
        title: confirmed("Archive handbook"),
        authors: { value: ["Ada Example"], state: "confirmed" },
        url: confirmed("https://fixture.example/Reading-List"),
      },
      details: { subtype: "book" },
    };
    const offline = await owner.read("POST", `${base}/sources`, offlineInput);
    const failed = await owner.read("POST", `${base}/sources`, {
      kind: "web_page",
      bibliography: {},
      details: {
        submittedUrl: "https://fixture.example/Blocked-Story",
        extraction: { status: "failed", reason: "blocked" },
      },
    });
    const unrelated = await owner.read("POST", `${base}/sources`, {
      kind: "offline",
      bibliography: { title: confirmed("Unrelated book") },
      details: {
        subtype: "book",
        notes: "https://fixture.example/Reading-List",
      },
    });
    await owner.read("POST", `/api/projects/${other.id}/sources`, offlineInput);

    const search = async (q: string, extra = "") =>
      (
        await owner.read<VersionedRecord[]>(
          "GET",
          `${base}/sources?q=${encodeURIComponent(q)}${extra}`,
        )
      ).map(({ id }) => id);
    expect(await search("ARCHIVE HANDBOOK")).toEqual([offline.id]);
    expect(await search("ada example")).toEqual([offline.id]);
    expect(await search("unrelated book")).toEqual([unrelated.id]);
    expect(await search("https://fixture.example/reading-list")).toEqual([
      offline.id,
    ]);
    expect(await search("BLOCKED-STORY")).toEqual([failed.id]);
    const matching = [offline.id, failed.id].sort();
    expect(await search("FIXTURE.EXAMPLE")).toEqual(matching);
    expect(await search("fixture.example", "&kind=offline")).toEqual([
      offline.id,
    ]);
    expect(await search("fixture.example", "&limit=1&offset=1")).toEqual(
      matching.slice(1),
    );
    expect(await search("no-matching-url")).toEqual([]);
  });

  it("logs and edits each kind with project-scoped lookup and optimistic versions", async () => {
    const { register } = await createMigratedFixture();
    const { id: ownerId, read, request } = await register("library-owner");
    const viewer = await register("library-viewer");
    const outsider = await register("library-outsider");
    const project = await read("POST", "/api/projects", { name: "Library" });
    const base = `/api/projects/${project.id}`;
    await inviteAndAcceptHttpFixtureMember(
      request,
      viewer.request,
      base,
      "viewer",
    );

    const editor = await register("Concurrent editor");
    await inviteAndAcceptHttpFixtureMember(
      request,
      editor.request,
      base,
      "editor",
    );
    let offlineId = "";
    const sourceDetails = {
      youtube: { durationMs: 3_000 },
      web_page: { accessedDate: "2026-01-03" },
      pdf: { pageCount: 3 },
      offline: { subtype: "book" },
      image: { width: 400, height: 600 },
      audio: { role: "ambience" },
      local_video: { sourceLanguage: "en" },
    };
    for (const [kind, details] of Object.entries(sourceDetails)) {
      const bibliography = {
        title: { value: `Library ${kind}`, state: "automatic" },
      };
      const input = {
        kind,
        bibliography,
        details,
        ...(kind === "youtube" ? { sourceIdentity } : {}),
      };
      const createInput = {
        ...input,
        ...(kind === "offline" ? { idempotencyKey: "library fixture" } : {}),
      };
      const source = await read("POST", `${base}/sources`, createInput);
      const url = `${base}/sources/${source.id}`;
      const loaded = await read("GET", url);
      expect(loaded).toMatchObject({ ...input, id: source.id, version: 1 });
      expect(loaded).toHaveProperty("bibliography", bibliography);
      if (kind === "offline") {
        offlineId = source.id;
        expect(loaded).not.toHaveProperty("sourceIdentity");
      }

      const changed = { title: confirmed(`Revised ${kind}`) };
      expect(
        await editor.read("PATCH", url, {
          expectedVersion: 1,
          bibliography: changed,
        }),
      ).toMatchObject({ bibliography: changed, version: 2 });
      if (kind === "offline") {
        expect(
          await read("POST", `${base}/sources`, createInput),
        ).toMatchObject({
          id: source.id,
          bibliography: changed,
          version: 2,
        });
        expect(
          (
            await request("POST", `${base}/sources`, {
              ...createInput,
              bibliography: changed,
            })
          ).statusCode,
        ).toBe(409);
      }
      const stale = await request("PATCH", url, {
        expectedVersion: 1,
        bibliography,
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.body).toContain("Concurrent editor");
      expect(await read("GET", url)).toMatchObject({
        bibliography: changed,
        version: 2,
      });
      const listed = await read<VersionedRecord[]>(
        "GET",
        `${base}/sources?kind=${kind}&q=REVISED`,
      );
      expect(listed.map(({ id }) => id)).toEqual([source.id]);
    }

    expect(
      (
        await request("POST", `${base}/sources`, {
          kind: "youtube",
          bibliography: {},
          details: {},
        })
      ).statusCode,
    ).toBe(400);

    const quote =
      "  The transcript says “100%” in line one.\nLine two stays verbatim.  ";
    const itemContents = {
      clip: { startMs: 230, endMs: 930, title: "Opening shot" },
      quote: { text: quote, speaker: "Ada Example" },
      still: { title: "Archive image", credit: "City Archive" },
      audio: { startMs: 1_000, endMs: 2_400, text: "Archive audio" },
    };
    const itemIds: string[] = [];
    for (const [kind, content] of Object.entries(itemContents)) {
      const input = {
        kind,
        sourceId: offlineId,
        content,
        topics: ["Opening"],
        notes: "Raw notes",
      };
      const createInput = {
        ...input,
        ...(kind === "quote" ? { idempotencyKey: "library fixture" } : {}),
      };
      const item = await read("POST", `${base}/items`, createInput);
      itemIds.push(item.id);
      const url = `${base}/items/${item.id}`;
      const loaded = await read("GET", url);
      expect(loaded).toMatchObject({
        ...input,
        id: item.id,
        createdBy: ownerId,
        version: 1,
      });

      const revisedContent = { ...content, title: "Revised title" };
      expect(
        await editor.read("PATCH", url, {
          expectedVersion: 1,
          content: revisedContent,
          notes: "Revised usage",
          topics: ["Theme"],
        }),
      ).toMatchObject({
        content: revisedContent,
        notes: "Revised usage",
        topics: ["Theme"],
        version: 2,
      });
      if (kind === "quote") {
        expect(await read("POST", `${base}/items`, createInput)).toMatchObject({
          id: item.id,
          content: revisedContent,
          notes: "Revised usage",
          topics: ["Theme"],
          version: 2,
        });
        expect(
          (
            await request("POST", `${base}/items`, {
              ...createInput,
              notes: "A different log",
            })
          ).statusCode,
        ).toBe(409);
      }
      const stale = await request("PATCH", url, {
        expectedVersion: 1,
        notes: "Stale",
        topics: ["Losing topic"],
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.body).toContain("Concurrent editor");
      expect(await read("GET", url)).toMatchObject({
        notes: "Revised usage",
        topics: ["Theme"],
        version: 2,
      });
      const query = new URLSearchParams({
        kind,
        topic: "Theme",
        logger: ownerId,
        q: "REVISED",
      });
      const listed = await read<VersionedRecord[]>(
        "GET",
        `${base}/items?${query}`,
      );
      expect(listed.map(({ id }) => id)).toEqual([item.id]);
    }

    const literal = await read("GET", `${base}/items?q=%25`);
    expect(literal).toEqual([
      expect.objectContaining({
        kind: "quote",
        content: {
          text: quote,
          speaker: "Ada Example",
          title: "Revised title",
        },
      }),
    ]);
    expect(await read("GET", `${base}/items?logger=${viewer.id}`)).toEqual([]);
    expect(await read("GET", `${base}/items?topic=Opening`)).toEqual([]);
    expect(await read("GET", `${base}/sources?topic=Theme`)).toEqual([
      expect.objectContaining({ id: offlineId }),
    ]);

    const listed = await read<VersionedRecord[]>("GET", `${base}/items`);
    const orderedIds = listed.map(({ id }) => id);
    expect(orderedIds.toSorted()).toEqual(itemIds.toSorted());
    const page = await read<VersionedRecord[]>(
      "GET",
      `${base}/items?limit=2&offset=1`,
    );
    expect(page.map(({ id }) => id)).toEqual(orderedIds.slice(1, 3));
    expect(await read("GET", `${base}/items?limit=2&offset=4`)).toEqual([]);
    for (const invalidQuery of [
      "limit=0",
      "limit=101",
      "offset=-1",
      "offset=100001",
    ]) {
      expect(
        (await request("GET", `${base}/items?${invalidQuery}`)).statusCode,
      ).toBe(400);
    }

    expect(
      (await viewer.request("GET", `${base}/sources/${offlineId}`)).statusCode,
    ).toBe(200);
    expect(
      (await viewer.request("GET", `${base}/items/${itemIds[0]}`)).statusCode,
    ).toBe(200);
    expect(
      (
        await viewer.request("PATCH", `${base}/items/${itemIds[0]}`, {
          expectedVersion: 2,
          notes: "Viewer edit",
        })
      ).statusCode,
    ).toBe(403);
    expect((await outsider.request("GET", `${base}/items`)).statusCode).toBe(
      403,
    );
    expect((await outsider.request("GET", `${base}/sources`)).statusCode).toBe(
      403,
    );

    const other = await read("POST", "/api/projects", {
      name: "Other project",
    });
    const otherBase = `/api/projects/${other.id}`;
    expect(
      (await request("GET", `${otherBase}/sources/${offlineId}`)).statusCode,
    ).toBe(404);
    expect(
      (await request("GET", `${otherBase}/items/${itemIds[0]}`)).statusCode,
    ).toBe(404);
    expect(
      (
        await request("POST", `${otherBase}/items`, {
          sourceId: offlineId,
          kind: "quote",
          content: { text: "Cross-project source" },
        })
      ).statusCode,
    ).toBe(404);
  }, 45_000);

  it("returns exact per-source logged counts in item order only when requested", async () => {
    let now = new Date("2026-01-01T00:00:00Z");
    const { register, database } = await createMigratedFixture(() => now);
    const owner = await register("counts-owner");
    const viewer = await register("counts-viewer");
    const outsider = await register("counts-outsider");
    const project = await owner.read("POST", "/api/projects", {
      name: "Counts",
    });
    const other = await owner.read("POST", "/api/projects", {
      name: "Other counts",
    });
    const base = `/api/projects/${project.id}`;
    const otherBase = `/api/projects/${other.id}`;
    await inviteAndAcceptHttpFixtureMember(
      owner.request,
      viewer.request,
      base,
      "viewer",
    );
    const legacy = await owner.read(
      "POST",
      `${base}/clips`,
      clipFixture("counts:legacy"),
    );
    const [source] = await owner.read<VersionedRecord[]>(
      "GET",
      `${base}/sources`,
    );
    if (!source) throw new Error("Missing legacy source");
    now = new Date("2026-01-02T00:00:00Z");
    const offline = await owner.read("POST", `${base}/sources`, {
      kind: "offline",
      bibliography: { title: confirmed("Archive offline fixture") },
    });
    now = new Date("2026-01-03T00:00:00Z");
    const empty = await owner.read("POST", `${base}/sources`, {
      kind: "offline",
    });
    await owner.read("POST", `${otherBase}/videos`, {
      youtubeVideoId: sourceIdentity.providerMediaId,
      canonicalUrl: sourceIdentity.canonicalUrl,
      title: "Shared counts",
    });
    const quote = async (
      path: string,
      sourceId: string,
      topics: string[] = [],
    ) =>
      owner.read("POST", `${path}/items`, {
        kind: "quote",
        sourceId,
        content: { text: "Fixture quote" },
        topics,
      });
    now = new Date("2026-01-04T00:00:00Z");
    const first = await quote(base, source.id, ["Archive", "Opening"]);
    const second = await quote(base, source.id);
    const offlineQuote = await quote(base, offline.id);
    const offlineStill = await owner.read("POST", `${base}/items`, {
      kind: "still",
      sourceId: offline.id,
      content: { title: "Fixture still" },
    });
    const offlineAudio = await owner.read("POST", `${base}/items`, {
      kind: "audio",
      sourceId: offline.id,
      content: { startMs: 0, endMs: 1000 },
    });
    const offlineClip = await owner.read("POST", `${base}/items`, {
      kind: "clip",
      sourceId: offline.id,
      content: { startMs: 0, endMs: 1000 },
    });
    await quote(otherBase, source.id);
    await database.query(
      "UPDATE library_items SET created_at=$1 WHERE project_id=$2 AND id=ANY($3::uuid[])",
      [now.toISOString(), project.id, [first.id, second.id]],
    );
    const tiedItems = [
      { id: offlineQuote.id, kind: "quote" },
      { id: offlineStill.id, kind: "still" },
      { id: offlineAudio.id, kind: "audio" },
      { id: offlineClip.id, kind: "clip" },
    ];
    await database.query(
      "UPDATE library_items SET created_at=$1 WHERE project_id=$2 AND id=ANY($3::uuid[])",
      [now.toISOString(), project.id, tiedItems.map((item) => item.id)],
    );
    const tiedExpected = tiedItems
      .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(({ kind }) => ({ kind, count: 1 }));
    const expected = [
      { kind: "quote", count: 2 },
      { kind: "clip", count: 1 },
    ];
    type Counted = VersionedRecord & {
      loggedCounts?: { kind: string; count: number }[];
    };
    const rows = async (path: string, query = "", reader = owner) =>
      reader.read<Counted[]>(
        "GET",
        `${path}/sources?includeLoggedCounts=true&limit=100${query}`,
      );
    const result = await rows(base);
    expect(result.find((row) => row.id === source.id)?.loggedCounts).toEqual(
      expected,
    );
    expect(result.find((row) => row.id === offline.id)?.loggedCounts).toEqual(
      tiedExpected,
    );
    expect(result.find((row) => row.id === empty.id)?.loggedCounts).toEqual([]);
    expect(
      (await rows(otherBase)).find((row) => row.id === source.id)?.loggedCounts,
    ).toEqual([{ kind: "quote", count: 1 }]);
    expect(await rows(base, "&topic=Archive", viewer)).toEqual([
      result.find((row) => row.id === source.id),
    ]);
    expect((await rows(base, "&kind=youtube"))[0]?.loggedCounts).toEqual(
      expected,
    );
    const allItems = await owner.read<{ kind: string }[]>(
      "GET",
      `${base}/items?sourceId=${offline.id}`,
    );
    expect(allItems.map(({ kind }) => kind)).toEqual(
      tiedExpected.map(({ kind }) => kind),
    );
    const page = await owner.read<Counted[]>(
      "GET",
      `${base}/sources?includeLoggedCounts=true&limit=1&offset=1`,
    );
    expect(page).toEqual(result.slice(1, 2));
    expect(await rows(base, "&q=Archive%20offline")).toEqual([
      result.find((row) => row.id === offline.id),
    ]);
    const recent = await rows(base, "&sort=recent");
    expect(recent.map(({ id }) => id)).toEqual([
      empty.id,
      offline.id,
      source.id,
    ]);
    const recentPage = await owner.read<Counted[]>(
      "GET",
      `${base}/sources?includeLoggedCounts=true&sort=recent&limit=1&offset=1`,
    );
    expect(recentPage).toEqual(recent.slice(1, 2));
    const hidden = await owner.read("PATCH", `${base}/sources/${source.id}`, {
      expectedVersion: result.find((row) => row.id === source.id)?.version,
      hidden: true,
    });
    expect((await rows(base, "&hidden=only"))[0]?.loggedCounts).toEqual(
      expected,
    );
    expect(
      (await rows(base, "&hidden=exclude")).map((row) => row.id),
    ).not.toContain(source.id);
    expect((await rows(base, "&hidden=only"))[0]?.version).toBe(hidden.version);
    await owner.read("PATCH", `${base}/sources/${source.id}`, {
      expectedVersion: hidden.version,
      hidden: false,
    });
    expect(await rows(base, "&hidden=only")).toEqual([]);
    expect(
      (await rows(base, "&hidden=exclude")).find((row) => row.id === source.id)
        ?.loggedCounts,
    ).toEqual(expected);
    expect(
      await owner.read("GET", `${base}/sources/${source.id}`),
    ).not.toHaveProperty("loggedCounts");
    for (const row of await owner.read<Counted[]>("GET", `${base}/sources`))
      expect(row).not.toHaveProperty("loggedCounts");
    expect(
      (
        await outsider.request(
          "GET",
          `${base}/sources?includeLoggedCounts=true`,
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await owner.request("DELETE", `${base}/items/${second.id}`, {
          expectedVersion: second.version,
        })
      ).statusCode,
    ).toBe(204);
    expect(
      (await rows(base)).find((row) => row.id === source.id)?.loggedCounts,
    ).toEqual([
      { kind: "quote", count: 1 },
      { kind: "clip", count: 1 },
    ]);
    expect(await owner.read("GET", `${base}/items/${legacy.id}`)).toMatchObject(
      { kind: "clip" },
    );
    // A page limit must never cap the count of items on one returned source.
    await database.query(
      `INSERT INTO library_items(id,project_id,source_id,kind,content,created_by)
       SELECT id,$1,$2,'quote','{"text":"Bulk fixture"}'::jsonb,$3
       FROM unnest($4::uuid[]) AS fixture(id)`,
      [
        project.id,
        empty.id,
        owner.id,
        Array.from({ length: 101 }, () => randomUUID()),
      ],
    );
    expect(
      (await rows(base)).find((row) => row.id === empty.id)?.loggedCounts,
    ).toEqual([{ kind: "quote", count: 101 }]);
  }, 120_000);

  it("looks up only exact project YouTube identities including hidden sources without writing", async () => {
    const { database, register } = await createMigratedFixture();
    const owner = await register("lookup-owner");
    const outsider = await register("lookup-outsider");
    const project = await owner.read("POST", "/api/projects", {
      name: "Lookup A",
    });
    const other = await owner.read("POST", "/api/projects", {
      name: "Lookup B",
    });
    const base = `/api/projects/${project.id}`;
    const otherBase = `/api/projects/${other.id}`;
    const videoId = "M7lc1UVf-VE";
    const sourceIdentity = {
      schemaVersion: 1,
      provider: "youtube",
      providerMediaId: videoId,
      canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    };
    const source = await owner.read("POST", `${base}/sources`, {
      kind: "youtube",
      sourceIdentity,
    });
    await owner.read("POST", `${otherBase}/sources`, {
      kind: "youtube",
      sourceIdentity,
    });
    const hidden = await owner.read("PATCH", `${base}/sources/${source.id}`, {
      expectedVersion: source.version,
      hidden: true,
    });
    const lookup = `/sources/youtube-lookup?videoId=${videoId}`;
    const before = await database.query(
      "SELECT * FROM library_sources ORDER BY project_id,id",
    );
    expect(await owner.read("GET", base + lookup)).toEqual([hidden]);
    expect(await owner.read("GET", otherBase + lookup)).toMatchObject([
      { projectId: other.id, hidden: false },
    ]);
    expect(
      await owner.read(
        "GET",
        base + "/sources/youtube-lookup?videoId=abcdefghijk",
      ),
    ).toEqual([]);
    expect((await outsider.request("GET", base + lookup)).statusCode).toBe(403);
    expect(
      (
        await owner.request(
          "GET",
          base + "/sources/youtube-lookup?videoId=invalid",
        )
      ).statusCode,
    ).toBe(400);
    expect(
      (await owner.request("GET", base + lookup + "&q=anything")).statusCode,
    ).toBe(400);
    expect(
      await database.query(
        "SELECT * FROM library_sources ORDER BY project_id,id",
      ),
    ).toEqual(before);

    // A historical linked video may have only a provider ID; preserve the
    // same effective identity as the ordinary library read.
    await database.query(
      "INSERT INTO project_videos(project_id,video_id) VALUES($1,$2)",
      [project.id, source.id],
    );
    await database.query(
      "UPDATE library_sources SET source_identity=NULL WHERE project_id=$1 AND id=$2",
      [project.id, source.id],
    );
    await database.query("UPDATE videos SET canonical_url='' WHERE id=$1", [
      source.id,
    ]);
    expect(await owner.read("GET", base + lookup)).toMatchObject([
      { id: source.id, providerMediaId: videoId, hidden: true },
    ]);
    // A present but contradictory canonical URL is not a legacy fallback.
    await database.query("UPDATE videos SET canonical_url=$2 WHERE id=$1", [
      source.id,
      "https://www.youtube.com/watch?v=abcdefghijk",
    ]);
    expect(await owner.read("GET", base + lookup)).toEqual([]);
  });

  it("returns exact whole-project source totals beyond a page and after restore", async () => {
    const { database, register } = await createMigratedFixture();
    const owner = await register("source-totals-owner");
    const viewer = await register("source-totals-viewer");
    const outsider = await register("source-totals-outsider");
    const project = await owner.read("POST", "/api/projects", {
      name: "Large source totals",
    });
    const other = await owner.read("POST", "/api/projects", {
      name: "Other source totals",
    });
    const base = `/api/projects/${project.id}`;
    const otherBase = `/api/projects/${other.id}`;
    await inviteAndAcceptHttpFixtureMember(
      owner.request,
      viewer.request,
      base,
      "viewer",
    );
    const totals = (path = base, reader = owner) =>
      reader.read<{ visible: number; hidden: number }>(
        "GET",
        `${path}/source-counts`,
      );
    expect(await totals()).toEqual({ visible: 0, hidden: 0 });
    const restored = await owner.read("POST", `${base}/sources`, {
      kind: "offline",
    });
    const hidden = await owner.read("PATCH", `${base}/sources/${restored.id}`, {
      expectedVersion: restored.version,
      hidden: true,
    });
    // Real migrated table with valid historical offline source rows. Keep the
    // large fixture inexpensive while exercising actual hide/restore writes.
    await database.query(
      `INSERT INTO library_sources(project_id, id, kind, bibliography, details, hidden_at, hidden_by)
       SELECT $1, id, 'offline', '{}'::jsonb, '{}'::jsonb,
         CASE WHEN ord <= 102 THEN now() ELSE NULL END,
         CASE WHEN ord <= 102 THEN $2::uuid ELSE NULL END
       FROM unnest($3::uuid[]) WITH ORDINALITY AS fixture(id, ord)`,
      [project.id, owner.id, Array.from({ length: 206 }, () => randomUUID())],
    );
    await owner.read("POST", `${otherBase}/sources`, { kind: "web_page" });
    expect(await totals()).toEqual({ visible: 104, hidden: 103 });
    expect(await totals(base, viewer)).toEqual({ visible: 104, hidden: 103 });
    expect(await totals(otherBase)).toEqual({ visible: 1, hidden: 0 });
    expect(
      (await outsider.request("GET", `${base}/source-counts`)).statusCode,
    ).toBe(403);
    expect(
      (await owner.request("GET", `${base}/source-counts?limit=1`)).statusCode,
    ).toBe(400);
    for (const mode of ["only", "exclude"]) {
      expect(
        await owner.read<VersionedRecord[]>(
          "GET",
          `${base}/sources?hidden=${mode}&limit=100`,
        ),
      ).toHaveLength(100);
    }
    expect(
      await owner.read<VersionedRecord[]>(
        "GET",
        `${base}/sources?kind=youtube&limit=1&offset=1`,
      ),
    ).toEqual([]);
    expect(await totals()).toEqual({ visible: 104, hidden: 103 });
    expect(
      await owner.read("GET", `${base}/sources/${restored.id}`),
    ).toMatchObject({ version: hidden.version, hidden: true });
    const shown = await owner.read("PATCH", `${base}/sources/${restored.id}`, {
      expectedVersion: hidden.version,
      hidden: false,
    });
    expect(shown).toMatchObject({ version: hidden.version + 1, hidden: false });
    expect(await totals()).toEqual({ visible: 105, hidden: 102 });
    expect(await totals(otherBase)).toEqual({ visible: 1, hidden: 0 });
    // The project's item total comes from the server, not an item scan.
    expect(await owner.read("GET", `${base}/item-count`)).toEqual({ total: 0 });
    expect(await viewer.read("GET", `${base}/item-count`)).toEqual({
      total: 0,
    });
    expect(
      (await outsider.request("GET", `${base}/item-count`)).statusCode,
    ).toBe(403);
    expect(
      (await owner.request("GET", `${base}/item-count?limit=1`)).statusCode,
    ).toBe(400);
  }, 120_000);

  it("shares YouTube source identity and transcript-backed clips with the legacy API", async () => {
    const { database, register } = await createMigratedFixture();
    const {
      id: ownerId,
      read,
      request,
    } = await register("shared-library-owner");
    const colleague = await register("second clip logger");
    const project = await read("POST", "/api/projects", {
      name: "Shared YouTube Library",
    });
    const base = `/api/projects/${project.id}`;
    await inviteAndAcceptHttpFixtureMember(
      request,
      colleague.request,
      base,
      "researcher",
    );
    const clipInput = clipFixture("library-fixture:legacy-clip");
    expect(await read("GET", `${base}/item-count`)).toEqual({ total: 0 });
    const first = await read("POST", `${base}/clips`, clipInput);
    // The legacy clip is one logged item; the total matches the item list.
    expect(await read("GET", `${base}/item-count`)).toEqual({ total: 1 });
    expect(await read<unknown[]>("GET", `${base}/items`)).toHaveLength(1);
    expect(await read("POST", `${base}/clips`, clipInput)).toMatchObject({
      id: first.id,
    });
    const otherActor = await colleague.request(
      "POST",
      `${base}/clips`,
      clipInput,
    );
    expect(otherActor.statusCode).toBe(409);
    const changedClip = await request("POST", `${base}/clips`, {
      ...clipInput,
      notes: "Different notes",
    });
    expect(changedClip.statusCode).toBe(409);
    expect(await read("GET", `${base}/clips/${first.id}`)).toMatchObject({
      notes: clipInput.notes,
    });
    expect(await read("GET", `${base}/item-count`)).toEqual({ total: 1 });
    const sourcesBefore = await read<VersionedRecord[]>(
      "GET",
      `${base}/sources`,
    );
    expect(sourcesBefore).toHaveLength(1);
    const [source] = sourcesBefore;
    if (!source)
      throw new Error("Missing the source created by the legacy clip API");
    expect(source).toMatchObject({
      kind: "youtube",
      sourceIdentity,
      addedBy: ownerId,
    });
    const duplicate = {
      kind: "youtube",
      sourceIdentity,
      bibliography: {},
      idempotencyKey: crypto.randomUUID(),
    };
    const reused = await colleague.request(
      "POST",
      `${base}/sources`,
      duplicate,
    );
    expect(reused.statusCode, reused.body).toBe(200);
    expect(reused.json().id).toBe(source.id);
    const receiptReplay = await colleague.request(
      "POST",
      `${base}/sources`,
      duplicate,
    );
    expect(receiptReplay.statusCode, receiptReplay.body).toBe(200);
    expect(receiptReplay.json().id).toBe(source.id);
    expect(
      (
        await colleague.request("POST", `${base}/sources`, {
          ...duplicate,
          bibliography: { title: confirmed("Different request") },
        })
      ).statusCode,
    ).toBe(409);
    const sourceUrl = `${base}/sources/${source.id}`;
    expect(
      await read("PATCH", sourceUrl, {
        expectedVersion: source.version,
        bibliography: { title: confirmed("Verified archive title") },
      }),
    ).toMatchObject({
      bibliography: {
        title: confirmed("Verified archive title"),
        url: { value: sourceIdentity.canonicalUrl },
      },
      details: { channel: "Fixture archive" },
    });

    const itemInput = {
      kind: "clip",
      sourceId: source.id,
      clip: clipFixture("library-fixture:backed-clip"),
    };
    const item = await read("POST", `${base}/items`, itemInput);
    await expect(
      database.query(
        `INSERT INTO library_items(id,project_id,source_id,kind,content,created_by)
       SELECT id,project_id,video_id,'still','{}'::jsonb,created_by FROM clip_candidates WHERE id=$1`,
        [item.id],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    expect(item).toMatchObject({
      sourceId: source.id,
      kind: "clip",
      content: {
        startMs: 0,
        endMs: 3_400,
        text: itemInput.clip.selection.text,
      },
      notes: itemInput.clip.notes,
      topics: itemInput.clip.tags,
    });
    expect(await read("GET", `${base}/clips/${item.id}`)).toMatchObject({
      id: item.id,
      selection: itemInput.clip.selection,
    });
    expect(await read("POST", `${base}/items`, itemInput)).toEqual(item);

    const quote = await read("POST", `${base}/items`, {
      kind: "quote",
      sourceId: source.id,
      content: { text: "Preserve this project Library item." },
    });
    await expect(
      database.query(
        "DELETE FROM project_videos WHERE project_id = $1 AND video_id = $2",
        [project.id, source.id],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    expect(await read("GET", `${base}/items/${quote.id}`)).toEqual(quote);

    const nativeIdentity = {
      ...sourceIdentity,
      providerMediaId: "F1xTur3A-01",
      canonicalUrl: "https://www.youtube.com/watch?v=F1xTur3A-01",
    };
    const native = await read("POST", `${base}/sources`, {
      kind: "youtube",
      sourceIdentity: nativeIdentity,
      bibliography: { title: confirmed("Native source") },
    });
    const legacy = await read(
      "POST",
      `${base}/clips`,
      clipFixture("library-fixture:native-then-legacy", nativeIdentity),
    );
    const sources = await read<VersionedRecord[]>(
      "GET",
      `${base}/sources?kind=youtube`,
    );
    expect(sources.map(({ id }) => id).toSorted()).toEqual(
      [source.id, native.id].toSorted(),
    );
    expect(await read("GET", `${base}/items/${legacy.id}`)).toMatchObject({
      sourceId: native.id,
    });
  });

  it("upgrades legacy clips and preserves their snapshots, dependents and shared version", async () => {
    const { database, register } = createFixture(new PGlite());
    const applied = await migrateBefore(database, "0053_");
    expect(applied).toContain("0052_cloud_provider_account_preferences");
    expect(applied).toContain("0073_pilot_subject_admission");
    expect(applied).not.toContain("0053_project_library");

    // Permit current clip creation solely to prepare pre-Library fixtures.
    await database.exec("ALTER TABLE project_videos ADD COLUMN added_by uuid");
    await database.exec(addProjectState);
    const { id: ownerId, read, request } = await register("legacy-owner");
    const project = await read("POST", "/api/projects", {
      name: "Legacy Library",
    });
    const base = `/api/projects/${project.id}`;
    const input = clipFixture("fixture:legacy-library-clip");
    const { selection } = input;
    const originalText = input.languageEvidence.native.text;
    const legacy = await read("POST", `${base}/clips`, input);
    const clipUrl = `${base}/clips/${legacy.id}`;
    const unrelatedProject = await read("POST", "/api/projects", {
      name: "Unrelated project",
    });
    // Temporarily add the columns used by today's export writer.
    await database.exec(`
      CREATE TABLE project_rights_bases (project_id uuid, version integer, basis text);
      ALTER TABLE projects ADD COLUMN rights_basis_version integer DEFAULT 1;
      ALTER TABLE export_requests ADD COLUMN rights_basis_version integer;
      ALTER TABLE export_requests ADD COLUMN target_worker_id uuid;`);
    const exported = await read("POST", `${clipUrl}/exports`, {
      idempotencyKey: "fixture:legacy-library-export",
      sourceLanguageClass: "confirmed_english",
      sourceRights: {
        schemaVersion: 1,
        source: "youtube",
        youtubeVideoId: sourceIdentity.providerMediaId,
        confirmation: "authorized_to_process",
        disclosureVersion: 1,
      },
      preset: {
        presetVersion: 1,
        name: "Fixture MP4",
        settings: {
          container: "mp4",
          videoCodec: "h264",
          videoRateControl: { mode: "crf", value: 20 },
          maxWidth: 1_920,
          frameRate: "source",
          audioCodec: "aac",
          audioKilobitsPerSecond: 192,
          omitSubtitleFilesForConfirmedEnglish: false,
          embedEnglishSubtitleTrack: false,
        },
      },
    });
    await database.exec(`
      DROP TABLE project_rights_bases;
      ALTER TABLE projects DROP COLUMN rights_basis_version;
      ALTER TABLE export_requests DROP COLUMN rights_basis_version;
      ALTER TABLE export_requests DROP COLUMN target_worker_id;`);
    const savedClip = await readBeforeRangeRevisions(database, () =>
      read("GET", clipUrl),
    );
    const exportRows = () =>
      database.query(
        `SELECT id, job_id, video_snapshot, selection_snapshot, preset_snapshot
       FROM export_requests WHERE clip_id = $1 AND project_id = $2`,
        [legacy.id, project.id],
      );
    const savedExports = (await exportRows()).rows;
    expect(savedExports).toMatchObject([{ id: exported.id }]);
    const before = await database.query<{ video_id: string }>(
      "SELECT video_id FROM clip_candidates WHERE id = $1",
      [legacy.id],
    );
    const videoId = before.rows[0]?.video_id;
    expect(videoId).toBeDefined();

    const unlinkedIdentity = {
      ...sourceIdentity,
      providerMediaId: "F1xTur3A-02",
      canonicalUrl: "https://www.youtube.com/watch?v=F1xTur3A-02",
    };
    const unlinkedInput = clipFixture(
      "fixture:unlinked-clip",
      unlinkedIdentity,
    );
    unlinkedInput.video.title = "Title from the saved clip";
    const unlinkedClip = await read("POST", `${base}/clips`, unlinkedInput);
    const {
      rows: [unlinkedVideo],
    } = await database.query<{ video_id: string }>(
      "SELECT video_id FROM clip_candidates WHERE id = $1",
      [unlinkedClip.id],
    );
    if (!unlinkedVideo) throw new Error("Missing the unlinked clip fixture");
    const unlinkedId = unlinkedVideo.video_id;
    await database.query(
      "DELETE FROM project_videos WHERE project_id = $1 AND video_id = $2",
      [project.id, unlinkedId],
    );
    await database.query("UPDATE videos SET title = $1 WHERE id = $2", [
      "Global title from unrelated research",
      unlinkedId,
    ]);

    const commentId = randomUUID();
    await database.query(
      `INSERT INTO clip_comments (id, project_id, clip_id, author_id, author_handle, author_display_name, body)
       VALUES ($1, $2, $3, $4, 'legacy-owner', 'Legacy Owner', 'Fixture comment')`,
      [commentId, project.id, legacy.id, ownerId],
    );

    const pilotVideoId = randomUUID();
    const pilotIdentity = {
      schemaVersion: 1,
      provider: "tiktok",
      providerMediaId: "1234567890123456789",
      canonicalUrl: "https://www.tiktok.com/@example/video/1234567890123456789",
    };
    await database.query(
      `INSERT INTO videos (id, youtube_video_id, source_provider, provider_media_id, canonical_url)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        pilotVideoId,
        "synthetic-provider-fixture",
        pilotIdentity.provider,
        pilotIdentity.providerMediaId,
        pilotIdentity.canonicalUrl,
      ],
    );
    await database.query(
      "INSERT INTO project_videos (project_id, video_id) VALUES ($1, $2)",
      [project.id, pilotVideoId],
    );

    await database.exec("ALTER TABLE project_videos DROP COLUMN added_by");
    await database.exec("ALTER TABLE projects DROP COLUMN state");
    expect(await runCloudMigrations(database)).not.toHaveLength(0);
    expect(await runCloudMigrations(database)).toEqual([]);
    expect(await read("GET", clipUrl)).toEqual(savedClip);
    expect(
      (
        await database.query(
          "SELECT id, project_id, clip_id, body FROM clip_comments WHERE id = $1",
          [commentId],
        )
      ).rows,
    ).toEqual([
      {
        id: commentId,
        project_id: project.id,
        clip_id: legacy.id,
        body: "Fixture comment",
      },
    ]);
    expect((await exportRows()).rows).toEqual(savedExports);
    await expect(
      database.query("UPDATE clip_comments SET project_id = $1 WHERE id = $2", [
        unrelatedProject.id,
        commentId,
      ]),
    ).rejects.toMatchObject({ code: "23503" });

    const source = await read("GET", `${base}/sources/${videoId}`);
    expect(source).toMatchObject({
      id: videoId,
      kind: "youtube",
      sourceIdentity,
    });
    expect(source).toHaveProperty("bibliography", {
      title: { value: "Fixture interview" },
      url: { value: sourceIdentity.canonicalUrl },
    });
    const youtubeSources = await read<VersionedRecord[]>(
      "GET",
      `${base}/sources?kind=youtube`,
    );
    expect(youtubeSources.map(({ id }) => id)).toEqual(
      [videoId, unlinkedId].sort(),
    );
    expect(await read("GET", `${base}/sources/${unlinkedId}`)).toMatchObject({
      id: unlinkedId,
      sourceIdentity: unlinkedIdentity,
      bibliography: {
        title: { value: unlinkedInput.video.title },
        url: { value: unlinkedIdentity.canonicalUrl },
      },
    });
    expect(await read("GET", `${base}/items?kind=clip`)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: unlinkedClip.id, sourceId: unlinkedId }),
      ]),
    );
    expect(
      (
        await database.query(
          "SELECT 1 FROM project_videos WHERE project_id = $1 AND video_id = $2",
          [project.id, unlinkedId],
        )
      ).rows,
    ).toEqual([]);
    expect(await read("GET", `${base}/sources?kind=provider_video`)).toEqual([
      expect.objectContaining({
        id: pilotVideoId,
        sourceIdentity: pilotIdentity,
      }),
    ]);

    const itemUrl = `${base}/items/${legacy.id}`;
    const item = await read("GET", itemUrl);
    const content = {
      startMs: 0,
      endMs: 3_400,
      text: selection.text,
      originalText,
    };
    expect(item).toMatchObject({
      id: legacy.id,
      sourceId: videoId,
      kind: "clip",
      content,
      createdBy: ownerId,
      topics: ["Opening"],
      notes: "Original notes",
      version: savedClip.version,
    });
    const fromLegacy = await read("PATCH", clipUrl, {
      expectedVersion: item.version,
      notes: "Edited in legacy",
      tags: ["Legacy edit"],
    });
    expect(await read("GET", itemUrl)).toMatchObject({
      content,
      notes: "Edited in legacy",
      topics: ["Legacy edit"],
      version: fromLegacy.version,
    });
    expect(
      (
        await request("PATCH", itemUrl, {
          expectedVersion: item.version,
          notes: "Stale edit",
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await request("PATCH", itemUrl, {
          expectedVersion: fromLegacy.version,
          content: { ...content, endMs: 3_500 },
        })
      ).statusCode,
    ).toBe(409);

    const fromLibrary = await read("PATCH", itemUrl, {
      expectedVersion: fromLegacy.version,
      notes: "Edited in Library",
      topics: ["Library edit"],
    });
    expect(await read("GET", clipUrl)).toEqual({
      ...savedClip,
      notes: "Edited in Library",
      tags: ["Library edit"],
      version: fromLibrary.version,
      updatedAt: expect.any(String),
    });
    expect(
      (
        await request("PATCH", clipUrl, {
          expectedVersion: fromLegacy.version,
          notes: "Stale from legacy",
          tags: ["Stale from legacy"],
        })
      ).statusCode,
    ).toBe(409);
  });

  it("attributes concurrent legacy and Library edits without inventing historical or system writers", async () => {
    const { database, register } = createFixture(new PGlite());
    await migrateBefore(database, "0070_");
    await database.exec(addProjectState);
    const { read, request } = await register("legacy-owner");
    const project = await read("POST", "/api/projects", {
      name: "Legacy edit attribution",
    });
    const base = `/api/projects/${project.id}`;
    const input = clipFixture("fixture:legacy-library-attribution");
    const legacy = await read("POST", `${base}/clips`, input);
    const clipUrl = `${base}/clips/${legacy.id}`;
    // Simulate a genuine pre-attribution historical edit at a positive version.
    await database.query(
      "UPDATE clip_candidates SET version=version+1 WHERE id=$1",
      [legacy.id],
    );
    const savedClip = await readBeforeRangeRevisions(database, () =>
      read("GET", clipUrl),
    );
    expect(savedClip.version).toBeGreaterThan(1);
    await database.exec("ALTER TABLE projects DROP COLUMN state");
    expect(await runCloudMigrations(database)).not.toHaveLength(0);
    const itemUrl = `${base}/items/${legacy.id}`;
    const item = await read<VersionedRecord & { sourceId: string }>(
      "GET",
      itemUrl,
    );
    const videoId = item.sourceId;
    const content = {
      startMs: 0,
      endMs: 3_400,
      text: input.selection.text,
      originalText: input.languageEvidence.native.text,
    };
    expect(item).toMatchObject({ content, version: savedClip.version });
    const fallback = await request("PATCH", itemUrl, {
      expectedVersion: item.version - 1,
      notes: "Stale historical edit",
    });
    expect(fallback.statusCode, fallback.body).toBe(409);
    expect(fallback.body).not.toContain("Changed by");
    const secondEditor = await register("Second clip editor");
    await inviteAndAcceptHttpFixtureMember(
      request,
      secondEditor.request,
      base,
      "editor",
    );
    const beforeReplay = await database.query(
      "SELECT version FROM library_sources WHERE project_id=$1 AND id=$2",
      [project.id, videoId],
    );
    const crossActor = await secondEditor.request(
      "POST",
      `${base}/clips`,
      input,
    );
    expect(crossActor.statusCode).toBe(409);
    expect(
      await database.query(
        "SELECT version FROM library_sources WHERE project_id=$1 AND id=$2",
        [project.id, videoId],
      ),
    ).toEqual(beforeReplay);
    const fromLegacy = await secondEditor.read("PATCH", clipUrl, {
      expectedVersion: item.version,
      notes: "Edited in legacy",
      tags: ["Legacy edit"],
    });
    expect(await read("GET", itemUrl)).toMatchObject({
      content,
      notes: "Edited in legacy",
      topics: ["Legacy edit"],
      version: fromLegacy.version,
    });
    const staleLibrary = await request("PATCH", itemUrl, {
      expectedVersion: item.version,
      notes: "Stale edit",
      topics: ["Losing topic"],
    });
    expect(staleLibrary.statusCode).toBe(409);
    expect(staleLibrary.body).toContain("Second clip editor");
    expect(await read("GET", itemUrl)).toMatchObject({
      notes: "Edited in legacy",
      topics: ["Legacy edit"],
    });
    expect(
      (
        await request("PATCH", itemUrl, {
          expectedVersion: fromLegacy.version,
          content: { ...content, endMs: 3_500 },
        })
      ).statusCode,
    ).toBe(409);

    const fromLibrary = await read("PATCH", itemUrl, {
      expectedVersion: fromLegacy.version,
      notes: "Edited in Library",
      topics: ["Library edit"],
    });
    expect(await read("GET", clipUrl)).toEqual({
      ...savedClip,
      notes: "Edited in Library",
      tags: ["Library edit"],
      version: fromLibrary.version,
      updatedAt: expect.any(String),
    });
    const staleLegacy = await secondEditor.request("PATCH", clipUrl, {
      expectedVersion: fromLegacy.version,
      notes: "Stale from legacy",
      tags: ["Stale from legacy"],
    });
    expect(staleLegacy.statusCode).toBe(409);
    expect(staleLegacy.body).toContain("legacy-owner");
    // A non-editorial version change must not attribute the system change to the prior writer.
    await database.query(
      "UPDATE clip_candidates SET version=version+1 WHERE id=$1",
      [legacy.id],
    );
    const systemStale = await secondEditor.request("PATCH", clipUrl, {
      expectedVersion: fromLibrary.version,
      notes: "Stale after system update",
      tags: [],
    });
    expect(systemStale.statusCode).toBe(409);
    expect(systemStale.body).not.toContain("Changed by");
    expect(await read("GET", itemUrl)).toMatchObject({
      notes: "Edited in Library",
      topics: ["Library edit"],
    });
  });
});

describe("shared source Why API", () => {
  it("scopes video and page notes, enforces writer role and versions, preserves no-ops and clears", async () => {
    const { register, database } = await createMigratedFixture();
    const owner = await register("Why Owner");
    const editor = await register("Why Editor");
    const viewer = await register("Why Viewer");
    const outsider = await register("Why Outsider");
    const project = await owner.read("POST", "/api/projects", {
      name: "Why project",
    });
    const other = await owner.read("POST", "/api/projects", {
      name: "Other Why project",
    });
    const base = `/api/projects/${project.id}`;
    await inviteAndAcceptHttpFixtureMember(
      owner.request,
      editor.request,
      base,
      "editor",
    );
    await inviteAndAcceptHttpFixtureMember(
      owner.request,
      viewer.request,
      base,
      "viewer",
    );
    const page = await owner.read("POST", `${base}/sources`, {
      kind: "web_page",
      bibliography: {},
      details: {
        submittedUrl: "https://fixture.example/why",
        extraction: { status: "failed", reason: "blocked" },
      },
    });
    const video = await owner.read("POST", `${base}/sources`, {
      kind: "youtube",
      sourceIdentity,
    });
    const offline = await owner.read("POST", `${base}/sources`, {
      kind: "offline",
      details: { subtype: "book" },
    });
    for (const source of [page, video]) {
      const path = `${base}/sources/${source.id}/reason`;
      const empty = {
        projectId: project.id,
        sourceId: source.id,
        reasonVersion: 0,
        reason: null,
      };
      expect(await viewer.read("GET", path)).toEqual(empty);
      expect((await outsider.request("GET", path)).statusCode).toBe(403);
      expect(
        (
          await outsider.request("PATCH", path, {
            reason: "outsider",
            expectedReasonVersion: 0,
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await viewer.request("PATCH", path, {
            reason: "viewer",
            expectedReasonVersion: 0,
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (await owner.request("GET", path.replace(project.id, other.id)))
          .statusCode,
      ).toBe(404);
      expect(
        (
          await owner.request("PATCH", path.replace(project.id, other.id), {
            reason: "foreign",
            expectedReasonVersion: 0,
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (await owner.request("PATCH", path, { reason: "no token" })).statusCode,
      ).toBe(400);
      expect(
        (
          await owner.request("PATCH", path, {
            reason: "x".repeat(201),
            expectedReasonVersion: 0,
          })
        ).statusCode,
      ).toBe(400);
      expect(
        await owner.read("PATCH", path, {
          reason: " ",
          expectedReasonVersion: 0,
        }),
      ).toEqual(empty);
      const saved = await editor.read("PATCH", path, {
        reason: "  Useful evidence  ",
        expectedReasonVersion: 0,
      });
      expect(saved).toMatchObject({
        projectId: project.id,
        sourceId: source.id,
        reasonVersion: 1,
        reason: {
          text: "Useful evidence",
          updatedBy: editor.id,
          updatedByName: "Why Editor",
          updatedAt: expect.any(String),
        },
      });
      expect(await viewer.read("GET", path)).toEqual(saved);
      expect(
        (
          await owner.request("PATCH", path, {
            reason: "Useful evidence",
            expectedReasonVersion: 0,
          })
        ).statusCode,
      ).toBe(409);
      expect(
        await owner.read("PATCH", path, {
          reason: "Useful evidence",
          expectedReasonVersion: 1,
        }),
      ).toEqual(saved);
      expect(
        (await owner.read("GET", path.replace("/reason", ""))).version,
      ).toBe(source.version + 1);
      const clear = await owner.read("PATCH", path, {
        reason: "",
        expectedReasonVersion: 1,
      });
      expect(clear).toEqual({ ...empty, reasonVersion: 2 });
      expect(await viewer.read("GET", path)).toEqual(clear);
      expect(
        await editor.read("PATCH", path, {
          reason: "",
          expectedReasonVersion: 2,
        }),
      ).toEqual(clear);
      expect(
        (await owner.read("GET", path.replace("/reason", ""))).version,
      ).toBe(source.version + 2);
    }
    const unsupported = `${base}/sources/${offline.id}/reason`;
    expect((await owner.request("GET", unsupported)).statusCode).toBe(404);
    expect(
      (
        await owner.request("PATCH", unsupported, {
          reason: "unsupported",
          expectedReasonVersion: 0,
        })
      ).statusCode,
    ).toBe(404);
    await expect(
      database.query(
        "UPDATE library_sources SET youtube_reason='forbidden', youtube_reason_updated_by=$3, youtube_reason_updated_at=now() WHERE project_id=$1 AND id=$2",
        [project.id, offline.id, owner.id],
      ),
    ).rejects.toThrow();
  });
});

it("records Library visits privately and lets a viewer use New", async () => {
  const { register } = await createMigratedFixture();
  const owner = await register("seen-owner");
  const viewer = await register("seen-viewer");
  const outsider = await register("seen-outsider");
  const project = await owner.read("POST", "/api/projects", { name: "Seen" });
  const base = `/api/projects/${project.id}`;
  await inviteAndAcceptHttpFixtureMember(
    owner.request,
    viewer.request,
    base,
    "viewer",
  );
  const path = `${base}/library/seen`;
  const first = await owner.request("POST", path);
  expect(first.statusCode, first.body).toBe(200);
  expect(first.json()).toMatchObject({
    previousSeenAt: null,
    seenAt: expect.any(String),
  });
  const firstViewer = await viewer.request("POST", path);
  expect(firstViewer.statusCode).toBe(200);
  expect(firstViewer.json().previousSeenAt).toBeNull();
  const second = await owner.request("POST", path);
  expect(second.json().previousSeenAt).toBe(first.json().seenAt);
  expect((await outsider.request("POST", path)).statusCode).toBe(403);
  const query = `updatedSince=${encodeURIComponent(firstViewer.json().seenAt)}`;
  expect(await viewer.read("GET", `${base}/items?${query}`)).toEqual([]);
  expect(await viewer.read("GET", `${base}/items/snapshot?${query}`)).toEqual(
    [],
  );
});

it("#1046 authorizes and validates the keyword-hit read independently of legacy Sources", async () => {
  const fixture = await createMigratedFixture();
  const owner = await fixture.register("Keyword hits owner");
  const outsider = await fixture.register("Keyword hits outsider");
  const viewer = await fixture.register("Keyword hits viewer");
  const project = await owner.read("POST", "/api/projects", {
    name: "Keyword hits",
    kind: "shared",
  });
  const path = `/api/projects/${project.id}/sources/keyword-hits`;
  const result = await owner.request("POST", path, {});
  expect(result.statusCode, result.body).toBe(200);
  expect(result.headers["cache-control"]).toBe("private, no-store");
  expect(result.json()).toMatchObject({
    projectId: project.id,
    keywordSetVersion: 1,
    visibleSourceCount: 0,
    matchedSourceCount: 0,
    totals: [],
    rows: [],
  });
  const forbidden = await outsider.request("POST", path, {});
  expect(forbidden.statusCode).toBe(403);
  const base = `/api/projects/${project.id}`;
  await inviteAndAcceptHttpFixtureMember(
    owner.request,
    viewer.request,
    base,
    "viewer",
  );
  const source = await owner.read("POST", `${base}/sources`, {
    kind: "offline",
    bibliography: { title: confirmed("Keyword fixture") },
    details: { subtype: "book" },
  });
  await owner.read("POST", `${base}/items`, {
    kind: "quote",
    sourceId: source.id,
    content: { text: "Fixture quote" },
  });
  const visible = await viewer.request("POST", path, {
    kind: "offline",
    subtype: "book",
    q: "fixture",
  });
  expect(visible.statusCode, visible.body).toBe(200);
  expect(visible.json()).toMatchObject({
    matchedSourceCount: 1,
    visibleSourceCount: 1,
    rows: [
      {
        source: {
          id: source.id,
          projectId: project.id,
          loggedCounts: [{ kind: "quote", count: 1 }],
        },
        hits: { state: "no_text", total: null, counts: [], identity: null },
      },
    ],
  });
  const firstPage = await viewer.request("POST", path, { known: [] });
  expect(firstPage.statusCode, firstPage.body).toBe(200);
  const entry = firstPage.json().rows[0];
  expect(entry).toMatchObject({
    id: source.id,
    row: { source: { id: source.id } },
  });
  expect(entry.revision).toMatch(/^[a-f0-9]{64}$/);
  const idle = await viewer.request("POST", path, { known: [entry.revision] });
  expect(idle.statusCode, idle.body).toBe(200);
  expect(idle.json().rows).toEqual([
    { id: source.id, revision: entry.revision },
  ]);
  await owner.read("POST", `${base}/items`, {
    kind: "quote",
    sourceId: source.id,
    content: { text: "Another fixture quote" },
  });
  const changed = await viewer.request("POST", path, {
    known: [entry.revision],
  });
  expect(changed.statusCode, changed.body).toBe(200);
  expect(changed.json().rows[0]).toMatchObject({
    id: source.id,
    row: { source: { loggedCounts: [{ kind: "quote", count: 2 }] } },
  });
  expect(changed.json().rows[0].revision).not.toBe(entry.revision);
  expect(
    (await outsider.request("POST", path, { known: [entry.revision] }))
      .statusCode,
  ).toBe(403);
  expect(
    (await owner.request("POST", path, { known: ["bad"] })).statusCode,
  ).toBe(400);
  const resolver = base + "/sources/keyword-first-hit";
  const hitInput = {
    sourceId: source.id,
    keywordSetVersion: 1,
    query: {},
    identity: {
      kind: "web_page",
      contentKey: "a".repeat(64),
      matcherVersion: 1,
    },
  };
  expect((await outsider.request("POST", resolver, hitInput)).statusCode).toBe(
    403,
  );
  const missing = await viewer.request("POST", resolver, hitInput);
  expect(missing.statusCode, missing.body).toBe(200);
  expect(missing.json()).toEqual({ target: null });
  expect(
    (await owner.request("POST", resolver, { ...hitInput, seekMs: 0 }))
      .statusCode,
  ).toBe(400);
  const uppercase = await viewer.request(
    "POST",
    `/api/projects/${project.id.toUpperCase()}/sources/keyword-hits`,
    {},
  );
  expect(uppercase.statusCode, uppercase.body).toBe(200);
  expect(uppercase.json().projectId).toBe(project.id);
  const duplicate = randomUUID();
  expect(
    (
      await owner.request("POST", path, {
        selectedKeywordIds: [duplicate, duplicate],
      })
    ).statusCode,
  ).toBe(400);
  expect(
    (await owner.request("POST", path, { sort: "injected" })).statusCode,
  ).toBe(400);
  expect(
    await owner.read("GET", `/api/projects/${project.id}/sources`),
  ).toMatchObject([{ id: source.id }]);
});
