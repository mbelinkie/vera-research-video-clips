// #1238: both journal folders on one disk, and the encrypted copy of it.
import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  truncate,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AuthorityJournal,
  initializeAuthorityJournal,
  readSurvivingJournal,
  type JournalPaths,
  type MaintenanceStage,
} from "./authority-journal.ts";
import { createKeyFile } from "./backup-crypto.ts";
import {
  assertSnapshotReady,
  openSnapshot,
  publishQueued,
  snapshotStatus,
  startPublisher,
  type UploadState,
} from "./journal-snapshot.ts";
import { writeState } from "./files.ts";

let root: string;
let folder: string;
let keyFile: string;
let paths: JournalPaths;
let journal: AuthorityJournal;
beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), "vera-snapshot-"));
  folder = join(root, "icloud");
  keyFile = join(root, "backup.key");
  for (const name of ["icloud", "a", "b"])
    await mkdir(join(root, name), { mode: 0o700 });
  await createKeyFile(keyFile);
  paths = {
    primary: join(root, "a"),
    independent: join(root, "b"),
    deployment: randomUUID(),
    snapshot: { folder, keyFile },
  };
  await initializeAuthorityJournal(paths, randomBytes(32), 1_000);
  journal = new AuthorityJournal(paths);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const copies = async () =>
  (await readdir(folder)).filter((name) => name.startsWith("vera-journal-"));
const newest = async () => (await copies()).sort().at(-1)!;
/** One run of the publisher, as the broker's worker makes it. */
const settled = async (
  uploaded: (index: number) => boolean | undefined = () => undefined,
) => {
  await publishQueued(paths.independent, folder, paths.deployment, (files) =>
    Promise.resolve(files.map((_, index) => uploaded(index))),
  );
  return copies();
};
const idle = () => ({
  wake: () => undefined,
  retry: () => undefined,
  stop: () => undefined,
});
/** What the broker captures when it starts, and one run of the publisher. */
const start = async () => {
  (await journal.startSnapshots(idle))();
  return settled();
};
const queued = async () =>
  (await readdir(join(paths.independent, "outbox"))).sort();
const removal = (user = randomUUID()) =>
  journal.append({
    kind: "intent",
    op: randomUUID(),
    denial: {
      kind: "remove",
      project: randomUUID(),
      user,
      generation: 5,
      priorRole: "editor",
    },
  });
const backup = async (
  stages: MaintenanceStage["stage"][] = ["prepared", "started", "verified"],
  takenAt?: string,
) => {
  const operation = randomUUID();
  const { deployment, sequence, head, ceiling } = await journal.verify();
  for (const stage of stages)
    await journal.advanceMaintenanceStage({
      format: 1,
      fence: {
        format: 1,
        deployment,
        database: {
          systemIdentifier: "1",
          databaseName: "vera",
          databaseOid: "2",
        },
        epoch: 2,
        operation,
        mode: "closed",
      },
      checkpoint: { deployment, sequence, head, ceiling },
      manifestDigest: "a".repeat(64),
      kind: "backup",
      stage,
      evidenceDigest: "b".repeat(64),
      ...(takenAt && { takenAt }),
    });
  return operation;
};
let opened = 0;
const open = async (deployment = paths.deployment) => {
  const into = join(root, `opened-${opened++}`);
  const from = await openSnapshot(folder, keyFile, deployment, into);
  return { from, into, ...(await readSurvivingJournal(into)) };
};

describe("two journal folders on one disk", () => {
  it("need the snapshot, and folders that do not contain each other", async () => {
    await journal.verify();
    const { snapshot, ...without } = paths;
    expect(snapshot).toBeDefined();
    await expect(new AuthorityJournal(without).verify()).rejects.toThrow();
    const nested = join(paths.primary, "inner");
    await mkdir(nested, { mode: 0o700 });
    for (const independent of [paths.primary, nested])
      await expect(
        initializeAuthorityJournal(
          { ...paths, independent },
          randomBytes(32),
          1_000,
        ),
      ).rejects.toThrow();
  });
});

