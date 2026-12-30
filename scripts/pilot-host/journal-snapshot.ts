// #1238: an encrypted copy of the authority journal beside the backups in iCloud
// Drive, for a Mac without a second disk. The live journal never waits for it and
// never reads it. Only `restore-lost --journal-snapshot` does, and it treats even
// the newest copy as possibly old: iCloud may have uploaded nothing for days.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { decryptFile, encryptFile, readKeyFile } from "./backup-crypto.ts";

/** Where the copies go, and the backup key that encrypts them. */
export type SnapshotTarget = { folder: string; keyFile: string };
/** File name to content, sorted by name. The key is base64, the rest is text. */
type Files = Record<string, string>;
export type JournalCapture = { files: Files; changedAt: string };
type Bundle = JournalCapture & {
  format: 1;
  deployment: string;
  revision: number;
  at: string;
};
type Snapshot = {
  file: string;
  deployment: string;
  revision: number;
  digest: string;
};

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const bundleName = new RegExp(
  `^vera-journal-(${uuid})-(\\d{8})-([0-9a-f]{16})\\.verabk$`,
  "u",
);
const stageName = new RegExp(`^maintenance-${uuid}\\.json$`, "u");
const required = ["anchor.json", "journal.ndjson", "key"];
const belongs = (name: string) =>
  required.includes(name) ||
  name === "follows.json" ||
  name === "replaced.json" ||
  stageName.test(name);
/** Every copy holds the whole history, so old ones are only a safety margin. */
const KEEP = 24;
const STALE_PARTIAL_MS = 10 * 60_000;

/** The key is among the files, so the name gives nothing away. */
const digestOf = (files: Files) =>
  createHash("sha256")
    .update(JSON.stringify(Object.entries(files)))
    .digest("hex")
    .slice(0, 16);

/** The caller holds the writer or maintenance lock, or proves that nothing
 * changed meanwhile. */
export async function captureJournal(folder: string): Promise<JournalCapture> {
  const files: Files = {};
  for (const name of (await readdir(folder)).filter(belongs).sort())
    files[name] = (await readFile(join(folder, name))).toString(
      name === "key" ? "base64" : "utf8",
    );
  const { mtime } = await lstat(join(folder, "journal.ndjson"));
  return { files, changedAt: mtime.toISOString() };
}

/** Oldest first. `strays` look like ours but are unfinished, not downloaded, or
 * iCloud's own second copy of a file. */
async function snapshotsIn(folder: string) {
  const found: Snapshot[] = [];
  const strays: string[] = [];
  for (const file of await readdir(folder)) {
    const match = bundleName.exec(file);
    if (match)
      found.push({
        file,
        deployment: match[1]!,
        revision: Number(match[2]),
        digest: match[3]!,
      });
    else if (/^\.?vera-journal-/u.test(file)) strays.push(file);
  }
  found.sort((a, b) => a.revision - b.revision);
  return { found, strays };
}

export type UploadState = (
  paths: readonly string[],
) => Promise<(boolean | undefined)[]>;
/** What macOS says about each file. Undefined: not in iCloud Drive, or unknown. */
export const uploadedToICloud: UploadState = async (paths) => {
  try {
    const { stdout } = await promisify(execFile)(
      "/usr/bin/osascript",
      [
        "-l",
        "JavaScript",
        "-e",
        `ObjC.import("Foundation");
function run(paths) {
  return JSON.stringify(paths.map((path) => {
    const value = Ref();
    const ok = $.NSURL.fileURLWithPath(path).getResourceValueForKeyError(value, $.NSURLUbiquitousItemIsUploadedKey, null);
    const state = ok ? ObjC.deepUnwrap(value[0]) : undefined;
    return state === undefined || state === null ? null : Boolean(state);
  }));
}`,
        ...paths,
      ],
      { timeout: 10_000 },
    );
    const states = JSON.parse(stdout) as (boolean | null)[];
    return paths.map((_, index) => states[index] ?? undefined);
  } catch {
    return paths.map(() => undefined);
  }
};

