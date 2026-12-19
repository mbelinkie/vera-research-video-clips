import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";
import { runCloudMigrations } from "./index.ts";

it("307 forward migration blocks inactive floors and retires only their pending invitations", async () => {
  const db = new PGlite();
  const directory = mkdtempSync(join(tmpdir(), "vera-307-migration-"));
  const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));
  const filename = "0089_membership_open_join_block.sql";
  try {
    for (const name of readdirSync(migrations)) {
      if (/^\d+_.+\.sql$/u.test(name) && name < filename)
        copyFileSync(join(migrations, name), join(directory, name));
    }
    await runCloudMigrations(db, directory);
    const [owner, inactive, active, outsider] = Array.from({ length: 4 }, () =>
      randomUUID(),
    );
    const project = randomUUID();
    for (const id of [owner, inactive, active, outsider]) {
      await db.query(
        "INSERT INTO users(id,external_subject,display_name,handle,normalized_handle) VALUES($1,$2,$2,$2,$2)",
        [id, "fixture_" + id!.replaceAll("-", "").slice(0, 20)],
      );
    }
    await db.query(
      "INSERT INTO projects(id,name,created_by,kind,visibility) VALUES($1,'Fixture',$2,'shared','open_to_join')",
      [project, owner],
    );
    await db.query(
      "INSERT INTO project_members(project_id,user_id,role,version) VALUES($1,$2,'owner',1),($1,$3,'editor',5)",
      [project, owner, active],
    );
    await db.query(
      "INSERT INTO revoked_project_member_versions(project_id,user_id,last_version) VALUES($1,$2,3),($1,$3,4)",
      [project, inactive, active],
    );
    for (const id of [inactive, active, outsider]) {
      await db.query(
        "INSERT INTO project_invitations(id,project_id,invitee_user_id,inviter_user_id,role,state,version,expires_at,created_at,updated_at) VALUES($1,$2,$3,$4,'editor','pending',1,now()+interval '1 day',now(),now())",
        [randomUUID(), project, id, owner],
      );
    }
    copyFileSync(join(migrations, filename), join(directory, filename));
    expect(await runCloudMigrations(db, directory)).toEqual([
      "0089_membership_open_join_block",
    ]);
    expect(await runCloudMigrations(db, directory)).toEqual([]);
    expect(
      (
        await db.query(
          "SELECT user_id,last_version,open_join_blocked FROM revoked_project_member_versions",
        )
      ).rows,
    ).toEqual(
      expect.arrayContaining([
        { user_id: inactive, last_version: 3, open_join_blocked: true },
        { user_id: active, last_version: 4, open_join_blocked: false },
      ]),
    );
    expect(
      (
        await db.query(
          "SELECT invitee_user_id,state,version FROM project_invitations",
        )
      ).rows,
    ).toEqual(
      expect.arrayContaining([
        { invitee_user_id: inactive, state: "revoked", version: 2 },
        { invitee_user_id: active, state: "pending", version: 1 },
        { invitee_user_id: outsider, state: "pending", version: 1 },
      ]),
    );
    expect(
      (
        await db.query("SELECT version FROM project_members WHERE user_id=$1", [
          active,
        ])
      ).rows,
    ).toEqual([{ version: 5 }]);
  } finally {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