describe("writing the copy", () => {
  it("queues the initial revision during opening, before the broker starts", async () => {
    const openingPaths = {
      ...paths,
      primary: join(root, "opening-primary"),
      independent: join(root, "opening-second"),
    };
    for (const path of [openingPaths.primary, openingPaths.independent])
      await mkdir(path, { mode: 0o700 });
    await initializeAuthorityJournal(openingPaths, randomBytes(32), 1_000, {
      queueInitialSnapshot: true,
    });
    const outbox = join(openingPaths.independent, "outbox");
    const files = await readdir(outbox).catch(() => []);
    expect(files).toEqual([expect.stringContaining("-00000001-")]);
    const copy = join(outbox, files[0]!);
    const original = await readFile(copy);
    expect(await copies()).toEqual([]);

    (await new AuthorityJournal(openingPaths).startSnapshots(idle))();
    expect(await readdir(outbox)).toEqual(files);
    expect(await readFile(copy)).toEqual(original);
    expect(await copies()).toEqual([]);
  });

  it("copies the opening, every change and every verified backup, each once", async () => {
    expect(await start()).toHaveLength(1);
    // Starting the broker again changes nothing.
    expect(await start()).toHaveLength(1);
    const operation = await backup();
    // The command that makes a backup never touches the folder in iCloud Drive.
    expect(await copies()).toHaveLength(1);
    expect(await settled()).toHaveLength(2);
    const user = randomUUID();
    await removal(user);
    expect(await settled()).toHaveLength(3);
    const { latest, unconfirmed, stage, changedAt } = await open();
    expect(latest.head).toBe((await journal.verify()).head);
    expect(unconfirmed).toBe(false);
    expect((await stage(operation))?.stage).toBe("verified");
    expect(Math.abs(Date.now() - changedAt.getTime())).toBeLessThan(60_000);
    for (const name of await copies())
      expect(
        (await readFile(join(folder, name))).includes(paths.deployment),
      ).toBe(false);
    // Only the newest, encrypted one stays queued: it carries the number.
    expect(await queued()).toEqual([await newest()]);
  });

  it("keeps every revision while the folder is away, and sends them in order", async () => {
    await start();
    await rename(folder, folder + "-away");
    await removal();
    await removal();
    await expect(settled()).rejects.toThrow();
    await journal.verify();
    expect(await queued()).toHaveLength(3);
    // The process ends; the next one finds the queue.
    journal = new AuthorityJournal(paths);
    await rename(folder + "-away", folder);
    expect(await settled()).toHaveLength(3);
    expect((await open()).latest.sequence).toBe(3);
  });

  it("does not fail the change when it cannot be captured, and captures it later", async () => {
    let wakes = 0;
    const stop = await journal.startSnapshots(
      () => ({ ...idle(), wake: () => void wakes++ }),
      20,
    );
    try {
      await rename(keyFile, keyFile + "-away");
      await removal();
      expect(await queued()).toHaveLength(1);
      expect(wakes).toBe(0);
      await rename(keyFile + "-away", keyFile);
      await expect.poll(queued).toHaveLength(2);
      await expect.poll(() => wakes).toBeGreaterThan(0);
    } finally {
      stop();
    }
    await settled();
    expect((await open()).latest.sequence).toBe(2);
  });

  it("leaves a backup taken beside the running broker to the broker (#1239)", async () => {
    // Two processes that both numbered the next copy would leave two histories.
    const broker = new AuthorityJournal(paths);
    const stop = await broker.startSnapshots(idle, 20);
    try {
      const before = await queued();
      const seen = broker as unknown as { captureIdle(): Promise<void> };
      const captures = vi.spyOn(seen, "captureIdle").mockResolvedValue();
      const operation = await backup(undefined, "2026-12-30 10:15:02 UTC");
      expect(await queued()).toEqual(before);
      captures.mockRestore();
      await expect.poll(queued).toHaveLength(before.length + 1);
      await settled();
      expect((await open()).latest.sequence).toBe(1);
      expect((await (await open()).stage(operation))?.takenAt).toBe(
        "2026-12-30 10:15:02 UTC",
      );
    } finally {
      stop();
    }
  });

  it("clears a fresh interrupted copy after a restart with nothing new to send", async () => {
    await start();
    const partial = join(folder, `${await newest()}.${randomUUID()}.partial`);
    await writeFile(partial, "half");
    journal = new AuthorityJournal(paths);
    // The worker's first run fails, and is made again though nothing is queued.
    let runs = 0;
    const worker = startPublisher(
      paths.independent,
      folder,
      paths.deployment,
      async () => {
        if (++runs === 1) throw new Error("offline");
        await settled();
      },
    );
    await expect.poll(() => runs).toBe(1);
    await expect
      .poll(() => {
        worker.retry();
        return runs;
      })
      .toBe(2);
    await expect.poll(copies).toHaveLength(1);
    worker.stop();
    expect((await open()).latest.sequence).toBe(1);
  });

  it("goes on while the folder hangs: changes, backups and stopping do not wait", async () => {
    let aborted = false;
    const stop = await journal.startSnapshots((independent, to, deployment) =>
      startPublisher(independent, to, deployment, (signal) => {
        signal.addEventListener("abort", () => (aborted = true));
        return new Promise(() => undefined);
      }),
    );
    await backup();
    await removal();
    expect(await queued()).toHaveLength(3);
    stop();
    expect(aborted).toBe(true);
  });
});

