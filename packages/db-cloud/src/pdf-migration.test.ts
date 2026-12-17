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
