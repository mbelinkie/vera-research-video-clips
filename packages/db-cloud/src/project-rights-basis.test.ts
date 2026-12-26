import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";

const databases: PGlite[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.close()));
});

async function addProject(database: PGlite) {
  const user = randomUUID();
  const project = randomUUID();
  await database.query(
    `INSERT INTO users (id, external_subject, handle, normalized_handle, display_name)
     VALUES ($1, $2, $3, $3, 'Producer')`,
    [user, `fixture:${user}`, `p_${user.slice(0, 8)}`],
  );
  await database.query(
    "INSERT INTO projects (id, name, created_by) VALUES ($1, 'Rights', $2)",
    [project, user],
  );
  return { project, user };
}

describe("migration 0111 project rights basis", () => {
  it("leaves existing projects and exports unconfirmed and otherwise unchanged", async () => {
    const database = new PGlite();
    databases.push(database);
    // Only the parts of the older schema this migration touches.
    await database.exec(`
      CREATE TABLE users (id uuid PRIMARY KEY);
      CREATE TABLE projects (id uuid PRIMARY KEY, name text);
      CREATE TABLE export_requests (id uuid PRIMARY KEY, job_id uuid,
        clip_id uuid, project_id uuid, mode text, video_snapshot jsonb,
        selection_snapshot jsonb, source_language_class text,
        subtitle_tracks_snapshot jsonb, preset_snapshot jsonb,
        source_rights_snapshot jsonb, resolved_settings_snapshot jsonb,
        requested_by uuid, retry_of_request_id uuid, retry_ordinal integer,
        retry_idempotency_key text, request_origin text);
      CREATE FUNCTION reject_logged_export_request_identity_update()
        RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'immutable'; END; $$;
      CREATE FUNCTION guard_project_content()
        RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$;
      CREATE TRIGGER export_requests_identity_snapshots_immutable
        BEFORE UPDATE OF job_id ON export_requests FOR EACH ROW
        EXECUTE FUNCTION reject_logged_export_request_identity_update();`);
    const project = randomUUID();
    const request = randomUUID();
    await database.query("INSERT INTO projects VALUES ($1, 'Older')", [
      project,
    ]);
    await database.query(
      "INSERT INTO export_requests (id, project_id, mode) VALUES ($1, $2, 'logged')",
      [request, project],
    );
    await database.exec(
      await readFile(
        new URL("../migrations/0111_project_rights_basis.sql", import.meta.url),
        "utf8",
      ),
    );
    expect((await database.query("SELECT * FROM projects")).rows).toEqual([
      { id: project, name: "Older", rights_basis_version: 0 },
    ]);
    expect(
      (
        await database.query(
          "SELECT id, project_id, mode, rights_basis_version FROM export_requests",
        )
      ).rows,
    ).toEqual([
      {
        id: request,
        project_id: project,
        mode: "logged",
        rights_basis_version: null,
      },
    ]);
    expect(
      (await database.query("SELECT * FROM project_rights_bases")).rows,
    ).toEqual([]);
    await expect(
      database.query("UPDATE export_requests SET rights_basis_version = 1"),
    ).rejects.toThrow("immutable");
  });

  it("keeps history append-only, yet lets a deleted project take it along", async () => {
    const database = await createMigratedCloudTestDatabase();
    databases.push(database);
    const { project, user } = await addProject(database);
    const add = (version: number, basis: string) =>
      database.query(
        "INSERT INTO project_rights_bases VALUES ($1, $2, $3, $4, now())",
        [project, version, basis, user],
      );
    await add(1, "fair_use");
    await expect(add(1, "permission_on_file")).rejects.toThrow("duplicate key");
    await expect(add(0, "fair_use")).rejects.toThrow("check constraint");
    await expect(add(2, "because")).rejects.toThrow("check constraint");
    for (const statement of [
      "UPDATE project_rights_bases SET confirmed_at = now()",
      "DELETE FROM project_rights_bases",
    ])
      await expect(database.query(statement)).rejects.toThrow("append-only");
    await expect(
      database.query("UPDATE projects SET rights_basis_version = -1"),
    ).rejects.toThrow("check constraint");
    await database.query("DELETE FROM projects WHERE id = $1", [project]);
    expect(
      (await database.query("SELECT * FROM project_rights_bases")).rows,
    ).toEqual([]);
  });
});
