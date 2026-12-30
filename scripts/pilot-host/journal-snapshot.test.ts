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
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AuthorityJournal,
  initializeAuthorityJournal,
  readSurvivingJournal,
  type JournalPaths,
  type MaintenanceStage,
} from "./authority-journal.ts";
import { createKeyFile } from "./backup-crypto.ts";
import {
  captureJournal,
  openSnapshot,
  publishSnapshot,
  snapshotStatus,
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
const settled = async () => {
  await journal.publishSnapshot();
  return copies();
};
const start = async () => {
  await journal.captureSnapshot();
  return settled();
};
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
  it("copies the opening, every change and every verified backup, each once", async () => {
    expect(await start()).toHaveLength(1);
    // Starting the broker again changes nothing.
    expect(await start()).toHaveLength(1);
    const operation = await backup();
    expect(await copies()).toHaveLength(2);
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
    expect(await readdir(paths.independent)).not.toContainEqual(
      expect.stringContaining("snapshot-"),
    );
  });

  it("never fails the change it follows, and is tried again", async () => {
    await start();
    await rename(folder, folder + "-away");
    await removal();
    await journal.publishSnapshot();
    await journal.verify();
    await rename(folder + "-away", folder);
    expect(await copies()).toHaveLength(1);
    expect(await settled()).toHaveLength(2);
    expect((await open()).latest.sequence).toBe(2);
  });

  it("catches up after a crash, and clears what an interrupted copy left", async () => {
    await start();
    const { snapshot, ...rest } = paths;
    // The change is on the disk, but the process died before it was copied.
    const silent = join(root, "elsewhere");
    await mkdir(silent, { mode: 0o700 });
    const died = new AuthorityJournal({
      ...rest,
      snapshot: { ...snapshot!, folder: silent },
    });
    await died.append({ kind: "reserve", ceiling: 2_000 });
    await died.publishSnapshot();
    const partial = join(
      folder,
      `vera-journal-${paths.deployment}-00000002-${"0".repeat(16)}.verabk.partial`,
    );
    await writeFile(partial, "half");
    const old = new Date(Date.now() - 3_600_000);
    await utimes(partial, old, old);
    journal = new AuthorityJournal(paths);
    const names = await start();
    expect(names).toHaveLength(2);
    expect(names.some((name) => name.endsWith(".partial"))).toBe(false);
    expect((await open()).latest.ceiling).toBe(2_000);
  });
});

it("removes old copies only when a newer one is known to be uploaded", async () => {
  let ceiling = 1_000;
  const publish = async (uploaded: (index: number) => boolean | undefined) => {
    await journal.append({ kind: "reserve", ceiling: ++ceiling });
    await publishSnapshot(
      paths.snapshot!,
      paths.independent,
      paths.deployment,
      await captureJournal(paths.independent),
      (files) => Promise.resolve(files.map((_, index) => uploaded(index))),
    );
  };
  // Only this test's own calls write copies.
  const { snapshot } = paths;
  journal = new AuthorityJournal({
    ...paths,
    snapshot: { ...snapshot!, folder: join(root, "nowhere") },
  });
  for (let n = 0; n < 50; n++) await publish(() => undefined);
  expect(await copies()).toHaveLength(50);
  await publish((index) => index === 3);
  // The fourth is the newest that is off this Mac: it and all later ones stay.
  expect(await copies()).toHaveLength(48);
  await publish(() => false);
  await publish(() => true);
  expect(await copies()).toHaveLength(24);
  expect((await open()).latest.ceiling).toBe(ceiling);
  await journal.publishSnapshot();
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
    (name: string) => name + ".partial",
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
    const replacement = new AuthorityJournal(next);
    await replacement.captureSnapshot();
    await replacement.publishSnapshot();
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
    const waiting = await status((index) => index === 0, 3 * hours);
    expect(waiting.line).toContain("WAITING to upload for 3 h");
    expect(waiting.problems).toEqual([]);
    expect((await status(() => false, 30 * hours)).problems).toEqual([
      expect.stringContaining("waited 30 h"),
    ]);
  });
});
