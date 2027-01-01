// A private, one-use transfer between the two labs under the Mac check lock.
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { userInfo } from "node:os";
import type { ReleasePair } from "../shared-release.ts";
import type { CheckScratch } from "./mac-check-safety.ts";
import { backupFile, snapshotFile } from "./mac-check-snapshot-files.ts";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const token = /^[a-f0-9]{16}$/u;
const commit = /^[a-f0-9]{40}$/u;
const journalName =
  /^(?:key|anchor\.json|journal\.ndjson|follows\.json|maintenance-[a-f0-9-]{36}\.json)$/u;
const hash = (contents: Uint8Array) =>
  createHash("sha256").update(contents).digest("hex");
const receiptName = "lost-host.json";

export type LostHostTransfer = {
  oldToken: string;
  oldSystem: string;
  backup: Buffer;
  key: Buffer;
  journal: Record<string, Buffer>;
  snapshots?: {
    files: Record<string, Buffer>;
    baseline: string[];
    backupName: string;
    removed: string;
  };
  releases: ReleasePair;
  kept: string;
  closed: string;
  owner: string;
};

function refuse(detail: string): never {
  throw new Error("Mac check refused: " + detail);
}

async function privatePath(path: string, kind: "directory" | "file") {
  const info = await lstat(path);
  if (
    info.uid !== userInfo().uid ||
    (await realpath(path)) !== path ||
    (kind === "directory"
      ? !info.isDirectory() || (info.mode & 0o777) !== 0o700
      : !info.isFile() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600)
  )
    refuse("foreign lost-host transfer path");
}

const transferRoot = (scratch: CheckScratch) => join(scratch.root, "lost-host");
const keyFile = (scratch: CheckScratch) =>
  join(scratch.root, "pilot/backup.key");

export async function stageLostHost(
  scratch: CheckScratch,
  transfer: LostHostTransfer,
  newSystem: string,
) {
  scratch.verify();
  const root = transferRoot(scratch);
  const journal = join(root, "journal");
  await mkdir(root, { mode: 0o700 });
  await mkdir(journal, { mode: 0o700 });
  const { backup, key, journal: files, snapshots, ...identities } = transfer;
  async function writeArtifacts(
    folder: string,
    entries: Record<string, Buffer>,
    valid: (name: string) => boolean,
  ) {
    const digests: Record<string, string> = {};
    for (const [name, contents] of Object.entries(entries)) {
      if (!valid(name)) refuse("unexpected journal artifact");
      await writeFile(join(folder, name), contents, {
        mode: 0o600,
        flag: "wx",
      });
      digests[name] = hash(contents);
    }
    return digests;
  }
  const digests = await writeArtifacts(journal, files, (name) =>
    journalName.test(name),
  );
  let snapshotReceipt;
  if (snapshots) {
    const { files: copies, baseline, backupName, removed } = snapshots;
    if (
      !backupFile.test(backupName) ||
      !copies[backupName]?.equals(backup) ||
      !baseline.length ||
      !baseline.every((name) => snapshotFile.test(name) && copies[name])
    )
      refuse("invalid downloaded snapshot inventory");
    const latest = join(root, "downloaded");
    const stale = join(root, "baseline");
    for (const directory of [latest, stale])
      await mkdir(directory, { mode: 0o700 });
    const downloaded = await writeArtifacts(
      latest,
      copies,
      (name) => name === backupName || snapshotFile.test(name),
    );
    await writeArtifacts(
      stale,
      Object.fromEntries(
        [backupName, ...baseline].map((name) => [name, copies[name]!]),
      ),
      (name) => name === backupName || snapshotFile.test(name),
    );
    snapshotReceipt = { downloaded, baseline, backupName, removed };
  } else {
    await writeFile(join(root, "backup.verabk"), backup, {
      mode: 0o600,
      flag: "wx",
    });
  }
  await privatePath(keyFile(scratch), "file");
  await writeFile(keyFile(scratch), key);
  await writeFile(
    join(root, receiptName),
    JSON.stringify({
      ...identities,
      newSystem,
      token: scratch.token,
      id: scratch.id,
      backupDigest: hash(backup),
      keyDigest: hash(key),
      digests,
      ...(snapshotReceipt && { snapshot: snapshotReceipt }),
    }),
    { mode: 0o600, flag: "wx" },
  );
}

