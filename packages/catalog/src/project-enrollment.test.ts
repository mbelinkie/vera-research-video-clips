import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { expect, it, vi } from "vitest";
import { asCloudDatabase } from "../../db-cloud/src/index.ts";
import {
  ProjectEnrollment,
  enrollmentDigest,
  enrollmentLifetimeMs,
  invitationUsable,
  discordTargetMatch,
  approvedAtCreation,
  newEnrollmentSecret,
  queueEnrollmentMailLocked,
} from "./project-enrollment.ts";
import {
  AccountRegistrationRequests,
  type RegistrationApproval,
} from "./account-registration.ts";
import type {
  DiscordIdentityObservation,
  EnrollmentInvitation,
} from "@research-video/contracts";

async function fixture() {
  const sql = new PGlite();
  await sql.exec(`
    CREATE TABLE users(id uuid PRIMARY KEY, external_subject text NOT NULL UNIQUE,
      display_name text NOT NULL DEFAULT 'Fixture person',
      admission_disabled boolean NOT NULL DEFAULT false, profile_pending boolean NOT NULL DEFAULT false,
      can_start_projects boolean NOT NULL DEFAULT false);
    CREATE TABLE projects(id uuid PRIMARY KEY, kind text NOT NULL, state text NOT NULL,
      name text NOT NULL DEFAULT 'Fixture project');
    CREATE TABLE project_members(project_id uuid REFERENCES projects(id),
      user_id uuid REFERENCES users(id), role text NOT NULL, PRIMARY KEY(project_id,user_id));
    CREATE TABLE verified_member_emails(user_id uuid PRIMARY KEY REFERENCES users(id), email text);
    CREATE TABLE discord_account_identities(discord_id text PRIMARY KEY,
      user_id uuid NOT NULL UNIQUE REFERENCES users(id), username text NOT NULL, observed_at timestamptz NOT NULL);
    CREATE TABLE project_governance_commands(actor_user_id uuid, idempotency_key text,
      PRIMARY KEY(actor_user_id,idempotency_key));
  `);
  for (const name of [
    "0127_account_registration_requests",
    "0133_project_enrollment",
  ])
    await sql.exec(
      await readFile(
        new URL("../../db-cloud/migrations/" + name + ".sql", import.meta.url),
        "utf8",
      ),
    );
  const owner = {
    userId: randomUUID(),
    externalSubject: "cognito:fixture#owner",
  };
  const producer = {
    userId: randomUUID(),
    externalSubject: "cognito:fixture#producer",
  };
  const researcher = {
    userId: randomUUID(),
    externalSubject: "cognito:fixture#researcher",
  };
  for (const actor of [owner, producer, researcher])
    await sql.query("INSERT INTO users(id,external_subject) VALUES ($1,$2)", [
      actor.userId,
      actor.externalSubject,
    ]);
  const projectId = randomUUID();
  const foreignProject = randomUUID();
  const ownerProject = randomUUID();
  for (const project of [projectId, foreignProject, ownerProject])
    await sql.query("INSERT INTO projects VALUES ($1,'shared','active')", [
      project,
    ]);
  await sql.query(
    "INSERT INTO project_members VALUES ($1,$2,'owner'),($1,$3,'administrator'),($1,$4,'researcher'),($5,$3,'owner'),($6,$2,'owner')",
    [
      projectId,
      owner.userId,
      producer.userId,
      researcher.userId,
      foreignProject,
      ownerProject,
    ],
  );
  let milliseconds = Date.parse("2026-12-29T00:00:00Z");
  const now = () => new Date(milliseconds);
  const advance = (ms: number) => {
    milliseconds += ms;
  };
  const db = asCloudDatabase(sql);
  const enrollment = new ProjectEnrollment(db, owner.externalSubject, now);
  const requests = new AccountRegistrationRequests(
    db,
    owner.externalSubject,
    now,
  );
  return {
    sql,
    db,
    owner,
    producer,
    researcher,
    projectId,
    foreignProject,
    ownerProject,
    now,
    advance,
    enrollment,
    requests,
  };
}