it("makes one bounded try for a restore, and says whether it worked", async () => {
  const hangs = (signal: AbortSignal) =>
    new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("too slow"))),
    );
  expect(await journal.publishOnce(hangs, 20)).toBe(false);
  expect(await copies()).toHaveLength(0);
  expect(await journal.publishOnce(() => settled())).toBe(true);
  expect(await copies()).toHaveLength(1);
});

it("opens only onto a folder that iCloud syncs, with a working key", async () => {
  const cloud = join(root, "Library/Mobile Documents/com~apple~CloudDocs");
  const inside = join(cloud, "Backups");
  await mkdir(inside, { recursive: true });
  const synced: UploadState = (files) => Promise.resolve(files.map(() => true));
  const local: UploadState = (files) =>
    Promise.resolve(files.map(() => undefined));
  const real = process.env.HOME;
  process.env.HOME = root;
  try {
    await assertSnapshotReady({ folder: inside, keyFile }, synced);
    // Signed out of iCloud, macOS leaves an ordinary folder of that name.
    await expect(
      assertSnapshotReady({ folder: inside, keyFile }, local),
    ).rejects.toThrow("is not a folder that iCloud Drive syncs now");
    await symlink(folder, join(cloud, "link"));
    await writeFile(join(cloud, "file"), "");
    for (const other of [
      folder,
      ...["link", "missing", "file"].map((name) => join(cloud, name)),
    ])
      await expect(
        assertSnapshotReady({ folder: other, keyFile }, synced),
      ).rejects.toThrow("is not a folder that iCloud Drive syncs now");
    await expect(
      assertSnapshotReady(
        { folder: inside, keyFile: join(root, "no") },
        synced,
      ),
    ).rejects.toThrow("is not a usable backup key");
  } finally {
    if (real === undefined) delete process.env.HOME;
    else process.env.HOME = real;
  }
});

it("removes old copies only when a newer one is known to be uploaded", async () => {
  let ceiling = 1_000;
  const publish = async (uploaded: (index: number) => boolean | undefined) => {
    await journal.append({ kind: "reserve", ceiling: ++ceiling });
    return settled(uploaded);
  };
  for (let n = 0; n < 49; n++) await publish(() => undefined);
  expect(await publish(() => undefined)).toHaveLength(50);
  // The fourth is the newest that is off this Mac: it and all later ones stay.
  expect(await publish((index) => index === 3)).toHaveLength(48);
  await publish(() => false);
  expect(await publish(() => true)).toHaveLength(24);
  expect((await open()).latest.ceiling).toBe(ceiling);
}, 60_000);