/** Writes one new, never replaced file, unless the newest already says the same. */
export async function publishSnapshot(
  target: SnapshotTarget,
  /** Private already, and holds the key already: the plain text passes here. */
  independent: string,
  deployment: string,
  capture: JournalCapture,
  uploaded: UploadState = uploadedToICloud,
): Promise<void> {
  const { found, strays } = await snapshotsIn(target.folder);
  // What an interrupted copy left. A younger one may still be being written.
  for (const name of strays.filter(
    (n) =>
      n.startsWith(`vera-journal-${deployment}-`) && n.endsWith(".partial"),
  )) {
    const path = join(target.folder, name);
    const info = await lstat(path).catch(() => undefined);
    if (info && Date.now() - info.mtimeMs > STALE_PARTIAL_MS)
      await rm(path, { force: true });
  }
  const own = found.filter((s) => s.deployment === deployment);
  const digest = digestOf(capture.files);
  if (own.at(-1)?.digest === digest) return;
  const revision = (own.at(-1)?.revision ?? 0) + 1;
  const bundle: Bundle = {
    format: 1,
    deployment,
    revision,
    at: new Date().toISOString(),
    ...capture,
  };
  const file = `vera-journal-${deployment}-${String(revision).padStart(8, "0")}-${digest}.verabk`;
  const plain = join(independent, `snapshot-${randomUUID()}.tmp`);
  try {
    await writeFile(plain, JSON.stringify(bundle), { flag: "wx", mode: 0o600 });
    await encryptFile(
      plain,
      join(target.folder, file),
      await readKeyFile(target.keyFile),
    );
  } finally {
    await rm(plain, { force: true });
  }
  own.push({ file, deployment, revision, digest });
  if (own.length <= 2 * KEEP) return;
  // Never the newest one that is known to be off this Mac, nor anything after it.
  const states = await uploaded(own.map((s) => join(target.folder, s.file)));
  const end = Math.max(
    0,
    Math.min(own.length - KEEP, states.lastIndexOf(true)),
  );
  for (const old of own.slice(0, end))
    await rm(join(target.folder, old.file), { force: true });
}

const ago = (ms: number) =>
  ms < 3_600_000
    ? `${Math.max(0, Math.round(ms / 60_000))} min`
    : `${Math.round(ms / 3_600_000)} h`;

/** For `status`. Reads names, dates and the local folder; decrypts nothing. */
export async function snapshotStatus(
  target: SnapshotTarget,
  independent: string,
  deployment: string,
  uploaded: UploadState = uploadedToICloud,
  now = Date.now(),
): Promise<{ line: string; problems: string[] }> {
  const problems: string[] = [];
  const own = (await snapshotsIn(target.folder)).found.filter(
    (s) => s.deployment === deployment,
  );
  const { files } = await captureJournal(independent);
  const newest = own.at(-1);
  const parts = [newest ? `copy ${newest.revision}` : "none yet"];
  if (newest?.digest !== digestOf(files)) {
    const changed = await Promise.all(
      Object.keys(files).map((name) => lstat(join(independent, name))),
    );
    const age = now - Math.max(...changed.map((info) => info.mtimeMs));
    parts.push(`the latest change is NOT copied yet (${ago(age)})`);
    if (age > 15 * 60_000)
      problems.push(
        `The journal changed ${ago(age)} ago and is not copied to the backup folder. Losing this Mac now loses that change. Check the folder and its free space.`,
      );
  }
  if (newest) {
    const states = await uploaded(own.map((s) => join(target.folder, s.file)));
    const waiting = own[states.lastIndexOf(true) + 1];
    if (states.every((state) => state === undefined))
      parts.push("whether it was uploaded is unknown");
    else if (!waiting) parts.push("uploaded");
    else {
      const age =
        now - (await lstat(join(target.folder, waiting.file))).mtimeMs;
      parts.push(`WAITING to upload for ${ago(age)}`);
      if (age > 24 * 3_600_000)
        problems.push(
          `The journal copy has waited ${ago(age)} for iCloud to upload it. Go online, and check that iCloud Drive is not full.`,
        );
    }
  }
  return { line: `Journal in iCloud Drive: ${parts.join("; ")}`, problems };
}

