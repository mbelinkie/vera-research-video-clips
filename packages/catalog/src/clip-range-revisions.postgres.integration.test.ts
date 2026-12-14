import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import {
  asCloudDatabase,
  ConnectionAffineDatabase,
  runCloudMigrations,
  type CloudDatabase,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { SharedProjectCatalog } from "./index.ts";

const pgUrl = process.env.VERA49_TEST_PG_URL;
const enabled =
  Boolean(pgUrl) && process.env.VERA49_TEST_PG_ALLOW_SCHEMA_CREATE === "1";

describe.skipIf(!enabled)(
  "real PostgreSQL range revision serialization",
  () => {
    it("keeps a history read on one snapshot and holds membership authority through a save", async () => {
      const parsed = new URL(pgUrl!);
      if (
        !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
        !decodeURIComponent(parsed.pathname.slice(1)).startsWith("vera49_test_")
      ) {
        throw new Error("A disposable local vera49_test_ database is required");
      }
      const pools = [
        new Pool({ connectionString: pgUrl, max: 2 }),
        new Pool({ connectionString: pgUrl, max: 2 }),
      ];
      try {
        const first = new ConnectionAffineDatabase(pools[0]!);
        const second = new ConnectionAffineDatabase(pools[1]!);
        const existing = await first.query(
          "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
        );
        if (existing.rows.length)
          throw new Error("A brand-new empty test database is required");
        await runCloudMigrations(first);
        const store = new MemoryTranscriptObjectStore();
        const left = new SharedProjectCatalog(first, store);
        const right = new SharedProjectCatalog(second, store);
        const owner = {
          userId: randomUUID(),
          externalSubject: "fixture:" + randomUUID(),
        };
        await left.registerUser(owner, "Revision owner", "revision_owner");
        const project = await left.createProject(owner, {
          name: "Range serialization",
        });
        const range = (start: number) => ({
          selectionType: "player_time_range" as const,
          sourceStartMs: start,
          sourceEndMs: start + 1000,
          exportStartMs: start,
          exportEndMs: start + 1000,
          origin: "manual_player" as const,
          speechStatus: "transcript_unavailable" as const,
        });
        const clip = await left.createClipCandidate(owner, project.id, {
          idempotencyKey: "range-serialization",
          video: {
            youtubeVideoId: "M7lc1UVf-VE",
            canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
            title: "Fixture",
          },
          selection: range(1000),
          notes: "Synthetic clip",
          tags: [],
        });
        const cloud = asCloudDatabase(first);
        let mode: "read" | "write" = "read";
        let observedRead = false;
        let observedWrite = false;
        const observed: CloudDatabase = {
          ...cloud,
          query: async <Row extends Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) => {
            const result = await cloud.query<Row>(sql, params);
            if (
              mode === "read" &&
              !observedRead &&
              sql.includes("SELECT c.* FROM clip_candidates c")
            ) {
              observedRead = true;
              await right.reviseClipRange(owner, project.id, clip.id, {
                expectedVersion: clip.version,
                selection: range(3000),
              });
            }
            if (
              mode === "write" &&
              !observedWrite &&
              sql.includes("SELECT role FROM project_members") &&
              sql.includes("FOR SHARE")
            ) {
              observedWrite = true;
              await expect(
                second.query(
                  "SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2 FOR UPDATE NOWAIT",
                  [project.id, owner.userId],
                ),
              ).rejects.toMatchObject({ code: "55P03" });
            }
            return result;
          },
        };
        const racing = new SharedProjectCatalog(observed, store);
        const before = await racing.listClipRangeRevisions(
          owner,
          project.id,
          clip.id,
        );
        expect(observedRead).toBe(true);
        expect(before.currentClipVersion).toBe(clip.version);
        expect(before.revisions).toHaveLength(1);
        expect(before.revisions[0]?.selection).toEqual(clip.selection);
        mode = "write";
        await racing.reviseClipRange(owner, project.id, clip.id, {
          expectedVersion: clip.version + 1,
          selection: range(5000),
        });
        expect(observedWrite).toBe(true);
        const after = await right.listClipRangeRevisions(
          owner,
          project.id,
          clip.id,
        );
        expect(after.currentClipVersion).toBe(clip.version + 2);
        expect(after.revisions.map((r) => r.selection.exportStartMs)).toEqual([
          1000, 3000, 5000,
        ]);
        expect(after.revisions.map((r) => r.lastClipVersion)).toEqual([
          clip.version,
          clip.version + 1,
          undefined,
        ]);
      } finally {
        await Promise.all(pools.map((pool) => pool.end()));
      }
    }, 120_000);
  },
);
