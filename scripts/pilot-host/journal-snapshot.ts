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
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  decryptFile,
  encryptFile,
  publishNoReplace,
  readKeyFile,
} from "./backup-crypto.ts";
import { ensurePrivateDir } from "./files.ts";
import {
  cloudDocs,
  verifySnapshotRehearsal,
  type SnapshotRehearsal,
} from "./testing/mac-check-snapshot-root.ts";

/** Where the copies go, and the backup key that encrypts them. */
export type SnapshotTarget = {
  folder: string;
  keyFile: string;
  rehearsal?: SnapshotRehearsal;
};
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
const partialName = new RegExp(
  `^vera-journal-(${uuid})-\\d{8}-[0-9a-f]{16}\\.verabk\\.${uuid}\\.partial$`,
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

/** The queue is private and holds only encrypted files, and always the newest one,
 * so the numbers go on without asking iCloud Drive. */
const queueOf = (independent: string) => join(independent, "outbox");

/** Local disk only. One writer: the caller's lock, or the broker's own turn. */
export async function queueSnapshot(
  keyFile: string,
  independent: string,
  deployment: string,
  capture: JournalCapture,
): Promise<void> {
  const queue = queueOf(independent);
  await ensurePrivateDir(queue);
  const last = (await snapshotsIn(queue)).found.at(-1);
  const digest = digestOf(capture.files);
  if (last?.digest === digest) return;
  const revision = (last?.revision ?? 0) + 1;
  const bundle: Bundle = {
    format: 1,
    deployment,
    revision,
    at: new Date().toISOString(),
    ...capture,
  };
  const path = join(
    queue,
    `vera-journal-${deployment}-${String(revision).padStart(8, "0")}-${digest}.verabk`,
  );
  const plain = join(queue, "capture.tmp");
  // What a crash in this very step left.
  await rm(plain, { force: true });
  await rm(path + ".partial", { force: true });
  try {
    await writeFile(plain, JSON.stringify(bundle), { flag: "wx", mode: 0o600 });
    await encryptFile(plain, path, await readKeyFile(keyFile));
  } finally {
    await rm(plain, { force: true });
  }
}

/** Everything queued, oldest first, under names that are never replaced. Runs in
 * its own process (`journal-snapshot-publish.ts`), which can be killed. */
export async function publishQueued(
  independent: string,
  folder: string,
  deployment: string,
  uploaded: UploadState = uploadedToICloud,
): Promise<void> {
  const queue = queueOf(independent);
  // Each try has its own partial name, so an earlier one can always go: a process
  // that still hangs on it then fails, and what it copied stays queued.
  for (const name of (await snapshotsIn(folder)).strays)
    if (
      name.startsWith(`vera-journal-${deployment}-`) &&
      name.endsWith(".partial")
    )
      await rm(join(folder, name), { force: true });
  const queued = (await snapshotsIn(queue)).found;
  const there = new Set(await readdir(folder));
  for (const { file } of queued) {
    if (!there.has(file)) {
      const source = join(queue, file);
      const partial = join(folder, `${file}.${randomUUID()}.partial`);
      try {
        const capturedAt = (await lstat(source)).mtime;
        const handle = await open(partial, "wx", 0o600);
        try {
          await handle.writeFile(await readFile(source));
          await handle.utimes(capturedAt, capturedAt);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await publishNoReplace(partial, join(folder, file));
      } catch (error) {
        await rm(partial, { force: true });
        throw error;
      }
    }
    if (file !== queued.at(-1)?.file) await rm(join(queue, file));
  }
  const own = (await snapshotsIn(folder)).found.filter(
    (s) => s.deployment === deployment,
  );
  if (own.length <= 2 * KEEP) return;
  // Never the newest one that is known to be off this Mac, nor anything after it.
  const states = await uploaded(own.map((s) => join(folder, s.file)));
  const end = Math.max(
    0,
    Math.min(own.length - KEEP, states.lastIndexOf(true)),
  );
  for (const old of own.slice(0, end))
    await rm(join(folder, old.file), { force: true });
}

type PublishRun = (signal: AbortSignal) => Promise<unknown>;
/** A folder in iCloud Drive can hang, so another process touches it. */
export const publishElsewhere =
  (
    independent: string,
    folder: string,
    deployment: string,
    rehearsal?: SnapshotRehearsal,
  ): PublishRun =>
  async (signal) => {
    if (rehearsal) await verifySnapshotRehearsal(rehearsal, folder);
    const script = fileURLToPath(
      new URL("./journal-snapshot-publish.ts", import.meta.url),
    );
    return promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        script,
        independent,
        folder,
        deployment,
        ...(rehearsal ? ["--rehearsal"] : []),
      ],
      {
        cwd: dirname(script),
        // None of the pilot's secrets: the files are encrypted already.
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          ...(rehearsal && {
            VERA_MAC_CHECK_TOKEN: process.env.VERA_MAC_CHECK_TOKEN,
            PILOT_ENV_FILE: process.env.PILOT_ENV_FILE,
          }),
        },
        timeout: 120_000,
        killSignal: "SIGKILL",
        signal,
      },
    );
  };

