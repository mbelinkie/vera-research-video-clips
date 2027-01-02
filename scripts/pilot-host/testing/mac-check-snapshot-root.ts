import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { checkRoot, type CheckScratch } from "./mac-check-safety.ts";

const native = process.platform === "darwin";
const tokenPattern = /^[a-f0-9]{16}$/u;
const receiptName = "snapshot-rehearsal.json";
export const cloudDocs = "Library/Mobile Documents/com~apple~CloudDocs";
const container = "VERA Synthetic Recovery Rehearsals";
const identify = (info: Awaited<ReturnType<typeof lstat>>) =>
  `${info.dev}:${info.ino}`;
function refuse(reason: string): never {
  throw new Error("Mac check refused: " + reason);
}

async function privateDirectory(path: string) {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.uid !== userInfo().uid ||
    (info.mode & 0o777) !== 0o700 ||
    (await realpath(path)) !== path
  )
    refuse("foreign snapshot rehearsal folder");
  return identify(info);
}

async function locations(token: string) {
  if (!tokenPattern.test(token)) refuse("invalid snapshot rehearsal identity");
  const home = native
    ? await realpath(userInfo().homedir)
    : join(
        dirname(checkRoot()),
        `vera-mac-check-cloud-${userInfo().uid}-${token}`,
      );
  const cloud = join(home, cloudDocs);
  const parent = join(cloud, container);
  return { home, cloud, parent, folder: join(parent, token) };
}

export type SnapshotRehearsal = {
  folder: string;
  cloudHome: string;
  verify(): Promise<void>;
};

const verifiedReceipts = new WeakSet<SnapshotRehearsal>();
export async function verifySnapshotRehearsal(
  rehearsal: SnapshotRehearsal,
  folder: string | undefined,
) {
  if (!verifiedReceipts.has(rehearsal) || folder !== rehearsal.folder)
    refuse("snapshot destination lacks a verified rehearsal receipt");
  await rehearsal.verify();
}

// There is no destination argument. Native runs use exactly one new child of
// the reserved CloudDocs folder. Linux uses its own disposable file-only facsimile.
export async function createSnapshotRehearsal(run: string) {
  const { home, cloud, parent, folder } = await locations(run);
  if (!native) {
    await mkdir(home, { mode: 0o700 });
  } else if ((await realpath(cloud)) !== cloud) {
    refuse("the native iCloud Drive folder resolves elsewhere");
  }
  const homeId = !native ? await privateDirectory(home) : undefined;
  const clean = async () => {
    if (homeId) {
      if ((await privateDirectory(home)) !== homeId)
        refuse("snapshot rehearsal directory changed before cleanup");
      await rm(home, { recursive: true });
    }
  };
  try {
    if (!native) await mkdir(cloud, { recursive: true, mode: 0o700 });
    await mkdir(parent, { mode: 0o700 }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
    const parentId = await privateDirectory(parent);
    await mkdir(folder, { mode: 0o700 });
    const folderId = await privateDirectory(folder);
    return {
      folder,
      cloudHome: home,
      clean,
      async verify() {
        if (
          (await privateDirectory(parent)) !== parentId ||
          (await privateDirectory(folder)) !== folderId
        )
          refuse("snapshot rehearsal destination changed");
      },
      async bind(scratch: CheckScratch) {
        scratch.verify();
        if (
          (await privateDirectory(parent)) !== parentId ||
          (await privateDirectory(folder)) !== folderId
        )
          refuse("snapshot rehearsal destination changed");
        await writeFile(
          join(scratch.root, receiptName),
          JSON.stringify({
            token: scratch.token,
            lab: scratch.id,
            run,
            parentId,
            folderId,
          }),
          { flag: "wx", mode: 0o600 },
        );
      },
    };
  } catch (error) {
    await clean();
    throw error;
  }
}

export async function readSnapshotRehearsal(
  scratch: CheckScratch,
): Promise<SnapshotRehearsal | undefined> {
  scratch.verify();
  const receipt = join(scratch.root, receiptName);
  const info = await lstat(receipt).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return;
    throw error;
  });
  if (!info) return;
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.uid !== userInfo().uid ||
    (info.mode & 0o777) !== 0o600 ||
    (await realpath(receipt)) !== receipt
  )
    refuse("foreign snapshot rehearsal receipt");
  const record = JSON.parse(await readFile(receipt, "utf8"));
  if (
    record.token !== scratch.token ||
    record.lab !== scratch.id ||
    typeof record.run !== "string" ||
    Object.keys(record).sort().join(",") !== "folderId,lab,parentId,run,token"
  )
    refuse("snapshot rehearsal receipt does not belong to this lab");
  const { home, parent, folder } = await locations(record.run);
  const verify = async () => {
    scratch.verify();
    if (
      (await privateDirectory(parent)) !== record.parentId ||
      (await privateDirectory(folder)) !== record.folderId
    )
      refuse("snapshot rehearsal destination changed");
  };
  await verify();
  const rehearsal = { folder, cloudHome: home, verify };
  verifiedReceipts.add(rehearsal);
  return rehearsal;
}
