import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { snapshotStatus, uploadedToICloud } from "../journal-snapshot.ts";
import type { SnapshotRehearsal } from "./mac-check-snapshot-root.ts";
import type { SyntheticMac } from "./shared-mac.ts";

const native = process.platform === "darwin";
const run = promisify(execFile);
export const snapshotFile =
  /^vera-journal-[0-9a-f-]{36}-\d{8}-[0-9a-f]{16}\.verabk$/u;
export const backupFile = /^vera-shared-[0-9a-f-]{36}\.verabk$/u;

export async function awaitSnapshot(
  mac: SyntheticMac,
  destination: SnapshotRehearsal,
  deployment: string,
  backup: string,
) {
  const deadline = Date.now() + 180_000;
  for (;;) {
    await destination.verify();
    const names = (await readdir(destination.folder)).sort();
    const snapshots = names.filter(
      (name) =>
        snapshotFile.test(name) &&
        name.startsWith(`vera-journal-${deployment}-`),
    );
    const files = [backup, ...snapshots];
    const status = await snapshotStatus(
      {
        folder: destination.folder,
        keyFile: join(mac.home, "backup.key"),
        rehearsal: destination,
      },
      mac.second,
      deployment,
    );
    if (
      names.includes(backup) &&
      snapshots.length &&
      !status.line.includes("NOT copied") &&
      (!native ||
        (
          await uploadedToICloud(
            files.map((file) => join(destination.folder, file)),
          )
        ).every((state) => state === true))
    )
      return snapshots;
    assert(
      Date.now() < deadline,
      "The synthetic backup and current journal did not reach their destination",
    );
    await sleep(1_000);
  }
}

async function foundation(
  action: "evict" | "download" | "status",
  file: string,
) {
  const { stdout } = await run(
    "/usr/bin/osascript",
    [
      "-l",
      "JavaScript",
      "-e",
      `
ObjC.import("Foundation");
function run(args) {
  const url = $.NSURL.fileURLWithPath(args[1]);
  if (args[0] === "status") {
    const value = Ref();
    const ok = url.getResourceValueForKeyError(value, $.NSURLUbiquitousItemDownloadingStatusKey, null);
    return ok ? ObjC.unwrap(value[0]) : "unknown";
  }
  const manager = $.NSFileManager.defaultManager;
  const error = Ref();
  const ok = args[0] === "evict"
    ? manager.evictUbiquitousItemAtURLError(url, error)
    : manager.startDownloadingUbiquitousItemAtURLError(url, error);
  if (!ok) throw Error(ObjC.unwrap(error[0].localizedDescription));
  return "ok";
}`,
      action,
      file,
    ],
    { timeout: 20_000 },
  );
  return stdout.trim();
}

/** The Mac independently re-downloads exactly the encrypted artifacts it just uploaded. */
export async function receiveSnapshotFiles(
  destination: SnapshotRehearsal,
  names: string[],
) {
  const downloaded: Record<string, Buffer> = {};
  assert(names.length <= 24 && new Set(names).size === names.length);
  for (const name of names) {
    assert(backupFile.test(name) || snapshotFile.test(name));
    await destination.verify();
    const file = join(destination.folder, name);
    const info = await lstat(file);
    assert(
      info.isFile() &&
        info.nlink === 1 &&
        info.size <= 32 * 1024 * 1024 &&
        (await realpath(file)) === file,
      "Foreign synthetic snapshot artifact",
    );
    const expected = await readFile(file);
    if (native) {
      assert.deepEqual(await uploadedToICloud([file]), [true]);
      await foundation("evict", file);
      assert.match(await foundation("status", file), /NotDownloaded$/u);
      await foundation("download", file);
      const deadline = Date.now() + 180_000;
      while (
        !/Status(?:Current|Downloaded)$/u.test(await foundation("status", file))
      ) {
        assert(
          Date.now() < deadline,
          "The synthetic artifact did not download",
        );
        await sleep(1_000);
      }
      await destination.verify();
      assert.equal(await realpath(file), file);
    }
    downloaded[name] = await readFile(file);
    assert.deepEqual(
      downloaded[name],
      expected,
      "Snapshot bytes changed during retrieval",
    );
  }
  return downloaded;
}
