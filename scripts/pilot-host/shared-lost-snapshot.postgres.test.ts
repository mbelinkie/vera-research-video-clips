// #1238: the whole Mac is gone. Both journal folders were on its one disk, and only
// the files that reached iCloud Drive and the backup key are left. Real commands,
// both real services and the real journal, on a new server.
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { localAuthorityBrokerClient } from "../../packages/catalog/src/authority-broker-client.ts";
import { SharedProjectCatalog } from "../../packages/catalog/src/index.ts";
import { LocalTranscriptObjectStore } from "../../packages/storage/src/index.ts";
import { createSharedResearchDatabase } from "./shared-research-database.ts";
import type { SharedRecord } from "./shared-state.ts";
import { noOperation, opened, run } from "./testing/shared-mac-suite.ts";
import { startSyntheticMac, type SyntheticMac } from "./testing/shared-mac.ts";

run("a restore from the journal snapshot in iCloud Drive", () => {
  let mac: SyntheticMac;
  let kept: string, deleted: string, backup: string;
  const editor = {
    userId: randomUUID(),
    externalSubject: "cognito:synthetic#editor",
  };
  let folders = 0;
  /** The synthetic Mac's own iCloud Drive: its HOME is its root. */
  const cloud = (...names: string[]) =>
    mac.at("Library/Mobile Documents/com~apple~CloudDocs/backups", ...names);
  /** One disk: two new, empty journal folders on it, and the setting. */
  const oneDisk = async () => {
    const [primary, second] = [++folders, ++folders].map((n) =>
      mac.at(`one-disk-${n}`),
    ) as [string, string];
    for (const folder of [primary, second])
      await mkdir(folder, { mode: 0o700 });
    const use = () =>
      mac.writeEnv(
        { PILOT_BACKUP_DESTINATION: cloud() },
        {
          SHARED_JOURNAL_PRIMARY: primary,
          SHARED_JOURNAL_SECOND: second,
          SHARED_JOURNAL_SAME_DISK: "on",
        },
      );
    await use();
    return { primary, second, use };
  };
  let disk: Awaited<ReturnType<typeof oneDisk>>;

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
          localAuthorityBrokerClient(join(mac.home, "shared/run/broker.sock")),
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
  const snapshots = async () =>
    (await readdir(cloud()))
      .filter((name) => name.startsWith("vera-journal-"))
      .sort();
  const upToDate = () =>
    expect
      .poll(async () => (await mac.pilot("status")).output, { timeout: 30_000 })
      .toMatch(/^Journal in iCloud Drive: copy \d+; whether/mu);
  const lost = (...args: string[]) =>
    mac.pilot("restore-lost", cloud(`vera-shared-${backup}.verabk`), ...args);
  const fingerprintIn = (output: string) =>
    /^Fingerprint: ([0-9a-f]{16})$/mu.exec(output)?.[1] ?? "";

  beforeAll(async () => {
    mac = await startSyntheticMac();
    kept = mac.projectId;
    disk = await oneDisk();
    // An ordinary local folder of the right name is not there yet: nothing opens.
    const refused = await mac.pilot(
      "shared-activate",
      mac.live,
      mac.at("pictures"),
    );
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain("Nothing was opened");
    await mkdir(cloud(), { recursive: true, mode: 0o700 });
    await opened(mac);
    const installed = await mac.pilot("install", "--load");
    expect(installed.code, installed.output).toBe(0);
    await withCatalog(async (catalog) => {
      await catalog.registerUser(editor, "editor");
      deleted = (
        await catalog.createProject(mac.producer, { name: "Deleted later" })
      ).id;
      const [{ handle }] = (await live<{ handle: string }>(
        "SELECT handle FROM users WHERE id=$1",
        [editor.userId],
      )) as [{ handle: string }];
      const invitation = await catalog.createProjectInvitation(
        mac.producer,
        kept,
        {
          handle,
          role: "editor",
          idempotencyKey: randomUUID(),
          expiresInDays: 7,
        },
      );
      await catalog.decideProjectInvitation(editor, invitation.id, {
        idempotencyKey: randomUUID(),
        expectedVersion: invitation.version,
        decision: "accept",
      });
    });
    const made = await mac.pilot("backup");
    expect(made.code, made.output).toBe(0);
    [{ operation: backup }] = (await mac.state("shared-backups")) as [
      { operation: string },
    ];
  });
  afterAll(async () => {
    await mac?.stop();
  });

  it("restores with what was uploaded, asks about the rest, and lets no old number back", async () => {
    await upToDate();
    const uploaded = await snapshots();
    await withCatalog(async (catalog) => {
      const [{ version }] = (await live<{ version: number }>(
        "SELECT version FROM project_members WHERE project_id=$1 AND user_id=$2",
        [kept, editor.userId],
      )) as [{ version: number }];
      await catalog.removeMember(mac.producer, kept, editor.userId, version);
      await catalog.changeProjectState(mac.producer, deleted, "delete", {
        expectedVersion: (await catalog.getProject(mac.producer, deleted))
          .version,
        idempotencyKey: randomUUID(),
      });
    });
    await upToDate();
    const [{ generation: highest }] = (await live<{ generation: number }>(
      "SELECT generation FROM authoring_membership_clock",
    )) as [{ generation: number }];

    // The Mac is lost.
    for (const folder of [disk.primary, disk.second])
      await rm(folder, { recursive: true, force: true });
    disk = await oneDisk();
    await mac.loseServer();
    await disk.use();
    await mac.query("postgres", "CREATE ROLE old_owner LOGIN");
    await lost("--journal-snapshot");
    await mac.setPasswords();

    // Had it gone offline before the two changes, only this would be there.
    const later = (await snapshots()).filter((n) => !uploaded.includes(n));
    expect(later.length).toBeGreaterThan(0);
    await mkdir(mac.at("not-uploaded"));
    for (const name of later)
      await rename(cloud(name), mac.at("not-uploaded", name));
    const stale = await lost("--journal-snapshot");
    expect(stale.code, stale.output).toBe(0);
    expect(stale.output).toContain("is UNKNOWN");
    expect(stale.output).not.toContain("DELETED since");
    for (const name of later)
      await rename(mac.at("not-uploaded", name), cloud(name));

    const seen = await lost("--journal-snapshot");
    expect(seen.code, seen.output).toBe(0);
    expect(seen.output).toContain("DELETED since");
    expect(seen.output).toContain("member-remove: ");
    const confirm = [
      "--journal-snapshot",
      "--old-host-stopped",
      "--confirm",
      fingerprintIn(seen.output),
      "--owner",
      `${kept}=${mac.producer.userId}`,
    ];
    const asked = await lost(...confirm);
    expect(asked.code).not.toBe(0);
    expect(asked.output).toContain(`(${editor.userId}) was shut out since`);
    const done = await lost(...confirm, "--keep", editor.userId);
    expect(done.code, done.output).toBe(0);
    await noOperation(mac);
    const members = await live<{ who: string; version: number }>(
      "SELECT user_id::text AS who,version FROM project_members",
    );
    expect(members.map(({ who }) => who)).toEqual([mac.producer.userId]);
    // Further than the old installation can have gone after the snapshot.
    expect(members[0]!.version).toBeGreaterThan(highest + 9_000_000);
    expect(
      await live("SELECT state FROM projects WHERE id=$1", [deleted]),
    ).toEqual([{ state: "closed" }]);
  });

  it("copies the new journal, and refuses the one it replaced", async () => {
    await upToDate();
    // As on another new Mac, whose journal folders are still empty.
    await oneDisk();
    const { code, output } = await lost("--journal-snapshot");
    await disk.use();
    expect(code).not.toBe(0);
    expect(output).toContain("already used for a restore");
  });
});
