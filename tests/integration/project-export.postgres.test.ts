// Opt-in, synthetic database only. Never point this at the pilot catalog.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  createPostgresDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { LocalTranscriptObjectStore } from "@research-video/storage";
import {
  keepStillAssets,
  insertStillAssets,
} from "../../packages/catalog/src/library-still-assets.ts";
import {
  keepReferencePictureAssets,
  replaceReferencePictureRows,
} from "../../packages/catalog/src/library-reference-pictures.ts";
import {
  keepExtensionCaptureAssets,
  insertExtensionCaptureAssets,
} from "../../packages/catalog/src/extension-assets.ts";
import {
  exportProject,
  listExportProjects,
  readProjectLibrary,
  withProjectExportSnapshot,
} from "../../scripts/pilot-host/project-export.ts";

import { chooseProjectExport } from "../../scripts/producer-controls/live.ts";

const exec = promisify(execFile);
const adminUrl = process.env.VERA53_TEST_PG_ADMIN_URL;
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
// Tiny valid PNG; byte verification is independent of the filename.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=",
  "base64",
);
const image = {
  bytes: png,
  mimeType: "image/png" as const,
  width: 1,
  height: 1,
};
const images = { original: image, display: image, thumbnail: image };

describe.skipIf(!adminUrl)("portable export with real PostgreSQL", () => {
  it("pins a read-only snapshot, exports originals and exact Library counts, and never overwrites or leaves a failed folder", async () => {
    const url = new URL(adminUrl!);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      throw new Error("Disposable loopback PostgreSQL required");
    const name = "vera50_test_export_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: adminUrl, max: 1 });
    const root = await mkdtemp(join(tmpdir(), "vera272-export-"));
    let created = false;
    url.pathname = "/" + name;
    const db = createPostgresDatabase(url.toString());
    const objectRoot = join(root, "objects");
    const store = new LocalTranscriptObjectStore(objectRoot);
    const output = join(root, "exports");
    const settings = {
      pgUrl: url.toString(),
      objectRoot,
      home: join(root, "home"),
      destination: join(root, "backup"),
    };
    try {
      await admin.query('CREATE DATABASE "' + name + '"');
      created = true;
      await runCloudMigrations(db);
      await mkdir(output);
      const catalog = new SharedProjectCatalog(db, store, () => new Date());
      const actor = {
        userId: randomUUID(),
        externalSubject: "synthetic:export",
      };
      await catalog.registerUser(actor, "Synthetic exporter");
      const project = await catalog.createProject(actor, {
        name: "Export sample",
      });
      const other = await catalog.createProject(actor, {
        name: "FOREIGN-SENTINEL",
      });
      const addSource = async (
        projectId: string,
        title: string,
        hidden = false,
      ) => {
        const id = randomUUID();
        await db.query(
          "INSERT INTO library_sources(project_id,id,kind,bibliography,details,hidden_at,hidden_by) VALUES($1,$2,'offline',$3,$4,CASE WHEN $5::boolean THEN now() ELSE NULL END,CASE WHEN $5::boolean THEN $6::uuid ELSE NULL END)",
          [
            projectId,
            id,
            JSON.stringify({ title: { value: title } }),
            JSON.stringify({ subtype: "book" }),
            hidden,
            actor.userId,
          ],
        );
        return id;
      };
      const source = await addSource(project.id, "Hidden source", true);
      const unused = await addSource(project.id, "Unused source");
      const foreign = await addSource(other.id, "FOREIGN-SENTINEL");
      const addItem = async (
        projectId: string,
        sourceId: string,
        kind: string,
        content: unknown,
      ) => {
        const id = randomUUID();
        await db.query(
          "INSERT INTO library_items(id,project_id,source_id,kind,content,notes,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)",
          [
            id,
            projectId,
            sourceId,
            kind,
            JSON.stringify(content),
            "notes",
            actor.userId,
          ],
        );
        return id;
      };
      const clip = await addItem(project.id, source, "clip", {
        startMs: 0,
        endMs: 100,
      });
      const quote = await addItem(project.id, source, "quote", {
        text: "É, multilingual",
      });
      const still = await addItem(project.id, source, "still", {
        title: "Saved picture",
      });
      const legacyStill = await addItem(project.id, source, "still", {
        title: "No kept copy",
      });
      const audio = await addItem(project.id, source, "audio", {
        startMs: 0,
        endMs: 100,
        role: "music",
      });
      await addItem(other.id, foreign, "quote", { text: "FOREIGN-SENTINEL" });
      const trackId = randomUUID();
      const legacy = await catalog.createClipCandidate(actor, project.id, {
        idempotencyKey: "synthetic-export-legacy",
        video: {
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "Legacy clip",
        },
        selection: {
          trackId,
          transcriptVersion: 1,
          firstSegmentId: randomUUID(),
          lastSegmentId: randomUUID(),
          firstTokenId: randomUUID(),
          lastTokenId: randomUUID(),
          transcriptStartMs: 10,
          transcriptEndMs: 100,
          exportStartMs: 0,
          exportEndMs: 120,
          text: "Legacy text",
          timingPrecision: "word",
        },
        languageEvidence: {
          schemaVersion: 2,
          native: {
            role: "native",
            language: "en",
            text: "Legacy text",
            trackId,
            trackVersion: 1,
            timingPrecision: "word",
          },
          english: {
            role: "english",
            language: "en",
            text: "Legacy text",
            trackId,
            trackVersion: 1,
            timingPrecision: "word",
          },
        },
        notes: "legacy",
        tags: [],
      });
      const kept = await keepStillAssets(store, project.id, still, images);
      await insertStillAssets(db, project.id, still, kept, {
        kind: "file",
        inputSha256: sha(png),
      });
      for (const [kind, id] of [
        ["source", source],
        ["quote", quote],
      ] as const) {
        const reference = await keepReferencePictureAssets(
          store,
          project.id,
          kind,
          id,
          images,
        );
        await replaceReferencePictureRows(
          db,
          project.id,
          kind,
          id,
          null,
          reference,
        );
      }
      const capture = randomUUID();
      const pageUrl = "https://example.invalid/capture";
      await db.query(
        "INSERT INTO extension_captures(project_id,capture_id,actor_id,kind,request_fingerprint,source_id,item_id,page_url) VALUES($1,$2,$3,'quote',$4,$5,$6,$7)",
        [
          project.id,
          capture,
          actor.userId,
          "a".repeat(64),
          source,
          quote,
          pageUrl,
        ],
      );
      const raster = {
        ...image,
        normalizedRectangles: [],
        pixelRectangles: [],
      };
      const captured = await keepExtensionCaptureAssets(
        store,
        project.id,
        capture,
        { top: raster, passage: raster },
      );
      await insertExtensionCaptureAssets(
        db,
        project.id,
        capture,
        source,
        quote,
        captured,
        pageUrl,
        actor.userId,
        new Date().toISOString(),
      );
      // A foreign kept picture must not be copied either.
      const otherStill = await addItem(other.id, foreign, "still", {
        title: "FOREIGN-SENTINEL",
      });
      await insertStillAssets(
        db,
        other.id,
        otherStill,
        await keepStillAssets(store, other.id, otherStill, images),
        { kind: "file", inputSha256: sha(png) },
      );

      // Verify the transaction properties and isolation with a concurrent committed write.
      await withProjectExportSnapshot(settings.pgUrl, async (session) => {
        expect(
          (await session.query("SHOW transaction_read_only")).rows[0],
        ).toEqual({ transaction_read_only: "on" });
        expect(
          (await session.query("SHOW transaction_isolation")).rows[0],
        ).toEqual({ transaction_isolation: "repeatable read" });
        const before = await readProjectLibrary(session, project.id);
        await db.query(
          "UPDATE library_items SET notes='concurrent' WHERE id=$1",
          [quote],
        );
        const after = await readProjectLibrary(session, project.id);
        expect(after).toEqual(before);
      });
      await expect(
        withProjectExportSnapshot(settings.pgUrl, (session) =>
          session.query("UPDATE projects SET name=name WHERE id=$1", [
            project.id,
          ]),
        ),
      ).rejects.toMatchObject({ code: "25006" });
      const tables = [
        "projects",
        "library_sources",
        "library_items",
        "clip_candidates",
        "library_still_assets",
        "library_reference_pictures",
        "extension_captures",
        "extension_capture_assets",
      ];
      const dump = async () =>
        Promise.all(
          tables.map(
            async (table) =>
              (
                await db.query(
                  "SELECT to_jsonb(t)::text AS row FROM " +
                    table +
                    " t ORDER BY to_jsonb(t)::text",
                )
              ).rows,
          ),
        );
      const before = await dump();
      const libraryItems = await catalog.library.listItems(actor, project.id, {
        limit: 100,
        offset: 0,
      });
      expect(libraryItems.map((item) => item.id).sort()).toEqual(
        [clip, quote, still, legacyStill, audio, legacy.id].sort(),
      );
      const librarySources = await catalog.library.listSources(
        actor,
        project.id,
        { limit: 100, offset: 0 },
      );
      expect(librarySources).toHaveLength(3);
      const originalKeys = await store.list("projects/");
      const writeSpy = vi.spyOn(store, "put");
      const deleteSpy = vi.spyOn(store, "deleteVersion");
      const now = () => new Date("2026-12-09T12:00:00Z");
      expect(await listExportProjects(settings)).toEqual(
        expect.arrayContaining([
          { id: project.id, name: "Export sample" },
          { id: other.id, name: "FOREIGN-SENTINEL" },
        ]),
      );
      const first = await exportProject(settings, project.id, output, {
        now,
        store,
      });
      expect(first.counts).toEqual({
        clip: 2,
        quote: 1,
        still: 2,
        audio: 1,
        total: 6,
        sources: 3,
        pictures: 5,
      });
      const library = await readFile(join(first.folder, "library.csv"), "utf8");
      const ids = [...library.matchAll(/^"[^"]+","([0-9a-f-]{36})",/gm)].map(
        (match) => match[1],
      );
      expect(ids.sort()).toEqual(
        [clip, quote, still, legacyStill, audio, legacy.id].sort(),
      );
      expect(library).toContain('"no-kept-copy"');
      expect(library).toContain('"kept"');
      expect(library).not.toContain("FOREIGN-SENTINEL");
      const sources = await readFile(join(first.folder, "sources.csv"), "utf8");
      expect(sources).toContain(unused);
      expect(sources).not.toContain(foreign);
      const pictures = await readFile(
        join(first.folder, "pictures.csv"),
        "utf8",
      );
      expect(pictures).toContain('""kind"":""file""');
      expect(pictures).toContain('""source"":""browser_extension""');
      expect(pictures).toContain("retained reference picture");
      expect(pictures).not.toContain(otherStill);
      const filenames = await readdir(join(first.folder, "pictures"));
      expect(filenames.sort()).toEqual(
        [
          `still-${still}-original.png`,
          `source-${source}-original.png`,
          `quote-${quote}-original.png`,
          `extension_capture-${capture}-top.png`,
          `extension_capture-${capture}-passage.png`,
        ].sort(),
      );
      for (const file of filenames) {
        expect(await readFile(join(first.folder, "pictures", file))).toEqual(
          png,
        );
        expect(pictures).toContain(`pictures/${file}`);
      }
      expect((await stat(first.folder)).mode & 0o077).toBe(0);
      expect((await stat(join(first.folder, "library.csv"))).mode & 0o077).toBe(
        0,
      );
      expect(await readFile(join(first.folder, "COMPLETE"), "utf8")).toContain(
        "complete",
      );
      const second = await exportProject(settings, project.id, output, {
        now,
        store,
      });
      expect(second.folder).not.toBe(first.folder);
      expect(await readFile(join(first.folder, "library.csv"), "utf8")).toBe(
        library,
      );
      // Execute the real CLI with a private synthetic settings file, and exercise
      // the Controls selection seam through that same CLI (no native GUI).
      await mkdir(settings.home);
      const envFile = join(settings.home, "pilot.env");
      await writeFile(
        envFile,
        [
          "PILOT_HOME=" + settings.home,
          "PILOT_PG_URL=" + settings.pgUrl,
          "PILOT_OBJECT_ROOT=" + objectRoot,
          "PILOT_BACKUP_DESTINATION=" + settings.destination,
          "PILOT_BACKUP_KEY_FILE=" + join(settings.home, "unused-key"),
        ].join("\n"),
        { mode: 0o600 },
      );
      const runPilot = (args: string[]) =>
        exec(
          process.execPath,
          ["--import", "tsx", "scripts/pilot-host/cli.ts", ...args],
          { env: { ...process.env, PILOT_ENV_FILE: envFile }, timeout: 60_000 },
        );
      const cliList = JSON.parse(
        (await runPilot(["list-projects"])).stdout,
      ) as Array<{ id: string; name: string }>;
      expect(cliList).toEqual(await listExportProjects(settings));
      const cliOutput = join(root, "cli-exports");
      await mkdir(cliOutput);
      const cli = await runPilot(["export-project", project.id, cliOutput]);
      expect(cli.stdout).toContain("total: 6");
      expect(cli.stdout).toContain("pictures: 5");
      const controlsOutput = join(root, "controls-exports");
      await mkdir(controlsOutput);
      const controls = await chooseProjectExport(
        {},
        {
          list: async () => cliList,
          dialog: async (_script, args) =>
            args
              ? String(cliList.findIndex((row) => row.id === project.id) + 1)
              : controlsOutput,
          pilot: async (args) => ({
            ok: true,
            message: (await runPilot(args)).stdout,
          }),
        },
      );
      expect(controls.ok).toBe(true);
      expect(controls.message).toContain("total: 6");
      for (const parent of [cliOutput, controlsOutput]) {
        const folders = await readdir(parent);
        expect(folders).toHaveLength(1);
        const exported = join(parent, folders[0]!);
        expect(await readFile(join(exported, "library.csv"), "utf8")).toBe(
          library,
        );
        expect(await readFile(join(exported, "sources.csv"), "utf8")).toBe(
          sources,
        );
        expect(await readFile(join(exported, "pictures.csv"), "utf8")).toBe(
          pictures,
        );
        expect((await readdir(join(exported, "pictures"))).sort()).toEqual(
          filenames,
        );
        for (const file of filenames)
          expect(await readFile(join(exported, "pictures", file))).toEqual(png);
        expect(await readFile(join(exported, "COMPLETE"), "utf8")).toContain(
          "complete",
        );
      }
      expect(await dump()).toEqual(before);
      expect(await store.list("projects/")).toEqual(originalKeys);
      expect(writeSpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
      // Inject a failure only at the retained original read (no object mutation).
      const get = store.get.bind(store);
      const original = kept.find((ref) => ref.role === "original")!;
      vi.spyOn(store, "get").mockImplementation((key, version) =>
        key === original.key ? Promise.resolve(undefined) : get(key, version),
      );
      await expect(
        exportProject(settings, project.id, output, { now, store }),
      ).rejects.toThrow("could not be verified");
      expect((await readdir(output)).sort()).toEqual(
        [first.folder, second.folder]
          .map((path) => path.split("/").at(-1)!)
          .sort(),
      );
      expect(await dump()).toEqual(before);
    } finally {
      await db.close();
      if (created) await admin.query('DROP DATABASE "' + name + '"');
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);
});
