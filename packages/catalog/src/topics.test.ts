import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { addTopics, normalizeTagName } from "./topics.ts";

it("normalizes surrounding whitespace, case, and Unicode compatibility and canonical equivalents", () => {
  for (const name of [" Café ", "CAFE\u0301", "\u3000Ｃａｆé\u3000"]) {
    expect(normalizeTagName(name)).toBe("café");
  }
  for (const invalid of ["", "  ", "x".repeat(81), "bad\u0000tag"]) {
    expect(() => normalizeTagName(invalid)).toThrow();
  }
  expect(normalizeTagName("X".repeat(80))).toBe("x".repeat(80));
});

it("deduplicates dictionary entries and item associations, scoped to their project", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const owner = randomUUID();
    const project = randomUUID();
    const other = randomUUID();
    const source = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    const now = "2026-01-01T00:00:00Z";
    await db.query(
      "INSERT INTO users(id,external_subject,handle,normalized_handle) VALUES($1,'fixture:topics','topic_owner','topic_owner')",
      [owner],
    );
    for (const [projectId, itemId] of [
      [project, first],
      [other, second],
    ] as const) {
      await db.query(
        "INSERT INTO projects(id,name,created_by) VALUES($1,'Topic fixture',$2)",
        [projectId, owner],
      );
      await db.query(
        "INSERT INTO library_sources(project_id,id,kind) VALUES($1,$2,'offline')",
        [projectId, source],
      );
      await db.query(
        "INSERT INTO library_items(id,project_id,source_id,kind,content,created_by) VALUES($1,$2,$3,'quote','{\"text\":\"Fixture\"}',$4)",
        [itemId, projectId, source, owner],
      );
    }
    await addTopics(
      db,
      false,
      project,
      first,
      [" Café ", "CAFE\u0301", "Ｃａｆé"],
      now,
    );
    await addTopics(db, false, project, first, ["CAFÉ"], now);
    await addTopics(db, false, other, second, ["CAFÉ"], now);
    expect(
      (
        await db.query(
          "SELECT project_id,name,normalized_name FROM clip_tags WHERE project_id=$1",
          [project],
        )
      ).rows,
    ).toEqual([{ project_id: project, name: "Café", normalized_name: "café" }]);
    expect(
      (
        await db.query(
          "SELECT t.project_id,t.normalized_name,l.item_id FROM clip_tags t JOIN library_item_topics l ON t.id=l.tag_id WHERE t.project_id=$1",
          [other],
        )
      ).rows,
    ).toEqual([
      { project_id: other, normalized_name: "café", item_id: second },
    ]);
    expect(
      (
        await db.query(
          "SELECT item_id FROM library_item_topics WHERE project_id=$1",
          [project],
        )
      ).rows,
    ).toEqual([{ item_id: first }]);

    for (const invalid of ["", "  ", "x".repeat(81), "bad\u0000tag"]) {
      await expect(
        addTopics(
          db,
          false,
          project,
          first,
          ["Another valid topic", invalid],
          now,
        ),
      ).rejects.toThrow();
    }
    expect(
      (
        await db.query(
          "SELECT normalized_name FROM clip_tags WHERE project_id=$1",
          [project],
        )
      ).rows,
    ).toEqual([{ normalized_name: "café" }]);
  } finally {
    await db.close();
  }
});
