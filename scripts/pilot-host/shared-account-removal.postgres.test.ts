import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import type { AuthenticatedActor } from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { runSharedNightlyBackup, runSharedRestore } from "./shared-release.ts";
import { canRehearse, startRehearsal } from "./shared-rehearsal-fixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

type Steps = { pilotRemovalStep(...input: unknown[]): Promise<unknown> };

// #944 with the real journal, permits, row locks and backups. One story, in order.
describe.skipIf(!canRehearse)(
  "removing a person who owns projects from one shared catalog",
  () => {
    let r: Awaited<ReturnType<typeof startRehearsal>>;
    let admin: AuthenticatedActor,
      guest: AuthenticatedActor,
      colleague: AuthenticatedActor;
    let home: string,
      alone: string,
      joined: string,
      secret: string,
      archived: string,
      theirs: string,
      late: string;
    let before: string, sent: string;

    /** The runtime's own catalog, with the Administrator configured. */
    const hosted = (ownerSubject: string | undefined = admin.externalSubject) =>
      new SharedProjectCatalog(
        r.running().database,
        new MemoryTranscriptObjectStore(),
        undefined,
        undefined,
        undefined,
        r.running().broker,
        ownerSubject ? { ownerSubject } : {},
      );
    const seen = (through = home, who = guest) =>
      hosted().pilotPeopleState(
        admin.externalSubject,
        through,
        who.externalSubject,
      );
    const remove = (
      expectedRevision: string,
      over: {
        catalog?: SharedProjectCatalog;
        by?: AuthenticatedActor;
        who?: AuthenticatedActor;
        through?: string;
        wholeAccount?: true | undefined;
        onShutOut?: (generation: number) => void;
      } = {},
    ) =>
      (over.catalog ?? hosted()).changePilotPerson({
        producerSubject: (over.by ?? admin).externalSubject,
        projectId: over.through ?? home,
        subject: (over.who ?? guest).externalSubject,
        action: "remove",
        role: "viewer",
        expectedRevision,
        ...("wholeAccount" in over && !over.wholeAccount
          ? {}
          : { wholeAccount: true as const }),
        ...(over.onShutOut ? { onShutOut: over.onShutOut } : {}),
      });
    /** The process dies once `steps` transactions have committed. */
    const dyingAfter = (steps: number) => {
      const catalog = hosted();
      const real = (catalog as unknown as Steps).pilotRemovalStep.bind(catalog);
      let done = 0;
      vi.spyOn(
        catalog as unknown as Steps,
        "pilotRemovalStep",
      ).mockImplementation((...input) => {
        if (done++ === steps) return Promise.reject(new Error("crash"));
        return real(...input);
      });
      return catalog;
    };
    const rows = async <Row extends Record<string, unknown>>(
      sql: string,
      values: unknown[] = [],
    ) => (await r.running().database.query<Row>(sql, values)).rows;
    /** Everything authority-related, to show that a refusal wrote nothing. */
    const authority = async () => ({
      members: await rows(
        "SELECT project_id,user_id,role,version FROM project_members ORDER BY 1,2",
      ),
      users: await rows(
        "SELECT id,admission_generation,admission_disabled,can_start_projects FROM users ORDER BY 1",
      ),
      journal: (await r.journal.verify()).sequence,
    });
    const oneOwnerEach = async () => {
      expect(
        await rows(`SELECT p.id FROM projects p WHERE 1 <> (
          SELECT count(*) FROM project_members m JOIN users u ON u.id=m.user_id
          WHERE m.project_id=p.id AND m.role='owner' AND NOT u.admission_disabled)`),
      ).toEqual([]);
    };
    const membershipsOf = (who: AuthenticatedActor) =>
      rows<{ project: string; role: string }>(
        "SELECT project_id::text AS project,role FROM project_members WHERE user_id=$1",
        [who.userId],
      );

    beforeAll(async () => {
      r = await startRehearsal();
      admin = await r.person("administrator");
      guest = await r.person("guest");
      colleague = await r.person("colleague");
      const { catalog } = r.running();
      const make = async (
        who: AuthenticatedActor,
        name: string,
        kind: "shared" | "personal" = "shared",
      ) => (await r.running().catalog.createProject(who, { name, kind })).id;
      home = await make(admin, "Home");
      alone = await make(guest, "Alone");
      joined = await make(guest, "Joined");
      secret = await make(guest, "Private", "personal");
      archived = await make(guest, "Archived");
      theirs = await make(colleague, "Theirs");
      await r.invite(admin, home, guest, "viewer");
      await r.invite(guest, alone, colleague, "editor");
      await r.invite(guest, joined, admin, "viewer");
      await r.invite(colleague, theirs, guest, "administrator");
      sent = (await r.invite(guest, joined, colleague, "editor", false)).id;
      await catalog.changeProjectState(guest, archived, "archive", {
        expectedVersion: 1,
        idempotencyKey: randomUUID(),
      });
      await rows("UPDATE users SET can_start_projects=true WHERE id=$1", [
        guest.userId,
      ]);
      const host = r.host();
      before = host.maintenance.operation;
      await runSharedNightlyBackup(host);
      late = await make(guest, "Made after the backup");
    });
    afterAll(async () => {
      await r?.stop();
    });

    it("refuses everyone but the Administrator, the Administrator as target, and a stale list", async () => {
      const state = await seen();
      const unchanged = await authority();
      const refused = { statusCode: 403 };
      // A project's own Producer, even for somebody in it.
      await expect(
        remove(state.revision, { by: colleague, through: theirs }),
      ).rejects.toMatchObject(refused);
      await expect(
        remove(state.revision, { by: guest, through: alone, who: admin }),
      ).rejects.toMatchObject(refused);
      await expect(
        remove(state.revision, { who: admin }),
      ).rejects.toMatchObject(refused);
      for (const catalog of [r.running().catalog, hosted("")])
        await expect(remove(state.revision, { catalog })).rejects.toMatchObject(
          refused,
        );
      // Undoing an invitation still never reaches another project.
      await expect(
        remove(state.revision, { wholeAccount: undefined }),
      ).rejects.toMatchObject(refused);
      expect(await authority()).toEqual(unchanged);

      // Someone the Administrator has never been shown a list for.
      const waiting = await r.invite(admin, home, colleague, "viewer", false);
      const theirState = await seen(home, colleague);
      await expect(
        remove(theirState.revision, { who: colleague }),
      ).rejects.toMatchObject(refused);
      await r
        .running()
        .catalog.revokeProjectInvitation(admin, home, waiting.id, {
          expectedVersion: waiting.version,
          idempotencyKey: randomUUID(),
        });

      const extra = await r
        .running()
        .catalog.createProject(guest, { name: "Started while confirming" });
      const now = await authority();
      await expect(remove(state.revision)).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(await authority()).toEqual(now);
      expect((await seen()).removalInventory).toContainEqual(
        expect.objectContaining({ projectId: extra.id, role: "owner" }),
      );
    });

    it("leaves the person working when it stops after joining, and carries on from there", async () => {
      const { revision } = await seen();
      const { sequence } = await r.journal.verify();
      await expect(
        remove(revision, { catalog: dyingAfter(1) }),
      ).rejects.toThrow("crash");
      await oneOwnerEach();
      expect(await r.member(alone, guest.userId)).toMatchObject({
        role: "owner",
      });
      expect(await r.member(alone, admin.userId)).toMatchObject({
        role: "administrator",
      });
      // The role they already had is left alone until it becomes owner.
      expect(await r.member(joined, admin.userId)).toMatchObject({
        role: "viewer",
      });
      expect(await hosted().canStartProjects(guest)).toBe(true);
      expect((await r.journal.verify()).sequence).toBe(sequence);
      // The person can put the Administrator out again; that is only a delay.
      await r
        .running()
        .catalog.removeMember(
          guest,
          alone,
          admin.userId,
          (await r.member(alone, admin.userId))!.version,
        );
      expect((await seen()).revision).toBe(revision);
    });

    it("has already shut the person out, with every project owned, when it stops before clearing", async () => {
      const shutOut = vi.fn();
      const { generation, revision } = await seen();
      await expect(
        remove(revision, { catalog: dyingAfter(2), onShutOut: shutOut }),
      ).rejects.toThrow("crash");
      expect(shutOut).toHaveBeenCalledOnce();
      expect(shutOut.mock.calls[0]![0]).toBeGreaterThan(generation);
      await oneOwnerEach();
      for (const id of [alone, joined, secret, archived, late])
        expect(await r.member(id, admin.userId)).toMatchObject({
          role: "owner",
        });
      // What is left opens nothing.
      expect(await membershipsOf(guest)).toHaveLength(6);
      expect(
        (await membershipsOf(guest)).every((m) => m.role === "administrator"),
      ).toBe(true);
      const { catalog } = r.running();
      for (const id of [home, alone, joined, secret, archived, theirs])
        await expect(catalog.getProject(guest, id)).rejects.toMatchObject({
          statusCode: 404,
          message: "User is not registered.",
        });
      await expect(
        catalog.createProject(guest, { name: "Never" }),
      ).rejects.toMatchObject({ statusCode: 404 });
      expect(
        await catalog.subjectAdmission(guest.externalSubject),
      ).toMatchObject({ disabled: true });
      // Nor can anybody let them back in half way, whatever the row says.
      await catalog.changeMemberRole(
        admin,
        alone,
        guest.userId,
        "viewer",
        (await r.member(alone, guest.userId))!.version,
      );
      const half = await seen();
      expect(half).toMatchObject({ disabled: true, role: null });
      await expect(
        hosted().changePilotPerson({
          producerSubject: admin.externalSubject,
          projectId: home,
          subject: guest.externalSubject,
          action: "grant",
          role: "viewer",
          expectedRevision: half.revision,
        }),
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it("finishes on Retry through another project, and a second Retry changes nothing", async () => {
      const done = await remove("not needed any more", { through: alone });
      expect(done).toMatchObject({
        disabled: true,
        role: null,
        otherMemberships: 0,
        canStartProjects: false,
      });
      expect(await membershipsOf(guest)).toEqual([]);
      await oneOwnerEach();
      const settled = await authority();
      await remove("nor now");
      expect(await authority()).toEqual(settled);

      // Nothing else moved: names, states, kinds and the other people.
      expect(
        await rows(
          "SELECT id::text,kind,state FROM projects WHERE id=ANY($1::uuid[]) ORDER BY name",
          [[alone, joined, secret, archived]],
        ),
      ).toEqual([
        { id: alone, kind: "shared", state: "active" },
        { id: archived, kind: "shared", state: "archived" },
        { id: joined, kind: "shared", state: "active" },
        { id: secret, kind: "personal", state: "active" },
      ]);
      expect(await r.member(alone, colleague.userId)).toMatchObject({
        role: "editor",
      });
      expect(await r.member(theirs, colleague.userId)).toMatchObject({
        role: "owner",
      });
      expect(
        await rows(
          "SELECT count(*)::int AS members FROM project_members WHERE project_id=$1",
          [secret],
        ),
      ).toEqual([{ members: 1 }]);
      expect(
        await rows("SELECT state FROM project_invitations WHERE id=$1", [sent]),
      ).toEqual([{ state: "revoked" }]);
      expect(
        await rows(
          "SELECT 1 FROM revoked_project_member_versions WHERE user_id=$1 AND open_join_blocked",
          [guest.userId],
        ),
      ).toHaveLength(8);
      const events = await rows<{ event: string }>(
        "SELECT event_type AS event FROM project_governance_audit_events WHERE project_id=$1 AND actor_user_id=$2 ORDER BY event_type",
        [archived, admin.userId],
      );
      expect(events.map((e) => e.event)).toEqual([
        "member_removed",
        "ownership_transferred",
      ]);
      const { pending } = await r.journal.verify();
      expect(pending.size).toBe(0);
    });

    it("never half-applies against changes to the same projects at the same moment", async () => {
      const rival = await r.person("rival");
      const { catalog } = r.running();
      const contested = (
        await catalog.createProject(rival, { name: "Contested" })
      ).id;
      await r.invite(rival, contested, colleague, "editor");
      for (let round = 0; round < 3; round++) {
        const { revision } = await seen(home, rival);
        const owner = await r.member(contested, rival.userId);
        const other = await r.member(contested, colleague.userId);
        const [removed] = await Promise.allSettled([
          remove(revision, { who: rival }),
          catalog.createProject(rival, { name: `Racing ${round}` }),
          catalog.transferOwnership(
            rival,
            contested,
            colleague.userId,
            owner!.version,
            other!.version,
          ),
        ]);
        await oneOwnerEach();
        if (removed.status === "fulfilled") break;
        // A lost race asks for the new list; it never half-applies.
        expect(removed.reason).toMatchObject({ statusCode: 409 });
      }
      // With nobody racing it, the newly confirmed list goes through.
      await remove((await seen(home, rival)).revision, { who: rival });
      await oneOwnerEach();
      expect(await membershipsOf(rival)).toEqual([]);
    });

    it("keeps the person out when a backup from before the removal is restored", async () => {
      const { restored } = await runSharedRestore(r.host(), {
        sourceOperation: before,
        candidateName: "vera_shared_before_removal",
        approved: r.approved,
        owners: Object.fromEntries(
          [alone, joined, secret, archived].map((id) => [id, admin.userId]),
        ),
      });
      expect(Object.keys(restored.owners)).toHaveLength(4);
      expect(await membershipsOf(guest)).toEqual([]);
      expect(
        await r.running().catalog.subjectAdmission(guest.externalSubject),
      ).toMatchObject({ disabled: true });
      await oneOwnerEach();
    });
  },
);
