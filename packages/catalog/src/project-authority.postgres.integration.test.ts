import { randomUUID } from "node:crypto";

import {
  createPostgresCloudDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

import { SharedProjectCatalog } from "./index.ts";

describe.skipIf(!process.env.CLOUD_DATABASE_TEST_URL)(
  "Administrator writes on independent PostgreSQL connections",
  () => {
    it("lets the Administrator change one project from two windows at once", async () => {
      const connectionString = process.env.CLOUD_DATABASE_TEST_URL!;
      const { hostname } = new URL(connectionString);
      if (!["localhost", "127.0.0.1", "[::1]"].includes(hostname))
        throw new Error("Use a disposable local PostgreSQL test database.");
      const schema = `administrator_${randomUUID().replaceAll("-", "")}`;
      const admin = new Pool({ connectionString });
      await admin.query(`CREATE SCHEMA ${schema}`);
      const config = {
        connectionString,
        options: `-c search_path=${schema},public`,
      };
      const first = createPostgresCloudDatabase(config);
      const second = createPostgresCloudDatabase(config);
      try {
        await runCloudMigrations(first);
        const store = new MemoryTranscriptObjectStore();
        const administrator = {
          userId: randomUUID(),
          externalSubject: "authority:administrator",
        };
        const policy = { ownerSubject: administrator.externalSubject };
        const clock = () => new Date();
        const local = new SharedProjectCatalog(first, store);
        const windows = [first, second].map(
          (db) =>
            new SharedProjectCatalog(
              db,
              store,
              clock,
              undefined,
              undefined,
              undefined,
              policy,
            ),
        );
        const owner = {
          userId: randomUUID(),
          externalSubject: "authority:owner",
        };
        await local.registerUser(owner, "Owner");
        await local.registerUser(administrator, "Administrator");
        const project = await local.createProject(owner, { name: "Visited" });
        for (let round = 0; round < 25; round++) {
          const outcomes = await Promise.allSettled(
            windows.map((catalog, index) =>
              catalog.createProjectKeyword(administrator, project.id, {
                label: `Word ${round} ${index}`,
                idempotencyKey: `word-${round}-${index}`,
              }),
            ),
          );
          expect(
            outcomes.map((o) =>
              o.status === "rejected" ? String(o.reason) : "saved",
            ),
          ).toEqual(["saved", "saved"]);
        }
      } finally {
        await Promise.all([first.close?.(), second.close?.()]);
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
      }
    }, 60_000);
  },
);
