import { readdir } from "node:fs/promises";
import type { PostgresCloudDatabase } from "@research-video/db-cloud";
import { expect, it } from "vitest";
import {
  sharedResearchPool,
  verifySharedResearchStartup,
} from "./shared-research-database.ts";

const identity = {
  databaseName: "synthetic",
  databaseOid: "17890",
  systemIdentifier: "12345",
};
const correct = {
  db: identity.databaseName,
  oid: identity.databaseOid,
  systemIdentifier: identity.systemIdentifier,
  login: "vera_catalog_runtime",
  role: "vera_catalog_runtime",
  safe: true,
};

function fixture(overrides: Record<string, unknown> = {}) {
  const statements: string[] = [];
  const releases: (boolean | undefined)[] = [];
  const row = { ...correct, ...overrides };
  const pool = {
    connect: () =>
      Promise.resolve({
        query: <Row extends Record<string, unknown>>(sql: string) => {
          statements.push(sql);
          if (sql.startsWith("SELECT d.datname"))
            return Promise.resolve({ rows: [row as unknown as Row] });
          if (sql === "SELECT broken")
            return Promise.reject(new Error("unknown outcome"));
          return Promise.resolve({ rows: [] as Row[] });
        },
        release: (destroy?: boolean) => {
          releases.push(destroy);
        },
      }),
    end: () => Promise.resolve(),
  };
  return { db: sharedResearchPool(pool, identity), statements, releases };
}

it("attests each physical checkout before allowing any query and discards uncertain clients", async () => {
  const { db, statements, releases } = fixture();
  await db.query("SELECT ordinary");
  const lease = await db.connect();
  await expect(lease.query("SELECT broken")).rejects.toThrow("unknown outcome");
  lease.release();
  expect(
    statements.filter((s) => s.startsWith("SELECT d.datname")),
  ).toHaveLength(2);
  expect(statements[0]).toBe("SET search_path TO pg_catalog, public, pg_temp");
  expect(releases).toEqual([false, true]);
});

it.each([
  { oid: "17891" },
  { systemIdentifier: "12346" },
  { db: "other" },
  { role: "vera_authority_state_owner" },
  { login: "postgres" },
  { safe: false },
])(
  "rejects wrong target/role/ACL %j without allowing application SQL",
  async (override) => {
    const { db, statements, releases } = fixture(override);
    await expect(db.query("SELECT ordinary")).rejects.toThrow();
    expect(statements).not.toContain("SELECT ordinary");
    expect(releases).toEqual([true]);
  },
);

it("refuses to start on a database that is missing any of this release's migrations", async () => {
  const files = await readdir(
    new URL("../../packages/db-cloud/migrations/", import.meta.url),
  );
  const versions = files
    .filter((name) => name.endsWith(".sql"))
    .map((name) => name.slice(0, -4))
    .sort();
  const start = (applied: string[]) =>
    verifySharedResearchStartup({
      query: async (sql: string) => ({
        rows: sql.includes("schema_migrations")
          ? applied.map((version) => ({ version }))
          : [{ safe: true }],
      }),
    } as unknown as PostgresCloudDatabase);
  await expect(start(versions)).resolves.toBeUndefined();
  for (const missing of ["0074_clip_range_revisions", versions.at(-1)!]) {
    expect(versions).toContain(missing);
    await expect(
      start(versions.filter((version) => version !== missing)),
    ).rejects.toThrow();
  }
});
