import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AuthenticatedActor,
  DiscordIdentityObservation,
} from "@research-video/contracts";
import { asCloudDatabase, type CloudDatabase } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { SharedProjectCatalog } from "./index.ts";

const start = "2026-12-26T12:00:00.000Z";
const later = "2026-12-26T12:01:00.000Z";
const digest = "a".repeat(64);
const observation = (
  id: string,
  username = "jordan.okafor",
  observedAt = start,
): DiscordIdentityObservation => ({
  subject: "discord:" + id,
  username,
  observedAt,
});
const actor = (subject: string): AuthenticatedActor => ({
  userId: randomUUID(),
  externalSubject: subject,
});

const open: CloudDatabase[] = [];
async function fixture() {
  const db = asCloudDatabase(await createMigratedCloudTestDatabase());
  open.push(db);
  return {
    db,
    catalog: new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
      () => new Date(later),
    ),
  };
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((db) => db.close()));
});

// Explicit operator fixture only; no OAuth callback creates these rows.
async function approved(db: CloudDatabase, id: string, name = "jordan.okafor") {
  const account = actor("discord:" + id);
  const handle = "user_" + account.userId.replaceAll("-", "").slice(0, 20);
  await db.query(
    `INSERT INTO users(id, external_subject, display_name, handle, normalized_handle, profile_pending)
     VALUES ($1,$2,'Invited member',$3,$3,true)`,
    [account.userId, account.externalSubject, handle],
  );
  await db.query(
    "INSERT INTO discord_account_identities(discord_id,user_id,username,observed_at) VALUES ($1,$2,$3,$4)",
    [id, account.userId, name, start],
  );
  return account;
}

