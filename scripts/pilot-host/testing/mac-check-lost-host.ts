import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { localAuthorityBrokerClient } from "../../../packages/catalog/src/authority-broker-client.ts";
import { SharedProjectCatalog } from "../../../packages/catalog/src/index.ts";
import { LocalTranscriptObjectStore } from "../../../packages/storage/src/index.ts";
import { captureJournal } from "../journal-snapshot.ts";
import { createSharedResearchDatabase } from "../shared-research-database.ts";
import type { SharedRecord } from "../shared-state.ts";
import {
  stageLostHost,
  type LostHostTransfer,
} from "./mac-check-lost-host-transfer.ts";
import {
  awaitSnapshot,
  receiveSnapshotFiles,
} from "./mac-check-snapshot-files.ts";
import type { SnapshotRehearsal } from "./mac-check-snapshot-root.ts";
import type { CheckScratch } from "./mac-check-safety.ts";
import type { SyntheticMac } from "./shared-mac.ts";

const systemIdentifier = async (mac: SyntheticMac) => {
  const [row] = await mac.query<{ id: string }>(
    "postgres",
    "SELECT system_identifier::text AS id FROM pg_control_system()",
  );
  assert(row);
  return row.id;
};

async function backupBytes(path: string) {
  const info = await lstat(path);
  assert(
    info.isFile() && info.nlink === 1 && info.size <= 32 * 1024 * 1024,
    "Invalid synthetic rehearsal backup",
  );
  return readFile(path);
}

const passed = ({
  code,
  output,
}: Awaited<ReturnType<SyntheticMac["pilot"]>>) => {
  assert.equal(code, 0, output);
};

export async function captureLostHost(
  mac: SyntheticMac,
  scratch: CheckScratch,
  cloud?: SnapshotRehearsal,
) {
  const record = await mac.state<SharedRecord>("shared-release");
  const oldSystem = await systemIdentifier(mac);
  const session = await mac.signIn();
  const baseline = await session.history();
  const editor = await session.edit();
  const edit = " Synthetic version before the lost-host backup.";
  let history: string[];
  try {
    editor.type(edit);
    const deadline = Date.now() + 10_000;
    for (;;) {
      history = await session.history();
      if (history.length > baseline.length && history.at(-1)?.includes(edit))
        break;
      assert(Date.now() < deadline, "The synthetic edit was not saved");
      await sleep(150);
    }
  } finally {
    editor.close();
  }

  const database = createSharedResearchDatabase(
    mac.url("vera_catalog_runtime", record.identity.database.databaseName),
    record.identity.database,
    () => undefined,
  );
  let closed: string;
  let operation: string;
  let remote:
    | {
        backupName: string;
        baseline: string[];
        latest: string[];
        removed: string;
      }
    | undefined;
  try {
    const catalog = new SharedProjectCatalog(
      database,
      new LocalTranscriptObjectStore(record.objects),
      undefined,
      undefined,
      undefined,
      localAuthorityBrokerClient(join(mac.home, "shared/run/broker.sock")),
    );
    const project = await catalog.createProject(mac.producer, {
      name: "Synthetic project to close after backup",
    });
    closed = project.id;
    const member = cloud && {
      userId: randomUUID(),
      externalSubject: "cognito:synthetic#lost-host-member",
    };
    if (member) {
      await catalog.registerUser(member, "Synthetic removed member");
      const [account] = await mac.query<{ handle: string }>(
        record.identity.database.databaseName,
        "SELECT handle FROM users WHERE id=$1",
        [member.userId],
      );
      assert(account);
      const invitation = await catalog.createProjectInvitation(
        mac.producer,
        mac.projectId,
        {
          handle: account.handle,
          role: "editor",
          idempotencyKey: randomUUID(),
          expiresInDays: 7,
        },
      );
      await catalog.decideProjectInvitation(member, invitation.id, {
        idempotencyKey: randomUUID(),
        expectedVersion: invitation.version,
        decision: "accept",
      });
    }
    passed(await mac.pilot("backup"));
    const [entry] = await mac.state<{ operation: string }[]>("shared-backups");
    assert(
      entry && /^[a-f0-9-]{36}$/u.test(entry.operation),
      "Missing synthetic backup",
    );
    operation = entry.operation;
    const backupName = `vera-shared-${operation}.verabk`;
    if (cloud && member) {
      const baseline = await awaitSnapshot(
        mac,
        cloud,
        record.identity.deployment,
        backupName,
      );
      const [membership] = await mac.query<{ version: number }>(
        record.identity.database.databaseName,
        "SELECT version FROM project_members WHERE project_id=$1 AND user_id=$2",
        [mac.projectId, member.userId],
      );
      assert(membership);
      await catalog.removeMember(
        mac.producer,
        mac.projectId,
        member.userId,
        membership.version,
      );
      remote = { backupName, baseline, latest: [], removed: member.userId };
    }
    await catalog.changeProjectState(mac.producer, closed, "delete", {
      expectedVersion: project.version,
      idempotencyKey: randomUUID(),
    });
    if (remote && cloud)
      remote.latest = await awaitSnapshot(
        mac,
        cloud,
        record.identity.deployment,
        remote.backupName,
      );
  } finally {
    await database.close();
  }
  passed(await mac.pilot("stop"));
  const journal = !cloud && (await captureJournal(mac.second));
  const transfer: LostHostTransfer = {
    oldToken: scratch.token,
    oldSystem,
    backup: await backupBytes(
      join(
        cloud?.folder ?? mac.at("backups"),
        `vera-shared-${operation}.verabk`,
      ),
    ),
    key: await readFile(join(mac.home, "backup.key")),
    journal: Object.fromEntries(
      Object.entries(journal ? journal.files : {}).map(([name, contents]) => [
        name,
        Buffer.from(contents, name === "key" ? "base64" : "utf8"),
      ]),
    ),
    releases: record.releases,
    kept: mac.projectId,
    closed,
    owner: mac.producer.userId,
  };
  return { transfer, history, remote };
}

