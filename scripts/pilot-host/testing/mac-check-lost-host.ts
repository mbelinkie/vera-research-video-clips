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
    passed(await mac.pilot("backup"));
    const [entry] = await mac.state<{ operation: string }[]>("shared-backups");
    assert(
      entry && /^[a-f0-9-]{36}$/u.test(entry.operation),
      "Missing synthetic backup",
    );
    operation = entry.operation;
    await catalog.changeProjectState(mac.producer, closed, "delete", {
      expectedVersion: project.version,
      idempotencyKey: randomUUID(),
    });
  } finally {
    await database.close();
  }
  passed(await mac.pilot("stop"));
  const journal = await captureJournal(mac.second);
  const transfer: LostHostTransfer = {
    oldToken: scratch.token,
    oldSystem,
    backup: await backupBytes(
      mac.at("backups", `vera-shared-${operation}.verabk`),
    ),
    key: await readFile(join(mac.home, "backup.key")),
    journal: Object.fromEntries(
      Object.entries(journal.files).map(([name, contents]) => [
        name,
        Buffer.from(contents, name === "key" ? "base64" : "utf8"),
      ]),
    ),
    releases: record.releases,
    kept: mac.projectId,
    closed,
    owner: mac.producer.userId,
  };
  return { transfer, history };
}

export async function rehearseLostHost(
  mac: SyntheticMac,
  scratch: CheckScratch,
  { transfer, history }: Awaited<ReturnType<typeof captureLostHost>>,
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
  const session = await mac.signIn();
  const research = await session.call("GET", `/p/${transfer.kept}/research`);
  assert.equal(research.status, 200);
  assert.deepEqual(await session.history(transfer.kept), history);
  await assert.rejects(mac.state("shared-operation"), { code: "ENOENT" });
  return "Restored the pinned pair and saved script in a fresh database. The later permanent closure remained closed with no members.";
}
