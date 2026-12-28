import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { runCloudMigrations } from "./index.ts";

it("adds PDF assets without rewriting existing records and scopes page references", async () => {
  const db = new PGlite();
  const directory = mkdtempSync(join(tmpdir(), "vera-pdf-migration-"));
  const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));
  const filename = "0086_library_pdf_assets.sql";
  try {
    for (const name of readdirSync(migrations)) {
      if (/^\d+_.+\.sql$/u.test(name) && name < filename)
        copyFileSync(join(migrations, name), join(directory, name));
    }
    await runCloudMigrations(db, directory);
    const user = randomUUID();
    const project = randomUUID();
    const otherProject = randomUUID();
    const source = randomUUID();
    const oldQuote = randomUUID();
    await db.query(
      "INSERT INTO users(id,external_subject,display_name,handle,normalized_handle) VALUES($1,'fixture:85','PDF fixture','fixture85','fixture85')",
      [user],
    );
    for (const id of [project, otherProject]) {
      await db.query(
        "INSERT INTO projects(id,name,created_by) VALUES($1,'PDF fixture',$2)",
        [id, user],
      );
      await db.query(
        "INSERT INTO library_sources(project_id,id,kind,details) VALUES($1,$2,'pdf','{\"pageCount\":2}')",
        [id, source],
      );
    }
    const originalContent = {
      text: "  exact old quote\n",
      highlight: {
        page: 1,
        rectangles: [{ x: 0, y: 0, width: 0.1, height: 0.1 }],
      },
    };
    await db.query(
      "INSERT INTO library_items(id,project_id,source_id,kind,content,created_by) VALUES($1,$2,$3,'quote',$4,$5)",
      [oldQuote, project, source, JSON.stringify(originalContent), user],
    );
    copyFileSync(join(migrations, filename), join(directory, filename));
    expect(await runCloudMigrations(db, directory)).toEqual([
      "0086_library_pdf_assets",
    ]);
    expect(await runCloudMigrations(db, directory)).toEqual([]);
    expect(
      (
        await db.query(
          "SELECT content,pdf_page_number FROM library_items WHERE id=$1",
          [oldQuote],
        )
      ).rows,
    ).toEqual([{ content: originalContent, pdf_page_number: null }]);
    expect(
      (
        await db.query(
          "SELECT details FROM library_sources WHERE project_id=$1 AND id=$2",
          [project, source],
        )
      ).rows,
    ).toEqual([{ details: { pageCount: 2 } }]);
    const sha = "a".repeat(64);
    const document = (projectId: string, pageCount: number, version: string) =>
      db.query(
        "INSERT INTO library_pdf_documents(project_id,source_id,page_count,object_key,object_version_id,sha256,byte_size) VALUES($1,$2,$3,'doc',$4,$5,10)",
        [projectId, source, pageCount, version, sha],
      );
    await expect(document(project, 0, "v1")).rejects.toMatchObject({
      code: "23514",
    });
    await expect(document(project, 2, "")).rejects.toMatchObject({
      code: "23514",
    });
    await document(project, 2, "v1");
    await expect(document(project, 2, "v2")).rejects.toMatchObject({
      code: "23505",
    });
    const page = (projectId: string) =>
      db.query(
        "INSERT INTO library_pdf_pages(project_id,source_id,page_number,object_key,object_version_id,sha256,byte_size) VALUES($1,$2,1,'page','v1',$3,10)",
        [projectId, source, sha],
      );
    await expect(page(otherProject)).rejects.toMatchObject({ code: "23503" });
    await page(project);
    await expect(page(project)).rejects.toMatchObject({ code: "23505" });
    const quote = (projectId: string, pageNumber: number) =>
      db.query(
        "INSERT INTO library_items(id,project_id,source_id,kind,content,created_by,pdf_page_number) VALUES($1,$2,$3,'quote',$4,$5,$6)",
        [
          randomUUID(),
          projectId,
          source,
          JSON.stringify(originalContent),
          user,
          pageNumber,
        ],
      );
    await expect(quote(otherProject, 1)).rejects.toMatchObject({
      code: "23503",
    });
    await expect(quote(project, 2)).rejects.toMatchObject({ code: "23514" });
    await quote(project, 1);
  } finally {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);

