import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { expect, it, vi } from "vitest";
import { asCloudDatabase } from "../../db-cloud/src/index.ts";
import {
  AccountRegistrationRequests,
  RegistrationApprovalSchema,
  RegistrationRequestSchema,
} from "./account-registration.ts";

it("normalizes addresses and rejects spoofed fields, duplicate projects and privileged roles", () => {
  const id = randomUUID();
  expect(
    RegistrationRequestSchema.parse({
      displayName: " Ada ",
      email: " ADA@example.test ",
    }),
  ).toEqual({
    displayName: "Ada",
    email: "ada@example.test",
    note: "",
  });
  expect(
    RegistrationRequestSchema.safeParse({
      displayName: "Ada",
      email: "ada@example.test",
      invitedBy: id,
    }).success,
  ).toBe(false);
  for (const approval of [
    { projects: [], canStartProjects: false },
    { projects: [{ projectId: id, role: "owner" }], canStartProjects: true },
    {
      projects: [
        { projectId: id, role: "researcher" },
        { projectId: id.toUpperCase(), role: "viewer" },
      ],
      canStartProjects: false,
    },
  ])
    expect(RegistrationApprovalSchema.safeParse(approval).success).toBe(false);
  expect(
    RegistrationApprovalSchema.safeParse({
      projects: [],
      canStartProjects: true,
    }).success,
  ).toBe(true);
});

