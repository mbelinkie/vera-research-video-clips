import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("adds enrollment without rewriting historical requests or weakening terminal and dedup constraints", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE users(id uuid PRIMARY KEY, external_subject text NOT NULL UNIQUE);
      CREATE TABLE projects(id uuid PRIMARY KEY);
      CREATE TABLE project_governance_commands(actor_user_id uuid, idempotency_key text,
        PRIMARY KEY(actor_user_id,idempotency_key));
    `);
    const migration = (name: string) =>
      readFile(
        new URL("../migrations/" + name + ".sql", import.meta.url),
        "utf8",
      );
    await db.exec(await migration("0127_account_registration_requests"));
    const owner = randomUUID();
    const project = randomUUID();
    const legacy = randomUUID();
    const pending = randomUUID();
    const mail = randomUUID();
    const created = "2026-12-29T00:00:00Z";
    const expires = "2027-01-05T00:00:00Z";
    await db.query("INSERT INTO users VALUES ($1,'fixture:owner')", [owner]);
    await db.query("INSERT INTO projects VALUES ($1)", [project]);
    await db.query(
      `INSERT INTO account_registration_requests(id,email,display_name,state,created_at,decided_at,approval,admitted_subject,approval_mail_sent)
       VALUES ($1,'old@example.test','Old','approved',$2,$2,'{"projects":[],"canStartProjects":true}','fixture:old',true)`,
      [legacy, created],
    );
    await db.query(
      "INSERT INTO account_registration_requests(id,email,display_name,created_at) VALUES ($1,'pending@example.test','Pending',$2)",
      [pending, created],
    );
    await db.query(
      "INSERT INTO account_registration_mail(id,kind,request_id,email,created_at,sent_at) VALUES ($1,'approval',$2,'old@example.test',$3,$3)",
      [mail, legacy, created],
    );
    await db.query(
      "INSERT INTO account_registration_password_links(request_id,token_hash,expires_at) VALUES ($1,$2,$3)",
      [legacy, "b".repeat(64), expires],
    );
    const snapshot = async () => {
      const result = [];
      for (const table of [
        "account_registration_requests",
        "account_registration_mail",
        "account_registration_password_links",
      ])
        result.push(
          (await db.query("SELECT * FROM " + table + " ORDER BY 1")).rows,
        );
      return result;
    };
    const before = await snapshot();
    await db.exec(await migration("0128_project_enrollment"));
    expect(await snapshot()).toEqual(before);
    expect(
      (await db.query("SELECT policy,version FROM project_enrollment_policy"))
        .rows,
    ).toEqual([{ policy: "owner", version: 1 }]);
    await expect(
      db.query(
        "INSERT INTO account_registration_requests(id,email,display_name,created_at) VALUES ($1,'pending@example.test','Duplicate',$2)",
        [randomUUID(), created],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    const id = randomUUID();
    const insert = (
      newId: string,
      role: string,
      key: string,
      digest: string,
      subject: string | null = null,
    ) =>
      db.query(
        `INSERT INTO project_enrollment_invitations
       (id,project_id,inviter_user_id,role,target_kind,target,idempotency_key,state,token_hash,discord_subject,proof_at,created_at,expires_at,updated_at)
       VALUES ($1,$2,$3,$4,'discord','jordan.okafor',$5,'awaiting_approval',$6,$7,CASE WHEN $7::text IS NULL THEN NULL ELSE $8::timestamptz END,$8,$9,$8)`,
        [newId, project, owner, role, key, digest, subject, created, expires],
      );
    await insert(id, "researcher", "first", "a".repeat(64));
    await expect(
      insert(randomUUID(), "owner", "bad", "c".repeat(64)),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      insert(
        randomUUID(),
        "editor",
        "bad-subject",
        "d".repeat(64),
        "discord:18446744073709551616",
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      insert(randomUUID(), "researcher", "second", "c".repeat(64)),
    ).rejects.toMatchObject({ code: "23505" });
    await expect(
      db.query(
        "UPDATE project_enrollment_invitations SET role='editor',version=2 WHERE id=$1",
        [id],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      db.query(
        "UPDATE project_enrollment_invitations SET state='consumed',consumed_user_id=$2,approved_at=$3,version=2 WHERE id=$1",
        [id, owner, created],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await db.query(
      "UPDATE project_enrollment_invitations SET state='cancelled',version=2 WHERE id=$1",
      [id],
    );
    await expect(
      db.query(
        "UPDATE project_enrollment_invitations SET state='approved',approved_at=$2,version=3 WHERE id=$1",
        [id, created],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await insert(randomUUID(), "researcher", "third", "c".repeat(64));

    const discordRequest = randomUUID();
    await db.query(
      "INSERT INTO discord_registration_requests(id,discord_subject,username,observed_at,created_at) VALUES ($1,'discord:123','jordan.okafor',$2,$2)",
      [discordRequest, created],
    );
    await expect(
      db.query(
        "INSERT INTO discord_registration_requests(id,discord_subject,username,observed_at,created_at) VALUES ($1,'discord:123','renamed',$2,$2)",
        [randomUUID(), created],
      ),
    ).rejects.toMatchObject({ code: "23505" });
    await expect(
      db.query(
        "UPDATE discord_registration_requests SET state='approved',approval='{}',admitted_user_id=$2,decided_at=$3 WHERE id=$1",
        [discordRequest, owner, created],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await db.query(
      "INSERT INTO project_enrollment_mail(id,kind,discord_request_id,created_at) VALUES ($1,'owner_alert',$2,$3)",
      [randomUUID(), discordRequest, created],
    );
    await expect(
      db.query(
        "INSERT INTO project_enrollment_mail(id,kind,discord_request_id,recipient_email,created_at) VALUES ($1,'owner_alert',$2,'fake@example.test',$3)",
        [randomUUID(), discordRequest, created],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      db.query(
        "INSERT INTO project_enrollment_mail(id,kind,discord_request_id,created_at) VALUES ($1,'owner_alert',$2,$3)",
        [randomUUID(), discordRequest, created],
      ),
    ).rejects.toMatchObject({ code: "23505" });
    expect(await snapshot()).toEqual(before);
  } finally {
    await db.close();
  }
});
