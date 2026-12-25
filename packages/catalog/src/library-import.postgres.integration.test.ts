import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { expect, it } from "vitest";
import {
  createPostgresDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { LocalTranscriptObjectStore } from "@research-video/storage";
import { SharedProjectCatalog } from "./index.ts";
import { verifyLibraryImportEvidence } from "../../../tests/fixtures/library-import-evidence.ts";
import { backupPilot, restorePilot } from "../../../scripts/pilot-data.ts";

const adminUrl = process.env.VERA291_TEST_PG_ADMIN_URL;
const pgBin = process.env.VERA291_TEST_PG_BIN;

it.skipIf(!adminUrl || !pgBin)(
  "retains imported exact versions after origin deletion and native backup restore",
  async () => {
    const url = new URL(adminUrl!);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.pathname !== "/postgres" ||
      url.username !== "vera_import_test"
    )
      throw new Error("Disposable loopback import fixture cluster required");
    process.env.PATH = pgBin + ":" + (process.env.PATH ?? "");
    const admin = new Pool({ connectionString: url.toString() });
    const root = await mkdtemp(join(tmpdir(), "vera291-backup-"));
    const names: string[] = [];
    const createDatabase = async () => {
      const name = "vera50_test_291_" + randomUUID().replaceAll("-", "");
      await admin.query('CREATE DATABASE "' + name + '"');
      names.push(name);
      const target = new URL(url);
      target.pathname = "/" + name;
      target.password ||= "unused";
      return target.toString();
    };
    let source: ReturnType<typeof createPostgresDatabase> | undefined;
    let restored: ReturnType<typeof createPostgresDatabase> | undefined;
    try {
      const sourceUrl = await createDatabase();
      source = createPostgresDatabase(sourceUrl);
      await runCloudMigrations(source);
      const objectRoot = join(root, "objects");
      await mkdir(objectRoot, { mode: 0o700 });
      await verifyLibraryImportEvidence(
        source,
        new LocalTranscriptObjectStore(objectRoot),
        async (inventory) => {
          // The offline backup refuses even idle connections. The fixture has
          // completed all source-side work; close its pool before backing up.
          await source?.close();
          source = undefined;
          const backup = join(root, "backup");
          await backupPilot(sourceUrl, objectRoot, backup, {
            offline: true,
            apiOrigin: "http://127.0.0.1",
          });
          const manifest = JSON.parse(
            await readFile(join(backup, "manifest.json"), "utf8"),
          );
          expect(manifest.references).toEqual(inventory.references);
          expect(manifest.tableCounts).toMatchObject({
            library_import_receipts: 3,
            library_import_provenance: 401,
          });
          const unique = new Set(
            inventory.references.map((r) =>
              JSON.stringify([r.object_key, r.object_version_id]),
            ),
          );
          expect(manifest.objects).toHaveLength(unique.size + 1);
          expect(
            new Set(
              manifest.objects.map((obj: { key: string; versionId: string }) =>
                JSON.stringify([obj.key, obj.versionId]),
              ),
            ).size,
          ).toBe(unique.size + 1);
          expect(inventory.references.length).toBeGreaterThan(unique.size);
          const targetUrl = await createDatabase();
          const targetRoot = join(root, "restored");
          await restorePilot(backup, targetUrl, targetRoot);
          restored = createPostgresDatabase(targetUrl);
          return new SharedProjectCatalog(
            restored,
            new LocalTranscriptObjectStore(targetRoot),
          );
        },
      );
    } finally {
      await restored?.close();
      await source?.close();
      for (const name of names)
        await admin.query(
          'DROP DATABASE IF EXISTS "' + name + '" WITH (FORCE)',
        );
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  },
  180_000,
);
