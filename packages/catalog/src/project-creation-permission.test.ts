import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { SharedProjectCatalog } from "./index.ts";

it("enforces a live account permission across project roles, with the configured owner implicit", async () => {
  const database = await createMigratedCloudTestDatabase();
  try {
    const store = new MemoryTranscriptObjectStore();
    const local = new SharedProjectCatalog(database, store);
    const ownerSubject = "cognito:fixture#owner";
    const hosted = new SharedProjectCatalog(
      database,
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      { ownerSubject },
    );
    const noOwner = new SharedProjectCatalog(
      database,
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      {},
    );
    const register = async (name: string) => {
      const actor = {
        userId: randomUUID(),
        externalSubject: `cognito:fixture#${name}`,
      };
      await local.registerUser(actor, name);
      return actor;
    };
    const owner = await register("owner");
    const guest = await register("guest");
    const producer = await register("producer");
    const project = await hosted.createProject(owner, {
      name: "Owner project",
    });
    const producerProject = await local.createProject(producer, {
      name: "Another producer project",
    });
    await inviteAndAcceptFixtureMember(
      local,
      owner,
      project.id,
      guest.userId,
      "viewer",
    );
    const others = [];
    for (const role of ["administrator", "editor", "researcher"] as const) {
      const member = await register(role);
      await inviteAndAcceptFixtureMember(
        local,
        owner,
        project.id,
        member.userId,
        role,
      );
      others.push(member);
    }
    const outsider = await register("outsider");
    for (const actor of [guest, producer, ...others, outsider]) {
      expect(await hosted.canStartProjects(actor)).toBe(false);
      await expect(
        hosted.createProject(actor, { name: "Denied" }),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    expect((await database.query("SELECT id FROM projects")).rows).toHaveLength(
      2,
    );
    await expect(
      noOwner.createProject(owner, { name: "No implicit owner" }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await local.canStartProjects(guest)).toBe(true);
    const state = await hosted.pilotPeopleState(
      ownerSubject,
      project.id,
      guest.externalSubject,
    );
    // Invitation journals compare exactly these first four parts.
    expect(state.revision).toMatch(
      new RegExp(
        `^${guest.userId}:${state.generation}:${state.version}:0:`,
        "u",
      ),
    );
    const input = {
      projectId: project.id,
      subject: guest.externalSubject,
      role: "viewer" as const,
      action: "permission" as const,
      expectedRevision: state.revision,
      canStartProjects: true,
    };
    await expect(
      hosted.changePilotPerson({
        ...input,
        producerSubject: producer.externalSubject,
        projectId: producerProject.id,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    const granted = await hosted.changePilotPerson({
      ...input,
      producerSubject: ownerSubject,
    });
    expect(granted.canStartProjects).toBe(true);
    // An unanswered invitation elsewhere can't keep the permission in place.
    const handle = (await local.getCurrentUser(guest)).handle;
    const waiting = await local.createProjectInvitation(
      producer,
      producerProject.id,
      {
        handle,
        role: "viewer",
        idempotencyKey: randomUUID(),
        expiresInDays: 7,
      },
    );
    for (const canStartProjects of [false, true]) {
      const current = await hosted.pilotPeopleState(
        ownerSubject,
        project.id,
        guest.externalSubject,
      );
      expect(current.pending).toBe(true);
      expect(
        await hosted.changePilotPerson({
          ...input,
          producerSubject: ownerSubject,
          expectedRevision: current.revision,
          canStartProjects,
        }),
      ).toMatchObject({ canStartProjects });
    }
    await local.revokeProjectInvitation(
      producer,
      producerProject.id,
      waiting.id,
      { expectedVersion: waiting.version, idempotencyKey: randomUUID() },
    );
    expect(await noOwner.canStartProjects(guest)).toBe(true);
    const owned = await hosted.createProject(guest, { name: "Allowed" });
    const afterCreate = await hosted.pilotPeopleState(
      ownerSubject,
      project.id,
      guest.externalSubject,
    );
    expect(afterCreate.revision).not.toBe(granted.revision);
    expect(afterCreate.otherMemberships).toBe(1);
    expect(afterCreate.removalInventory).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          projectId: project.id,
          role: "viewer",
          name: "Owner project",
          kind: "shared",
          state: "active",
        }),
        expect.objectContaining({
          projectId: owned.id,
          role: "owner",
          name: "Allowed",
          kind: "shared",
          state: "active",
        }),
      ]),
    );
    expect(afterCreate.removalInventory).toHaveLength(2);
    await expect(
      hosted.pilotPeopleState(guest.externalSubject, owned.id, ownerSubject),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      hosted.changePilotPerson({
        ...input,
        producerSubject: ownerSubject,
        expectedRevision: granted.revision,
        canStartProjects: false,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    // Undoing an invitation never removes an owner; only removing the whole
    // account does (scripts/pilot-host/shared-account-removal.postgres.test.ts).
    await expect(
      hosted.changePilotPerson({
        projectId: project.id,
        subject: guest.externalSubject,
        role: "viewer",
        action: "remove",
        producerSubject: ownerSubject,
        expectedRevision: afterCreate.revision,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await local.getOwnMembership(guest, owned.id)).toMatchObject({
      role: "owner",
    });
    const revoked = await hosted.changePilotPerson({
      ...input,
      producerSubject: ownerSubject,
      expectedRevision: afterCreate.revision,
      canStartProjects: false,
    });
    expect(revoked.canStartProjects).toBe(false);
    await expect(
      hosted.createProject(guest, { name: "Revoked" }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      hosted.changePilotPerson({
        ...input,
        producerSubject: ownerSubject,
        subject: ownerSubject,
        canStartProjects: false,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(await hosted.canStartProjects(owner)).toBe(true);
    // Exercise the migration against actual existing owner and non-owner rows.
    await database.exec("ALTER TABLE users DROP COLUMN can_start_projects");
    await database.exec(
      await readFile(
        new URL(
          "../../db-cloud/migrations/0121_project_creation_permission.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    expect(await noOwner.canStartProjects(producer)).toBe(true);
    // Everyone who already had an account but owns nothing, whatever their role.
    for (const actor of [...others, outsider])
      expect(await noOwner.canStartProjects(actor)).toBe(false);
    const newcomer = await register("newcomer");
    expect(await noOwner.canStartProjects(newcomer)).toBe(false);
  } finally {
    await database.close();
  }
});

it("refuses whole-account removal against a stale revision", async () => {
  const database = await createMigratedCloudTestDatabase();
  try {
    const producerSubject = "cognito:fixture#owner";
    const hosted = new SharedProjectCatalog(
      database,
      new MemoryTranscriptObjectStore(),
      undefined,
      undefined,
      undefined,
      undefined,
      { ownerSubject: producerSubject },
    );
    const owner = { userId: randomUUID(), externalSubject: producerSubject };
    const guest = {
      userId: randomUUID(),
      externalSubject: "cognito:fixture#guest",
    };
    await hosted.registerUser(owner, "Owner");
    await hosted.registerUser(guest, "Guest");
    const home = await hosted.createProject(owner, { name: "Home" });
    const base = {
      producerSubject,
      projectId: home.id,
      subject: guest.externalSubject,
      role: "viewer" as const,
    };
    const read = () =>
      hosted.pilotPeopleState(producerSubject, home.id, guest.externalSubject);
    const initial = await read();
    const granted = await hosted.changePilotPerson({
      ...base,
      action: "grant",
      expectedRevision: initial.revision,
    });
    expect(granted.revision).not.toBe(initial.revision);
    const remove = (expectedRevision: string) =>
      hosted.changePilotPerson({
        ...base,
        action: "remove",
        wholeAccount: true,
        expectedRevision,
      });
    const staleOutcome = await remove(initial.revision).then(
      () => ({ statusCode: 200 }),
      (error: unknown) => error,
    );
    expect(staleOutcome).toMatchObject({ statusCode: 409 });
    expect(await read()).toEqual(granted);
    expect(await remove(granted.revision)).toMatchObject({
      disabled: true,
      role: null,
    });
  } finally {
    await database.close();
  }
});

it("lets nobody back in while their removal is unfinished, and clears someone who never signed in", async () => {
  const database = await createMigratedCloudTestDatabase();
  try {
    const store = new MemoryTranscriptObjectStore();
    const producerSubject = "cognito:fixture#owner";
    const policy = [undefined, undefined, undefined, undefined] as const;
    const hosted = new SharedProjectCatalog(database, store, ...policy, {
      ownerSubject: producerSubject,
    });
    const person = async (name: string) => {
      const actor = {
        userId: randomUUID(),
        externalSubject: `cognito:fixture#${name}`,
      };
      await hosted.registerUser(actor, name);
      return actor;
    };
    const owner = await person("owner");
    const guest = await person("guest");
    await database.query(
      "UPDATE users SET can_start_projects=true WHERE id=$1",
      [guest.userId],
    );
    const home = await hosted.createProject(owner, { name: "Home" });
    const theirs = await hosted.createProject(guest, { name: "Theirs" });
    const base = {
      producerSubject,
      projectId: home.id,
      subject: guest.externalSubject,
      role: "viewer" as const,
    };
    const revision = async (subject = base.subject) =>
      (await hosted.pilotPeopleState(producerSubject, home.id, subject))
        .revision;

    const dying = new SharedProjectCatalog(database, store, ...policy, {
      ownerSubject: producerSubject,
    });
    const steps = dying as unknown as {
      pilotRemovalStep(...input: unknown[]): Promise<unknown>;
    };
    const step = steps.pilotRemovalStep.bind(dying);
    vi.spyOn(steps, "pilotRemovalStep")
      .mockImplementationOnce(step)
      .mockImplementationOnce(step)
      .mockRejectedValueOnce(new Error("crash"));
    await expect(
      dying.changePilotPerson({
        ...base,
        action: "remove",
        wholeAccount: true,
        expectedRevision: await revision(),
      }),
    ).rejects.toThrow("crash");
    // Lowering the leftover role must not open the way back in.
    await hosted.changeMemberRole(
      owner,
      theirs.id,
      guest.userId,
      "viewer",
      Number(
        (
          await database.query<{ version: number }>(
            "SELECT version FROM project_members WHERE project_id=$1 AND user_id=$2",
            [theirs.id, guest.userId],
          )
        ).rows[0]!.version,
      ),
    );
    await expect(
      hosted.changePilotPerson({
        ...base,
        action: "grant",
        expectedRevision: await revision(),
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await hosted.changePilotPerson({
      ...base,
      action: "remove",
      wholeAccount: true,
      expectedRevision: "",
    });
    // A finished removal can be followed by a fresh invitation, with nothing back.
    expect(
      await hosted.changePilotPerson({
        ...base,
        action: "grant",
        expectedRevision: await revision(),
      }),
    ).toMatchObject({ otherMemberships: 0, canStartProjects: false });

    const never = "cognito:fixture#never-signed-in";
    expect(
      await hosted.changePilotPerson({
        ...base,
        subject: never,
        action: "remove",
        wholeAccount: true,
        expectedRevision: await revision(never),
      }),
    ).toMatchObject({ disabled: true, role: null, otherMemberships: 0 });
  } finally {
    await database.close();
  }
});
