// #286 with #1256: the original database is gone, and projects had been deleted.
// Real commands, both real services and the real journal, on a new server.
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { AuthenticatedActor } from "@research-video/contracts";
import { localAuthorityBrokerClient } from "../../packages/catalog/src/authority-broker-client.ts";
import { SharedProjectCatalog } from "../../packages/catalog/src/index.ts";
import { LocalTranscriptObjectStore } from "../../packages/storage/src/index.ts";
import { createSharedResearchDatabase } from "./shared-research-database.ts";
import type { SharedRecord } from "./shared-state.ts";
import { noOperation, opened, run } from "./testing/shared-mac-suite.ts";
import { startSyntheticMac, type SyntheticMac } from "./testing/shared-mac.ts";

run("a restore without the original database, after deletions", () => {
  let mac: SyntheticMac;
  let owner: AuthenticatedActor;
  const editor = {
    userId: randomUUID(),
    externalSubject: "cognito:synthetic#editor",
  };
  let kept: string, before: string, since: string, unsure: string;
  let backup: string;

  const broker = () =>
    localAuthorityBrokerClient(join(mac.home, "shared/run/broker.sock"));
  async function withCatalog<T>(
    work: (catalog: SharedProjectCatalog) => Promise<T>,
  ): Promise<T> {
    const { identity, objects } =
      await mac.state<SharedRecord>("shared-release");
    const database = createSharedResearchDatabase(
      mac.url("vera_catalog_runtime", identity.database.databaseName),
      identity.database,
      () => undefined,
    );
    try {
      return await work(
        new SharedProjectCatalog(
          database,
          new LocalTranscriptObjectStore(objects),
          undefined,
          undefined,
          undefined,
          broker(),
        ),
      );
    } finally {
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
  const make = async (catalog: SharedProjectCatalog, name: string) => {
    const { id } = await catalog.createProject(owner, { name });
    const [{ handle }] = (await live<{ handle: string }>(
      "SELECT handle FROM users WHERE id=$1",
      [editor.userId],
    )) as [{ handle: string }];
    const invitation = await catalog.createProjectInvitation(owner, id, {
      handle,
      role: "editor",
      idempotencyKey: randomUUID(),
      expiresInDays: 7,
    });
    await catalog.decideProjectInvitation(editor, invitation.id, {
      idempotencyKey: randomUUID(),
      expectedVersion: invitation.version,
      decision: "accept",
    });
    return id;
  };
  const remove = async (id: string) =>
    withCatalog(async (catalog) =>
      catalog.changeProjectState(owner, id, "delete", {
        expectedVersion: (await catalog.getProject(owner, id)).version,
        idempotencyKey: randomUUID(),
      }),
    );
  const stored = async () =>
    Object.fromEntries(
      (
        await live<{ id: string; state: string; members: string[] }>(
          `SELECT p.id::text AS id,p.state,ARRAY(SELECT m.user_id::text FROM project_members m WHERE m.project_id=p.id) AS members
           FROM projects p`,
        )
      ).map(({ id, state, members }) => [id, { state, members }]),
    );
  const newBackup = async () => {
    const { code, output } = await mac.pilot("backup");
    expect(code, output).toBe(0);
    return (
      await mac.state<{ operation: string; at: string }[]>("shared-backups")
    ).sort((a, b) => b.at.localeCompare(a.at))[0]!.operation;
  };
  const lost = (...args: string[]) =>
    mac.pilot(
      "restore-lost",
      mac.at("backups", `vera-shared-${backup}.verabk`),
      ...args,
    );
  /** A new, empty server, ready for the command. */
  const loseServer = async (journal: string[]) => {
    await mac.loseServer();
    await mac.query("postgres", "CREATE ROLE old_owner LOGIN");
    await lost(...journal);
    await mac.setPasswords();
  };
  const fingerprintIn = (output: string) =>
    /^Fingerprint: ([0-9a-f]{16})$/mu.exec(output)?.[1] ?? "";
  const line = (output: string, id: string) =>
    output.split("\n").find((text) => text.startsWith(`  ${id}  `)) ?? "";

  beforeAll(async () => {
    mac = await startSyntheticMac();
    owner = mac.producer;
    kept = mac.projectId;
    await opened(mac);
    const installed = await mac.pilot("install", "--load");
    expect(installed.code, installed.output).toBe(0);
    await withCatalog(async (catalog) => {
      await catalog.registerUser(editor, "editor");
      before = await make(catalog, "Deleted before the backup");
      since = await make(catalog, "Deleted since the backup");
      unsure = await make(catalog, "Perhaps deleted");
    });
    await remove(before);
    backup = await newBackup();
    await remove(since);
    // A deletion the journal has allowed, and the server dies before it answers.
    const members = await live<{
      user: string;
      generation: number;
      priorRole: "owner" | "editor";
    }>(
      `SELECT user_id::text AS "user",version AS generation,role AS "priorRole" FROM project_members WHERE project_id=$1 ORDER BY 1`,
      [unsure],
    );
    expect(members).toHaveLength(2);
    await broker().begin(
      members.map((m) => ({
        kind: "member-remove" as const,
        project: unsure,
        ...m,
      })),
    );
  });
  afterAll(async () => {
    await mac?.stop();
  });

  it("with the journal, closes what was deleted, and only shuts what may not have been", async () => {
    await loseServer(["--journal", mac.second]);
    const { code, output } = await lost("--journal", mac.second);
    expect(code, output).toBe(0);
    expect(line(output, before)).toContain("DELETED before this backup");
    expect(line(output, since)).toContain("DELETED since");
    expect(line(output, unsure)).toContain("PERHAPS DELETED since");
    expect(line(output, kept)).not.toContain("DELETED");
    const old = await mac.newJournalFolders();
    const confirm = [
      "--journal",
      old.second,
      "--old-host-stopped",
      "--confirm",
      fingerprintIn(output),
      "--owner",
      `${kept}=${owner.userId}`,
    ];
    for (const [id, why] of [
      [before, "was deleted: it cannot have an Owner"],
      [since, "was deleted: it cannot have an Owner"],
      [unsure, "it can only be left shut"],
    ] as const) {
      const refused = await lost(
        ...confirm,
        "--owner",
        `${id}=${owner.userId}`,
      );
      expect(refused.code).not.toBe(0);
      expect(refused.output).toContain(why);
    }
    // None of the three is asked about.
    const done = await lost(...confirm);
    expect(done.code, done.output).toBe(0);
    await noOperation(mac);
    expect(await stored()).toEqual({
      [kept]: { state: "active", members: [owner.userId] },
      [before]: { state: "closed", members: [] },
      [since]: { state: "closed", members: [] },
      [unsure]: { state: "active", members: [] },
    });
    await withCatalog(async (catalog) => {
      for (const id of [before, since, unsure])
        for (const who of [owner, editor])
          await expect(catalog.getProject(who, id)).rejects.toMatchObject({
            statusCode: 403,
          });
      expect((await catalog.getProject(owner, kept)).id).toBe(kept);
    });
  });

  it("is an ordinary installation afterwards, also with closed and shut projects in it", async () => {
    const expected = await stored();
    const operation = await newBackup();
    const { code, output } = await mac.pilot("restore", operation);
    expect(code, output).toBe(0);
    expect(await stored()).toEqual(expected);
  });

  it("without the journal, warns that a project deleted since would open again", async () => {
    let late = "",
      later = "";
    await withCatalog(async (catalog) => {
      late = await make(catalog, "Deleted, and forgotten");
      later = await make(catalog, "Deleted, and remembered");
    });
    backup = await newBackup();
    await remove(late);
    await remove(later);
    const replaced = await mac.newJournalFolders();
    await rm(replaced.second, { recursive: true, force: true });
    await loseServer(["--journal-lost"]);
    const { output: seen } = await lost("--journal-lost");
    expect(seen).toContain(
      "A project deleted after this backup opens again for the Owner you name",
    );
    // Nothing can tell that these two were deleted.
    for (const id of [late, later])
      expect(line(seen, id)).not.toContain("DELETED");
    expect(line(seen, since)).toContain("DELETED before this backup");
    const { code, output } = await lost(
      "--journal-lost",
      "--old-host-stopped",
      "--confirm",
      fingerprintIn(seen),
      ...[
        `${kept}=${owner.userId}`,
        `${unsure}=nobody`,
        `${late}=${owner.userId}`,
        `${later}=nobody`,
      ].flatMap((answer) => ["--owner", answer]),
      "--keep",
      editor.userId,
    );
    expect(code, output).toBe(0);
    expect(await stored()).toEqual({
      [kept]: { state: "active", members: [owner.userId] },
      [before]: { state: "closed", members: [] },
      [since]: { state: "closed", members: [] },
      [unsure]: { state: "active", members: [] },
      [late]: { state: "active", members: [owner.userId] },
      [later]: { state: "active", members: [] },
    });
  });
});