describe("reading the copy after the Mac is lost", () => {
  it("cannot see that a newer one was never uploaded, and says how old it is", async () => {
    await start();
    const stale = await newest();
    await removal();
    await settled();
    await rm(join(folder, await newest()));
    const { from, latest } = await open();
    expect(from.file).toBe(stale);
    expect(Date.parse(from.madeAt)).toBeGreaterThan(0);
    expect(latest.sequence).toBe(1);
  });

  it("refuses when there is none, and never takes another installation's", async () => {
    await expect(open()).rejects.toThrow("holds no journal snapshot");
    await start();
    await expect(open(randomUUID())).rejects.toThrow(
      "holds no journal snapshot",
    );
  });

  it("refuses a damaged newest copy instead of using the older one", async () => {
    await start();
    await removal();
    await settled();
    const file = await newest();
    await truncate(join(folder, file), 200);
    await expect(open()).rejects.toThrow(file);
    // Moving it away is the operator's own decision.
    await rm(join(folder, file));
    expect((await open()).latest.sequence).toBe(1);
  });

  it("refuses a copy under another number, or encrypted with another key", async () => {
    await start();
    const file = await newest();
    const renamed = file.replace("-00000001-", "-00000009-");
    await rename(join(folder, file), join(folder, renamed));
    await expect(open()).rejects.toThrow("incomplete or was renamed");
    await rename(join(folder, renamed), join(folder, file));
    await rm(keyFile);
    await createKeyFile(keyFile);
    await expect(open()).rejects.toThrow("different backup key");
  });

  it.each([
    // Another installation's, which has no complete copy that could be read.
    (name: string) =>
      `${name.replace(/^vera-journal-.{36}/u, `vera-journal-${randomUUID()}`)}.${randomUUID()}.partial`,
    (name: string) => name.replace(".verabk", " 2.verabk"),
    (name: string) => `.${name}.icloud`,
  ])(
    "refuses unfinished, conflicting and undownloaded files",
    async (stray) => {
      await start();
      const name = stray(await newest());
      await writeFile(join(folder, name), "x");
      await expect(open()).rejects.toThrow(name);
    },
  );

  it("names an upload the lost Mac never finished, and uses the newest complete copy", async () => {
    await start();
    const file = await newest();
    const partial = `${file.replace("-00000001-", "-00000002-")}.${randomUUID()}.partial`;
    await writeFile(join(folder, partial), "half");
    expect((await open()).from).toMatchObject({ file, unfinished: [partial] });
  });

  it("refuses two histories that do not continue each other", async () => {
    await start();
    const before = join(root, "before");
    await mkdir(before);
    const files = ["journal.ndjson", "anchor.json"];
    for (const name of files)
      await writeFile(
        join(before, name),
        await readFile(join(paths.independent, name)),
      );
    await removal();
    await settled();
    // An old Mac that was switched on again goes its own way.
    for (const name of files) {
      const old = await readFile(join(before, name));
      await writeFile(join(paths.independent, name), old);
      if (name === "journal.ndjson")
        await writeFile(join(paths.primary, name), old);
    }
    await removal();
    await settled();
    await expect(open()).rejects.toThrow("conflicting histories");
  });

  it("refuses the journal of an installation that a restore replaced", async () => {
    await start();
    const next: JournalPaths = {
      ...paths,
      primary: join(root, "c"),
      independent: join(root, "d"),
      deployment: randomUUID(),
    };
    for (const path of [next.primary, next.independent])
      await mkdir(path, { mode: 0o700 });
    await initializeAuthorityJournal(next, randomBytes(32), 2_000);
    await writeState(join(next.independent, "follows.json"), {
      replaces: paths.deployment,
      backups: [],
    });
    (await new AuthorityJournal(next).startSnapshots(idle))();
    await publishQueued(next.independent, folder, next.deployment);
    await expect(open()).rejects.toThrow("already used for a restore");
    expect((await open(next.deployment)).latest.sequence).toBe(1);
  });
});

describe("what status says", () => {
  const status = (states: (index: number) => boolean | undefined, later = 0) =>
    snapshotStatus(
      paths.snapshot!,
      paths.independent,
      paths.deployment,
      (files) => Promise.resolve(files.map((_, index) => states(index))),
      Date.now() + later,
    );
  const hours = 3_600_000;

  it("counts the time a copy waited locally before publication", async () => {
    (await journal.startSnapshots(idle))();
    const [file] = await queued();
    const captured = new Date(Date.now() - 30 * hours);
    await utimes(join(paths.independent, "outbox", file!), captured, captured);
    await settled();
    const waiting = await status(() => false);
    expect(waiting.line).toContain("WAITING to upload for 30 h");
    expect(waiting.problems).toEqual([expect.stringContaining("waited 30 h")]);
  });

  it("tells a copy that is uploaded, waiting, unknown or not made", async () => {
    const none = await status(() => true, hours);
    expect(none.line).toContain("none yet");
    expect(none.problems).toEqual([
      expect.stringContaining("is not copied to the backup folder"),
    ]);
    await start();
    await removal();
    await settled();
    expect(await status(() => true)).toEqual({
      line: "Journal in iCloud Drive: copy 2; uploaded",
      problems: [],
    });
    expect((await status(() => undefined)).line).toContain("is unknown");
    expect((await status(() => undefined, 30 * hours)).problems).toHaveLength(
      1,
    );
    const waiting = await status((index) => index === 0, 3 * hours);
    expect(waiting.line).toContain("WAITING to upload for 3 h");
    expect(waiting.problems).toEqual([]);
    expect((await status(() => false, 30 * hours)).problems).toEqual([
      expect.stringContaining("waited 30 h"),
    ]);
  });
});
