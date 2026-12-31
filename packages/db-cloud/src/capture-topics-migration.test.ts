import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { runCloudMigrations } from "./index.ts";

it("adds topic associations without changing historical sources, moments or Library items", async () => {
  const db = new PGlite();
  const dir = await mkdtemp(join(tmpdir(), "vera947-migrations-"));
  const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));
  try {
    for (const name of await readdir(migrations)) {
      if (/^\d+_.+\.sql$/u.test(name) && name < "0125_")
        await copyFile(join(migrations, name), join(dir, name));
    }
    await runCloudMigrations(db, dir);
    const user = randomUUID();
    const project = randomUUID();
    const source = randomUUID();
    const moment = randomUUID();
    const item = randomUUID();
    const tag = randomUUID();
    await db.query(
      "INSERT INTO users(id,external_subject,display_name,handle,normalized_handle) VALUES($1,'fixture:947','Fixture','fixture947','fixture947')",
      [user],
    );
    await db.query(
      "INSERT INTO projects(id,name,created_by) VALUES($1,'Synthetic project',$2)",
      [project, user],
    );
    await db.query(
      "INSERT INTO library_sources(project_id,id,kind) VALUES($1,$2,'youtube')",
      [project, source],
    );
    await db.query(
      "INSERT INTO youtube_source_moments(id,project_id,source_id,timecode_ms,note,created_by,created_at) VALUES($1,$2,$3,1000,'Old moment',$4,now())",
      [moment, project, source, user],
    );
    await db.query(
      "INSERT INTO library_items(id,project_id,source_id,kind,content,created_by) VALUES($1,$2,$3,'quote',$4,$5)",
      [item, project, source, JSON.stringify({ text: "Old quote" }), user],
    );
    await db.query(
      "INSERT INTO clip_tags(id,project_id,name,normalized_name,created_at) VALUES($1,$2,'Old tag','old tag',now())",
      [tag, project],
    );
    await db.query(
      "INSERT INTO library_item_topics(project_id,item_id,tag_id) VALUES($1,$2,$3)",
      [project, item, tag],
    );
    const snapshot = async () => {
      const rows = [];
      for (const table of [
        "library_sources",
        "youtube_source_moments",
        "library_items",
        "library_item_topics",
        "clip_tags",
      ])
        rows.push((await db.query("SELECT * FROM " + table)).rows);
      return rows;
    };
    const before = await snapshot();
    expect(await runCloudMigrations(db)).toEqual([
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
    expect(await snapshot()).toEqual(before);
    expect(
      (await db.query("SELECT * FROM library_source_topics")).rows,
    ).toEqual([]);
    expect(
      (await db.query("SELECT * FROM youtube_source_moment_topics")).rows,
    ).toEqual([]);
    await db.query(
      "INSERT INTO library_source_topics(project_id,source_id,tag_id,used_at) VALUES($1,$2,$3,now())",
      [project, source, tag],
    );
    await db.query(
      "INSERT INTO youtube_source_moment_topics(project_id,moment_id,tag_id,used_at) VALUES($1,$2,$3,now())",
      [project, moment, tag],
    );
    const other = randomUUID();
    const otherTag = randomUUID();
    await db.query(
      "INSERT INTO projects(id,name,created_by) VALUES($1,'Other project',$2)",
      [other, user],
    );
    await db.query(
      "INSERT INTO clip_tags(id,project_id,name,normalized_name,created_at) VALUES($1,$2,'Foreign tag','foreign tag',now())",
      [otherTag, other],
    );
    await expect(
      db.query(
        "INSERT INTO library_source_topics(project_id,source_id,tag_id,used_at) VALUES($1,$2,$3,now())",
        [project, source, otherTag],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      db.query(
        "INSERT INTO youtube_source_moment_topics(project_id,moment_id,tag_id,used_at) VALUES($1,$2,$3,now())",
        [project, moment, otherTag],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    // A valid tag from another project cannot point to this project's parent.
    await expect(
      db.query(
        "INSERT INTO library_source_topics(project_id,source_id,tag_id,used_at) VALUES($1,$2,$3,now())",
        [other, source, otherTag],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      db.query(
        "INSERT INTO youtube_source_moment_topics(project_id,moment_id,tag_id,used_at) VALUES($1,$2,$3,now())",
        [other, moment, otherTag],
      ),
    ).rejects.toMatchObject({ code: "23503" });
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
