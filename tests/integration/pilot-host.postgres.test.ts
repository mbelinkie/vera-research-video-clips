/**
 * #53 end-to-end backup/restore rehearsal against REAL PostgreSQL.
 *
 * Opt-in only. Requires a disposable loopback cluster and a NON-superuser role
 * with CREATEDB, plus PostgreSQL client tools (pg_dump/pg_restore) on disk:
 *
 *   VERA53_TEST_PG_ADMIN_URL=postgresql://<role>:<secret>@127.0.0.1:<port>/postgres
 *   VERA53_TEST_PG_BIN=/Applications/Postgres.app/Contents/Versions/18/bin
 *
 * Only synthetic data is created, in databases named vera50_test_*, all of
 * which are dropped afterwards. Never point this at the Producer's pilot data.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Pool } from "pg";
import { describe, expect, it } from "vitest";

import { SharedProjectCatalog } from "@research-video/catalog";
import type { TranscriptManifest } from "@research-video/contracts";
import {
  createPostgresDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { renderPdfPage } from "@research-video/media/pdf-documents";
import {
  LocalStagedUploadUrlIssuer,
  LocalTranscriptObjectStore,
} from "@research-video/storage";
import { normalizeTranscriptFixture } from "@research-video/transcript";

import {
  authenticateDevBearer,
  createCloudApi,
} from "../../apps/cloud-api/src/app.ts";
import {
  createOperatorApi,
  OperatorCounters,
  PilotWriteGate,
} from "../../apps/cloud-api/src/pilot-operations.ts";
import { backupPilot, restorePilot } from "../../scripts/pilot-data.ts";
import { createKeyFile } from "../../scripts/pilot-host/backup-crypto.ts";
import {
  collectStatus,
  hostSettings,
  runBackup,
  runRestoreDrill,
} from "../../scripts/pilot-host/operations.ts";
import { firstPdfLine, pdfFixture } from "../fixtures/pdf-document.ts";
import wordFixture from "../fixtures/transcripts/english-word.json" with { type: "json" };

const adminUrl = process.env.VERA53_TEST_PG_ADMIN_URL;
const pgBin = process.env.VERA53_TEST_PG_BIN;
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  await new Promise<void>((closed) => server.close(() => closed()));
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}

describe.skipIf(!adminUrl || !pgBin)(
  "Mac pilot encrypted backup and restore drill (real PostgreSQL)",
  () => {
    it("backs up online, stores an encrypted verified copy off-device, restores it fresh, and reports tampering", async () => {
      process.env.PATH = `${pgBin}:${process.env.PATH ?? ""}`;
      const root = await mkdtemp(join(tmpdir(), "vera53-pg-"));
      const sourceName = `vera50_test_src_${randomBytes(4).toString("hex")}`;
      const admin = new Pool({ connectionString: adminUrl, max: 1 });
      await admin.query(`CREATE DATABASE "${sourceName}"`);
      const sourceUrl = new URL(adminUrl!);
      sourceUrl.pathname = `/${sourceName}`;
      const database = createPostgresDatabase(sourceUrl.toString());
      const objectRoot = join(root, "objects");
      const operatorPort = await freePort();
      const gate = new PilotWriteGate(objectRoot);
      const operator = createOperatorApi({
        port: operatorPort,
        gate,
        counters: new OperatorCounters(),
      });
      try {
        // --- Seed one real published transcript through the signed HTTP path.
        await runCloudMigrations(database);
        const store = new LocalTranscriptObjectStore(objectRoot);
        const signer = new LocalStagedUploadUrlIssuer(
          "http://127.0.0.1:43111/",
          "synthetic-fixture-signing-key-32-bytes-minimum",
        );
        const catalog = new SharedProjectCatalog(
          database,
          store,
          () => new Date(),
          signer,
        );
        const actor = {
          userId: randomUUID(),
          externalSubject: "synthetic:vera53",
        };
        await catalog.registerUser(actor, "Fixture author");
        const project = await catalog.createProject(actor, {
          name: "Synthetic #53 project",
        });
        const video = await catalog.addVideo(actor, project.id, {
          youtubeVideoId: "fixture-english",
          canonicalUrl: "https://www.youtube.com/watch?v=fixture-english",
          title: "Fixture video",
          durationMs: 4_000,
          sourceLanguage: "en",
        });
        const grant = await catalog.createTranscriptUpload(actor, {
          projectId: project.id,
          catalogVideoId: video.id,
          lineageId: randomUUID(),
          version: 1,
          artifactTypes: ["english-normalized", "english-srt"],
        });
        const app = createCloudApi({
          catalog,
          authenticate: authenticateDevBearer,
          localArtifacts: { store, issuer: signer, objectRoot, gate },
        });
        const marker = `SYNTHETIC-MARKER-${randomUUID()}`;
        try {
          const upload = async (
            type: "english-normalized" | "english-srt" | "manifest",
            bytes: Uint8Array,
          ) => {
            const target = grant.targets.find((item) => item.type === type)!;
            const response = await app.inject({
              method: "PUT",
              url: new URL(target.uploadUrl).pathname,
              payload: Buffer.from(bytes),
              headers: {
                "content-type":
                  type === "english-srt"
                    ? "application/x-subrip"
                    : "application/json",
              },
            });
            expect(response.statusCode).toBe(200);
            return {
              type,
              objectKey: target.objectKey,
              objectVersionId: String(response.headers["x-amz-version-id"]),
              byteSize: bytes.length,
              sha256: digest(bytes),
            };
          };
          const transcript = normalizeTranscriptFixture({
            ...wordFixture,
            track: { ...wordFixture.track, videoId: video.youtubeVideoId },
          });
          const normalized = await upload(
            "english-normalized",
            new TextEncoder().encode(JSON.stringify(transcript)),
          );
          const srt = await upload(
            "english-srt",
            new TextEncoder().encode(
              `1\n00:00:00,000 --> 00:00:04,000\n${marker}\n`,
            ),
          );
          const transcriptId = randomUUID();
          const manifest: TranscriptManifest = {
            schemaVersion: 1,
            id: transcriptId,
            projectId: project.id,
            catalogVideoId: video.id,
            videoId: video.youtubeVideoId,
            lineageId: grant.lineageId,
            version: 1,
            sourceLanguage: "en",
            targetLanguage: "en",
            timingPrecision: "word",
            provider: "fixture",
            normalizationSchemaVersion: 1,
            jobId: grant.jobId,
            createdBy: actor.userId,
            createdAt: new Date().toISOString(),
            artifacts: [normalized, srt],
          };
          const manifestRef = await upload(
            "manifest",
            new TextEncoder().encode(JSON.stringify(manifest)),
          );
          const finalized = await app.inject({
            method: "POST",
            url: "/api/transcripts/finalize",
            headers: {
              authorization: `Bearer ${actor.userId}|${actor.externalSubject}`,
            },
            payload: {
              uploadId: grant.uploadId,
              idempotencyKey: `synthetic:${transcriptId}`,
              manifest: manifestRef,
            },
          });
          expect(finalized.statusCode).toBe(200);
        } finally {
          await app.close();
        }

        // --- Backup ONLINE: the API process (here, its gate + operator port) keeps running.
        await operator.listen({ host: "127.0.0.1", port: operatorPort });
        const home = join(root, "home");
        const offsite = join(root, "offsite");
        await mkdir(offsite, { recursive: true });
        const settings = hostSettings({
          PILOT_HOME: home,
          PILOT_PG_URL: sourceUrl.toString(),
          PILOT_OBJECT_ROOT: objectRoot,
          PILOT_BACKUP_DESTINATION: offsite,
          PILOT_BACKUP_KEY_FILE: join(root, "keys", "backup.key"),
          PILOT_DRILL_PG_URL: adminUrl!,
          OPERATOR_PORT: String(operatorPort),
        });
        await mkdir(join(root, "keys"), { mode: 0o700 });
        await createKeyFile(settings.keyFile);
        const backup = await runBackup(settings);
        expect(await readdir(offsite)).toEqual([backup.name]);
        // The write gate was released after the backup.
        expect(await gate.status()).toMatchObject({
          writesBlocked: false,
          inFlightWrites: 0,
        });
        // Nothing readable leaves the laptop.
        const encrypted = await readFile(join(offsite, backup.name));
        expect(encrypted.includes(Buffer.from(marker))).toBe(false);
        expect(encrypted.includes(Buffer.from("Synthetic #53 project"))).toBe(
          false,
        );
        expect(await readdir(join(home, "staging"))).toEqual([]);

        // --- Restore drill into a brand-new database and object folder.
        const drill = await runRestoreDrill(settings);
        expect(drill.backup).toBe(backup.name);
        const leftover = await admin.query<{ datname: string }>(
          "SELECT datname FROM pg_database WHERE datname LIKE 'vera50_test_drill_%'",
        );
        expect(leftover.rows).toEqual([]);
        let status = await collectStatus(settings, new Date(), async () => ({
          loaded: false,
          running: false,
        }));
        expect(status.backup.lastSuccess?.name).toBe(backup.name);
        expect(status.drill.lastSuccess?.backup).toBe(backup.name);
        expect(status.problems.join("\n")).not.toMatch(/backup|drill/iu);

        // --- A tampered off-device copy fails the drill visibly; live data untouched.
        const flipped = Buffer.from(encrypted);
        flipped[200] = (flipped[200] ?? 0) ^ 0xff;
        await writeFile(join(offsite, backup.name), flipped);
        await expect(runRestoreDrill(settings)).rejects.toThrow("integrity");
        status = await collectStatus(settings, new Date(), async () => ({
          loaded: false,
          running: false,
        }));
        expect(status.problems.join("\n")).toContain(
          "Latest restore drill FAILED",
        );
        const live = await catalog.listProjects(actor);
        expect(live.map((p) => p.name)).toContain("Synthetic #53 project");
      } finally {
        await operator.close();
        await database.close();
        await admin.query(`DROP DATABASE IF EXISTS "${sourceName}"`);
        await admin.end();
        await rm(root, { recursive: true, force: true });
      }
    }, 180_000);
  },
);

describe.skipIf(!adminUrl || !pgBin)(
  "Ordinary pilot backup of retained library objects (real PostgreSQL)",
  () => {
    it.each([false, true])(
      "round trips retained Library objects (current schema: %s)",
      async (hasPictures) => {
        process.env.PATH = `${pgBin}:${process.env.PATH ?? ""}`;
        const root = await mkdtemp(join(tmpdir(), "vera129-pg-"));
        const suffix = randomBytes(6).toString("hex");
        const sourceName = `vera50_test_src_${suffix}`;
        const targetName = `vera50_test_dst_${suffix}`;
        const admin = new Pool({ connectionString: adminUrl, max: 1 });
        const sourceUrl = new URL(adminUrl!);
        sourceUrl.pathname = `/${sourceName}`;
        const targetUrl = new URL(adminUrl!);
        targetUrl.pathname = `/${targetName}`;
        const database = createPostgresDatabase(sourceUrl.toString());
        const objectRoot = join(root, "objects");
        const backupRoot = join(root, "backup");
        const targetRoot = join(root, "restored");
        const store = new LocalTranscriptObjectStore(objectRoot);
        const expected: Array<Awaited<ReturnType<typeof store.put>>> = [];
        try {
          await admin.query(`CREATE DATABASE "${sourceName}"`);
          await admin.query(`CREATE DATABASE "${targetName}"`);
          if (hasPictures) {
            await runCloudMigrations(database);
          } else {
            // Apply the genuine historical migration sequence.
            const migrations = new URL(
              "../../packages/db-cloud/migrations/",
              import.meta.url,
            );
            const old = join(root, "old-migrations");
            await mkdir(old);
            for (const file of await readdir(migrations)) {
              if (/^\d{4}_.*\.sql$/u.test(file) && file < "0062")
                await copyFile(new URL(file, migrations), join(old, file));
            }
            await runCloudMigrations(database, old);
          }
          const actor = {
            userId: randomUUID(),
            externalSubject: "synthetic:vera129",
          };
          const catalog = new SharedProjectCatalog(database, store);
          await catalog.registerUser(actor, "Synthetic fixture");
          const project = await catalog.createProject(actor, {
            name: "Synthetic backup fixture",
          });
          const source = randomUUID();
          const quote = randomUUID();
          const still = randomUUID();
          const capture = randomUUID();
          await database.query(
            "INSERT INTO library_sources(project_id,id,kind) VALUES($1,$2,'offline')",
            [project.id, source],
          );
          await database.query(
            "INSERT INTO library_items(id,project_id,source_id,kind,content,created_by) VALUES($1,$2,$3,'quote','{}',$4),($5,$2,$3,'still','{}',$4)",
            [quote, project.id, source, actor.userId, still],
          );
          await database.query(
            "INSERT INTO extension_captures(project_id,capture_id,actor_id,kind,request_fingerprint,source_id,item_id) VALUES($1,$2,$3,'quote',$4,$5,$6)",
            [project.id, capture, actor.userId, "a".repeat(64), source, quote],
          );
          const keep = async (family: string, owner: string, role: string) => {
            const bytes = Buffer.from(
              role === "original" || role === "top"
                ? "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII="
                : "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              "base64",
            );
            const object = await store.put({
              key: `projects/${project.id}/library/${family}/${owner}/${role}/${digest(bytes)}`,
              bytes,
              sha256: digest(bytes),
              contentType: "image/png",
            });
            expected.push(object);
            return [object.key, object.versionId, object.sha256, bytes.length];
          };
          for (const role of ["original", "display", "thumbnail"]) {
            const ref = await keep("stills", still, role);
            await database.query(
              `INSERT INTO library_still_assets(project_id,item_id,role,object_key,object_version_id,sha256,byte_size,mime_type,width,height,provenance)
               VALUES($1,$2,$3,$4,$5,$6,$7,'image/png',1,1,$8)`,
              [
                project.id,
                still,
                role,
                ...ref,
                role === "original" ? "{}" : null,
              ],
            );
          }
          for (const role of ["top", "passage"]) {
            const ref = await keep("captures", capture, role);
            await database.query(
              `INSERT INTO extension_capture_assets(project_id,capture_id,role,source_id,item_id,object_key,object_version_id,sha256,byte_size,mime_type,width,height,provenance)
               VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'image/png',1,1,'{}')`,
              [project.id, capture, role, source, quote, ...ref],
            );
          }
          if (hasPictures) {
            for (const kind of ["source", "quote"]) {
              const owner = kind === "source" ? source : quote;
              const revision = randomUUID();
              for (const role of ["original", "display", "thumbnail"]) {
                const ref = await keep(
                  `reference-pictures/${kind}`,
                  owner,
                  role,
                );
                await database.query(
                  `INSERT INTO library_reference_pictures(project_id,owner_kind,owner_id,source_id,item_id,role,revision_id,object_key,object_version_id,sha256,byte_size,mime_type,width,height)
                   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'image/png',1,1)`,
                  [
                    project.id,
                    kind,
                    owner,
                    kind === "source" ? owner : null,
                    kind === "quote" ? owner : null,
                    role,
                    revision,
                    ...ref,
                  ],
                );
              }
            }
            const pdf = await catalog.library.publishPdf(
              actor,
              project.id,
              { kind: "pdf", bibliography: {}, details: { pageCount: 3 } },
              3,
              pdfFixture(),
            );
            await catalog.library.capturePdfQuote(
              actor,
              project.id,
              pdf.id,
              {
                idempotencyKey: "backup-fixture-pdf-quote",
                content: {
                  text: firstPdfLine,
                  highlight: {
                    page: 1,
                    rectangles: [{ x: 0.1, y: 0.1, width: 0.5, height: 0.05 }],
                  },
                },
                notes: "",
                topics: [],
              },
              renderPdfPage,
            );
            expected.push(
              await catalog.library.getPdfDocument(actor, project.id, pdf.id),
              await catalog.library.getPdfPagePicture(
                actor,
                project.id,
                pdf.id,
                1,
              ),
            );
          }
          await database.close();
          const backup = await backupPilot(
            sourceUrl.toString(),
            objectRoot,
            backupRoot,
            { offline: true, apiOrigin: "http://127.0.0.1" },
          );
          const manifest = JSON.parse(
            await readFile(join(backupRoot, "manifest.json"), "utf8"),
          );
          // Remove only this test's original store before restoring.
          await rm(objectRoot, { recursive: true });
          const restored = await restorePilot(
            backupRoot,
            targetUrl.toString(),
            targetRoot,
          );
          const target = new LocalTranscriptObjectStore(targetRoot);
          for (const object of expected) {
            const actual = await target.get(object.key, object.versionId);
            expect(actual?.bytes, object.key).toEqual(
              new Uint8Array(object.bytes),
            );
            expect(actual?.sha256).toBe(object.sha256);
            expect(digest(actual!.bytes)).toBe(object.sha256);
          }
          expect(backup.objects).toBe(expected.length);
          expect(restored.objects).toBe(expected.length);
          expect(manifest.references).toHaveLength(expected.length);
          expect(manifest.tableCounts.library_still_assets).toBe(3);
          expect(manifest.tableCounts.extension_capture_assets).toBe(2);
          if (hasPictures) {
            expect(manifest.tableCounts.library_reference_pictures).toBe(6);
            expect(manifest.tableCounts.library_pdf_documents).toBe(1);
            expect(manifest.tableCounts.library_pdf_pages).toBe(1);
            expect(manifest.tableDigests.library_reference_pictures).toMatch(
              /^[a-f0-9]{64}$/u,
            );
          } else {
            expect(manifest.tableCounts).not.toHaveProperty(
              "library_pdf_documents",
            );
            expect(manifest.tableCounts).not.toHaveProperty(
              "library_pdf_pages",
            );
            expect(manifest.tableCounts).not.toHaveProperty(
              "library_reference_pictures",
            );
            expect(manifest.tableDigests).not.toHaveProperty(
              "library_reference_pictures",
            );
          }
        } finally {
          await database.close().catch(() => {});
          await admin.query(`DROP DATABASE IF EXISTS "${sourceName}"`);
          await admin.query(`DROP DATABASE IF EXISTS "${targetName}"`);
          await admin.end();
          await rm(root, { recursive: true, force: true });
        }
      },
      180_000,
    );
  },
);
