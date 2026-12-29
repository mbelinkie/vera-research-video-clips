import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  asCloudDatabase,
  ConnectionAffineDatabase,
  runCloudMigrations,
  type CloudDatabase,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { SharedProjectCatalog } from "./index.ts";

import {
  hasPostgres,
  startDisposablePostgres,
  type DisposablePostgres,
} from "../../../scripts/pilot-host/disposable-postgres.ts";

const pgUrl = process.env.VERA1214_TEST_PG_URL;

describe.skipIf(!hasPostgres && !pgUrl)(
  "catalog lock order on PostgreSQL",
  () => {
    let server: DisposablePostgres;
    let left: CloudDatabase, right: CloudDatabase;
    let catalog: SharedProjectCatalog, other: SharedProjectCatalog;
    const store = new MemoryTranscriptObjectStore();
    const connect = () =>
      asCloudDatabase(
        new ConnectionAffineDatabase(
          new Pool({
            connectionString: pgUrl ?? server.url("operator", "postgres"),
            max: 1,
            connectionTimeoutMillis: 5000,
            statement_timeout: 15000,
            lock_timeout: 10000,
          }),
        ),
      );
    const owner = {
      userId: randomUUID(),
      externalSubject: "fixture:lock-owner",
    };
    const video = {
      youtubeVideoId: "M7lc1UVf-VE",
      canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
      title: "Fixture video",
      sourceLanguage: "en",
    };

    beforeAll(async () => {
      if (pgUrl) {
        const url = new URL(pgUrl);
        if (
          !["postgres:", "postgresql:"].includes(url.protocol) ||
          url.hostname !== "127.0.0.1" ||
          !/^\/vera1214_test_\w+$/.test(url.pathname) ||
          url.search ||
          url.hash
        )
          throw new Error(
            "A disposable loopback vera1214_test_ database is required",
          );
      } else server = await startDisposablePostgres();
      left = connect();
      right = connect();
      catalog = new SharedProjectCatalog(left, store);
      other = new SharedProjectCatalog(right, store);
      const tables = await left.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
      );
      if (tables.rows.length)
        throw new Error("A new empty test database is required");
      await runCloudMigrations(left);
      await catalog.registerUser(owner, "Fixture owner");
    }, 30000);
    afterAll(async () => {
      try {
        await Promise.all([left?.close(), right?.close()]);
      } finally {
        server?.stop();
      }
    });

    // Pause the first operation with a real row lock held. Resume only once
    // PostgreSQL confirms the other connection is waiting on this transaction.
    async function race<A, B>(
      afterLock: RegExp,
      first: (db: SharedProjectCatalog) => Promise<A>,
      second: () => Promise<B>,
    ) {
      const pid = (await right.query("SELECT pg_backend_pid() AS pid")).rows[0]!
        .pid;
      let pending: Promise<B> | undefined;
      const observed: CloudDatabase = {
        ...left,
        query: async <Row extends Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ) => {
          const result = await left.query<Row>(sql, params);
          if (!pending && afterLock.test(sql)) {
            pending = second();
            // Either side can be the deadlock victim. Await both before returning.
            void pending.catch(() => {});
            await expect
              .poll(
                async () =>
                  (
                    await left.query(
                      "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
                      [pid],
                    )
                  ).rows[0]!.blocked,
                { timeout: 5000, interval: 10 },
              )
              .toBe(true);
          }
          return result;
        },
      };
      const result = await first(
        new SharedProjectCatalog(observed, store),
      ).finally(async () => {
        await pending;
      });
      if (!pending) throw new Error("Did not observe the expected lock");
      return [result, await pending] as const;
    }

    async function claimedBatch() {
      const project = await catalog.createProject(owner, {
        name: randomUUID(),
      });
      const { batch } = await catalog.createTranscriptionBatch(owner, {
        projectId: project.id,
        name: "Fixture batch",
        options: {
          targetLanguage: "en",
          transcriptionProfile: "default",
          sourcePolicy: "prefer-existing",
          executionLocation: "local",
          priority: "normal",
        },
        items: [
          {
            ...video,
            inputIndex: 0,
            input: video.canonicalUrl,
            status: "ready",
            processingNeed: "transcription",
          },
        ],
      });
      const claim = await catalog.claimTranscriptionJob(owner, "local", 120);
      const { items } = await catalog.getTranscriptionBatch(
        owner,
        project.id,
        batch.id,
      );
      const item = items[0]!;
      expect(claim!.job.id).toBe(item.jobId);
      return {
        projectId: project.id,
        batch,
        item,
        jobId: claim!.job.id,
        attempt: claim!.lease.attempt,
      };
    }

    it("cancels a running item while its worker heartbeats", async () => {
      const { projectId, batch, item, jobId, attempt } = await claimedBatch();
      const [cancel, heartbeat] = await race(
        /FOR UPDATE OF bi\b/,
        (db) =>
          db.cancelTranscriptionBatchItem(owner, projectId, batch.id, item.id, {
            expectedVersion: item.version,
            idempotencyKey: randomUUID(),
          }),
        () =>
          other.heartbeatTranscriptionJob(
            owner,
            jobId,
            attempt,
            120,
            "transcribing",
          ),
      );
      expect(cancel).toMatchObject({
        outcome: "canceling",
        jobCancellationRequested: true,
      });
      expect(heartbeat.status).toBe("cancellation_requested");
      const updated = await catalog.getTranscriptionBatch(
        owner,
        projectId,
        batch.id,
      );
      expect(updated.items[0]!.state).toBe("canceled");
    });
  },
);