export async function downloadLostHost(
  evidence: Awaited<ReturnType<typeof captureLostHost>>,
  cloud: SnapshotRehearsal,
) {
  const remote = evidence.remote;
  assert(
    remote && remote.latest.length > remote.baseline.length,
    "The latest synthetic snapshot did not advance after removal and closure",
  );
  const { backupName, baseline, latest, removed } = remote;
  assert(baseline.every((name) => latest.includes(name)));
  const files = await receiveSnapshotFiles(cloud, [backupName, ...latest]);
  assert.deepEqual(files[backupName], evidence.transfer.backup);
  evidence.transfer.snapshots = { files, baseline, backupName, removed };
}

export async function rehearseLostHost(
  mac: SyntheticMac,
  scratch: CheckScratch,
  { transfer, history }: Awaited<ReturnType<typeof captureLostHost>>,
  cloud?: SnapshotRehearsal,
) {
  const newSystem = await systemIdentifier(mac);
  assert.notEqual(newSystem, transfer.oldSystem);
  await assert.rejects(mac.state("shared-release"), { code: "ENOENT" });
  await stageLostHost(scratch, transfer, newSystem);
  passed(await mac.pilot("mac-check-restore-lost"));
  const record = await mac.state<SharedRecord>("shared-release");
  assert.deepEqual(record.releases, transfer.releases);
  const [project] = await mac.query<{ state: string; members: number }>(
    record.identity.database.databaseName,
    "SELECT state, (SELECT count(*)::int FROM project_members WHERE project_id=$1) AS members FROM projects WHERE id=$1",
    [transfer.closed],
  );
  assert.deepEqual(project, { state: "closed", members: 0 });
  if (transfer.snapshots && cloud) {
    const [removed] = await mac.query<{ present: boolean }>(
      record.identity.database.databaseName,
      "SELECT EXISTS(SELECT 1 FROM project_members WHERE project_id=$1 AND user_id=$2) AS present",
      [transfer.kept, transfer.snapshots.removed],
    );
    assert.equal(
      removed?.present,
      false,
      "Removed member regained project access",
    );
    await awaitSnapshot(
      mac,
      cloud,
      record.identity.deployment,
      transfer.snapshots.backupName,
    );
  }
  const session = await mac.signIn();
  const research = await session.call("GET", `/p/${transfer.kept}/research`);
  assert.equal(research.status, 200);
  assert.deepEqual(await session.history(transfer.kept), history);
  await assert.rejects(mac.state("shared-operation"), { code: "ENOENT" });
  return (
    "Restored the pinned pair and saved script in a fresh database. The later permanent closure remained closed with no members." +
    (transfer.snapshots
      ? " The removed member stayed out, stale inputs required operator decisions, and the successor snapshot reached its destination."
      : "")
  );
}
