// Opt-in: node --import tsx scripts/catalog-db-benchmark.mjs
// Use a new vera-pg database; never a configured pilot or production database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { cpus, platform, release, arch } from "node:os";
import { performance } from "node:perf_hooks";
import { Pool } from "pg";
import { AuthorizationError } from "@research-video/auth";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  ItemListQuerySchema,
  ItemSnapshotQuerySchema,
  SourceListQuerySchema,
} from "@research-video/contracts";
import {
  ConnectionAffineDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  assertBoundedPageProjection,
  benchmarkUrl,
  sampleResult,
  summarize,
} from "./catalog-db-benchmark-metrics.mjs";

const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const actor = (n) => ({ userId: id(n), externalSubject: "fixture:697:" + n });
const project = id(10);
const foreign = id(11);
const fixture = readFileSync(
  new URL("./fixtures/catalog-db-benchmark.sql", import.meta.url),
  "utf8",
);
const connectionString = benchmarkUrl(
  process.argv.slice(2),
  process.env.VERA697_TEST_PG_URL,
);
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const sha = git("rev-parse", "HEAD");
assert.equal(
  git("status", "--porcelain", "--untracked-files=normal"),
  "",
  "Benchmark requires a clean pinned checkout",
);
const iterations = Number(process.env.VERA697_SAMPLES ?? 20);
assert(
  Number.isInteger(iterations) && iterations >= 20 && iterations <= 100,
  "Use 20–100 samples per reader",
);
const readers = [];
const fixedNow = () => new Date("2026-03-01T00:00:00Z");

// Capture the actual statements issued by the authorized catalog, including
// membership queries. Each reader has an independent connection and counter.
class ObservedDatabase extends ConnectionAffineDatabase {
  statements = [];
  async query(sql, params = []) {
    this.statements.push({ sql, params });
    return super.query(sql, params);
  }
}
function connect(n) {
  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5000,
    statement_timeout: 30000,
    application_name: "vera697-benchmark",
  });
  const db = new ObservedDatabase(pool);
  const lib = new SharedProjectCatalog(
    db,
    new MemoryTranscriptObjectStore(),
    fixedNow,
  ).library;
  const reader = { db, lib, actor: actor(n) };
  readers.push(reader);
  return reader;
}
const ids = (rows) => rows.map((row) => row.id);
const sourceQuery = (q = {}) => SourceListQuerySchema.parse(q);
const itemQuery = (q = {}) => ItemListQuerySchema.parse(q);
const snapshotQuery = (q = {}) => ItemSnapshotQuerySchema.parse(q);

function workload(name, fn, expectedQueries = 3) {
  return { name, fn, expectedQueries };
}
async function read(reader, operation) {
  reader.db.statements = [];
  const start = performance.now();
  const value = await operation.fn(reader.lib, reader.actor);
  const elapsed = performance.now() - start;
  const statements = reader.db.statements.slice();
  // Fixed query count (identity, project membership, one bounded SQL request).
  // No timing threshold; a per-row/N+1 read is a deterministic regression.
  assert.equal(
    statements.length,
    operation.expectedQueries,
    operation.name + ": query count",
  );
  return {
    value,
    statements,
    metric: sampleResult(value, elapsed, statements.length),
  };
}

async function measure(operation, activeReaders) {
  // Warm all sessions once; don't include the warmup or EXPLAIN in samples.
  await Promise.all(activeReaders.map((r) => read(r, operation)));
  const samples = await Promise.all(
    activeReaders.map(async (r) => {
      const results = [];
      for (let i = 0; i < iterations; i++)
        results.push((await read(r, operation)).metric);
      return results;
    }),
  );
  return summarize(samples.flat());
}

