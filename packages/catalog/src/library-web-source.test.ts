import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { CreateSourceRequestSchema } from "@research-video/contracts";
import { asCloudDatabase } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { SharedProjectCatalog } from "./index.ts";
import {
  articleIdentity,
  lockSourceIdentity,
  findArticle,
} from "./library-web-source.ts";

it("normalizes a single trailing slash, host case and tracking keys without changing meaningful URL parts", () => {
  const canonical = "https://example.org/story?edition=2&part=a&part=b#intro";
  expect(
    articleIdentity(
      "https://EXAMPLE.org/story/?edition=2&part=a&part=b&UTM_source=x&%66bclid=1#intro",
    ),
  ).toBe(canonical);
  expect(articleIdentity(canonical)).toBe(canonical);
  for (const other of [
    canonical.replace("story", "other"),
    canonical.replace("edition=2", "edition=3"),
    canonical.replace("part=a&part=b", "part=b&part=a"),
    canonical.replace("#intro", "#end"),
    canonical.replace("story", "story%2F"),
    canonical.replace("story", "story//"),
    canonical.replace("https:", "http:"),
  ])
    expect(articleIdentity(other)).not.toBe(canonical);
  expect(articleIdentity("https://EXAMPLE.org/")).toBe("https://example.org/");
  expect(articleIdentity("https://example.org/story//")).toBe(
    "https://example.org/story//",
  );
  expect(articleIdentity("https://example.org/story?x=%20&gclid=x&x=+")).toBe(
    "https://example.org/story?x=%20&x=+",
  );
});

it("requests the project-scoped transaction advisory lock with seed 77", async () => {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const project = "00000000-0000-4000-8000-000000000001";
  await lockSourceIdentity({ query }, project);
  expect(query).toHaveBeenCalledExactlyOnceWith(
    "SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 77))",
    [project],
  );
});

let database: PGlite | undefined;
afterAll(async () => {
  await database?.close();
});