describe("canonical Discord identity", () => {
  it("starts a hosted project only once the account is permitted (#944)", async () => {
    const { db } = await fixture();
    const hosted = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
      () => new Date(later),
      undefined,
      undefined,
      undefined,
      { ownerSubject: "cognito:fixture#owner" },
    );
    const guest = await approved(db, "42");
    await hosted.resolveDiscordIdentity(observation("42"), 0);
    expect(await hosted.canStartProjects(guest)).toBe(false);
    await expect(
      hosted.createProject(guest, { name: "Denied" }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect((await db.query("SELECT 1 FROM projects")).rows).toEqual([]);
    await db.query("UPDATE users SET can_start_projects = true WHERE id = $1", [
      guest.userId,
    ]);
    expect(await hosted.canStartProjects(guest)).toBe(true);
    await hosted.createProject(guest, { name: "Allowed" });
  });

  it("refuses unknown, unpaired and malformed identities without granting anything", async () => {
    const { db, catalog } = await fixture();
    const unknown = actor("discord:9007199254740992");
    await expect(
      catalog.resolveDiscordIdentity(observation("9007199254740992"), 0),
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      catalog.registerVerifiedSubject(unknown.externalSubject, "Unknown", {
        email: null,
        observedAt: new Date(start),
      }),
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      catalog.registerUser(unknown, "Unknown"),
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      catalog.createProject(unknown, { name: "Unauthorized" }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(catalog.listProjects(unknown)).rejects.toMatchObject({
      statusCode: 404,
    });
    const counts = await db.query(
      "SELECT (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM projects) AS projects, (SELECT count(*)::int FROM project_members) AS members, (SELECT count(*)::int FROM discord_account_identities) AS mappings",
    );
    expect(counts.rows).toEqual([
      { users: 0, projects: 0, members: 0, mappings: 0 },
    ]);

    // A canonical subject alone is not sufficient, even if an account exists.
    await db.query(
      "INSERT INTO users(id,external_subject,display_name,handle,normalized_handle) VALUES ($1,$2,'Unpaired','unpaired','unpaired')",
      [unknown.userId, unknown.externalSubject],
    );
    await expect(
      catalog.resolveDiscordIdentity(observation("9007199254740992"), 0),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(
      await catalog.isDiscordSessionAdmitted(
        unknown.externalSubject,
        unknown,
        0,
        digest,
      ),
    ).toBe(false);
    for (const invalid of ["0", "01", "18446744073709551616", "1e3"]) {
      await expect(
        catalog.resolveDiscordIdentity(observation(invalid), 0),
      ).rejects.toThrow();
      await expect(
        db.query(
          "INSERT INTO discord_account_identities(discord_id,user_id,username,observed_at) VALUES ($1,$2,'bad',$3)",
          [invalid, unknown.userId, start],
        ),
      ).rejects.toThrow();
    }
    expect(
      (await db.query("SELECT * FROM discord_account_identities")).rows,
    ).toEqual([]);
  });

  it("resolves exact adjacent snowflakes, preserves handle ownership, observes names only and leaves no email", async () => {
    const { db, catalog } = await fixture();
    const first = await approved(db, "9007199254740992");
    const second = await approved(db, "9007199254740993");
    const third = await approved(db, "18446744073709551615", "ab");
    const before = await catalog.resolveDiscordIdentity(
      observation("9007199254740992"),
      0,
    );
    expect(before).toMatchObject({
      user: {
        id: first.userId,
        handle: "jordan.okafor",
        displayName: "jordan.okafor",
      },
      generation: 0,
    });
    const other = await catalog.resolveDiscordIdentity(
      observation("9007199254740993"),
      0,
    );
    expect(other.user).toMatchObject({
      id: second.userId,
      displayName: "jordan.okafor",
    });
    expect(other.user.handle).toMatch(/^jordan\.okafor_/u);
    expect(other.user.handle).not.toBe(before.user.handle);
    expect(
      await catalog.resolveDiscordIdentity(
        observation("18446744073709551615", "ab"),
        0,
      ),
    ).toMatchObject({ user: { id: third.userId, handle: "ab" } });
    expect(await catalog.listProjects(first)).toEqual([]);

    const owner = actor("cognito:owner");
    await catalog.registerUser(owner, "Owner", "owner");
    const project = await catalog.createProject(owner, {
      name: "Explicit membership",
    });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      project.id,
      first.userId,
      "researcher",
    );
    expect(
      (await catalog.listProjects(first)).map((project) => project.id),
    ).toEqual([project.id]);
    expect(await catalog.listProjects(second)).toEqual([]);
    await expect(catalog.getProject(second, project.id)).rejects.toMatchObject({
      statusCode: 403,
    });
    const renamed = await catalog.resolveDiscordIdentity(
      observation("9007199254740992", "new.name", later),
      0,
    );
    expect(renamed.user).toMatchObject({
      id: first.userId,
      handle: "jordan.okafor",
      displayName: "new.name",
    });
    for (const time of [start, later]) {
      expect(
        await catalog.resolveDiscordIdentity(
          observation("9007199254740992", "stale", time),
          0,
        ),
      ).toMatchObject({
        user: { displayName: "new.name", handle: "jordan.okafor" },
      });
    }
    expect(await catalog.listProjectMembers(owner, project.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId: first.userId,
          displayName: "new.name",
          user: {
            id: first.userId,
            displayName: "new.name",
            handle: "jordan.okafor",
          },
          verifiedEmail: null,
        }),
      ]),
    );
    const legacy = (await catalog.listProjectMembers(owner, project.id)).find(
      (row) => row.userId === first.userId,
    );
    expect(legacy).not.toHaveProperty("discordUsername");
    const visible = (
      await catalog.listProjectMembers(owner, project.id, true)
    ).find((row) => row.userId === first.userId);
    expect(visible).toMatchObject({
      discordUsername: "new.name",
      verifiedEmail: null,
    });
    expect(JSON.stringify(visible)).not.toContain("9007199254740992");
    const redacted = (
      await catalog.listProjectMembers(first, project.id, true)
    ).find((row) => row.userId === first.userId);
    expect(redacted).not.toHaveProperty("discordUsername");
    expect(redacted).not.toHaveProperty("verifiedEmail");
    await expect(
      catalog.listProjectMembers(second, project.id, true),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await catalog.readOwnSignInMethods(first, 0, digest)).toEqual({
      emailPassword: false,
      discordUsername: "new.name",
    });
    expect(
      await catalog.readOwnSignInMethods(
        { ...first, userId: second.userId },
        0,
        digest,
      ),
    ).toBeUndefined();
    expect(
      await catalog.readOwnSignInMethods(first, 1, digest),
    ).toBeUndefined();
    expect(
      (await db.query("SELECT * FROM verified_member_emails")).rows,
    ).toEqual([]);
    expect(
      await catalog.isDiscordSessionAdmitted(
        first.externalSubject,
        first,
        0,
        digest,
      ),
    ).toBe(true);
    expect(
      await catalog.isDiscordSessionAdmitted(
        first.externalSubject,
        second,
        0,
        digest,
      ),
    ).toBe(false);
    await expect(
      db.query(
        "UPDATE discord_account_identities SET discord_id='100' WHERE user_id=$1",
        [first.userId],
      ),
    ).rejects.toThrow("Discord identity ownership cannot change");
    await expect(
      db.query(
        "UPDATE discord_account_identities SET user_id=$2 WHERE user_id=$1",
        [first.userId, owner.userId],
      ),
    ).rejects.toThrow("Discord identity ownership cannot change");
  });

  it("projects only the canonical account's verified email even after 24 hours", async () => {
    const { db, catalog } = await fixture();
    const alice = actor("cognito:alice");
    const bob = actor("cognito:bob");
    const noEmail = actor("cognito:no-email");
    await catalog.registerUser(alice, "Alice", "alice_handle");
    await catalog.registerUser(bob, "Bob", "bob_handle");
    await catalog.registerUser(noEmail, "No email", "no_email_handle");
    for (const [account, email] of [
      [alice, "alice@example.test"],
      [bob, "bob@example.test"],
    ] as const) {
      await catalog.associateVerifiedMemberEmail(account.externalSubject, {
        email,
        observedAt: new Date(start),
      });
      expect(await catalog.readOwnSignInMethods(account, 0, digest)).toEqual({
        emailPassword: true,
        discordUsername: null,
        verifiedEmail: email,
      });
    }
    expect(await catalog.readOwnSignInMethods(alice, 0, digest)).toEqual({
      emailPassword: true,
      discordUsername: null,
      verifiedEmail: "alice@example.test",
    });
    expect(await catalog.readOwnSignInMethods(bob, 0, digest)).toEqual({
      emailPassword: true,
      discordUsername: null,
      verifiedEmail: "bob@example.test",
    });
    const withoutEmail = { emailPassword: true, discordUsername: null };
    expect(await catalog.readOwnSignInMethods(noEmail, 0, digest)).toEqual(
      withoutEmail,
    );
    await db.query(
      "INSERT INTO verified_member_emails(user_id,email,observed_at) VALUES ($1,NULL,$2)",
      [noEmail.userId, start],
    );
    expect(await catalog.readOwnSignInMethods(noEmail, 0, digest)).toEqual(
      withoutEmail,
    );
    await db.query(
      "UPDATE verified_member_emails SET observed_at=$2 WHERE user_id=$1",
      [bob.userId, "2026-12-24T12:00:00.000Z"],
    );
    expect(await catalog.readOwnSignInMethods(bob, 0, digest)).toEqual({
      emailPassword: true,
      discordUsername: null,
      verifiedEmail: "bob@example.test",
    });
    const standalone = await approved(db, "987");
    await catalog.resolveDiscordIdentity(observation("987"), 0);
    await db.query(
      "INSERT INTO verified_member_emails(user_id,email,observed_at) VALUES ($1,$2,$3)",
      [standalone.userId, "unexpected@example.test", start],
    );
    await expect(
      catalog.readOwnSignInMethods(standalone, 0, digest),
    ).resolves.toEqual({
      emailPassword: false,
      discordUsername: "jordan.okafor",
    });
    expect(
      await catalog.readOwnSignInMethods(
        { ...alice, userId: bob.userId },
        0,
        digest,
      ),
    ).toBeUndefined();
    expect(
      await catalog.readOwnSignInMethods(alice, 1, digest),
    ).toBeUndefined();
    await catalog.revokeBrowserSession(digest);
    expect(
      await catalog.readOwnSignInMethods(alice, 0, digest),
    ).toBeUndefined();
  });

  it("links only a current canonical Cognito account, with stable email, role and name", async () => {
    const { db, catalog } = await fixture();
    const owner = actor("cognito:linked-owner");
    const other = actor("cognito:other");
    await catalog.registerUser(owner, "Existing Name", "existing_handle");
    await catalog.associateVerifiedMemberEmail(owner.externalSubject, {
      email: "owner@example.test",
      observedAt: new Date(start),
    });
    await catalog.registerUser(other, "Existing Name", "other_handle");
    const project = await catalog.createProject(owner, {
      name: "Existing project",
    });
    const proof = observation("123");
    await expect(
      catalog.linkDiscordIdentity(
        { ...owner, userId: other.userId },
        0,
        digest,
        proof,
      ),
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      catalog.linkDiscordIdentity(owner, 1, digest, proof),
    ).rejects.toMatchObject({ statusCode: 401 });
    // The browser expires after the transaction has obtained its row locks,
    // before commit. The just-inserted mapping must roll back.
    let checks = 0;
    await expect(
      catalog.linkDiscordIdentity(
        owner,
        0,
        digest,
        proof,
        () => ++checks === 1,
      ),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(
      (await db.query("SELECT discord_id FROM discord_account_identities"))
        .rows,
    ).toEqual([]);
    expect(await catalog.readOwnSignInMethods(owner, 0, digest)).toEqual({
      emailPassword: true,
      discordUsername: null,
      verifiedEmail: "owner@example.test",
    });
    await catalog.linkDiscordIdentity(owner, 0, digest, proof);
    await catalog.linkDiscordIdentity(owner, 0, digest, proof);
    await expect(
      catalog.linkDiscordIdentity(other, 0, digest, proof),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      catalog.linkDiscordIdentity(owner, 0, digest, observation("124")),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      await catalog.resolveDiscordIdentity(
        observation("123", "changed", later),
        0,
      ),
    ).toMatchObject({
      user: {
        id: owner.userId,
        externalSubject: owner.externalSubject,
        handle: "existing_handle",
        displayName: "Existing Name",
      },
    });
    expect(
      (
        await db.query(
          "SELECT discord_id,user_id,username FROM discord_account_identities",
        )
      ).rows,
    ).toEqual([
      { discord_id: "123", user_id: owner.userId, username: "changed" },
    ]);
    expect((await catalog.listProjects(owner))[0]).toMatchObject({
      id: project.id,
      currentUserRole: "owner",
    });
    expect(
      (
        await db.query(
          "SELECT email FROM verified_member_emails WHERE user_id=$1",
          [owner.userId],
        )
      ).rows,
    ).toEqual([{ email: "owner@example.test" }]);
    expect(
      await catalog.isDiscordSessionAdmitted(proof.subject, owner, 0, digest),
    ).toBe(true);
    expect(
      await catalog.isDiscordSessionAdmitted(proof.subject, other, 0, digest),
    ).toBe(false);
    expect(await catalog.readOwnSignInMethods(owner, 0, digest)).toEqual({
      emailPassword: true,
      discordUsername: "changed",
      verifiedEmail: "owner@example.test",
    });
    expect(
      (await catalog.listProjectMembers(owner, project.id, true))[0],
    ).not.toHaveProperty("discordUsername");
    await catalog.revokeBrowserSession(digest);
    expect(
      await catalog.readOwnSignInMethods(owner, 0, digest),
    ).toBeUndefined();
    expect(
      await catalog.isDiscordSessionAdmitted(proof.subject, owner, 0, digest),
    ).toBe(false);
    await expect(
      catalog.linkDiscordIdentity(other, 0, digest, observation("125")),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(
      (await db.query("SELECT discord_id FROM discord_account_identities"))
        .rows,
    ).toEqual([{ discord_id: "123" }]);
    await db.query(
      "UPDATE users SET admission_generation=1,admission_disabled=true WHERE id=$1",
      [owner.userId],
    );
    expect(
      await catalog.readOwnSignInMethods(owner, 1, "b".repeat(64)),
    ).toBeUndefined();
    await expect(
      catalog.listProjectMembers(owner, project.id, true),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      catalog.resolveDiscordIdentity(proof, 1),
    ).rejects.toMatchObject({ statusCode: 401 });
    await db.query(
      "UPDATE users SET admission_generation=2,admission_disabled=false WHERE id=$1",
      [owner.userId],
    );
    await expect(
      catalog.resolveDiscordIdentity(proof, 1),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(await catalog.resolveDiscordIdentity(proof, 2)).toMatchObject({
      generation: 2,
    });
    expect(
      await catalog.isDiscordSessionAdmitted(
        proof.subject,
        owner,
        0,
        "b".repeat(64),
      ),
    ).toBe(false);
    expect(
      await catalog.isDiscordSessionAdmitted(
        proof.subject,
        owner,
        2,
        "b".repeat(64),
      ),
    ).toBe(true);
  });

  it("rolls back username observation if standalone profile completion fails", async () => {
    const { db, catalog } = await fixture();
    const account = await approved(db, "123");
    await db.execute(`CREATE FUNCTION reject_discord_profile() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture profile write failed'; END; $$;
      CREATE TRIGGER reject_discord_profile BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION reject_discord_profile();`);
    await expect(
      catalog.resolveDiscordIdentity(observation("123", "new.name", later), 0),
    ).rejects.toThrow("fixture profile write failed");
    expect(
      (await db.query("SELECT username FROM discord_account_identities")).rows,
    ).toEqual([{ username: "jordan.okafor" }]);
    expect(
      (
        await db.query(
          "SELECT display_name, profile_pending FROM users WHERE id=$1",
          [account.userId],
        )
      ).rows,
    ).toEqual([{ display_name: "Invited member", profile_pending: true }]);
    expect(
      await catalog.isDiscordSessionAdmitted(
        account.externalSubject,
        account,
        0,
        digest,
      ),
    ).toBe(false);
  });
});