it("adds exact PDF pages to a catalog that already has saved web pages, without changing either", async () => {
  const db = new PGlite();
  const directory = mkdtempSync(join(tmpdir(), "vera-pdf-page-migration-"));
  const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));
  const filename = "0106_pdf_page_representations.sql";
  try {
    for (const name of readdirSync(migrations))
      if (/^\d+_.+\.sql$/u.test(name) && name < filename)
        copyFileSync(join(migrations, name), join(directory, name));
    expect(await runCloudMigrations(db, directory)).toContain(
      "0104_library_saved_pages",
    );
    const [user, project, pdf, web, quote, savedPage] = Array.from(
      { length: 6 },
      () => randomUUID(),
    );
    const sha = "a".repeat(64);
    await db.query(
      "INSERT INTO users(id,external_subject,display_name,handle,normalized_handle) VALUES($1,'fixture:744','PDF fixture','fixture744','fixture744')",
      [user],
    );
    await db.query(
      "INSERT INTO projects(id,name,created_by) VALUES($1,'PDF fixture',$2)",
      [project, user],
    );
    await db.query(
      "INSERT INTO library_sources(project_id,id,kind,details) VALUES($1,$2,'pdf','{\"pageCount\":2}'),($1,$3,'web_page','{}')",
      [project, pdf, web],
    );
    await db.query(
      "INSERT INTO library_pdf_documents(project_id,source_id,page_count,object_key,object_version_id,sha256,byte_size) VALUES($1,$2,2,'doc','v1',$3,10)",
      [project, pdf, sha],
    );
    await db.query(
      "INSERT INTO library_pdf_pages(project_id,source_id,page_number,object_key,object_version_id,sha256,byte_size) VALUES($1,$2,1,'page','v1',$3,10)",
      [project, pdf, sha],
    );
    await db.query(
      "INSERT INTO library_items(id,project_id,source_id,kind,content,created_by,pdf_page_number) VALUES($1,$2,$3,'quote',$4,$5,1)",
      [
        quote,
        project,
        pdf,
        JSON.stringify({
          text: "old quote",
          highlight: {
            page: 1,
            rectangles: [{ x: 0, y: 0, width: 0.1, height: 0.1 }],
          },
        }),
        user,
      ],
    );
    await db.query(
      `INSERT INTO library_saved_pages(project_id,saved_page_id,source_id,capture_id,contract_version,content_sha256,
         viewport_width,document_height,scale,raster_width,raster_height,strip_count,word_count,warnings,
         object_key,object_version_id,sha256,byte_size,saved_by,saved_at)
       VALUES($1,$2,$3,$4,1,$5,640,800,1,640,800,1,0,'[]','words','v1',$5,10,$6,now())`,
      [project, savedPage, web, randomUUID(), sha, user],
    );
    await db.query(
      "INSERT INTO library_saved_page_strips(project_id,saved_page_id,strip_index,top,width,height,mime_type,object_key,object_version_id,sha256,byte_size) VALUES($1,$2,0,0,640,800,'image/png','strip','v1',$3,10)",
      [project, savedPage, sha],
    );
    const tables = [
      "library_sources",
      "library_items",
      "library_pdf_documents",
      "library_pdf_pages",
      "library_saved_pages",
      "library_saved_page_strips",
    ];
    const snapshot = async () => {
      const rows: Record<string, unknown> = {};
      for (const table of tables)
        rows[table] = (
          await db.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t`)
        ).rows;
      return rows;
    };
    const before = await snapshot();
    copyFileSync(join(migrations, filename), join(directory, filename));
    expect(await runCloudMigrations(db, directory)).toEqual([
      "0106_pdf_page_representations",
    ]);
    expect(await runCloudMigrations(db, directory)).toEqual([]);
    expect(await snapshot()).toEqual(before);
    // An old quote never gains an exact page after the fact.
    for (const table of [
      "library_pdf_page_representations",
      "library_pdf_quote_revisions",
    ])
      expect((await db.query(`SELECT 1 FROM ${table}`)).rows).toEqual([]);
    const represent = (sourceId: string, page: number) =>
      db.query(
        `INSERT INTO library_pdf_page_representations(project_id,source_id,page_number,capture_id,raster_artifact_id,
           pdf_artifact_id,document_version_id,picture_version_id,document_sha256,picture_sha256,geometry,profile)
         VALUES($1,$2,$3,$4,$5,$6,'v1','v1',$7,$7,'{}','{}')`,
        [
          project,
          sourceId,
          page,
          randomUUID(),
          randomUUID(),
          randomUUID(),
          sha,
        ],
      );
    await expect(represent(pdf!, 2)).rejects.toMatchObject({ code: "23503" });
    await expect(represent(web!, 1)).rejects.toMatchObject({ code: "23503" });
    await represent(pdf!, 1);
    await expect(represent(pdf!, 1)).rejects.toMatchObject({ code: "23505" });
  } finally {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);

it("backfills retained PDF pages only, leaves old evidence alone, and queues new documents atomically", async () => {
  const db = new PGlite();
  const directory = mkdtempSync(
    join(tmpdir(), "vera-pdf-preparation-migration-"),
  );
  const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));
  const filename = "0122_pdf_preparation.sql";
  try {
    for (const name of readdirSync(migrations))
      if (/^\d+_.+\.sql$/u.test(name) && name < filename)
        copyFileSync(join(migrations, name), join(directory, name));
    await runCloudMigrations(db, directory);
    const [owner, project, retained, legacy, newSource] = Array.from(
      { length: 5 },
      () => randomUUID(),
    );
    const sha = "a".repeat(64);
    await db.query(
      "INSERT INTO users(id,external_subject,handle,normalized_handle) VALUES($1,'fixture:prep-migration','prep_migration','prep_migration')",
      [owner],
    );
    await db.query(
      "INSERT INTO projects(id,name,created_by) VALUES($1,'PDF migration fixture',$2)",
      [project, owner],
    );
    for (const source of [retained, legacy, newSource])
      await db.query(
        "INSERT INTO library_sources(project_id,id,kind,details) VALUES($1,$2,'pdf','{\"pageCount\":2}')",
        [project, source],
      );
    const document = (source: string) =>
      db.query(
        "INSERT INTO library_pdf_documents(project_id,source_id,page_count,object_key,object_version_id,sha256,byte_size) VALUES($1,$2,2,'doc','v1',$3,10)",
        [project, source, sha],
      );
    await document(retained!);
    await db.query(
      "INSERT INTO library_pdf_pages(project_id,source_id,page_number,object_key,object_version_id,sha256,byte_size) VALUES($1,$2,1,'page','v1',$3,10)",
      [project, retained, sha],
    );
    const original = (await db.query("SELECT * FROM library_pdf_pages")).rows;
    copyFileSync(join(migrations, filename), join(directory, filename));
    expect(await runCloudMigrations(db, directory)).toEqual([
      "0122_pdf_preparation",
    ]);
    expect(
      (
        await db.query(
          "SELECT source_id,page_number,state FROM library_pdf_preparation ORDER BY page_number",
        )
      ).rows,
    ).toEqual(
      [1, 2].map((page_number) => ({
        source_id: retained,
        page_number,
        state: "queued",
      })),
    );
    expect((await db.query("SELECT * FROM library_pdf_pages")).rows).toEqual(
      original,
    );
    await document(newSource!);
    expect(
      (
        await db.query(
          "SELECT page_number FROM library_pdf_preparation WHERE source_id=$1 ORDER BY page_number",
          [newSource],
        )
      ).rows,
    ).toEqual([{ page_number: 1 }, { page_number: 2 }]);
    await expect(
      db.query(
        "UPDATE library_pdf_preparation SET document_sha256=$2 WHERE source_id=$1",
        [newSource, "b".repeat(64)],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      db.query(
        "UPDATE library_pdf_preparation SET state='ready-text' WHERE source_id=$1",
        [newSource],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await runCloudMigrations(db, directory)).toEqual([]);
  } finally {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);