export async function takeLostHost(scratch: CheckScratch) {
  scratch.verify();
  const root = transferRoot(scratch);
  const journal = join(root, "journal");
  const receiptFile = join(root, receiptName);
  await privatePath(root, "directory");
  await privatePath(journal, "directory");
  await privatePath(receiptFile, "file");
  const receipt = JSON.parse(await readFile(receiptFile, "utf8"));
  if (
    receipt.token !== scratch.token ||
    receipt.id !== scratch.id ||
    !token.test(receipt.oldToken) ||
    receipt.oldToken === scratch.token ||
    ![receipt.oldSystem, receipt.newSystem].every(
      (id) => typeof id === "string" && /^\d+$/u.test(id),
    ) ||
    receipt.newSystem === receipt.oldSystem ||
    ![receipt.kept, receipt.closed, receipt.owner].every(
      (id) => typeof id === "string" && uuid.test(id),
    ) ||
    receipt.kept === receipt.closed ||
    ![receipt.releases?.research, receipt.releases?.authoring].every(
      (sha) => typeof sha === "string" && commit.test(sha),
    )
  )
    refuse("lost-host receipt does not belong to this run");
  const oldRoot = scratch.root.slice(0, -16) + receipt.oldToken;
  if (
    await lstat(oldRoot).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    })
  )
    refuse("old rehearsal has not been removed");
  const verifyFile = async (file: string, digest: unknown) => {
    await privatePath(file, "file");
    if (hash(await readFile(file)) !== digest)
      refuse("lost-host artifact changed");
  };
  let file = join(root, "backup.verabk");
  let snapshot: { stale: string; removed: string } | undefined;
  if (receipt.snapshot) {
    const { downloaded, baseline, backupName, removed } = receipt.snapshot;
    if (
      typeof backupName !== "string" ||
      !backupFile.test(backupName) ||
      typeof removed !== "string" ||
      !uuid.test(removed) ||
      removed === receipt.owner ||
      !Array.isArray(baseline) ||
      baseline.length === 0 ||
      !baseline.every(
        (name) =>
          typeof name === "string" &&
          snapshotFile.test(name) &&
          Object.hasOwn(downloaded, name),
      ) ||
      Object.keys(downloaded).length <= baseline.length + 1
    )
      refuse("invalid downloaded snapshot receipt");
    const checkCopies = async (folder: string, expected: string[]) => {
      await privatePath(folder, "directory");
      const names = await readdir(folder);
      if (
        names.length !== expected.length ||
        !names.every(
          (name) =>
            expected.includes(name) &&
            (name === backupName || snapshotFile.test(name)),
        )
      )
        refuse("downloaded snapshot inventory changed");
      for (const name of names)
        await verifyFile(join(folder, name), downloaded[name]);
    };
    const latest = join(root, "downloaded");
    const stale = join(root, "baseline");
    await checkCopies(latest, Object.keys(downloaded));
    await checkCopies(stale, [backupName, ...baseline]);
    file = join(latest, backupName);
    snapshot = { stale: join(stale, backupName), removed };
  }
  await verifyFile(file, receipt.backupDigest);
  await privatePath(join(scratch.root, "pilot"), "directory");
  await verifyFile(keyFile(scratch), receipt.keyDigest);
  const files = await readdir(journal);
  if (
    (!snapshot &&
      !["key", "anchor.json", "journal.ndjson"].every((name) =>
        files.includes(name),
      )) ||
    (snapshot && files.length !== 0) ||
    files.length !== Object.keys(receipt.digests ?? {}).length
  )
    refuse("lost-host journal inventory changed");
  for (const name of files) {
    if (!journalName.test(name)) refuse("unexpected journal artifact");
    await verifyFile(join(journal, name), receipt.digests[name]);
  }
  await unlink(receiptFile);
  return {
    file,
    journal,
    snapshot,
    keyFile: keyFile(scratch),
    newSystem: receipt.newSystem as string,
    releases: receipt.releases as ReleasePair,
    kept: receipt.kept as string,
    closed: receipt.closed as string,
    owner: receipt.owner as string,
  };
}