async function explain(reader, operation) {
  const { statements } = await read(reader, operation);
  const plans = [];
  for (const { sql, params } of statements) {
    assert.match(
      sql.trim(),
      /^(SELECT|WITH)\b/i,
      "Only read statements can be explained",
    );
    const { rows } = await reader.db.query(
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql,
      params,
    );
    plans.push({ sql, params, plan: rows[0]["QUERY PLAN"] });
  }
  return plans;
}

try {
  const owner = connect(1);
  const collaborators = [connect(2), connect(3)];
  const writer = connect(4);
  const outsider = connect(5);
  const db = owner.db;
  const { rows: existing } = await db.query(
    "SELECT tablename FROM pg_tables WHERE schemaname='public'",
  );
  assert.equal(existing.length, 0, "Database must be new and empty");
  const { rows: environment } = await db.query(
    "SELECT version() AS postgres, current_setting('shared_buffers') AS shared_buffers, current_setting('work_mem') AS work_mem, current_setting('jit') AS jit",
  );
  const migrations = await runCloudMigrations(db);
  await db.exec(fixture);
  const lib = owner.lib;
  const user = owner.actor;

  // Independent known fixture totals and project/identity boundaries.
  assert.deepEqual(await lib.sourceCounts(user, project), {
    visible: 1900,
    hidden: 100,
  });
  assert.deepEqual(await lib.itemCount(user, project), { total: 10000 });
  assert.equal((await lib.sourceSnapshot(user, project)).length, 2000);
  const snapshot = await lib.itemSnapshot(user, project, snapshotQuery());
  assert.equal(snapshot.length, 10000);
  assert.equal(snapshot.filter((row) => row.hidden).length, 400);
  assert(snapshot.every((row) => row.projectId === project));
  assert.deepEqual(await outsider.lib.sourceCounts(outsider.actor, foreign), {
    visible: 1,
    hidden: 0,
  });
  assert.deepEqual(await outsider.lib.itemCount(outsider.actor, foreign), {
    total: 1,
  });
  assert.equal(
    (await outsider.lib.listSources(outsider.actor, foreign, sourceQuery()))[0]
      .bibliography.title.value,
    "Foreign-only title",
  );
  assert.deepEqual(
    await lib.listItems(user, project, itemQuery({ q: "Foreign-only" })),
    [],
  );
  assert.deepEqual(
    await lib.listSources(user, project, sourceQuery({ q: "Foreign-only" })),
    [],
  );
  const foreignSource = await lib.getSource(user, project, id(100101));
  assert.equal(foreignSource.bibliography.title.value, "Archive 101");

  const large = await lib.itemSnapshot(
    user,
    project,
    snapshotQuery({ sourceId: id(100001) }),
  );
  assert.equal(large.length, 2005);
  const keyword = await lib.listSources(
    user,
    project,
    sourceQuery({ keywordId: id(30), limit: 100 }),
  );
  assert.deepEqual(
    ids(keyword),
    Array.from({ length: 50 }, (_, i) => id(100001 + 2 * i)),
  );
  const hidden = await lib.itemSnapshot(
    user,
    project,
    snapshotQuery({ hidden: "only" }),
  );
  assert.equal(hidden.length, 400);
  assert(hidden.every((row) => row.hidden));

  for (const sort of ["new", "old", "src"]) {
    const q = { sort, hidden: "exclude", topic: "Archive" };
    const result = await lib.itemSnapshot(user, project, snapshotQuery(q));
    assert(result.length > 100);
    for (const offset of [0, 50, 1000]) {
      const page = await lib.listItems(
        user,
        project,
        itemQuery({ ...q, limit: 50, offset }),
      );
      assert.deepEqual(
        ids(page),
        ids(result.slice(offset, offset + 50)),
        sort + ": page/snapshot parity",
      );
      assert(
        page.every(
          (row) =>
            row.topics.includes("Archive") &&
            !row.hidden &&
            row.projectId === project,
        ),
      );
    }
  }
  const newQuery = snapshotQuery({ updatedSince: "2026-01-01T00:00:00Z" });
  assert.equal((await lib.itemSnapshot(user, project, newQuery)).length, 5000);
  assert.equal(
    (
      await collaborators[0].lib.itemSnapshot(
        collaborators[0].actor,
        project,
        newQuery,
      )
    ).length,
    5000,
  );
  assert.equal(
    (
      await collaborators[1].lib.itemSnapshot(
        collaborators[1].actor,
        project,
        newQuery,
      )
    ).length,
    10000,
  );

  const sourcePage = sourceQuery({
    sort: "recent",
    includeLoggedCounts: "true",
    hidden: "exclude",
  });
  const itemPage = itemQuery({ sort: "new", hidden: "exclude" });
  const initialSources = await lib.sourceChanges(user, project, sourcePage, []);
  const initialItems = await lib.itemChanges(user, project, itemPage, []);
  assert.deepEqual(
    ids(initialSources),
    ids(await lib.listSources(user, project, sourcePage)),
  );
  assert.deepEqual(
    ids(initialItems),
    ids(await lib.listItems(user, project, itemPage)),
  );
  const knownSources = initialSources.map((row) => row.revision);
  const knownItems = initialItems.map((row) => row.revision);
  assert(
    (await lib.sourceChanges(user, project, sourcePage, knownSources)).every(
      (row) => !row.row,
    ),
  );
  assert(
    (await lib.itemChanges(user, project, itemPage, knownItems)).every(
      (row) => !row.row,
    ),
  );

  const cases = [
    workload("source-count", (l, a) => l.sourceCounts(a, project)),
    workload("source-recent-page", (l, a) =>
      l.listSources(a, project, sourcePage),
    ),
    workload("source-deep-page", (l, a) =>
      l.listSources(a, project, sourceQuery({ ...sourcePage, offset: 1500 })),
    ),
    workload("source-topic-text-filter", (l, a) =>
      l.listSources(
        a,
        project,
        sourceQuery({ ...sourcePage, topic: "Archive", q: "Fixture author" }),
      ),
    ),
    workload("source-keyword-filter", (l, a) =>
      l.listSources(
        a,
        project,
        sourceQuery({ ...sourcePage, keywordId: id(30) }),
      ),
    ),
    workload("source-large-logged-count", (l, a) =>
      l.listSources(
        a,
        project,
        sourceQuery({ q: "Video 1", includeLoggedCounts: "true" }),
      ),
    ),
    workload("source-snapshot", (l, a) => l.sourceSnapshot(a, project)),
    workload("source-unchanged-refresh", (l, a) =>
      l.sourceChanges(a, project, sourcePage, knownSources),
    ),
    workload("item-count", (l, a) => l.itemCount(a, project)),
    workload("item-recent-page", (l, a) => l.listItems(a, project, itemPage)),
    workload("item-deep-page", (l, a) =>
      l.listItems(a, project, itemQuery({ ...itemPage, offset: 8000 })),
    ),
    workload("item-topic-text-filter", (l, a) =>
      l.listItems(
        a,
        project,
        itemQuery({
          ...itemPage,
          topic: "Archive",
          q: "100%_literal",
          kind: "quote",
        }),
      ),
    ),
    workload("item-source-sort", (l, a) =>
      l.listItems(a, project, itemQuery({ sort: "src", hidden: "exclude" })),
    ),
    workload("item-large-source-page", (l, a) =>
      l.listItems(
        a,
        project,
        itemQuery({ ...itemPage, sourceId: id(100001), offset: 1000 }),
      ),
    ),
    workload("item-legacy-export-filter", (l, a) =>
      l.listItems(
        a,
        project,
        itemQuery({ ...itemPage, kind: "clip", exportStatus: "not_requested" }),
      ),
    ),
    workload("item-hidden-filter", (l, a) =>
      l.listItems(a, project, itemQuery({ hidden: "only", sort: "old" })),
    ),
    workload("item-snapshot", (l, a) =>
      l.itemSnapshot(a, project, snapshotQuery()),
    ),
    workload("item-filtered-snapshot", (l, a) =>
      l.itemSnapshot(
        a,
        project,
        snapshotQuery({ topic: "Archive", hidden: "exclude", sort: "src" }),
      ),
    ),
    workload("item-unchanged-refresh", (l, a) =>
      l.itemChanges(a, project, itemPage, knownItems),
    ),
  ];
  // Verify authorization for each measured path, not just one representative API.
  for (const op of cases) {
    await assert.rejects(
      op.fn(outsider.lib, outsider.actor),
      AuthorizationError,
    );
    await assert.rejects(
      op.fn(lib, { ...user, externalSubject: "fixture:wrong" }),
      /not registered/,
    );
  }

  const measurements = [];
  for (const operation of cases) {
    const single = await measure(operation, [owner]);
    const concurrent = await measure(operation, [owner, ...collaborators]);
    assert.equal(
      single.sha256,
      concurrent.sha256,
      operation.name + ": collaborator parity",
    );
    const plans = await explain(owner, operation);
    if (operation.name === "item-deep-page")
      assert.equal(single.rows, 50, "Deep-page fixture must return 50 rows");
    const projection =
      operation.name === "item-deep-page"
        ? assertBoundedPageProjection(plans.at(-1).plan[0].Plan, single.rows)
        : undefined;
    measurements.push({
      name: operation.name,
      single,
      concurrent,
      plans,
      projection,
    });
    console.error(operation.name, JSON.stringify({ single, concurrent }));
  }

  // Actual authorized write on an independent collaborator connection while
  // three readers request the full compact item snapshot. Every statement
  // must observe either the entire pre-write or entire post-write version.
  const operation = cases.find((op) => op.name === "item-snapshot");
  const before = await read(owner, operation);
  const target = id(200001);
  const [observations, write] = await Promise.all([
    Promise.all([owner, ...collaborators].map((r) => read(r, operation))),
    (async () => {
      const start = performance.now();
      const row = await writer.lib.updateItem(writer.actor, project, target, {
        expectedVersion: 1,
        notes: "Collaborator edit",
      });
      return { version: row.version, elapsedMs: performance.now() - start };
    })(),
  ]);
  assert.equal(write.version, 2);
  const after = await read(owner, operation);
  assert.notEqual(before.metric.sha256, after.metric.sha256);
  assert.deepEqual(
    after.value,
    before.value.map((row) =>
      row.id === target ? { ...row, version: 2 } : row,
    ),
  );
  for (const observation of observations)
    assert(
      [before.metric.sha256, after.metric.sha256].includes(
        observation.metric.sha256,
      ),
    );
  assert.equal((await lib.itemSnapshot(user, project, newQuery)).length, 5000);
  assert.equal(
    (
      await collaborators[0].lib.itemSnapshot(
        collaborators[0].actor,
        project,
        newQuery,
      )
    ).length,
    5001,
  );

  console.log(
    JSON.stringify(
      {
        schemaVersion: 1,
        sha,
        node: process.version,
        platform: platform(),
        arch: arch(),
        kernel: release(),
        cpuCount: cpus().length,
        postgres: environment[0],
        migrations,
        fixture: {
          sources: 2000,
          items: 10000,
          legacyClips: 500,
          pageRowsExcluded: 1,
          largeSourceItems: 2005,
          foreignSources: 1,
          foreignItems: 1,
        },
        samplesPerReader: iterations,
        scope:
          "Local PostgreSQL and authorized catalog mapping; JSON payload bytes, not HTTP transfer or hosting latency",
        measurements,
        concurrentWrite: {
          before: before.metric,
          after: after.metric,
          observations: observations.map((r) => r.metric),
          write,
        },
      },
      null,
      2,
    ),
  );
} finally {
  await Promise.all(readers.map((r) => r.db.close()));
}
