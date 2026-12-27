// #1256: the original database is gone. Real commands, both real services and
// the real journal, on a new PostgreSQL server after the first one is destroyed.
import { randomUUID } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { AuthenticatedActor } from "@research-video/contracts";
import { localAuthorityBrokerClient } from "../../packages/catalog/src/authority-broker-client.ts";
import { SharedProjectCatalog } from "../../packages/catalog/src/index.ts";
import { LocalTranscriptObjectStore } from "../../packages/storage/src/index.ts";
import {
  authoringCheckout,
  realAuthoring,
  type AuthoringSide,
} from "./shared-rehearsal-fixture.ts";
import { generationBlock } from "./shared-promotion.ts";
import { createSharedResearchDatabase } from "./shared-research-database.ts";
import type { SharedRecord } from "./shared-state.ts";
import {
  fenceOf,
  noOperation,
  opened,
  run,
} from "./testing/shared-mac-suite.ts";
import { startSyntheticMac, type SyntheticMac } from "./testing/shared-mac.ts";

run("a restore when the original database is lost", () => {
  let mac: SyntheticMac;
  let owner: AuthenticatedActor;
  const person = (name: string) => ({
    userId: randomUUID(),
    externalSubject: "cognito:synthetic#" + name,
  });
  const editor = person("editor"),
    producer = person("producer"),
    stays = person("stays"),
    late = person("late"),
    guest = person("guest");
  let projectId: string, privateId: string;
  let backup: string, old: { primary: string; second: string };
  let session: string, agent: unknown, keptSession: string;
  /** The last membership number the lost database gave to anyone. */
  let highest: number;

  /** The product's own catalog and Authoring services, as the running ones use them. */
  async function services<T>(
    work: (
      catalog: SharedProjectCatalog,
      authoring: AuthoringSide,
    ) => Promise<T>,
  ): Promise<T> {
    const { identity, objects } =
      await mac.state<SharedRecord>("shared-release");
    const database = createSharedResearchDatabase(
      mac.url("vera_catalog_runtime", identity.database.databaseName),
      identity.database,
      () => undefined,
    );
    const authoring = await realAuthoring(
      authoringCheckout!,
      mac,
      identity.database,
      true,
    );
    try {
      return await work(
        new SharedProjectCatalog(
          database,
          new LocalTranscriptObjectStore(objects),
          undefined,
          undefined,
          undefined,
          localAuthorityBrokerClient(join(mac.home, "shared/run/broker.sock")),
        ),
        authoring,
      );
    } finally {
      await authoring.close();
      await database.close();
    }
  }
  const live = async <T extends Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ) =>
    mac.query<T>(
      (await mac.state<SharedRecord>("shared-release")).identity.database
        .databaseName,
      sql,
      values,
    );
  const invite = async (
    catalog: SharedProjectCatalog,
    who: AuthenticatedActor,
    role: "administrator" | "editor" | "viewer",
  ) => {
    const [{ handle }] = (await live<{ handle: string }>(
      "SELECT handle FROM users WHERE id=$1",
      [who.userId],
    )) as [{ handle: string }];
    const invitation = await catalog.createProjectInvitation(owner, projectId, {
      handle,
      role,
      idempotencyKey: randomUUID(),
      expiresInDays: 7,
    });
    await catalog.decideProjectInvitation(who, invitation.id, {
      idempotencyKey: randomUUID(),
      expectedVersion: invitation.version,
      decision: "accept",
    });
  };
  const member = async (who: AuthenticatedActor) =>
    (
      await live<{ role: string; version: number }>(
        "SELECT role,version FROM project_members WHERE project_id=$1 AND user_id=$2",
        [projectId, who.userId],
      )
    )[0];
  const setVisibility = async (catalog: SharedProjectCatalog, open: boolean) =>
    catalog.updateProjectGovernance(owner, projectId, {
      idempotencyKey: randomUUID(),
      expectedVersion: (
        await live<{ version: number }>(
          "SELECT version FROM projects WHERE id=$1",
          [projectId],
        )
      )[0]!.version,
      action: open
        ? {
            type: "set_visibility",
            visibility: "open_to_join",
            confirmOpenToJoin: true,
          }
        : { type: "set_visibility", visibility: "invitation_only" },
    });
  const lost = (...args: string[]) =>
    mac.pilot(
      "restore-lost",
      mac.at("backups", `vera-shared-${backup}.verabk`),
      ...args,
    );
  const fingerprintIn = (output: string) =>
    /^Fingerprint: ([0-9a-f]{16})$/mu.exec(output)?.[1] ?? "";
  const latestBackup = async () =>
    (
      await mac.state<{ operation: string; at: string }[]>("shared-backups")
    ).sort((a, b) => b.at.localeCompare(a.at))[0]!.operation;

  beforeAll(async () => {
    mac = await startSyntheticMac();
    owner = mac.producer;
    ({ projectId } = mac);
    await opened(mac);
    const installed = await mac.pilot("install", "--load");
    expect(installed.code, installed.output).toBe(0);
    await services(async (catalog, authoring) => {
      for (const who of [editor, producer, stays, late, guest])
        await catalog.registerUser(who, who.externalSubject.split("#")[1]!);
      await invite(catalog, editor, "editor");
      await invite(catalog, producer, "administrator");
      await invite(catalog, stays, "editor");
      // Removed before the backup, so the backup holds this change's permit,
      // which belongs to a journal the restored copy will not have.
      await invite(catalog, late, "viewer");
      await catalog.removeMember(
        owner,
        projectId,
        late.userId,
        (await member(late))!.version,
      );
      privateId = (
        await catalog.createProject(editor, {
          name: "Private notes",
          kind: "personal",
        })
      ).id;
      session = await authoring.openSession(projectId, editor.userId);
      keptSession = await authoring.openSession(projectId, owner.userId);
      await authoring.save(projectId, editor.userId, session, "Second draft");
      agent = await authoring.pairAgent(projectId, producer.userId);
      expect(await authoring.agentWorks(agent)).toBe(true);
    });
    expect((await mac.pilot("backup")).code).toBe(0);
    backup = await latestBackup();
    // After the backup: two people are removed, one account is shut out, and
    // one last save is made that no backup holds.
    await services(async (catalog, authoring) => {
      for (const who of [editor, producer])
        await catalog.removeMember(
          owner,
          projectId,
          who.userId,
          (await member(who))!.version,
        );
      const people = await catalog.pilotPeopleState(
        owner.externalSubject,
        projectId,
        late.externalSubject,
      );
      await catalog.changePilotPerson({
        producerSubject: owner.externalSubject,
        projectId,
        subject: late.externalSubject,
        expectedRevision: people.revision,
        action: "remove",
        role: "viewer",
      });
      await authoring.save(
        projectId,
        owner.userId,
        keptSession,
        "Never backed up",
      );
    });
    [{ generation: highest }] = (await live<{ generation: number }>(
      "SELECT generation FROM authoring_membership_clock",
    )) as [{ generation: number }];
  });
  afterAll(async () => {
    await mac?.stop();
  });

  it("refuses while the original is still there, and stops nothing", async () => {
    const before = await mac.pid("api");
    const { code, output } = await lost("--journal", mac.second);
    expect(code).not.toBe(0);
    expect(output).toContain("is still here. Use `restore`");
    expect(await mac.pid("api")).toBe(before);
    await noOperation(mac);
  });

  it("asks a new server for its logins, then shows what the backup holds and opens nothing", async () => {
    // First a server that would quietly count and sort text differently.
    await mac.loseServer("SQL_ASCII");
    await mac.query("postgres", "CREATE ROLE old_owner LOGIN");
    await lost("--journal", mac.second);
    await mac.setPasswords();
    const wrong = await lost("--journal", mac.second);
    expect(wrong.code).not.toBe(0);
    expect(wrong.output).toContain("with the same encoding and locale");
    await mac.loseServer();
    await mac.query("postgres", "CREATE ROLE old_owner LOGIN");
    expect((await mac.pilot("restore", backup)).code).not.toBe(0);
    expect((await lost("--journal", mac.second)).output).toContain(
      "\\password in psql",
    );
    await mac.setPasswords();
    // Claiming the journal is lost is refused while it is there.
    expect((await lost("--journal-lost")).output).toContain(
      "still holds a journal",
    );
    const { code, output } = await lost("--journal", mac.second);
    expect(code, output).toBe(0);
    for (const text of [
      projectId,
      `${privateId}  "Private notes" (private)`,
      "3 later removal(s)",
      `member-remove: editor (${editor.userId})`,
      `user-disable: late (${late.userId})`,
      "Nothing is open",
    ])
      expect(output).toContain(text);
    expect(fingerprintIn(output)).not.toBe("");
    expect(
      await mac.query(
        "postgres",
        "SELECT datname FROM pg_database WHERE datname LIKE 'vera%'",
      ),
    ).toEqual([]);
    expect(await readdir(mac.at("assets"))).toEqual([]);
    for (const job of ["api", "authoring", "broker"] as const)
      expect(await mac.pid(job), job).toBe(0);
  });

  it("opens only with the right fingerprint, new journal folders and an answer for every project", async () => {
    const fingerprint = fingerprintIn(
      (await lost("--journal", mac.second)).output,
    );
    const all = [
      "--journal",
      mac.second,
      "--old-host-stopped",
      "--owner",
      `${projectId}=${owner.userId}`,
      "--owner",
      `${privateId}=${editor.userId}`,
    ];
    const refused = async (text: string, ...args: string[]) => {
      const { code, output } = await lost(...args);
      expect(code, output).not.toBe(0);
      expect(output).toContain(text);
      expect(
        await mac.query(
          "postgres",
          "SELECT 1 FROM pg_database WHERE datname LIKE 'vera%' UNION ALL SELECT 1 FROM pg_roles WHERE rolcanlogin AND rolname LIKE 'vera%runtime'",
        ),
      ).toEqual([]);
      // The ordinary restore that failed left its own note. It is put back.
      expect((await mac.state<{ kind: string }>("shared-operation")).kind).toBe(
        "restore",
      );
    };
    await refused("is not empty", ...all, "--confirm", fingerprint);
    old = await mac.newJournalFolders();
    await refused(
      "--old-host-stopped",
      "--journal",
      old.second,
      "--confirm",
      fingerprint,
    );
    await refused(
      "fingerprint does not match",
      ...all,
      "--confirm",
      "0".repeat(16),
    );
    // A person removed since cannot be named Owner.
    await refused(
      "was removed from it after the backup",
      "--journal",
      old.second,
      "--old-host-stopped",
      "--confirm",
      fingerprint,
      "--owner",
      `${projectId}=${producer.userId}`,
      "--owner",
      `${privateId}=nobody`,
    );
    const { code, output } = await lost(...all, "--confirm", fingerprint);
    expect(code, output).toBe(0);
    expect(output).toContain("Restored as a new installation");
    expect(await fenceOf(mac)).toMatchObject({ mode: "open", epoch: 1 });
    await noOperation(mac);
  });

  it("brings the script and its history back to the Owner alone", async () => {
    const back = await mac.signIn();
    const { document } = await back.document();
    expect(document).toMatchObject({ title: "Second draft" });
    expect(await back.history()).toHaveLength(2);
    expect(
      await live(
        "SELECT project_id::text AS project,user_id::text AS who,role FROM project_members ORDER BY role,user_id",
      ),
    ).toEqual(
      [
        { project: projectId, who: owner.userId, role: "owner" },
        { project: privateId, who: editor.userId, role: "owner" },
      ].sort((a, b) => (a.who < b.who ? -1 : 1)),
    );
    expect(
      await live("SELECT id::text AS id FROM users WHERE admission_disabled"),
    ).toEqual([{ id: late.userId }]);
  });

  it("keeps removed people, their old sessions and their old build agent refused, even once invited again", async () => {
    await services(async (catalog, authoring) => {
      const refusals = async () => {
        await expect(
          authoring.save(projectId, editor.userId, session, "Never"),
        ).rejects.toThrow();
        expect(await authoring.agentWorks(agent)).toBe(false);
        // Even the Owner's own session from before the backup.
        await expect(
          authoring.save(projectId, owner.userId, keptSession, "Never"),
        ).rejects.toThrow();
      };
      await refusals();
      // Not just different: no number the lost database ever gave can return,
      // also not one given after the backup, which this copy never saw.
      expect((await member(owner))!.version).toBeGreaterThan(highest);
      await setVisibility(catalog, true);
      for (const who of [editor, producer, stays, late])
        await expect(
          catalog.joinOpenProject(who, projectId, {
            idempotencyKey: randomUUID(),
          }),
        ).rejects.toThrow();
      await setVisibility(catalog, false);
      await invite(catalog, editor, "editor");
      await invite(catalog, producer, "administrator");
      await refusals();
      const fresh = await authoring.openSession(projectId, editor.userId);
      await authoring.save(projectId, editor.userId, fresh, "Fresh start");
      expect(
        await authoring.agentWorks(
          await authoring.pairAgent(projectId, producer.userId),
        ),
      ).toBe(true);
    });
  });

  it("is an ordinary installation afterwards: backup, drill, removal and restore", async () => {
    const drill = await mac.pilot("drill");
    expect(drill.code, drill.output).toBe(0);
    const operation = await latestBackup();
    await services(async (catalog) =>
      catalog.removeMember(
        owner,
        projectId,
        editor.userId,
        (await member(editor))!.version,
      ),
    );
    const { code, output } = await mac.pilot("restore", operation);
    expect(code, output).toBe(0);
    expect(await member(editor)).toBeUndefined();
    expect(await member(producer)).toBeDefined();
    // The journal it replaced can never be used as if nothing had happened since.
    expect((await lost("--journal", old.second)).output).toContain(
      "already used for a restore",
    );
  });

  it("without the journal, asks about every account, and can leave a project shut", async () => {
    // A second loss. The older installation's backups are still in the folder.
    expect((await mac.pilot("backup")).code).toBe(0);
    backup = await latestBackup();
    // The same backup is restored the ordinary way first, so the numbers right
    // after it are used. Then someone it never saw as a member joins and leaves.
    const before = await mac.pilot("restore", backup);
    expect(before.code, before.output).toBe(0);
    await services(async (catalog) => {
      await invite(catalog, guest, "viewer");
      await catalog.removeMember(
        owner,
        projectId,
        guest.userId,
        (await member(guest))!.version,
      );
    });
    [{ generation: highest }] = (await live<{ generation: number }>(
      "SELECT generation FROM authoring_membership_clock",
    )) as [{ generation: number }];
    const replaced = await mac.newJournalFolders();
    await rm(replaced.second, { recursive: true, force: true });
    await mac.loseServer();
    await mac.query("postgres", "CREATE ROLE old_owner LOGIN");
    await lost("--journal-lost");
    await mac.setPasswords();
    const { output: seen } = await lost("--journal-lost");
    expect(seen).toMatch(/^Backup taken: \d{4}-\d\d-\d\d /mu);
    expect(seen).not.toContain("No newer backup");
    expect(seen).toContain("OTHER backups are in the same folder");
    const confirm = [
      "--journal-lost",
      "--old-host-stopped",
      "--confirm",
      fingerprintIn(seen),
      "--owner",
      `${projectId}=${owner.userId}`,
      "--owner",
      `${privateId}=nobody`,
    ];
    const { output: asked } = await lost(...confirm);
    expect(asked).toContain(`(${stays.userId}) was shut out since`);
    const { code, output } = await lost(
      ...confirm,
      "--keep",
      stays.userId,
      "--keep",
      producer.userId,
      "--keep",
      guest.userId,
      "--shut-out",
      editor.userId,
    );
    expect(code, output).toBe(0);
    expect(
      await live(
        "SELECT project_id::text AS project,user_id::text AS who FROM project_members",
      ),
    ).toEqual([{ project: projectId, who: owner.userId }]);
    const shutOut = await live<{ id: string }>(
      "SELECT id::text AS id FROM users WHERE admission_disabled",
    );
    expect(shutOut.map(({ id }) => id).sort()).toEqual(
      [late.userId, editor.userId].sort(),
    );
    expect((await member(owner))!.version).toBeGreaterThan(highest);
    // Nobody can know that the guest was removed, so nobody may simply join.
    await services(async (catalog) => {
      await setVisibility(catalog, true);
      for (const who of [guest, stays, producer])
        await expect(
          catalog.joinOpenProject(who, projectId, {
            idempotencyKey: randomUUID(),
          }),
        ).rejects.toThrow();
      await setVisibility(catalog, false);
    });
  });

  it("gives out other numbers each time the same backup is restored without a journal", async () => {
    const given = async () =>
      (
        await live<{ generation: number }>(
          "SELECT generation FROM authoring_membership_clock",
        )
      )[0]!.generation;
    const first = await given();
    const replaced = await mac.newJournalFolders();
    await rm(replaced.second, { recursive: true, force: true });
    await mac.loseServer();
    await mac.query("postgres", "CREATE ROLE old_owner LOGIN");
    await lost("--journal-lost");
    await mac.setPasswords();
    const { output: seen } = await lost("--journal-lost");
    const { code, output } = await lost(
      "--journal-lost",
      "--old-host-stopped",
      "--confirm",
      fingerprintIn(seen),
      "--owner",
      `${projectId}=${owner.userId}`,
      "--owner",
      `${privateId}=nobody`,
      ...[stays, producer, guest, editor].flatMap(({ userId }) => [
        "--keep",
        userId,
      ]),
    );
    expect(code, output).toBe(0);
    // Nowhere near what the first such restore gave the same Owner, and not a
    // whole number of blocks away: 400 fixed steps would repeat sooner or later.
    const apart = Math.abs((await member(owner))!.version - first);
    expect(apart).toBeGreaterThan(10_000);
    const past = apart % generationBlock;
    expect(Math.min(past, generationBlock - past)).toBeGreaterThan(50);
    // A project left shut does not stand in the way of later work.
    expect((await mac.pilot("backup")).code).toBe(0);
    const next = await mac.pilot("restore", await latestBackup());
    expect(next.code, next.output).toBe(0);
  });
});
