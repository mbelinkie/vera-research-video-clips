import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AuthenticatedActor } from "@research-video/contracts";
import {
  AuthorityJournal,
  initializeAuthorityJournal,
} from "./authority-journal.ts";
import { applyRestoredAuthority } from "./shared-promotion.ts";
import {
  runSharedNightlyBackup,
  runSharedRestore,
  runSharedUpdate,
  reopenSharedOriginal,
  SharedUpdateRolledBack,
} from "./shared-release.ts";
import {
  canRehearse,
  sha,
  startRehearsal,
  type Pin,
} from "./shared-rehearsal-fixture.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

// One story, in order: each step starts from what the previous one left.
describe.skipIf(!canRehearse)("one shared catalog, start to finish", () => {
  let r: Awaited<ReturnType<typeof startRehearsal>>;
  let owner: AuthenticatedActor,
    editor: AuthenticatedActor,
    producer: AuthenticatedActor,
    waiting: AuthenticatedActor;
  let project: string, picture: Pin;
  const original = Buffer.from("the original quote picture");
  let session: string, agent: unknown, nightly: string;
  const authoring = () => r.running().authoring;
  const remove = async (who: AuthenticatedActor) => {
    const member = await r.member(project, who.userId);
    await r
      .running()
      .catalog.removeMember(owner, project, who.userId, member!.version);
  };
  const titles = () => authoring().history(project, owner.userId);

  beforeAll(async () => {
    r = await startRehearsal();
    owner = await r.person("owner");
    editor = await r.person("editor");
    producer = await r.person("producer");
    waiting = await r.person("waiting");
    const created = await r
      .running()
      .catalog.createProject(owner, { name: "Synthetic" });
    project = created.id;
    await r.invite(owner, project, editor, "editor");
    await r.invite(owner, project, producer, "administrator");
    picture = await r.keepPicture(project, original);
    await authoring().createScript(project, owner.userId, picture);
    session = await authoring().openSession(project, editor.userId);
    await authoring().save(project, editor.userId, session, "Second draft");
    agent = await authoring().pairAgent(project, producer.userId);
  });
  afterAll(async () => {
    await r?.stop();
  });

  it("backs up both services at night and brings them back with nothing changed", async () => {
    // An ordinary evening first: one tab closed mid-load, one server error.
    const leaving = new AbortController();
    const abandoned = r.api("/slow", leaving.signal);
    setTimeout(() => leaving.abort(), 50);
    await expect(abandoned).rejects.toThrow();
    expect((await r.api("/fail")).status).toBe(500);
    expect((await r.api("/ok")).status).toBe(200);
    const host = r.host();
    nightly = host.maintenance.operation;
    const { opened, drill } = await runSharedNightlyBackup(host, {
      drill: true,
    });
    expect(opened.identity.epoch).toBe(2);
    // The drill restored every script row and the kept picture, then tidied up.
    expect(drill!.scripts.some((t) => t.count > 0)).toBe(true);
    expect(drill!.pictures).toBe(1);
    expect(
      (
        await r.admin.query(
          "SELECT 1 FROM pg_database WHERE datname LIKE 'vera_shared_drill%'",
        )
      ).rows,
    ).toEqual([]);
    expect(await titles()).toEqual(["First draft", "Second draft"]);
    // Nobody was signed out by a backup.
    await authoring().save(project, editor.userId, session, "Third draft");
    expect(await authoring().agentWorks(agent)).toBe(true);
  });

  it("still backs up after a service crashed and was started again", async () => {
    await r.crash("research-worker");
    await r.startJob("research-worker");
    await runSharedNightlyBackup(r.host());
    expect(await titles()).toContain("Third draft");
  });

  it("stays closed when a service dies unproved, then opens on explicit recovery", async () => {
    await r.crash("authoring");
    const host = r.host();
    await expect(runSharedNightlyBackup(host)).rejects.toThrow(
      "both services stay closed",
    );
    await expect(
      r.gate.admit(host.maintenance.identity, "authoring", "startup"),
    ).rejects.toThrow();
    await reopenSharedOriginal(host);
    await authoring().save(project, editor.userId, session, "After recovery");
  });

  it("recovers from an interrupted membership change without applying it", async () => {
    const member = (await r.member(project, editor.userId))!;
    const { broker } = r.running();
    const op = await broker.begin([
      {
        kind: "member-remove",
        project,
        user: editor.userId,
        generation: member.version,
        priorRole: "editor",
      },
    ]);
    await expect(broker.writerFailed(op)).rejects.toThrow();
    const { operation } = JSON.parse(
      await readFile(join(r.dirs.gate, "fence.json"), "utf8"),
    ) as { operation: string };
    await runSharedNightlyBackup(r.host({ operation }));
    expect(await r.member(project, editor.userId)).toMatchObject({
      role: "editor",
    });
    await authoring().save(project, editor.userId, session, "Still a member");
  });

  it("applies two membership changes made at the same moment", async () => {
    const [one, two] = [await r.person("one"), await r.person("two")];
    const second = await r
      .running()
      .catalog.createProject(producer, { name: "Another" });
    await r.invite(owner, project, one, "viewer");
    await r.invite(producer, second.id, two, "viewer");
    const [a, b] = [
      (await r.member(project, one.userId))!,
      (await r.member(second.id, two.userId))!,
    ];
    const { catalog } = r.running();
    await Promise.all([
      catalog.removeMember(owner, project, one.userId, a.version),
      catalog.removeMember(producer, second.id, two.userId, b.version),
    ]);
    expect(await r.member(project, one.userId)).toBeUndefined();
    expect(await r.member(second.id, two.userId)).toBeUndefined();
  });

  it("gives one project one name in both services, whoever renames it", async () => {
    const { catalog } = r.running();
    const { version } = await catalog.getProject(owner, project);
    // Two Producers rename from the same screen at the same moment.
    const attempts = await Promise.allSettled(
      [owner, producer].map((who, i) =>
        catalog.renameProject(who, project, {
          name: `Renamed ${i}`,
          expectedVersion: version,
          idempotencyKey: randomUUID(),
        }),
      ),
    );
    const won = attempts.findIndex((a) => a.status === "fulfilled");
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    expect(attempts[1 - won]).toMatchObject({ reason: { statusCode: 409 } });
    const now = { name: `Renamed ${won}`, version: version + 1 };
    expect(await catalog.getProject(owner, project)).toMatchObject(now);
    expect(
      (await catalog.listProjects(owner)).find((p) => p.id === project),
    ).toMatchObject(now);
    for (const who of [owner, editor])
      expect(await authoring().projectName(project, who.userId)).toEqual(now);
    await expect(
      authoring().projectName(project, waiting.userId),
    ).rejects.toThrow();
  });

  // The stand-in cannot make a script: set VERA_AUTHORING_CHECKOUT.
  it.runIf(process.env.VERA_AUTHORING_CHECKOUT)(
    "opens a brand-new project in both modes with one script",
    async () => {
      const { catalog } = r.running();
      const fresh = await catalog.createProject(owner, { name: "Brand new" });
      const scripts = await Promise.all(
        [1, 2, 3].map(() => authoring().firstOpen!(fresh.id, owner.userId)),
      );
      expect(new Set(scripts.map((s) => s.documentId)).size).toBe(1);
      expect(await authoring().projectName(fresh.id, owner.userId)).toEqual({
        name: "Brand new",
        version: 1,
      });
      await expect(
        authoring().firstOpen!(fresh.id, editor.userId),
      ).rejects.toThrow();
    },
  );

  it("undoes a failed update without losing an accepted save", async () => {
    const before = await titles();
    const update = runSharedUpdate(r.host(), {
      releases: { research: "3".repeat(40), authoring: "4".repeat(40) },
      candidateName: "vera_shared_failed",
      migrate: () => Promise.reject(new Error("synthetic migration failure")),
      approved: r.approved,
    });
    const undone = (await update.catch(
      (error: unknown) => error,
    )) as SharedUpdateRolledBack;
    expect(undone).toBeInstanceOf(SharedUpdateRolledBack);
    expect(undone.cause).toMatchObject({
      message: "synthetic migration failure",
    });
    const { release } = r.running();
    expect(release.identity.database.databaseName).toBe("vera_catalog_live");
    expect(release.releases.research).toBe("1".repeat(40));
    expect(await titles()).toEqual(before);
    await authoring().save(project, editor.userId, session, "Fourth draft");
  });

  it("installs an update on a verified copy and keeps everyone signed in", async () => {
    const before = await titles();
    const { migrate } = authoring();
    const { opened } = await runSharedUpdate(r.host(), {
      releases: { research: "3".repeat(40), authoring: "4".repeat(40) },
      candidateName: "vera_shared_next",
      // The new release's own migrations; here they are unchanged.
      migrate,
      approved: r.approved,
    });
    expect(opened.identity.database.databaseName).toBe("vera_shared_next");
    expect(opened.releases.authoring).toBe("4".repeat(40));
    expect(await titles()).toEqual(before);
    expect(await r.readPicture(picture)).toEqual(original);
    await authoring().save(project, editor.userId, session, "Fifth draft");
    expect(await authoring().agentWorks(agent)).toBe(true);
  });
  it("restores a script with its history and original picture, without the people removed since", async () => {
    const late = await r.person("late");
    const host = r.host();
    const source = host.maintenance.operation;
    await r.invite(owner, project, waiting, "viewer", false);
    const keptSession = await authoring().openSession(project, owner.userId);
    // Two members' Chrome extensions, both paired when the backup runs.
    const origin = "chrome-extension://" + "a".repeat(32);
    const [lostChrome, keptChrome] = [sha("lost"), sha("kept")];
    const chromeWorks = async (digest: string) =>
      (await r.running().catalog.chromeActor(origin, digest)) !== undefined;
    for (const [who, digest] of [
      [waiting, lostChrome],
      [owner, keptChrome],
    ] as const)
      await r.running().catalog.connectChrome(who, {
        id: randomUUID(),
        digest,
        origin,
        expiresAt: new Date(Date.now() + 86_400_000),
      });
    await runSharedNightlyBackup(host);
    // A backup alone disconnects nobody.
    expect(await chromeWorks(lostChrome)).toBe(true);
    const saved = await titles();
    const oldNumbers = (await r.member(project, owner.userId))!.version;
    const ownerSession = await authoring().openSession(project, owner.userId);

    // After the backup: a laptop is lost and its Chrome is disconnected.
    await r.running().catalog.disconnectChrome(waiting, lostChrome);
    expect(await chromeWorks(lostChrome)).toBe(false);
    expect(await chromeWorks(keptChrome)).toBe(true);
    // Someone joins and leaves again. The backup knows the account, not the member.
    await r.invite(owner, project, late, "viewer");
    await remove(late);
    // Two people leave and Research replaces the picture.
    await remove(editor);
    await remove(producer);
    expect(await authoring().agentWorks(agent)).toBe(false);
    await rm(
      join(
        r.running().release.pictures,
        project,
        picture.revisionId,
        picture.original.sha256,
      ),
    );
    await authoring().save(
      project,
      owner.userId,
      ownerSession,
      "Written after the backup",
    );

    const { restored } = await runSharedRestore(r.host(), {
      sourceOperation: source,
      candidateName: "vera_shared_restored",
      approved: r.approved,
    });
    expect(restored.replayed).toHaveLength(3);
    expect(await titles()).toEqual(saved);
    expect(await r.readPicture(picture)).toEqual(original);
    // The backup had both as members, with a live session and a paired agent.
    expect(await r.member(project, editor.userId)).toBeUndefined();
    expect(await r.member(project, producer.userId)).toBeUndefined();
    await expect(
      authoring().save(project, editor.userId, session, "Never"),
    ).rejects.toThrow();
    expect(await authoring().agentWorks(agent)).toBe(false);
    // Even someone who stayed must sign in again: the backup's own copy of
    // their session was issued under a number the restore has retired.
    await expect(
      authoring().save(project, owner.userId, keptSession, "Never"),
    ).rejects.toThrow();
    // The backup held both Chrome pairings. The disconnected one stays refused,
    // and the other must be paired again like every old credential.
    expect(await chromeWorks(lostChrome)).toBe(false);
    expect(await chromeWorks(keptChrome)).toBe(false);
    // An invitation that was waiting may have been withdrawn since: none survive.
    const { rows } = await r
      .running()
      .database.query(
        "SELECT 1 FROM project_invitations WHERE state='pending'",
      );
    expect(rows).toEqual([]);

    // Opening the project to everyone again is not an invitation to someone who
    // was removed, whether or not the backup already knew them as a member.
    const { catalog } = r.running();
    const governance = async (visibility: "open_to_join" | "invitation_only") =>
      catalog.updateProjectGovernance(owner, project, {
        idempotencyKey: randomUUID(),
        expectedVersion: (
          await r
            .running()
            .database.query<{ version: number }>(
              "SELECT version FROM projects WHERE id=$1",
              [project],
            )
        ).rows[0]!.version,
        action:
          visibility === "open_to_join"
            ? { type: "set_visibility", visibility, confirmOpenToJoin: true }
            : { type: "set_visibility", visibility },
      });
    await governance("open_to_join");
    for (const removed of [editor, producer, late])
      await expect(
        catalog.joinOpenProject(removed, project, {
          idempotencyKey: randomUUID(),
        }),
        removed.externalSubject,
      ).rejects.toThrow();
    await governance("invitation_only");

    // Invited again, they start afresh; the old session and agent stay dead.
    await r.invite(owner, project, editor, "editor");
    await r.invite(owner, project, producer, "administrator");
    expect((await r.member(project, editor.userId))!.version).toBeGreaterThan(
      restored.floor,
    );
    expect(restored.floor).toBeGreaterThan(oldNumbers);
    await expect(
      authoring().save(project, editor.userId, session, "Never"),
    ).rejects.toThrow();
    expect(await authoring().agentWorks(agent)).toBe(false);
    session = await authoring().openSession(project, editor.userId);
    await authoring().save(project, editor.userId, session, "Fresh start");
    agent = await authoring().pairAgent(project, producer.userId);
    expect(await authoring().agentWorks(agent)).toBe(true);
  });

  it("goes back to the release before an update, still without anyone removed since", async () => {
    const { opened } = await runSharedRestore(r.host(), {
      kind: "rollback",
      sourceOperation: nightly,
      candidateName: "vera_shared_rollback",
      approved: r.approved,
    });
    expect(opened.releases).toEqual({
      research: "1".repeat(40),
      authoring: "2".repeat(40),
    });
    expect(await titles()).toEqual(["First draft", "Second draft"]);
    expect(await r.readPicture(picture)).toEqual(original);
    // Both were removed after this backup, so both must be invited again.
    expect(await r.member(project, editor.userId)).toBeUndefined();
    expect(await authoring().agentWorks(agent)).toBe(false);
  });

  it("stays closed until someone names the owner of a project that changed hands", async () => {
    await r.invite(owner, project, producer, "administrator");
    const host = r.host();
    await runSharedNightlyBackup(host);
    const [mine, theirs] = [
      await r.member(project, owner.userId),
      await r.member(project, producer.userId),
    ];
    await r
      .running()
      .catalog.transferOwnership(
        owner,
        project,
        producer.userId,
        mine!.version,
        theirs!.version,
      );
    const restore = (
      candidateName: string,
      owners: Record<string, string> | undefined,
      using = r.host(),
    ) =>
      runSharedRestore(using, {
        sourceOperation: host.maintenance.operation,
        candidateName,
        approved: r.approved,
        ...(owners && { owners }),
      });
    const refused = r.host();
    await expect(
      restore("vera_shared_unnamed", undefined, refused),
    ).rejects.toThrow();
    // Nothing can sign in to either copy, and nothing starts.
    for (const name of [
      "vera_shared_unnamed",
      refused.maintenance.identity.database.databaseName,
    ])
      await expect(
        new Client({
          connectionString: r.postgres.url("vera_authoring_runtime", name),
        }).connect(),
      ).rejects.toThrow();
    await expect(
      r.gate.admit(refused.maintenance.identity, "authoring", "startup"),
    ).rejects.toThrow();
    // The untouched original can always be opened again.
    await reopenSharedOriginal(refused);
    expect(await r.member(project, producer.userId)).toMatchObject({
      role: "owner",
    });
    await restore("vera_shared_named", { [project]: producer.userId });
    expect(await r.member(project, producer.userId)).toMatchObject({
      role: "owner",
    });
    expect(await r.member(project, owner.userId)).toBeUndefined();
  });

  it("keeps a restored account disabled and closed to its old project", async () => {
    const someone = await r.person("someone");
    await r.invite(producer, project, someone, "viewer");
    const host = r.host();
    await runSharedNightlyBackup(host);
    const people = await r
      .running()
      .catalog.pilotPeopleState(
        producer.externalSubject,
        project,
        someone.externalSubject,
      );
    await r.running().catalog.changePilotPerson({
      producerSubject: producer.externalSubject,
      projectId: project,
      subject: someone.externalSubject,
      expectedRevision: people.revision,
      action: "remove",
      role: "viewer",
    });
    // Someone new joins and is shut out as well. The backup has never met them.
    const newcomer = await r.person("newcomer");
    await r.invite(producer, project, newcomer, "viewer");
    const later = await r
      .running()
      .catalog.pilotPeopleState(
        producer.externalSubject,
        project,
        newcomer.externalSubject,
      );
    await r.running().catalog.changePilotPerson({
      producerSubject: producer.externalSubject,
      projectId: project,
      subject: newcomer.externalSubject,
      expectedRevision: later.revision,
      action: "remove",
      role: "viewer",
    });
    // Another newcomer is only removed from the project, not shut out.
    const passing = await r.person("passing");
    await r.invite(producer, project, passing, "viewer");
    await r
      .running()
      .catalog.removeMember(
        producer,
        project,
        passing.userId,
        (await r.member(project, passing.userId))!.version,
      );
    // A third newcomer is only promoted. Nobody may be told to block them.
    const promoted = await r.person("promoted");
    await r.invite(producer, project, promoted, "viewer");
    await r
      .running()
      .catalog.changeMemberRole(
        producer,
        project,
        promoted.userId,
        "editor",
        (await r.member(project, promoted.userId))!.version,
      );
    const { restored } = await runSharedRestore(r.host(), {
      sourceOperation: host.maintenance.operation,
      candidateName: "vera_shared_disabled",
      approved: r.approved,
    });
    // This copy cannot refuse accounts it does not hold, so it says so.
    expect(restored.unknownAccounts.sort()).toEqual(
      [newcomer.userId, passing.userId].sort(),
    );
    const { rows } = await r
      .running()
      .database.query<{ admission_disabled: boolean }>(
        "SELECT admission_disabled FROM users WHERE id=$1",
        [someone.userId],
      );
    expect(rows).toEqual([{ admission_disabled: true }]);
    expect(await r.member(project, someone.userId)).toBeUndefined();
  });

  it("replays a permanent closure only through the product's own closing step", async () => {
    // Research #286 adds closing; until then its record is synthetic here.
    const { identity } = r.running().release;
    const paths = {
      primary: await mkdtemp(join(r.dirs.journal, "closure-")),
      independent: await mkdtemp("/dev/shm/closure-"),
      deployment: identity.deployment,
    };
    try {
      const floor = 1_900_000_000;
      const snapshot = await initializeAuthorityJournal(
        paths,
        randomBytes(32),
        floor,
      );
      const journal = new AuthorityJournal(paths);
      const op = randomUUID();
      await journal.append({
        kind: "intent",
        op,
        denial: { kind: "closure", project },
      });
      await journal.append({
        kind: "committed",
        op,
        resultingGenerations: [],
      });
      await journal.append({ kind: "reserve", ceiling: floor + 1000 });
      const input = {
        connect: () =>
          r.host().connectMaintenanceTo(identity.database.databaseName),
        closed: {
          format: 1 as const,
          mode: "closed" as const,
          operation: randomUUID(),
          ...identity,
          epoch: identity.epoch + 1,
        },
        database: identity.database,
        snapshot,
        latest: await journal.verify(),
        floor,
      };
      await expect(applyRestoredAuthority(input)).rejects.toThrow();
      // A closing step that leaves anyone behind is refused as well.
      await expect(
        applyRestoredAuthority({
          ...input,
          applyClosure: () => Promise.resolve(),
        }),
      ).rejects.toThrow();
      expect(await r.member(project, producer.userId)).toBeDefined();
      const applied = await applyRestoredAuthority({
        ...input,
        applyClosure: async (db, id) => {
          await db.query(
            "DELETE FROM public.project_members WHERE project_id=$1",
            [id],
          );
        },
      });
      expect(applied.closed).toEqual([project]);
      expect(await r.member(project, producer.userId)).toBeUndefined();
      await expect(
        authoring().openSession(project, producer.userId),
      ).rejects.toThrow();
    } finally {
      await rm(paths.independent, { recursive: true, force: true });
    }
  });
});