it("uses exact expiry and identity boundaries; defaults approval to the account owner", () => {
  const now = new Date("2026-12-29T00:00:00Z");
  const expiresAt = new Date(now.getTime() + 1).toISOString();
  for (const state of ["awaiting_approval", "approved"] as const) {
    expect(invitationUsable({ state, expiresAt }, now)).toBe(true);
    expect(invitationUsable({ state, expiresAt }, new Date(expiresAt))).toBe(
      false,
    );
  }
  for (const state of ["cancelled", "consumed", "expired"] as const)
    expect(invitationUsable({ state, expiresAt }, now)).toBe(false);
  const observation = {
    username: "jordan.okafor",
    subject: "discord:9007199254741001",
    observedAt: now.toISOString(),
  };
  expect(
    discordTargetMatch(
      { username: observation.username, subject: null },
      observation,
    ),
  ).toBe(true);
  expect(
    discordTargetMatch({ username: "other", subject: null }, observation),
  ).toBe(false);
  expect(
    discordTargetMatch(
      { username: "old", subject: observation.subject },
      observation,
    ),
  ).toBe(true);
  expect(
    discordTargetMatch(
      { username: observation.username, subject: "discord:9007199254741002" },
      observation,
    ),
  ).toBe(false);
  const token = newEnrollmentSecret();
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(enrollmentDigest(token)).toMatch(/^[a-f0-9]{64}$/u);
  expect(enrollmentDigest(token)).not.toBe(token);
  expect(approvedAtCreation(false, "owner")).toBe(false);
  expect(approvedAtCreation(true, "owner")).toBe(true);
  expect(approvedAtCreation(false, "producer")).toBe(true);
});