/** The broker's background worker. It runs once at the start even with nothing
 * queued, to clear an interrupted copy, and again until a run succeeds. */
export function startPublisher(
  independent: string,
  folder: string,
  deployment: string,
  run: PublishRun = publishElsewhere(independent, folder, deployment),
): { wake: () => void; retry: () => void; stop: () => void } {
  const stopped = new AbortController();
  let needed = true;
  let running = false;
  const retry = () => {
    if (running || !needed || stopped.signal.aborted) return;
    running = true;
    void (async () => {
      try {
        while (needed && !stopped.signal.aborted) {
          needed = false;
          await run(stopped.signal);
        }
      } catch (error) {
        needed = true;
        if (!stopped.signal.aborted) snapshotFailed(error);
      } finally {
        running = false;
      }
    })();
  };
  retry();
  return {
    wake: () => {
      needed = true;
      retry();
    },
    retry,
    stop: () => stopped.abort(),
  };
}

export const snapshotFailed = (error: unknown) =>
  void process.stderr.write(
    `The journal copy for iCloud Drive is not finished and will be tried again: ${error instanceof Error ? error.message : String(error)}\n`,
  );

/** By its path alone, so that a start never waits for iCloud. */
export const isInICloudDrive = (folder: string, home = homedir()) =>
  folder.startsWith(join(home, cloudDocs) + sep);

/** Before the one-way opening: without a real iCloud folder and a working key,
 * every copy of the journal would be on the one disk. */
export async function assertSnapshotReady(
  { folder, keyFile, rehearsal }: SnapshotTarget,
  uploaded: UploadState | undefined = process.platform === "darwin"
    ? uploadedToICloud
    : undefined,
): Promise<void> {
  await readKeyFile(keyFile).catch(() => {
    throw new Error(
      `Nothing was opened: ${keyFile} is not a usable backup key, so the journal could not be copied to iCloud Drive.`,
    );
  });
  if (rehearsal) await verifySnapshotRehearsal(rehearsal, folder);
  const [real, home] = await Promise.all([
    realpath(folder).catch(() => ""),
    realpath(rehearsal?.cloudHome ?? homedir()),
  ]);
  if (
    (rehearsal && real !== rehearsal.folder) ||
    !isInICloudDrive(real, home) ||
    !(await lstat(real)).isDirectory() ||
    // macOS knows no upload state for a folder that iCloud does not sync.
    (uploaded && (await uploaded([real]))[0] === undefined)
  )
    throw new Error(
      `Nothing was opened: ${folder} is not a folder that iCloud Drive syncs now. With SHARED_JOURNAL_SAME_DISK=on every copy of the journal would be on this one disk. Sign in to iCloud Drive and set PILOT_BACKUP_DESTINATION to a folder in it.`,
    );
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
        `The journal changed ${ago(age)} ago and is not copied to the backup folder. Losing this Mac now loses that change. Check that the journal broker runs, the folder, and the free space.`,
      );
  }
  if (newest) {
    const states = await uploaded(own.map((s) => join(target.folder, s.file)));
    const waiting = own[states.lastIndexOf(true) + 1];
    if (!waiting) parts.push("uploaded");
    else {
      const age =
        now - (await lstat(join(target.folder, waiting.file))).mtimeMs;
      parts.push(
        states.every((state) => state === undefined)
          ? "whether it was uploaded is unknown"
          : `WAITING to upload for ${ago(age)}`,
      );
      if (age > 24 * 3_600_000)
        problems.push(
          `The journal copy has waited ${ago(age)}, and macOS does not confirm that iCloud uploaded it. Go online, and check that iCloud Drive is not full.`,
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
 * is never used in its place. Only a `.partial` is passed over, and reported: the
 * lost Mac cannot finish it, and whoever restores is asked about everything anyway.
 */
export async function openSnapshot(
  folder: string,
  keyFile: string,
  deployment: string,
  into: string,
): Promise<{ file: string; madeAt: string; unfinished: string[] }> {
  const { found, strays } = await snapshotsIn(folder);
  // From an installation with no complete copy here it could be the one that
  // replaced this one, and nothing else would say so.
  const known = new Set(found.map((s) => s.deployment));
  const unfinished = strays.filter((name) => {
    const from = partialName.exec(name)?.[1];
    return from !== undefined && (from === deployment || known.has(from));
  });
  const unusable = strays.filter((name) => !unfinished.includes(name));
  const refuse = (names: string[], why: string) =>
    new Error(
      `Nothing older was used. ${names.join(", ")}: ${why} Let iCloud finish downloading and look again. Only if a file stays unusable, move it out of the folder: what it alone recorded is then lost.`,
    );
  if (unusable.length)
    throw refuse(
      unusable,
      "unfinished, not downloaded, or a conflicting copy.",
    );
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
  return { file: snapshot.file, madeAt: bundle.at, unfinished };
}
