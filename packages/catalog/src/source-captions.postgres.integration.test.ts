import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { randomUUID } from "node:crypto";

import { Pool } from "pg";
import { describe, expect, it } from "vitest";

import {
  ConnectionAffineDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";

import { SharedProjectCatalog } from "./index.ts";

// Run this file alone against a fresh disposable local DB, not the DB used
// by the db-cloud PostgreSQL integration suite or a retained pilot catalog.
const pgUrl = process.env.VERA50_TEST_PG_URL;
const permitted =
  pgUrl && process.env.VERA50_TEST_PG_ALLOW_SCHEMA_CREATE === "1";

describe.skipIf(!permitted)("real PostgreSQL source captions races", () => {
  it("serializes settings writes and automatic bucket allocation across independent pools", async () => {
    const parsed = new URL(pgUrl!);
    if (
      !["postgres:", "postgresql:"].includes(parsed.protocol) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
      !/^vera50_test_[a-zA-Z0-9_]+$/.test(
        decodeURIComponent(parsed.pathname.slice(1)),
      ) ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error("Test DB URL is not a safe disposable local target");
    }
    const pool = () =>
      new Pool({
        connectionString: pgUrl,
        max: 2,
        connectionTimeoutMillis: 3000,
        statement_timeout: 15000,
      });
    const leftPool = pool();
    const rightPool = pool();
    const leftDb = new ConnectionAffineDatabase(leftPool);
    const rightDb = new ConnectionAffineDatabase(rightPool);
    try {
      const before = await leftDb.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
      );
      if (before.rows.length !== 0) {
        throw new Error("A brand-new empty test database is required");
      }
      await runCloudMigrations(leftDb);
      const left = new SharedProjectCatalog(
        leftDb,
        new MemoryTranscriptObjectStore(),
      );
      const right = new SharedProjectCatalog(
        rightDb,
        new MemoryTranscriptObjectStore(),
      );
      const owner = {
        userId: randomUUID(),
        externalSubject: "fixture:pg-captions-owner",
      };
      const admin = {
        userId: randomUUID(),
        externalSubject: "fixture:pg-captions-admin",
      };
      await left.registerUser(owner, "PG captions owner");
      await right.registerUser(admin, "PG captions admin");
      const project = await left.createProject(owner, {
        name: "PG captions race",
      });
      await inviteAndAcceptFixtureMember(
        left,
        owner,
        project.id,
        admin.userId,
        "administrator",
      );
      const commands = [
        { preferred: false, expectedVersion: 1, idempotencyKey: "owner-v1" },
        { preferred: true, expectedVersion: 1, idempotencyKey: "admin-v1" },
      ] as const;
      const race = await Promise.allSettled([
        left.updateProjectSourceCaptions(owner, project.id, commands[0]),
        right.updateProjectSourceCaptions(admin, project.id, commands[1]),
      ]);
      const winner = race.find((result) => result.status === "fulfilled");
      const loser = race.find((result) => result.status === "rejected");
      expect(winner?.status).toBe("fulfilled");
      expect(loser?.status).toBe("rejected");
      if (winner?.status !== "fulfilled" || loser?.status !== "rejected") {
        throw new Error("Exactly one concurrent change must commit");
      }
      expect(winner.value).toMatchObject({ version: 2 });
      expect(loser.reason).toMatchObject({
        code: "stale_change",
        statusCode: 409,
        current: winner.value,
      });
      expect(await right.getProjectSourceCaptions(admin, project.id)).toEqual(
        winner.value,
      );
      const receipts = async () =>
        (
          await leftDb.query<{ count: string }>(
            "SELECT count(*)::text AS count FROM project_settings_commands WHERE project_id = $1",
            [project.id],
          )
        ).rows[0]!.count;
      expect(await receipts()).toBe("1");

      const on = {
        preferred: true,
        expectedVersion: 2,
        idempotencyKey: "same-key-v2",
      };
      const [sameLeft, sameRight] = await Promise.all([
        left.updateProjectSourceCaptions(owner, project.id, on),
        right.updateProjectSourceCaptions(owner, project.id, on),
      ]);
      expect(sameLeft).toEqual(sameRight);
      expect(sameLeft).toMatchObject({ preferred: true, version: 3 });
      expect(await receipts()).toBe("2");

      const add = (catalog: SharedProjectCatalog, id: string) =>
        catalog.addVideo(
          owner,
          project.id,
          {
            youtubeVideoId: id,
            canonicalUrl: `https://www.youtube.com/watch?v=${id}`,
            title: id,
            sourceLanguage: "en",
          },
          { automaticLocalProcessing: true },
        );
      // Distinct concurrent ingests exercise project-lock ordering, and
      // repeating the same video exercises all-bucket candidate exclusion.
      const [first, second, duplicate] = await Promise.all([
        add(left, "PgCaps00001"),
        add(right, "PgCaps00002"),
        add(right, "PgCaps00001"),
      ]);
      expect(duplicate.id).toBe(first.id);
      expect(second.id).not.toBe(first.id);
      const off = {
        preferred: false,
        expectedVersion: 3,
        idempotencyKey: "off-v3",
      };
      const [changed, racingVideo] = await Promise.all([
        left.updateProjectSourceCaptions(owner, project.id, off),
        add(right, "PgCaps00003"),
      ]);
      expect(changed).toMatchObject({ preferred: false, version: 4 });
      const [fourth, fifth, oldDuplicate] = await Promise.all([
        add(left, "PgCaps00004"),
        add(right, "PgCaps00005"),
        add(right, "PgCaps00002"),
      ]);
      expect(oldDuplicate.id).toBe(second.id);
      expect(
        await left.updateProjectSourceCaptions(owner, project.id, on),
      ).toEqual(sameLeft);
      await expect(
        right.updateProjectSourceCaptions(owner, project.id, {
          ...on,
          preferred: false,
        }),
      ).rejects.toMatchObject({ code: "idempotency_conflict" });
      expect(await receipts()).toBe("3");
      const rows = (
        await rightDb.query<{
          batch_id: string;
          source_policy: string;
          catalog_video_id: string;
          job_id: string;
          job_policy: string;
          input_index: number;
        }>(
          `SELECT b.id AS batch_id, b.source_policy, bi.catalog_video_id,
                bi.job_id, j.payload->>'sourcePolicy' AS job_policy, bi.input_index
         FROM transcription_batches b
         JOIN transcription_batch_items bi ON bi.batch_id = b.id
         JOIN jobs j ON j.id = bi.job_id
         WHERE b.project_id = $1 AND b.processing_origin = 'project_local'`,
          [project.id],
        )
      ).rows;
      expect(rows).toHaveLength(5);
      expect(new Set(rows.map((row) => row.catalog_video_id)).size).toBe(5);
      expect(new Set(rows.map((row) => row.job_id)).size).toBe(5);
      expect(new Set(rows.map((row) => row.batch_id)).size).toBe(2);
      expect(
        new Set(rows.map((row) => `${row.batch_id}:${row.input_index}`)).size,
      ).toBe(5);
      for (const row of rows) {
        expect(row.job_policy).toBe(row.source_policy);
        if ([first.id, second.id].includes(row.catalog_video_id)) {
          expect(row.source_policy).toBe("captions-then-generate");
        } else if ([fourth.id, fifth.id].includes(row.catalog_video_id)) {
          expect(row.source_policy).toBe("force-generate");
        } else {
          // The racing ingest may linearize either side of the toggle.
          expect(row.catalog_video_id).toBe(racingVideo.id);
          expect(["captions-then-generate", "force-generate"]).toContain(
            row.source_policy,
          );
        }
      }
      for (const policy of ["captions-then-generate", "force-generate"]) {
        expect(
          new Set(
            rows
              .filter((row) => row.source_policy === policy)
              .map((row) => row.batch_id),
          ).size,
        ).toBe(1);
      }
      expect(await right.listTranscriptionBatches(admin, project.id)).toEqual({
        batches: [],
      });
      expect(
        await right.getProjectLocalProcessingStatus(admin, project.id),
      ).toMatchObject({
        workload: { queuedJobs: 5, unprocessedActiveVideoCount: 0 },
      });
    } finally {
      await Promise.all([leftPool.end(), rightPool.end()]);
    }
  }, 90_000);
});