it("finds legacy duplicates deterministically and serializes concurrent article creation in the migrated database", async () => {
  const db = (database = await createMigratedCloudTestDatabase());
  const adapter = asCloudDatabase(db);
  const catalog = new SharedProjectCatalog(
    adapter,
    new MemoryTranscriptObjectStore(),
  );
  const owner = {
    userId: randomUUID(),
    externalSubject: "fixture:article-owner",
  };
  const colleague = {
    userId: randomUUID(),
    externalSubject: "fixture:article-colleague",
  };
  await catalog.registerUser(owner, "Article Owner");
  await catalog.registerUser(colleague, "Article Colleague");
  const a = await catalog.createProject(owner, {
    name: "Article A",
    kind: "shared",
  });
  const b = await catalog.createProject(owner, {
    name: "Article B",
    kind: "shared",
  });
  await catalog.addMember(owner, a.id, colleague.userId, "researcher");
  const confirmed = (value: string) => ({ value, state: "confirmed" as const });
  const url = "https://example.org/legacy?edition=2";
  const low = "00000000-0000-4000-8000-000000000011";
  const high = "00000000-0000-4000-8000-000000000022";
  const foreign = "00000000-0000-4000-8000-000000000001";
  const insert = (project: string, id: string, kind: string, raw?: string) =>
    db.query(
      "INSERT INTO library_sources(project_id,id,kind,bibliography) VALUES($1,$2,$3,$4)",
      [project, id, kind, JSON.stringify(raw ? { url: confirmed(raw) } : {})],
    );
  await insert(a.id, high, "web_page", url + "&utm_source=old");
  await insert(a.id, low, "web_page", url.replace("legacy?", "legacy/?"));
  await insert(b.id, foreign, "web_page", url);
  await insert(a.id, foreign, "offline", url);
  await insert(a.id, randomUUID(), "web_page");
  await db.transaction(async (tx) => {
    await lockSourceIdentity(tx, a.id);
    expect(await findArticle(tx, a.id, url)).toBe(low);
    expect(await findArticle(tx, a.id, url, low)).toBe(high);
    expect(await findArticle(tx, a.id, url, high)).toBe(low);
    expect(await findArticle(tx, b.id, url)).toBe(foreign);
    expect(await findArticle(tx, b.id, url, foreign)).toBeUndefined();
    expect(await findArticle(tx, a.id, url + "&x=1")).toBeUndefined();
  });

  const rawA = "https://EXAMPLE.org/new-story/?utm_medium=one&edition=3";
  const rawB = "https://example.org/new-story?edition=3&fbclid=two";
  const request = (raw: string, key: string, title: string) =>
    CreateSourceRequestSchema.parse({
      kind: "web_page",
      idempotencyKey: key,
      bibliography: { url: confirmed(raw), title: confirmed(title) },
    });
  const inputs = [
    request(rawA, "article-a", "First title"),
    request(rawB, "article-b", "Second title"),
  ];
  const actors = [owner, colleague];
  // Spy on the actual adapter, forwarding every query. PGlite serializes
  // transactions; checking lock/replay/lookup order is independent of that.
  const query = vi.spyOn(adapter, "query");
  const results = await Promise.all(
    actors.map((actor, i) =>
      catalog.library.createSourceWithDisposition(actor, a.id, inputs[i]!),
    ),
  );
  const calls = query.mock.calls;
  query.mockRestore();
  const locks = calls.flatMap(([sql, args], i) =>
    sql.includes(
      "pg_advisory_xact_lock(hashtextextended($1::uuid::text, 77))",
    ) && args?.[0] === a.id
      ? [i]
      : [],
  );
  const replays = calls.flatMap(([sql], i) =>
    sql.includes("library_source_reuse_receipts") && sql.includes("UNION ALL")
      ? [i]
      : [],
  );
  const lookups = calls.flatMap(([sql], i) =>
    sql.includes("SELECT id, bibliography #>>") ? [i] : [],
  );
  expect(locks).toHaveLength(2);
  expect(replays).toHaveLength(2);
  expect(lookups).toHaveLength(2);
  for (let i = 0; i < 2; i++) {
    expect(locks[i]!).toBeLessThan(replays[i]!);
    expect(replays[i]!).toBeLessThan(lookups[i]!);
    if (i === 0) expect(lookups[i]!).toBeLessThan(locks[1]!);
  }
  expect(results.map((r) => r.disposition).sort()).toEqual([
    "created",
    "reused",
  ]);
  const winnerIndex = results.findIndex((r) => r.disposition === "created");
  const winner = results[winnerIndex]!.source;
  expect(results.map((r) => r.source.id)).toEqual([winner.id, winner.id]);
  expect(winner.bibliography).toMatchObject(inputs[winnerIndex]!.bibliography);
  const rows = await db.query<{ id: string; url: string }>(
    "SELECT id, bibliography #>> '{url,value}' AS url FROM library_sources WHERE project_id=$1 AND kind='web_page' AND bibliography #>> '{url,value}' LIKE '%new-story%'",
    [a.id],
  );
  expect(rows.rows).toEqual([
    { id: winner.id, url: inputs[winnerIndex]!.bibliography.url!.value },
  ]);
  await catalog.library.updateSource(owner, a.id, winner.id, {
    expectedVersion: winner.version,
    bibliography: { title: confirmed("Edited title") },
  });
  for (let i = 0; i < 2; i++) {
    const replay = await catalog.library.createSourceWithDisposition(
      actors[i]!,
      a.id,
      inputs[i]!,
    );
    expect(replay.disposition).toBe(results[i]!.disposition);
    expect(replay.source.id).toBe(winner.id);
    expect(replay.source.bibliography.title).toMatchObject(
      confirmed("Edited title"),
    );
    expect(replay.source.bibliography.url).toEqual(winner.bibliography.url);
  }
  const other = await catalog.library.createSourceWithDisposition(
    owner,
    b.id,
    inputs[0]!,
  );
  expect(other.disposition).toBe("created");
  expect(other.source.id).not.toBe(winner.id);
  console.info(
    "Article concurrency: two requests, one created, one reused, one persisted row; both receipts replayed; lock precedes replay and lookup in both transactions.",
  );
}, 120_000);
