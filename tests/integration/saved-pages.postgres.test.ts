// Opt-in, synthetic databases only. Run with npm run test:saved-page:postgres.
import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SharedProjectCatalog,
  type VerifiedSavedPage,
} from "@research-video/catalog";
import {
  CreateSourceRequestSchema,
  type SavedPageRequest,
} from "@research-video/contracts";
import {
  ConnectionAffineDatabase,
  createPostgresDatabase,
  runCloudMigrations,
} from "@research-video/db-cloud";
import { pdfProcessor } from "@research-video/media/pdf-documents";
import { LocalTranscriptObjectStore } from "@research-video/storage";
import { backupPilot, restorePilot } from "../../scripts/pilot-data.ts";
import { exportProject } from "../../scripts/pilot-host/project-export.ts";
import { importSyntheticPglite } from "../../scripts/pilot-import-synthetic.ts";
import { pdfFixture } from "../fixtures/pdf-document.ts";
import { savedPageRequest } from "../fixtures/saved-page.ts";

const adminUrl = process.env.VERA904_TEST_PG_ADMIN_URL;
const pgBin = process.env.VERA904_TEST_PG_BIN;
const migrations = new URL(
  "../../packages/db-cloud/migrations/",
  import.meta.url,
);
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const verified = (body: SavedPageRequest): VerifiedSavedPage => ({
  ...body,
  strips: body.strips.map(({ top, height, data }, index) => ({
    top,
    height,
    mimeType: index === 1 ? "image/jpeg" : "image/png",
    bytes: Buffer.from(data, "base64"),
  })),
});
const actor = { userId: randomUUID(), externalSubject: "synthetic:904" };

async function seed(catalog: SharedProjectCatalog) {
  const project = await catalog.createProject(actor, {
    name: "Saved pages " + randomUUID(),
  });
  const captureId = randomUUID();
  await catalog.library.createExtensionCapture(
    actor,
    project.id,
    {
      kind: "page",
      requestId: captureId,
      url: "https://fixture.example/story",
      metadata: { title: "Story" },
    },
    {},
  );
  return { projectId: project.id, captureId };
}

