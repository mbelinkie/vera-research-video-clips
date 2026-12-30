import { execFile } from "node:child_process";
import { lstat, mkdir, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { join } from "node:path";
import {
  createScratch,
  openScratch,
  type CheckScratch,
} from "./mac-check-safety.ts";

const run = promisify(execFile);
const hdiutil = (args: string[]) =>
  run("/usr/bin/hdiutil", args, { timeout: 60_000 });
export const onMac = process.platform === "darwin";
const linuxPath = (token: string) =>
  join("/dev/shm", "vera-mac-check-" + token);
export async function requireVacant(path: string) {
  await lstat(path).then(
    () => {
      throw new Error(`Mac check refused: already exists at ${path}`);
    },
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    },
  );
}
export async function checkSecondDevice(token: string) {
  if (!onMac) await requireVacant(linuxPath(token));
}

async function attached(scratch: CheckScratch) {
  const image = join(scratch.root, "journal.dmg");
  const mount = join(scratch.root, "journal-disk");
  const { stdout } = await hdiutil(["info", "-plist"]);
  // Extract only the image and mount paths. Never operate on a device found
  // through a volume name or on a mount belonging to a different image.
  const xml = (value: string) =>
    value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
  const entries = stdout.split(/<key>image-path<\/key>/u).slice(1);
  const matching = entries.filter((entry) =>
    entry.trimStart().startsWith(`<string>${xml(image)}</string>`),
  );
  const mountedHere = (entry: string) =>
    [
      ...entry.matchAll(
        /<key>mount-point<\/key>\s*<string>([^<]*)<\/string>/gu,
      ),
    ].some((match) => match[1] === xml(mount));
  if (
    matching.length > 1 ||
    entries.some((entry) => !matching.includes(entry) && mountedHere(entry))
  )
    throw new Error("Mac check refused: foreign image at the journal mount");
  if (matching.length && !mountedHere(matching[0]!))
    throw new Error(
      "Mac check refused: the journal image is attached elsewhere",
    );
  return matching.length === 1;
}

export async function linuxJournalFolder(
  location: string,
  token: string,
  resume: boolean,
) {
  if (!resume) await createScratch(location, token);
  const second = openScratch(location);
  if (second.token !== token)
    throw new Error("Second device receipt does not match");
  // The receipt belongs to the scratch root. Activation requires an empty
  // journal directory for the first opening.
  const journal = join(second.root, "journal");
  if (!resume) await mkdir(journal, { mode: 0o700 });
  const info = await lstat(journal);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid!() ||
    (info.mode & 0o777) !== 0o700
  )
    throw new Error("Mac check refused: foreign journal folder");
  return journal;
}

export async function mountSecondDevice(
  scratch: CheckScratch,
  resume: boolean,
) {
  scratch.verify();
  if (!onMac)
    return linuxJournalFolder(linuxPath(scratch.token), scratch.token, resume);
  const image = join(scratch.root, "journal.dmg");
  const mount = join(scratch.root, "journal-disk");
  if (!resume) {
    await mkdir(mount, { mode: 0o700 });
    await hdiutil([
      "create",
      "-size",
      "64m",
      "-fs",
      "HFS+",
      "-uid",
      String(process.getuid!()),
      "-gid",
      String(process.getgid!()),
      "-mode",
      "0700",
      "-volname",
      "VERA Mac Check",
      image,
    ]);
  }
  const info = await lstat(image);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid!())
    throw new Error("Mac check refused: foreign journal image");
  if (!(await attached(scratch)))
    await hdiutil([
      "attach",
      image,
      "-mountpoint",
      mount,
      "-nobrowse",
      "-noautoopen",
      "-owners",
      "on",
    ]);
  if (!(await attached(scratch)))
    throw new Error("Could not prove journal image mounted");
  const journal = join(mount, "journal");
  if (!resume) await mkdir(journal, { mode: 0o700 });
  return journal;
}

export async function unmountSecondDevice(
  scratch: CheckScratch,
  leaveFiles: boolean,
) {
  scratch.verify();
  if (onMac) {
    if (await attached(scratch))
      await hdiutil(["detach", join(scratch.root, "journal-disk")]);
    if (await attached(scratch))
      throw new Error("Journal image is still attached");
    const mount = join(scratch.root, "journal-disk");
    const device = await stat(mount).then(
      (info) => info.dev,
      (e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
        return undefined;
      },
    );
    if (device !== undefined && device !== (await stat(scratch.root)).dev)
      throw new Error("Mac check refused: foreign device at the journal mount");
  } else if (!leaveFiles) {
    const path = linuxPath(scratch.token);
    const exists = await lstat(path).then(
      () => true,
      (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return false;
        throw e;
      },
    );
    if (exists) {
      const second = openScratch(path);
      if (second.token !== scratch.token)
        throw new Error("Second device receipt does not match");
      await second.remove();
    }
  }
}