/** Nothing recorded earlier may be missing or different later. */
function continues(earlier: Files, later: Files): boolean {
  const rank = (text: string) =>
    ["prepared", "started", "verified"].indexOf(
      (JSON.parse(text) as { stage: string }).stage,
    );
  return Object.entries(earlier).every(([name, text]) => {
    const next = later[name];
    if (next === undefined) return false;
    if (name === "anchor.json" || next === text) return true;
    if (name === "journal.ndjson") return next.startsWith(text);
    return stageName.test(name) && rank(next) > rank(text);
  });
}

/**
 * Unpacks the newest copy of one installation's journal into a new private folder
 * `into`, for `readSurvivingJournal`, which checks its signatures. Every copy in
 * the folder has to open and agree: one that does not is named, and an older one
 * is never used in its place.
 */
export async function openSnapshot(
  folder: string,
  keyFile: string,
  deployment: string,
  into: string,
): Promise<{ file: string; madeAt: string }> {
  const { found, strays } = await snapshotsIn(folder);
  const refuse = (names: string[], why: string) =>
    new Error(
      `Nothing older was used. ${names.join(", ")}: ${why} Let iCloud finish downloading and look again. Only if a file stays unusable, move it out of the folder: what it alone recorded is then lost.`,
    );
  if (strays.length)
    throw refuse(strays, "unfinished, not downloaded, or a conflicting copy.");
  const own = found.filter((s) => s.deployment === deployment);
  if (!own.length)
    throw new Error(
      `${folder} holds no journal snapshot of the installation this backup came from. Let iCloud finish downloading. If there is none, use --journal-lost.`,
    );
  await mkdir(into, { mode: 0o700 });
  const master = await readKeyFile(keyFile);
  const read = async (snapshot: Snapshot): Promise<Bundle> => {
    const plain = join(into, "bundle.tmp");
    try {
      await decryptFile(join(folder, snapshot.file), master, plain);
      const bundle = JSON.parse(await readFile(plain, "utf8")) as Bundle;
      if (
        bundle.format !== 1 ||
        bundle.deployment !== snapshot.deployment ||
        bundle.revision !== snapshot.revision ||
        digestOf(bundle.files) !== snapshot.digest ||
        !Object.keys(bundle.files).every(belongs) ||
        !required.every((name) => bundle.files[name])
      )
        throw new Error("it is incomplete or was renamed");
      return bundle;
    } catch (error) {
      throw refuse(
        [snapshot.file],
        `cannot be used (${error instanceof Error ? error.message : String(error)}).`,
      );
    } finally {
      await rm(plain, { force: true });
    }
  };
  const others = new Map(
    found
      .filter((s) => s.deployment !== deployment)
      .map((s) => [s.deployment, s]),
  );
  for (const other of others.values()) {
    const note = (await read(other)).files["follows.json"];
    if (
      note &&
      (JSON.parse(note) as { replaces?: string }).replaces === deployment
    )
      throw new Error(
        "That journal was already used for a restore and has been replaced. Restore a backup of the installation that replaced it.",
      );
  }
  let newest: { snapshot: Snapshot; bundle: Bundle } | undefined;
  for (const snapshot of own) {
    const bundle = await read(snapshot);
    if (
      newest &&
      (newest.snapshot.revision === snapshot.revision ||
        !continues(newest.bundle.files, bundle.files))
    )
      throw refuse(
        [newest.snapshot.file, snapshot.file],
        "conflicting histories.",
      );
    newest = { snapshot, bundle };
  }
  const { snapshot, bundle } = newest!;
  for (const [name, text] of Object.entries(bundle.files)) {
    const handle = await open(join(into, name), "wx", 0o600);
    try {
      await handle.writeFile(
        Buffer.from(text, name === "key" ? "base64" : "utf8"),
      );
    } finally {
      await handle.close();
    }
  }
  const changed = new Date(bundle.changedAt);
  await utimes(join(into, "journal.ndjson"), changed, changed);
  return { file: snapshot.file, madeAt: bundle.at };
}