it("persists requests without account writes, limits repeats, gates owner decisions, and freezes failed approvals", async () => {
  const db = new PGlite();
  try {
    // Small SQL fixture mirrors only the existing referenced catalog columns;
    // apply the actual new migration, not a hand-written version of it.
    await db.exec(`
      CREATE TABLE users(id uuid PRIMARY KEY, external_subject text NOT NULL UNIQUE,
        admission_disabled boolean NOT NULL DEFAULT false, profile_pending boolean NOT NULL DEFAULT false);
      CREATE TABLE projects(id uuid PRIMARY KEY, kind text NOT NULL, state text NOT NULL);
      CREATE TABLE project_members(project_id uuid REFERENCES projects(id),
        user_id uuid REFERENCES users(id), role text NOT NULL, PRIMARY KEY(project_id,user_id));
      CREATE TABLE verified_member_emails(user_id uuid PRIMARY KEY REFERENCES users(id), email text);
    `);
    for (const migration of [
      "0127_account_registration_requests.sql",
      "0130_registration_mail_attempts.sql",
      "0131_registration_approval_revision.sql",
    ]) {
      await db.exec(
        await readFile(
          new URL(`../../db-cloud/migrations/${migration}`, import.meta.url),
          "utf8",
        ),
      );
    }
    const owner = {
      userId: randomUUID(),
      externalSubject: "cognito:fixture#owner",
    };
    const other = {
      userId: randomUUID(),
      externalSubject: "cognito:fixture#other",
    };
    for (const actor of [owner, other])
      await db.query("INSERT INTO users(id,external_subject) VALUES ($1,$2)", [
        actor.userId,
        actor.externalSubject,
      ]);
    await db.query("INSERT INTO verified_member_emails VALUES ($1,$2)", [
      other.userId,
      "known@example.test",
    ]);
    const project = randomUUID();
    const otherProject = randomUUID();
    for (const id of [project, otherProject])
      await db.query("INSERT INTO projects VALUES ($1,'shared','active')", [
        id,
      ]);
    await db.query(
      "INSERT INTO project_members VALUES ($1,$2,'owner'),($3,$4,'owner')",
      [project, owner.userId, otherProject, other.userId],
    );
    let now = Date.parse("2026-01-01T00:00:00Z");
    const requests = new AccountRegistrationRequests(
      asCloudDatabase(db),
      owner.externalSubject,
      () => new Date(now),
    );
    const input = { displayName: "New person", email: "New@example.test" };
    const accepted = await requests.submit(input, "source");
    expect(accepted.kind).toBe("new");
    if (accepted.kind !== "new") throw new Error("Expected new request");
    const { id } = accepted;
    expect(
      await requests.submit(
        { ...input, email: "new@EXAMPLE.test" },
        "other-source",
      ),
    ).toEqual({ kind: "limited" });
    expect(
      await requests.submit(
        { ...input, email: "known@example.test" },
        "source",
      ),
    ).toMatchObject({ kind: "known" });
    now += 3_600_001;
    expect(await requests.submit(input, "source")).toMatchObject({
      kind: "waiting",
    });
    expect((await db.query("SELECT id FROM users")).rows).toHaveLength(2);
    expect((await db.query("SELECT * FROM project_members")).rows).toHaveLength(
      2,
    );
    expect(await requests.list(owner)).toMatchObject([
      { id, state: "pending", email: "new@example.test" },
    ]);
    const choices = {
      projects: [{ projectId: project, role: "researcher" }],
      canStartProjects: false,
    };
    for (const attempt of [
      () => requests.list(other),
      () => requests.get(other, id),
      () => requests.pendingMail(other),
      () => requests.list({ ...owner, userId: other.userId }),
      () => requests.decline(other, id),
      () => requests.prepareApproval(other, id, choices),
      () =>
        requests.prepareApproval(owner, id, {
          ...choices,
          projects: [{ projectId: otherProject, role: "researcher" }],
        }),
    ])
      await expect(attempt()).rejects.toMatchObject({ statusCode: 403 });
    const intent = await requests.prepareApproval(owner, id, choices);
    expect(intent).toMatchObject({ state: "approving" });
    await expect(
      requests.prepareApproval(owner, id, {
        ...choices,
        canStartProjects: true,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(requests.decline(owner, id)).rejects.toMatchObject({
      statusCode: 409,
    });
    const failed = vi.fn(async () => {
      throw new Error("simulated admission failure");
    });
    await expect(
      requests.finishApproval(
        owner,
        id,
        intent.revision,
        "cognito:fixture#new",
        failed,
      ),
    ).rejects.toThrow("simulated admission failure");
    expect(await requests.list(owner)).toMatchObject([
      { id, state: "approving", approval: choices },
    ]);
    const admittedSubject = "cognito:fixture#new";
    const admittedId = randomUUID();
    const admit = vi.fn(async () => {
      await db.query("INSERT INTO users(id,external_subject) VALUES ($1,$2)", [
        admittedId,
        admittedSubject,
      ]);
    });
    await expect(
      requests.finishApproval(
        other,
        id,
        intent.revision,
        "cognito:fixture#new",
        admit,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      await requests.finishApproval(
        owner,
        id,
        intent.revision,
        "cognito:fixture#new",
        admit,
      ),
    ).toMatchObject({ state: "approved" });
    expect(
      await requests.finishApproval(
        owner,
        id,
        intent.revision,
        "cognito:fixture#new",
        admit,
      ),
    ).toMatchObject({ state: "approved" });
    expect(admit).toHaveBeenCalledTimes(1);
    await expect(
      requests.finishApproval(
        owner,
        id,
        intent.revision,
        "cognito:fixture#different",
        admit,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await requests.list(owner)).toMatchObject([
      { id, state: "approved", approvalMailSent: false },
    ]);
    const mail = await requests.pendingMail(owner);
    expect(mail.filter((m) => m.kind === "approval")).toHaveLength(1);
    expect(mail.filter((m) => m.kind === "owner_alert")).toHaveLength(1);
    expect(mail.filter((m) => m.kind === "acknowledgement")).toHaveLength(3);
    let token = "";
    await requests.deliverMail(
      owner,
      mail.find((m) => m.kind === "approval")!,
      async (link) => {
        expect(await requests.list(owner)).toHaveLength(1);
        token = link!;
        return "sent";
      },
    );
    expect(await requests.list(owner)).toEqual([]);
    const passwordSetter = vi.fn(async () => {});
    await expect(
      requests.choosePassword(
        "a".repeat(43),
        "syntheticPassword",
        passwordSetter,
      ),
    ).rejects.toMatchObject({ statusCode: 410 });
    await db.query("UPDATE users SET admission_disabled=true WHERE id=$1", [
      admittedId,
    ]);
    await expect(
      requests.choosePassword(token, "syntheticPassword", passwordSetter),
    ).rejects.toMatchObject({ statusCode: 410 });
    await db.query("UPDATE users SET admission_disabled=false WHERE id=$1", [
      admittedId,
    ]);
    await db.query(
      "UPDATE account_registration_password_links SET expires_at=$1 WHERE request_id=$2",
      [new Date(now).toISOString(), id],
    );
    await expect(
      requests.choosePassword(token, "syntheticPassword", passwordSetter),
    ).rejects.toMatchObject({ statusCode: 410 });
    expect(passwordSetter).not.toHaveBeenCalled();
    await db.query(
      "UPDATE account_registration_password_links SET expires_at=$1 WHERE request_id=$2",
      [new Date(now + 7 * 24 * 3_600_000).toISOString(), id],
    );
    await requests.choosePassword(token, "syntheticPassword", passwordSetter);
    await expect(
      requests.choosePassword(token, "syntheticPassword", passwordSetter),
    ).rejects.toMatchObject({ statusCode: 410 });
    expect(passwordSetter).toHaveBeenCalledTimes(1);
    expect(passwordSetter).toHaveBeenCalledWith({
      requestId: id,
      subject: admittedSubject,
      email: "new@example.test",
      password: "syntheticPassword",
    });
    const declined = await requests.submit(
      { displayName: "Declined", email: "declined@example.test" },
      "source",
    );
    if (declined.kind !== "new") throw new Error("Expected new request");
    const beforeDecline = await requests.pendingMail(owner);
    expect(await requests.decline(owner, declined.id)).toMatchObject({
      state: "declined",
    });
    expect(await requests.pendingMail(owner)).toEqual(beforeDecline);
    now += 3_600_001;
    expect(
      await requests.submit(
        { displayName: "Declined", email: "declined@example.test" },
        "source",
      ),
    ).toMatchObject({ kind: "new" });
    for (let i = 0; i < 4; i++)
      expect(
        await requests.submit(
          { displayName: "Other", email: `other${i}@example.test` },
          "source",
        ),
      ).toMatchObject({ kind: "new" });
    expect(
      await requests.submit(
        { displayName: "Other", email: "another@example.test" },
        "source",
      ),
    ).toEqual({ kind: "limited" });
    // The deployment-wide cap also applies to otherwise fresh addresses and sources.
    await db.query(
      "INSERT INTO account_registration_attempts SELECT 'fixture-email-' || i, 'fixture-source-' || i, $1 FROM generate_series(1,55) AS i",
      [new Date(now).toISOString()],
    );
    expect(
      await requests.submit(
        { displayName: "Fresh", email: "fresh@example.test" },
        "fresh-source",
      ),
    ).toEqual({ kind: "limited" });
    await db.query("UPDATE users SET admission_disabled=true WHERE id=$1", [
      owner.userId,
    ]);
    await expect(requests.list(owner)).rejects.toMatchObject({
      statusCode: 403,
    });
  } finally {
    await db.close();
  }
});
