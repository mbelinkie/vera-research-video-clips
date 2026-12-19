import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import {
  ConnectionAffineDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { SharedProjectCatalog } from "./index.ts";

const pgUrl = process.env.VERA621_TEST_PG_URL;
it.skipIf(!pgUrl)(
  "serializes simultaneous first Library opens on PostgreSQL",
  async () => {
    const parsed = new URL(pgUrl!);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
      !parsed.pathname.startsWith("/vera621_test_")
    )
      throw new Error("A disposable local vera621_test_ database is required.");
    const pools = [
      new Pool({ connectionString: pgUrl }),
      new Pool({ connectionString: pgUrl }),
    ];
    try {
      const [a, b] = pools.map((pool) => new ConnectionAffineDatabase(pool));
      if (
        (
          await a!.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema='public'",
          )
        ).rows.length
      )
        throw new Error("Expected a new empty test database.");
      await runCloudMigrations(a!);
      const left = new SharedProjectCatalog(
        a!,
        new MemoryTranscriptObjectStore(),
      );
      const right = new SharedProjectCatalog(
        b!,
        new MemoryTranscriptObjectStore(),
      );
      const owner = {
        userId: randomUUID(),
        externalSubject: "fixture:seen-pg",
      };
      await left.registerUser(owner, "Fixture owner");
      const project = await left.createProject(owner, {
        name: "Concurrent visits",
      });
      const results = await Promise.all([
        left.library.markLibrarySeen(owner, project.id),
        right.library.markLibrarySeen(owner, project.id),
      ]);
      const first = results.find((result) => result.previousSeenAt === null);
      const second = results.find((result) => result.previousSeenAt !== null);
      expect(first).toBeDefined();
      expect(second?.previousSeenAt).toBe(first?.seenAt);
      expect(
        (await left.library.markLibrarySeen(owner, project.id)).previousSeenAt,
      ).toBe(second?.seenAt);
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  },
);