it("persists fixed invitations and mail, fences live authority and policy, and never replays a token", async () => {
  const f = await fixture();
  try {
    const {
      db,
      sql,
      enrollment,
      requests,
      owner,
      producer,
      researcher,
      projectId,
      foreignProject,
      now,
    } = f;
    const command = {
      target: { kind: "discord", username: "jordan.okafor" },
      role: "researcher",
      idempotencyKey: "first",
    };
    const create = (actor = producer, project = projectId, input = command) =>
      db.transaction(() =>
        enrollment.createPendingLocked(actor, project, input),
      );
    expect(await enrollment.readPolicy(owner)).toEqual({
      policy: "owner",
      version: 1,
    });
    await expect(enrollment.readPolicy(producer)).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(
      enrollment.changePolicy(
        { ...owner, userId: producer.userId },
        { policy: "producer", expectedVersion: 1 },
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(create(researcher)).rejects.toMatchObject({ statusCode: 403 });
    const created = await create();
    expect(created.invitation).toMatchObject({
      role: "researcher",
      state: "awaiting_approval",
      target: command.target,
      projectId,
    });
    const token = created.token!;
    expect(token).toHaveLength(43);
    expect(await create()).toEqual({ invitation: created.invitation });
    await expect(
      create(producer, projectId, { ...command, role: "editor" }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      create(producer, projectId, { ...command, idempotencyKey: "different" }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      create(producer, foreignProject, command),
    ).rejects.toMatchObject({ statusCode: 409 });
    const stored = (
      await sql.query(
        "SELECT token_hash,discord_subject FROM project_enrollment_invitations",
      )
    ).rows[0];
    expect(stored).toEqual({
      token_hash: enrollmentDigest(token),
      discord_subject: null,
    });
    expect(await enrollment.inspect(token)).toEqual({
      state: "setup",
      target: command.target,
    });
    expect(await requests.listEnrollmentReview(owner)).toEqual([
      {
        kind: "invitation",
        request: created.invitation,
        inviterName: "Fixture person",
        projectName: "Fixture project",
      },
    ]);
    await expect(requests.listEnrollmentReview(producer)).rejects.toMatchObject(
      { statusCode: 403 },
    );
    expect(
      (await requests.pendingEnrollmentMail(owner)).map(
        (entry) => entry.intent,
      ),
    ).toEqual([
      {
        kind: "owner_alert",
        source: { kind: "invitation", id: created.invitation.id },
      },
    ]);
    expect(await requests.pendingMail(owner)).toEqual([]);
    await expect(
      requests.pendingEnrollmentMail(producer),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      db.transaction(() =>
        enrollment.approveLocked(producer, created.invitation.id, 1),
      ),
    ).rejects.toMatchObject({ statusCode: 403 });

    await enrollment.changePolicy(owner, {
      policy: "producer",
      expectedVersion: 1,
    });
    await expect(
      enrollment.changePolicy(owner, { policy: "owner", expectedVersion: 1 }),
    ).rejects.toMatchObject({ statusCode: 409 });
    // Existing pending invitation is not retroactively approved.
    expect((await create()).invitation.state).toBe("awaiting_approval");
    const email = await db.transaction(() =>
      enrollment.createPendingLocked(producer, projectId, {
        target: { kind: "email", email: "NEW@example.test" },
        role: "editor",
        idempotencyKey: "second",
      }),
    );
    expect(email).toMatchObject({
      invitation: {
        state: "approved",
        target: { kind: "email", email: "new@example.test" },
      },
    });
    expect(email.token).toBeUndefined();
    const mail = await requests.pendingEnrollmentMail(owner);
    expect(mail.map((entry) => entry.intent)).toEqual(
      expect.arrayContaining([
        {
          kind: "owner_alert",
          source: { kind: "invitation", id: email.invitation.id },
        },
        {
          kind: "invitation",
          invitationId: email.invitation.id,
          email: "new@example.test",
        },
      ]),
    );
    await expect(
      db.transaction(() =>
        queueEnrollmentMailLocked(
          db,
          {
            kind: "invitation",
            invitationId: email.invitation.id,
            email: "other@example.test",
          },
          now(),
        ),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    const emailToken = await db.transaction(() =>
      enrollment.issueEmailTokenLocked(owner, email.invitation.id),
    );
    expect(await enrollment.inspect(emailToken)).toEqual({
      state: "setup",
      target: { kind: "email", email: "new@example.test" },
    });
    await expect(
      db.transaction(() =>
        enrollment.issueEmailTokenLocked(owner, email.invitation.id),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });

    await sql.query(
      "UPDATE project_members SET role='researcher' WHERE user_id=$1 AND project_id=$2",
      [producer.userId, projectId],
    );
    await expect(
      db.transaction(() =>
        enrollment.approveLocked(owner, created.invitation.id, 1),
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await sql.query(
      "UPDATE project_members SET role='administrator' WHERE user_id=$1 AND project_id=$2",
      [producer.userId, projectId],
    );
    expect(
      (
        await db.transaction(() =>
          enrollment.approveLocked(owner, created.invitation.id, 1),
        )
      ).state,
    ).toBe("approved");
    expect(await requests.listEnrollmentReview(owner)).toEqual([]);
    await sql.query("UPDATE users SET admission_disabled=true WHERE id=$1", [
      owner.userId,
    ]);
    await expect(enrollment.readPolicy(owner)).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(requests.listEnrollmentReview(owner)).rejects.toMatchObject({
      statusCode: 403,
    });
  } finally {
    await f.sql.close();
  }
});

it("binds Discord proof exactly once, rolls back partial grants, consumes once and cancels or expires without disclosure", async () => {
  const f = await fixture();
  try {
    const { db, sql, enrollment, owner, producer, projectId, now, advance } = f;
    const create = (username: string, idempotencyKey: string) =>
      db.transaction(() =>
        enrollment.createPendingLocked(owner, projectId, {
          target: { kind: "discord", username },
          role: "researcher",
          idempotencyKey,
        }),
      );
    const invite = await create("jordan.okafor", "first");
    expect(invite.invitation.state).toBe("approved");
    const token = invite.token!;
    const proof = {
      subject: "discord:9007199254741001",
      username: "jordan.okafor",
      observedAt: now().toISOString(),
    };
    await expect(
      db.transaction(() =>
        enrollment.bindDiscordLocked(token, { ...proof, username: "other" }),
      ),
    ).rejects.toMatchObject({ code: "enrollment_wrong_discord_account" });
    expect(
      (
        await sql.query(
          "SELECT discord_subject FROM project_enrollment_invitations WHERE id=$1",
          [invite.invitation.id],
        )
      ).rows[0],
    ).toEqual({ discord_subject: null });
    const bound = await db.transaction(() =>
      enrollment.bindDiscordLocked(token, proof),
    );
    expect(bound.version).toBe(2);
    expect(
      await db.transaction(() =>
        enrollment.bindDiscordLocked(token, { ...proof, username: "renamed" }),
      ),
    ).toEqual(bound);
    await expect(
      db.transaction(() =>
        enrollment.bindDiscordLocked(token, {
          ...proof,
          subject: "discord:9007199254741002",
        }),
      ),
    ).rejects.toMatchObject({ code: "enrollment_wrong_discord_account" });
    const userId = randomUUID();
    // Run through the same adapter transaction: writes from a failed grant
    // must roll back instead of leaving a consumed invitation or stray user.
    const partialGrant = vi.fn(async () => {
      await db.query("INSERT INTO users(id,external_subject) VALUES ($1,$2)", [
        userId,
        proof.subject,
      ]);
      return userId;
    });
    await expect(
      db.transaction(() =>
        enrollment.consumeLocked(
          token,
          { kind: "discord", observation: proof },
          partialGrant,
        ),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(partialGrant).toHaveBeenCalledTimes(1);
    expect(
      (await sql.query("SELECT id FROM users WHERE id=$1", [userId])).rows,
    ).toEqual([]);
    const grant = vi.fn(async (fixed: EnrollmentInvitation) => {
      expect(fixed).toMatchObject({ projectId, role: "researcher" });
      await db.query("INSERT INTO users(id,external_subject) VALUES ($1,$2)", [
        userId,
        proof.subject,
      ]);
      await db.query(
        "INSERT INTO discord_account_identities VALUES ($1,$2,$3,$4)",
        [proof.subject.slice(8), userId, proof.username, proof.observedAt],
      );
      await db.query("INSERT INTO project_members VALUES ($1,$2,$3)", [
        fixed.projectId,
        userId,
        fixed.role,
      ]);
      return userId;
    });
    expect(
      (
        await db.transaction(() =>
          enrollment.consumeLocked(
            token,
            { kind: "discord", observation: proof },
            grant,
          ),
        )
      ).state,
    ).toBe("consumed");
    await expect(
      db.transaction(() =>
        enrollment.consumeLocked(
          token,
          { kind: "discord", observation: proof },
          grant,
        ),
      ),
    ).rejects.toMatchObject({ statusCode: 410 });
    expect(grant).toHaveBeenCalledTimes(1);
    expect(await enrollment.inspect(token)).toEqual({ state: "unavailable" });
    const cancelled = await create("another.name", "second");
    await expect(
      db.transaction(() =>
        enrollment.cancelLocked(
          producer,
          f.foreignProject,
          cancelled.invitation.id,
        ),
      ),
    ).rejects.toMatchObject({ statusCode: 410 });
    expect(
      (
        await db.transaction(() =>
          enrollment.cancelLocked(producer, projectId, cancelled.invitation.id),
        )
      ).state,
    ).toBe("cancelled");
    expect(await enrollment.inspect(cancelled.token!)).toEqual({
      state: "unavailable",
    });
    await expect(
      db.transaction(() =>
        enrollment.approveLocked(owner, cancelled.invitation.id, 2),
      ),
    ).rejects.toMatchObject({ statusCode: 410 });
    const expired = await create("third.name", "third");
    advance(enrollmentLifetimeMs);
    expect(await enrollment.inspect(expired.token!)).toEqual({
      state: "unavailable",
    });
    const renewed = await create("third.name", "fourth");
    expect(renewed.invitation.id).not.toBe(expired.invitation.id);
    expect(await enrollment.inspect(expired.token!)).toEqual({
      state: "unavailable",
    });
    expect(await enrollment.inspect(renewed.token!)).toEqual({
      state: "setup",
      target: { kind: "discord", username: "third.name" },
    });
  } finally {
    await f.sql.close();
  }
});

it("discriminates standalone Discord requests from legacy email and freezes owner approval intent without email mail", async () => {
  const f = await fixture();
  try {
    const { db, sql, requests, owner, producer, now, advance, ownerProject } =
      f;
    const legacy = await requests.submit(
      { displayName: "Legacy", email: "legacy@example.test" },
      "email-source",
    );
    expect(legacy.kind).toBe("new");
    const proof = {
      subject: "discord:9007199254741001",
      username: "jordan.okafor",
      observedAt: now().toISOString(),
    };
    const created = await requests.submitDiscord(proof, "discord-source");
    if (created.kind !== "new") throw new Error("Expected new Discord request");
    expect(await requests.submitDiscord(proof, "other-source")).toEqual({
      kind: "limited",
    });
    advance(3_600_001);
    expect(
      await requests.submitDiscord(
        { ...proof, username: "renamed", observedAt: now().toISOString() },
        "discord-source",
      ),
    ).toEqual({ kind: "waiting", id: created.id });
    expect(await requests.list(owner)).toHaveLength(1);
    expect(await requests.listEnrollmentReview(owner)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "email_request",
          request: expect.objectContaining({ email: "legacy@example.test" }),
        }),
        {
          kind: "discord_request",
          request: {
            id: created.id,
            username: proof.username,
            state: "pending",
            createdAt: proof.observedAt,
            approval: null,
          },
        },
      ]),
    );
    const mail = await requests.pendingEnrollmentMail(owner);
    expect(mail.map((entry) => entry.intent)).toEqual([
      {
        kind: "owner_alert",
        source: { kind: "discord_request", id: created.id },
      },
    ]);
    expect(
      (await requests.pendingMail(owner)).map((entry) => entry.kind).sort(),
    ).toEqual(["acknowledgement", "owner_alert"]);
    const choices = {
      projects: [{ projectId: ownerProject, role: "researcher" }],
      canStartProjects: false,
    };
    await expect(
      requests.prepareDiscordApproval(producer, created.id, choices),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      requests.prepareDiscordApproval(owner, created.id, {
        projects: [{ projectId: f.foreignProject, role: "researcher" }],
        canStartProjects: false,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      requests.prepareDiscordApproval(owner, created.id, {
        ...choices,
        projects: [{ projectId: ownerProject, role: "owner" }],
      }),
    ).rejects.toThrow();
    expect(
      (await requests.prepareDiscordApproval(owner, created.id, choices)).state,
    ).toBe("approving");
    await expect(
      requests.prepareDiscordApproval(owner, created.id, {
        ...choices,
        canStartProjects: true,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      requests.declineDiscord(owner, created.id),
    ).rejects.toMatchObject({ statusCode: 409 });
    const wrong = vi.fn(async () => producer.userId);
    await expect(
      requests.finishDiscordApproval(owner, created.id, wrong),
    ).rejects.toMatchObject({ statusCode: 409 });
    const userId = randomUUID();
    const admit = vi.fn(
      async (
        observation: DiscordIdentityObservation,
        approval: RegistrationApproval,
      ) => {
        expect(observation).toEqual(proof);
        expect(approval).toEqual(choices);
        await db.query(
          "INSERT INTO users(id,external_subject) VALUES ($1,$2)",
          [userId, proof.subject],
        );
        await db.query(
          "INSERT INTO discord_account_identities VALUES ($1,$2,$3,$4)",
          [proof.subject.slice(8), userId, proof.username, proof.observedAt],
        );
        await db.query(
          "INSERT INTO project_members VALUES ($1,$2,'researcher')",
          [ownerProject, userId],
        );
        return userId;
      },
    );
    expect(
      (await requests.finishDiscordApproval(owner, created.id, admit)).state,
    ).toBe("approved");
    expect(
      (await requests.finishDiscordApproval(owner, created.id, admit)).state,
    ).toBe("approved");
    expect(admit).toHaveBeenCalledTimes(1);
    expect(
      (await requests.listEnrollmentReview(owner)).map((entry) => entry.kind),
    ).toEqual(["email_request"]);
    expect(await requests.pendingEnrollmentMail(owner)).toEqual(mail);
    expect(
      (
        await sql.query(
          "SELECT count(*)::int AS count FROM account_registration_password_links",
        )
      ).rows[0],
    ).toEqual({ count: 0 });
    advance(3_600_001);
    expect(
      await requests.submitDiscord(
        { ...proof, observedAt: now().toISOString() },
        "discord-source",
      ),
    ).toEqual({ kind: "known" });
    const newProof = {
      ...proof,
      subject: "discord:9007199254741002",
      observedAt: now().toISOString(),
    };
    const declined = await requests.submitDiscord(newProof, "discord-source");
    if (declined.kind !== "new")
      throw new Error("Expected another new request");
    expect((await requests.declineDiscord(owner, declined.id)).state).toBe(
      "declined",
    );
    await expect(
      requests.prepareDiscordApproval(owner, declined.id, choices),
    ).rejects.toMatchObject({ statusCode: 409 });
  } finally {
    await f.sql.close();
  }
});