describe.skipIf(!adminUrl || !pgBin)("saved pages on real PostgreSQL", () => {
  let root: string;
  let admin: Pool;
  const names: string[] = [];
  const createDatabase = async (kind = "test") => {
    const name = `vera50_test_904_${kind}_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE DATABASE "${name}"`);
    names.push(name);
    const url = new URL(adminUrl!);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      throw new Error("Disposable loopback PostgreSQL required");
    url.pathname = `/${name}`;
    // The operator tools insist on a password; this cluster trusts any.
    url.password ||= "unused";
    return url.toString();
  };
  beforeAll(async () => {
    process.env.PATH = `${pgBin}:${process.env.PATH ?? ""}`;
    root = await mkdtemp(join(tmpdir(), "vera904-"));
    admin = new Pool({ connectionString: adminUrl, max: 1 });
  });
  afterAll(async () => {
    for (const name of names)
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });

  it("adds the tables without changing a row saved before them", async () => {
    const db = createPostgresDatabase(await createDatabase());
    try {
      const old = join(root, "old-migrations");
      await mkdir(old);
      for (const file of await readdir(migrations))
        if (/^\d{4}_.*\.sql$/u.test(file) && file < "0104")
          await copyFile(new URL(file, migrations), join(old, file));
      await runCloudMigrations(db, old);
      const store = new LocalTranscriptObjectStore(join(root, "old-objects"));
      const catalog = new SharedProjectCatalog(db, store);
      await catalog.registerUser(actor, "Synthetic");
      // Seed the historical project without today's post-0117 create guard.
      const project = { id: randomUUID() };
      await db.query(
        "INSERT INTO projects(id,name,created_by,kind,visibility) VALUES($1,'Old',$2,'shared','invitation_only')",
        [project.id, actor.userId],
      );
      await db.query(
        "INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'owner')",
        [project.id, actor.userId],
      );
      const [source, capture] = [randomUUID(), randomUUID()];
      await db.query(
        "INSERT INTO library_sources(project_id,id,kind) VALUES($1,$2,'web_page')",
        [project.id, source],
      );
      await db.query(
        "INSERT INTO extension_captures(project_id,capture_id,actor_id,kind,request_fingerprint,source_id,page_url) VALUES($1,$2,$3,'page',$4,$5,'https://fixture.example/old')",
        [project.id, capture, actor.userId, "a".repeat(64), source],
      );
      const rows = async () =>
        (
          await db.query<{ captures: object[]; sources: object[] }>(
            "SELECT (SELECT jsonb_agg(to_jsonb(c)) FROM extension_captures c) AS captures,(SELECT jsonb_agg(to_jsonb(s)) FROM library_sources s) AS sources",
          )
        ).rows;
      const before = await rows();
      expect(await runCloudMigrations(db)).toEqual([
        "0104_library_saved_pages",
        "0105_library_saved_page_quotes",
        "0106_pdf_page_representations",
        "0107_project_rename_event",
        "0108_project_state",
        "0109_project_provider_authority",
        "0110_browser_session_revocations",
        "0112_project_release",
        "0113_library_import",
        "0114_batch_submission_receipts",
        "0115_paid_translation_calls",
        "0116_library_audio_transcript_jobs",
        "0117_project_shell_state",
        "0118_discord_account_identities",
        "0118_project_rights_basis",
        "0119_role_change_member_version",
        "0119_translation_estimate_acceptance",
        "0121_project_creation_permission",
        "0122_pdf_preparation",
        "0123_pdf_typed_quote",
        "0124_export_target_worker",
        "0125_capture_topics",
        "0126_source_keyword_text_hits",
        "0127_account_registration_requests",
        "0128_youtube_comments",
        "0129_provider_reservation_pricing",
        "0130_registration_mail_attempts",
        "0131_registration_approval_revision",
        "0135_library_import_attribution",
        "0136_extension_page_notes",
        "0137_clip_footage_confirmations",
      ]);
      // 0136 gives every capture an empty note. Nothing else may differ.
      expect(await rows()).toEqual(
        before.map((row) => ({
          ...row,
          captures: row.captures.map((saved) => ({
            ...saved,
            page_note: null,
          })),
        })),
      );
      const receipt = await catalog.library.getExtensionCapture(
        actor,
        project.id,
        capture,
      );
      expect(receipt.sourceId).toBe(source);
      expect(receipt).not.toHaveProperty("savedPage");
    } finally {
      await db.close();
    }
  }, 60_000);

  it("saves once under competing writers and survives a lost commit answer and a dropped connection", async () => {
    const url = await createDatabase();
    const store = new LocalTranscriptObjectStore(join(root, "race-objects"));
    const db = createPostgresDatabase(url);
    // Fails a chosen COMMIT, after or instead of really committing.
    let fail: "after" | "drop" | undefined;
    const pool = new Pool({ connectionString: url, max: 4 });
    pool.on("error", () => undefined);
    const faulty = new ConnectionAffineDatabase({
      query: (sql: string, values?: unknown[]) => pool.query(sql, values),
      connect: async () => {
        const client: PoolClient = await pool.connect();
        if (!client.listenerCount("error")) client.on("error", () => undefined);
        let inserted = false;
        return {
          query: async (sql: string, values?: unknown[]) => {
            if (sql.includes("INSERT INTO library_saved_page_strips"))
              inserted = true;
            if (sql === "COMMIT" && inserted && fail === "after") {
              await client.query(sql);
              throw new Error("answer lost");
            }
            if (sql === "COMMIT" && inserted && fail === "drop") {
              const { rows } = await client.query(
                "SELECT pg_backend_pid() AS pid",
              );
              await admin.query("SELECT pg_terminate_backend($1)", [
                rows[0].pid,
              ]);
            }
            return client.query(sql, values);
          },
          release: () => client.release(),
        };
      },
    } as unknown as ConstructorParameters<typeof ConnectionAffineDatabase>[0]);
    try {
      await runCloudMigrations(db);
      const catalog = new SharedProjectCatalog(db, store);
      const second = new SharedProjectCatalog(faulty, store);
      await catalog.registerUser(actor, "Synthetic");
      const page = verified(await savedPageRequest());
      const files = (projectId: string) =>
        store.list(`projects/${projectId}/saved-pages/`);

      const same = await seed(catalog);
      const saves = await Promise.all(
        [catalog, second, catalog, second].map((each) =>
          each.library.saveSavedPage(
            actor,
            same.projectId,
            same.captureId,
            page,
          ),
        ),
      );
      expect(new Set(saves.map(({ id }) => id)).size).toBe(1);
      expect(await files(same.projectId)).toHaveLength(4);
      expect(
        (
          await catalog.library.getSavedPageWords(
            actor,
            same.projectId,
            saves[0]!.id,
          )
        ).text.words,
      ).toEqual(page.words);

      const differ = await seed(catalog);
      const other = verified(await savedPageRequest(40));
      const results = await Promise.allSettled([
        catalog.library.saveSavedPage(
          actor,
          differ.projectId,
          differ.captureId,
          page,
        ),
        second.library.saveSavedPage(
          actor,
          differ.projectId,
          differ.captureId,
          other,
        ),
      ]);
      expect(results.map(({ status }) => status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(await files(differ.projectId)).toHaveLength(4);

      const lost = await seed(catalog);
      fail = "after";
      const kept = await second.library.saveSavedPage(
        actor,
        lost.projectId,
        lost.captureId,
        page,
      );
      for (const { index } of kept.strips)
        await catalog.library.getSavedPageStrip(
          actor,
          lost.projectId,
          kept.id,
          index,
        );

      const dropped = await seed(catalog);
      fail = "drop";
      await expect(
        second.library.saveSavedPage(
          actor,
          dropped.projectId,
          dropped.captureId,
          page,
        ),
      ).rejects.toThrow();
      fail = undefined;
      expect(await files(dropped.projectId)).toEqual([]);
      expect(
        (
          await db.query(
            "SELECT 1 FROM library_saved_pages WHERE project_id=$1",
            [dropped.projectId],
          )
        ).rows,
      ).toEqual([]);
      await catalog.library.saveSavedPage(
        actor,
        dropped.projectId,
        dropped.captureId,
        page,
      );
    } finally {
      await pool.end();
      await db.close();
    }
  }, 60_000);

  it("carries words and strips through export, backup and restore, and import", async () => {
    // The import reads an embedded catalog, so the same page starts there.
    const embedded = join(root, "vera50_synthetic_904");
    const objects = join(root, "source-objects");
    const store = new LocalTranscriptObjectStore(objects);
    const body = await savedPageRequest();
    const source = new PGlite(embedded);
    await runCloudMigrations(source);
    const before = new SharedProjectCatalog(source, store);
    await before.registerUser(actor, "Synthetic");
    const { projectId, captureId } = await seed(before);
    const page = await before.library.saveSavedPage(
      actor,
      projectId,
      captureId,
      verified(body),
    );
    const words = { start: 1, end: 4 };
    const quote = await before.library.captureSavedPageQuote(
      actor,
      projectId,
      page.id,
      {
        idempotencyKey: "quote",
        words: { start: 0, end: 0 },
        notes: "",
        topics: [],
      },
    );
    await before.library.updateSavedPageQuote(actor, projectId, quote.id, {
      expectedVersion: quote.version,
      words,
    });
    const link = { itemId: quote.id, savedPageId: page.id, words };
    // An exact PDF page travels the same way, beside the saved web page.
    const pdf = pdfFixture(undefined, false, undefined, undefined, "letter");
    const pdfSource = await before.library.publishPdf(
      actor,
      projectId,
      CreateSourceRequestSchema.parse({
        kind: "pdf",
        idempotencyKey: "pdf",
        bibliography: {},
        details: { pageCount: 3 },
      }),
      3,
      pdf,
    );
    const pdfQuote = await before.library.capturePdfQuote(
      actor,
      projectId,
      pdfSource.id,
      {
        idempotencyKey: "pdf-quote",
        documentSha256: sha(pdf),
        content: {
          text: "The record includes",
          highlight: {
            page: 1,
            rectangles: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.1 }],
          },
        },
        notes: "",
        topics: [],
      },
      (bytes, number) => pdfProcessor.renderPage(bytes, number),
      (bytes, number) => pdfProcessor.inspectPage!(bytes, number),
    );
    const exactPage = await before.library.getPdfQuoteRepresentation(
      actor,
      projectId,
      pdfQuote.id,
      { sourceId: pdfSource.id },
    );
    expect(Buffer.from(exactPage.original.bytes)).toEqual(pdf);
    await source.close();

    const checkPage = async (url: string, objectRoot: string) => {
      const db = createPostgresDatabase(url);
      try {
        const { library } = new SharedProjectCatalog(
          db,
          new LocalTranscriptObjectStore(objectRoot),
        );
        expect(await library.getSavedPage(actor, projectId, page.id)).toEqual(
          page,
        );
        const restoredPage = await library.getPdfQuoteRepresentation(
          actor,
          projectId,
          pdfQuote.id,
          { sourceId: pdfSource.id },
        );
        expect(restoredPage.manifest).toEqual(exactPage.manifest);
        expect(restoredPage.manifestDigest).toBe(exactPage.manifestDigest);
        expect(Buffer.from(restoredPage.original.bytes)).toEqual(pdf);
        const { text } = await library.getSavedPageWords(
          actor,
          projectId,
          page.id,
        );
        expect(text.words).toEqual(body.words);
        expect(text.paragraphs).toEqual(body.paragraphs);
        expect(
          await library.getSavedPageQuote(actor, projectId, quote.id),
        ).toEqual(link);
        for (const [index, strip] of body.strips.entries())
          expect(
            Buffer.from(
              (
                await library.getSavedPageStrip(
                  actor,
                  projectId,
                  page.id,
                  index,
                )
              ).bytes,
            ).toString("base64"),
          ).toBe(strip.data);
      } finally {
        await db.close();
      }
    };

    const importedUrl = await createDatabase("import");
    const importedObjects = join(root, "imported-objects");
    const imported = await importSyntheticPglite(
      embedded,
      objects,
      importedUrl,
      importedObjects,
      join(root, "import-evidence"),
    );
    expect(imported.counts).toMatchObject({
      library_saved_pages: 1,
      library_saved_page_strips: 3,
      library_saved_page_quotes: 1,
      library_pdf_page_representations: 1,
      library_pdf_quote_revisions: 1,
    });
    await checkPage(importedUrl, importedObjects);

    const output = join(root, "exports");
    await mkdir(output);
    const exported = await exportProject(
      {
        pgUrl: importedUrl,
        objectRoot: importedObjects,
        home: join(root, "home"),
        destination: join(root, "unused-backup"),
      },
      projectId,
      output,
    );
    expect(exported.counts.pictures).toBe(3);
    const file = (name: string) => readFile(join(exported.folder, name));
    const details = JSON.parse(
      (await file(`pages/${page.id}.json`)).toString(),
    );
    const { files, ...exportedPage } = details;
    expect(exportedPage).toEqual(page);
    expect(sha(await file(files.words))).toBe(page.words.sha256);
    expect(JSON.parse((await file(files.words)).toString()).words).toEqual(
      body.words,
    );
    expect(files.strips).toHaveLength(3);
    expect(
      JSON.parse((await file(`pages/${page.id}-quotes.json`)).toString()),
    ).toEqual([link]);
    const csv = (await file("pictures.csv")).toString();
    for (const [index, path] of files.strips.entries()) {
      expect((await file(path)).toString("base64")).toBe(
        body.strips[index]!.data,
      );
      expect(csv).toContain(path);
    }
    await file("COMPLETE");
    // A project without one exports as before.
    const db = createPostgresDatabase(importedUrl);
    const plain = await new SharedProjectCatalog(
      db,
      new LocalTranscriptObjectStore(importedObjects),
    ).createProject(actor, { name: "Plain" });
    await db.close();
    const plainExport = await exportProject(
      {
        pgUrl: importedUrl,
        objectRoot: importedObjects,
        home: join(root, "home"),
        destination: join(root, "unused-backup"),
      },
      plain.id,
      output,
    );
    expect((await readdir(plainExport.folder)).sort()).toEqual([
      "COMPLETE",
      "README.txt",
      "library.csv",
      "pictures",
      "pictures.csv",
      "sources.csv",
    ]);

    const backup = join(root, "backup");
    await backupPilot(importedUrl, importedObjects, backup, {
      offline: true,
      apiOrigin: "http://127.0.0.1",
    });
    const manifest = JSON.parse(
      await readFile(join(backup, "manifest.json"), "utf8"),
    );
    expect(manifest.references).toHaveLength(6);
    expect(manifest.tableCounts).toMatchObject({
      library_saved_pages: 1,
      library_saved_page_strips: 3,
      library_saved_page_quotes: 1,
      library_pdf_page_representations: 1,
      library_pdf_quote_revisions: 1,
    });
    const restoredUrl = await createDatabase("restore");
    const restoredObjects = join(root, "restored-objects");
    await restorePilot(backup, restoredUrl, restoredObjects);
    await checkPage(restoredUrl, restoredObjects);
  }, 120_000);
});
