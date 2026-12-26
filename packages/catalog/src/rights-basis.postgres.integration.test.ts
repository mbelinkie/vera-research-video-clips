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
  "rights basis on independent PostgreSQL connections",
  () => {
    it("lets exactly one of two Producers confirm and change the basis", async () => {
      const connectionString = process.env.CLOUD_DATABASE_TEST_URL!;
      const { hostname } = new URL(connectionString);
      if (!["localhost", "127.0.0.1", "[::1]"].includes(hostname))
        throw new Error("Use a disposable local PostgreSQL test database.");
      const schema = `rights_basis_${randomUUID().replaceAll("-", "")}`;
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
        const a = new SharedProjectCatalog(first, store);
        const b = new SharedProjectCatalog(second, store);
        const owner = { userId: randomUUID(), externalSubject: "rights:owner" };
        const other = { userId: randomUUID(), externalSubject: "rights:other" };
        await a.registerUser(owner, "Owner");
        await a.registerUser(other, "Other");
        const project = await a.createProject(owner, { name: "Race" });
        await first.query(
          "INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'administrator')",
          [project.id, other.userId],
        );
        for (const version of [0, 1]) {
          const command = (basis: "fair_use" | "permission_on_file") => ({
            // Neither choice equals the current basis, so both are changes.
            basis:
              version === 0 ? basis : ("licensed_or_public_domain" as const),
            expectedVersion: version,
            idempotencyKey: `race-${version}`,
          });
          const outcomes = await Promise.allSettled([
            a.updateProjectRightsBasis(owner, project.id, command("fair_use")),
            b.updateProjectRightsBasis(
              other,
              project.id,
              command("permission_on_file"),
            ),
          ]);
          const won = outcomes.filter((o) => o.status === "fulfilled");
          const lost = outcomes.filter((o) => o.status === "rejected");
          expect(won).toHaveLength(1);
          expect(lost).toHaveLength(1);
          expect(lost[0]!.reason).toMatchObject({
            statusCode: 409,
            code: "conflict",
          });
          expect(won[0]!.value.version).toBe(version + 1);
          expect(won[0]!.value).toEqual({
            ...(await b.getProjectRightsBasis(owner, project.id)),
            previousExportsCovered: 0,
          });
        }
        // One history row per version, and one stored command per success.
        for (const table of [
          "project_rights_bases",
          "project_governance_commands",
        ])
          expect(
            (await first.query(`SELECT 1 FROM ${table}`)).rows,
          ).toHaveLength(2);
        // The project delete cascade passes the append-only trigger here too.
        await first.query("DELETE FROM projects WHERE id = $1", [project.id]);
        expect(
          (await first.query("SELECT 1 FROM project_rights_bases")).rows,
        ).toEqual([]);
      } finally {
        await first.close?.();
        await second.close?.();
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
      }
    }, 60_000);
  },
);
