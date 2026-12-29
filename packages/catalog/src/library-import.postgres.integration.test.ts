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
import {
  CreateClipCandidateRequestSchema,
  type AuthenticatedActor,
} from "@research-video/contracts";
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
        await admin.query('DROP DATABASE IF EXISTS "' + name + '"');
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  },
  180_000,
);

it.skipIf(!adminUrl || !pgBin)(
  "imports a clip while someone else attaches the same video",
  async () => {
    const url = new URL(adminUrl!);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.pathname !== "/postgres" ||
      url.username !== "vera_import_test"
    )
      throw new Error("Disposable loopback import fixture cluster required");
    const admin = new Pool({ connectionString: url.toString() });
    const name = "vera50_test_291_" + randomUUID().replaceAll("-", "");
    const root = await mkdtemp(join(tmpdir(), "vera291-race-"));
    let db: ReturnType<typeof createPostgresDatabase> | undefined;
    let other: Pool | undefined;
    try {
      await admin.query('CREATE DATABASE "' + name + '"');
      url.pathname = "/" + name;
      db = createPostgresDatabase(url.toString());
      other = new Pool({ connectionString: url.toString(), max: 1 });
      await runCloudMigrations(db);
      const catalog = new SharedProjectCatalog(
        db,
        new LocalTranscriptObjectStore(root),
      );
      const actor: AuthenticatedActor = {
        userId: randomUUID(),
        externalSubject: "fixture:291-race",
      };
      await catalog.registerUser(actor, "Importer");
      const origin = (await catalog.createProject(actor, { name: "Origin" }))
        .id;
      const target = (await catalog.createProject(actor, { name: "Target" }))
        .id;
      const clip = await catalog.createClipCandidate(
        actor,
        origin,
        CreateClipCandidateRequestSchema.parse({
          idempotencyKey: "race",
          notes: "Clip",
          video: {
            youtubeVideoId: "M7lc1UVf-VE",
            canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
            title: "Fixture video",
          },
          selection: {
            selectionType: "player_time_range",
            sourceStartMs: 1000,
            sourceEndMs: 2000,
            exportStartMs: 1000,
            exportEndMs: 2000,
            origin: "manual_player",
            speechStatus: "transcript_unavailable",
          },
        }),
      );
      // Hold the attachment open, so the import looks before it is visible and
      // then has to wait for it.
      const attaching = await other.connect();
      let importing: ReturnType<typeof catalog.importLibrary>;
      try {
        await attaching.query("BEGIN");
        await attaching.query(
          "INSERT INTO project_videos(project_id,video_id,version,added_by) VALUES($1,$2,1,$3)",
          [target, clip.catalogVideoId, actor.userId],
        );
        importing = catalog.importLibrary(actor, target, {
          originProjectId: origin,
          operationId: randomUUID(),
          items: [{ itemId: clip.id, version: clip.version }],
        });
        importing.catch(() => undefined);
        await expect
          .poll(
            async () =>
              (
                await admin.query(
                  "SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock' AND query LIKE 'INSERT INTO library_sources%'",
                  [name],
                )
              ).rows.length,
            { timeout: 10_000 },
          )
          .toBe(1);
        await attaching.query("COMMIT");
      } finally {
        attaching.release();
      }
      const receipt = await importing;
      expect(receipt).toMatchObject({ imported: 1, skipped: 0 });
      const copy = await catalog.library.getItem(
        actor,
        target,
        receipt.items[0]!.targetItemId,
      );
      expect(copy.sourceId).toBe(clip.catalogVideoId);
      expect(
        (
          await db.query("SELECT id FROM library_sources WHERE project_id=$1", [
            target,
          ])
        ).rows,
      ).toEqual([{ id: clip.catalogVideoId }]);
    } finally {
      await other?.end();
      await db?.close();
      // Not WITH (FORCE): a closed pool's last connection can still be ending.
      // An ordinary drop waits for it; FORCE ends it as an uncaught error.
      await admin.query('DROP DATABASE IF EXISTS "' + name + '"');
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);

it.skipIf(!adminUrl || !pgBin)(
  "RS#292 serializes concurrent multi-origin imports with reversed selection order and one durable receipt",
  async () => {
    const url = new URL(adminUrl!);
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.pathname !== "/postgres" ||
      url.username !== "vera_import_test"
    )
      throw new Error("Disposable loopback import fixture cluster required");
    const admin = new Pool({ connectionString: url.toString() });
    const name = "vera50_test_292_" + randomUUID().replaceAll("-", "");
    const root = await mkdtemp(join(tmpdir(), "vera292-race-"));
    let db: ReturnType<typeof createPostgresDatabase> | undefined;
    try {
      await admin.query('CREATE DATABASE "' + name + '"');
      url.pathname = "/" + name;
      db = createPostgresDatabase(url.toString());
      await runCloudMigrations(db);
      const catalog = new SharedProjectCatalog(
        db,
        new LocalTranscriptObjectStore(root),
      );
      const actor: AuthenticatedActor = {
        userId: randomUUID(),
        externalSubject: "fixture:292-race",
      };
      await catalog.registerUser(actor, "Importer");
      const target = (await catalog.createProject(actor, { name: "Target" }))
        .id;
      const items = [];
      for (const name of ["First", "Second"]) {
        const originProjectId = (await catalog.createProject(actor, { name }))
          .id;
        const source = await catalog.library.createSource(
          actor,
          originProjectId,
          {
            kind: "offline",
            bibliography: { title: { value: name, state: "confirmed" } },
            details: { subtype: "book" },
          },
        );
        const { id, version } = await catalog.library.createItem(
          actor,
          originProjectId,
          {
            kind: "quote",
            sourceId: source.id,
            content: { text: name },
            notes: "",
            topics: [],
          },
        );
        items.push({ originProjectId, itemId: id, version });
        const clip = await catalog.createClipCandidate(
          actor,
          originProjectId,
          CreateClipCandidateRequestSchema.parse({
            idempotencyKey: "dialog-native",
            notes: "Transcript-unavailable clip for concurrent import",
            video: {
              youtubeVideoId: "M7lc1UVf-VE",
              canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
              title: "Shared video",
            },
            selection: {
              selectionType: "player_time_range",
              sourceStartMs: 1000,
              sourceEndMs: 2000,
              exportStartMs: 1000,
              exportEndMs: 2000,
              origin: "manual_player",
              speechStatus: "transcript_unavailable",
            },
          }),
        );
        items.push({ originProjectId, itemId: clip.id, version: clip.version });
      }
      const request = {
        kind: "dialog" as const,
        operationId: randomUUID(),
        items,
      };
      let charged = 0;
      const charge = (n: number) => {
        charged += n;
      };
      const [first, retry] = await Promise.all([
        catalog.importDialog(actor, target, request, charge),
        catalog.importDialog(
          actor,
          target,
          { ...request, items: [...items].reverse() },
          charge,
        ),
      ]);
      expect(first).toEqual(retry);
      expect(first).toMatchObject({ imported: 4, already: 0 });
      expect(charged).toBe(4);
      expect(
        await catalog.dialogImportStatus(actor, target, request.operationId),
      ).toEqual({ status: "committed", receipt: first });
      const different = await catalog.importDialog(actor, target, {
        ...request,
        operationId: randomUUID(),
      });
      expect(different).toMatchObject({ imported: 0, already: 4 });
      expect(
        (
          await db.query(
            "SELECT 1 FROM library_import_provenance WHERE project_id=$1",
            [target],
          )
        ).rows,
      ).toHaveLength(4);
      expect(
        (
          await db.query(
            "SELECT 1 FROM project_library_items WHERE project_id=$1",
            [target],
          )
        ).rows,
      ).toHaveLength(4);
      expect(
        (
          await db.query(
            "SELECT 1 FROM library_import_receipts WHERE project_id=$1",
            [target],
          )
        ).rows,
      ).toHaveLength(2);
    } finally {
      await db?.close();
      await admin.query('DROP DATABASE IF EXISTS "' + name + '"');
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
