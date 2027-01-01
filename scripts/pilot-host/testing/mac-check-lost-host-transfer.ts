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
  const { backup, key, journal: files, ...identities } = transfer;
  const digests: Record<string, string> = {};
  for (const [name, contents] of Object.entries(files)) {
    if (!journalName.test(name)) refuse("unexpected journal artifact");
    await writeFile(join(journal, name), contents, { mode: 0o600, flag: "wx" });
    digests[name] = hash(contents);
  }
  await writeFile(join(root, "backup.verabk"), backup, {
    mode: 0o600,
    flag: "wx",
  });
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
  const file = join(root, "backup.verabk");
  await verifyFile(file, receipt.backupDigest);
  await privatePath(join(scratch.root, "pilot"), "directory");
  await verifyFile(keyFile(scratch), receipt.keyDigest);
  const files = await readdir(journal);
  if (
    !["key", "anchor.json", "journal.ndjson"].every((name) =>
      files.includes(name),
    ) ||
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
    keyFile: keyFile(scratch),
    newSystem: receipt.newSystem as string,
    releases: receipt.releases as ReleasePair,
    kept: receipt.kept as string,
    closed: receipt.closed as string,
    owner: receipt.owner as string,
  };
}
