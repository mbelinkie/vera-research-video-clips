// #287: the switch, the settings, the secrets and the LaunchAgents, without a
// database. The whole path runs in shared-host*.postgres.test.ts.
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AuthorityJournal,
  initializeAuthorityJournal,
} from "./authority-journal.ts";
import { hasEnabledOverride, PILOT_JOBS, renderPlist } from "./launchd.ts";
import { collectStatus, formatStatus, hostSettings } from "./operations.ts";
import {
  readSharedSecret,
  readSharedSettings,
  sharedModeIsOn,
  type SharedSettings,
} from "./shared-config.ts";
import { SharedAdmissionGate } from "./shared-admission-fence.ts";
import { isPairOf, sharedBackupsToPrune } from "./shared-host.ts";
import { addSharedStatus } from "./shared-status.ts";
import {
  beginOperation,
  leaseholderIsGone,
  operationPath,
  processStartedAt,
  readOperation,
  readRecord,
  type SharedBackupEntry,
} from "./shared-state.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const files = await importOriginal<typeof import("node:fs/promises")>();
  return { ...files, open: vi.fn(files.open), rename: vi.fn(files.rename) };
});

let root: string;
let home: string;
beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), "vera-shared-"));
  home = join(root, "pilot");
  for (const name of [
    "pilot",
    "pilot/shared",
    "pilot/shared/gate",
    "pilot/shared/run",
    "secrets",
    "journal",
    "second",
    "assets",
    "countdowns",
    "backups",
  ])
    await mkdir(join(root, name), { mode: 0o700 });
});
afterEach(() => rm(root, { recursive: true, force: true }));

const settings = () => ({
  SHARED_PG_PORT: "5432",
  SHARED_OPERATOR_LOGIN: "postgres",
  SHARED_SECRETS_DIR: join(root, "secrets"),
  SHARED_JOURNAL_PRIMARY: join(root, "journal"),
  SHARED_JOURNAL_SECOND: join(root, "second"),
  SHARED_ASSETS_ROOT: join(root, "assets"),
  SHARED_COUNTDOWN_ROOT: join(root, "countdowns"),
  SHARED_AUTHORING_PORT: "43215",
  SHARED_AUTHORING_REPO: join(root, "timeline"),
});
const write = (values: Record<string, string | undefined>) =>
  writeFile(
    join(home, "shared.env"),
    Object.entries(values)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(""),
    { mode: 0o600 },
  );
const pilot = () => ({ PILOT_BACKUP_DESTINATION: join(root, "backups") });

it("shows the report setup in pilot status without disclosing the intake token", async () => {
  const env = settings();
  const shared: SharedSettings = {
    home,
    pgPort: Number(env.SHARED_PG_PORT),
    operatorLogin: env.SHARED_OPERATOR_LOGIN,
    secretsDir: env.SHARED_SECRETS_DIR,
    journalPrimary: env.SHARED_JOURNAL_PRIMARY,
    journalSecond: env.SHARED_JOURNAL_SECOND,
    assetsRoot: env.SHARED_ASSETS_ROOT,
    countdownRoot: env.SHARED_COUNTDOWN_ROOT,
    authoringPort: Number(env.SHARED_AUTHORING_PORT),
    authoringRepo: env.SHARED_AUTHORING_REPO,
    gateRoot: join(home, "shared/gate"),
    brokerSocket: join(home, "shared/run/broker.sock"),
  };
  const host = hostSettings({
    ...pilot(),
    PILOT_HOME: home,
    PILOT_PG_URL: "postgresql://unused@127.0.0.1:1/unused",
    PILOT_OBJECT_ROOT: join(root, "objects"),
    PILOT_BACKUP_KEY_FILE: join(root, "backup.key"),
    OPERATOR_PORT: "1",
    PILOT_TUNNEL_METRICS_PORT: "1",
  });
  const stopped = async () => ({ running: false, loaded: false });
  const status = {
    ...(await collectStatus(host, new Date(), stopped, async () => undefined)),
    lines: [] as string[],
  };
  const config = { shared, settings: host };
  await addSharedStatus(status, config, stopped);
  expect(formatStatus(status)).toContain("Report a problem: setup unknown");
  status.api.running = true;

  const token = "synthetic_" + randomBytes(24).toString("hex");
  const file = join(root, "secrets/intake.token");
  let configured: boolean | undefined = false;
  const probe = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () =>
      Response.json({ authoring: "ok", problemReportsConfigured: configured }),
    );
  try {
    await addSharedStatus(status, config, stopped);
    expect(formatStatus(status)).toContain("Report a problem: needs setup");
    await writeFile(file, token + "\n", { mode: 0o600 });
    await addSharedStatus(status, config, stopped);
    expect(formatStatus(status)).toContain("Report a problem: needs setup");

    configured = true;
    await addSharedStatus(status, config, stopped);
    expect(formatStatus(status)).toContain("Report a problem: set up");
    expect(JSON.stringify(status).includes(token)).toBe(false);

    configured = undefined;
    await addSharedStatus(status, config, stopped);
    expect(formatStatus(status)).toContain("Report a problem: setup unknown");
  } finally {
    probe.mockRestore();
  }
});

describe("the one switch", () => {
  it("is off unless it says on, and accepts no other word", async () => {
    expect(await sharedModeIsOn(home, {})).toBe(false);
    expect(await sharedModeIsOn(home, { PILOT_SHARED_CATALOG: "off" })).toBe(
      false,
    );
    expect(await sharedModeIsOn(home, { PILOT_SHARED_CATALOG: "on" })).toBe(
      true,
    );
    for (const value of ["true", "ON", "1", ""])
      await expect(
        sharedModeIsOn(home, { PILOT_SHARED_CATALOG: value }),
      ).rejects.toThrow("exactly on or off");
  });

  it("cannot be turned off again once a shared catalog was opened", async () => {
    await writeFile(join(home, "shared/gate/fence.json"), "{}");
    for (const env of [{}, { PILOT_SHARED_CATALOG: "off" }])
      await expect(sharedModeIsOn(home, env)).rejects.toThrow(
        "would start on the old database",
      );
  });
});

describe("shared.env", () => {
  it("names missing Authoring media settings unless the operator is closing access", async () => {
    await write({ ...settings(), SHARED_JOURNAL_SAME_DISK: "on" });
    const env = {
      AUTHORING_RESEARCH_PORT: "43216",
      PILOT_BACKUP_DESTINATION: join(
        root,
        "Library/Mobile Documents/com~apple~CloudDocs/backups",
      ),
      PILOT_BACKUP_KEY_FILE: join(home, "backup.key"),
    };
    vi.stubEnv("HOME", root);
    try {
      await expect(readSharedSettings(home, env)).rejects.toThrow(
        "SHARED_RESEARCH_MEDIA_ROOT is missing in shared.env",
      );
      await expect(
        readSharedSettings(home, env, { closingAccess: true }),
      ).resolves.toMatchObject({ authoringPort: 43215 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  const problems = async (
    change: Record<string, string | undefined>,
    env: Record<string, string> = {},
  ) => {
    await write({ ...settings(), ...change });
    return readSharedSettings(home, { ...pilot(), ...env }).then(
      () => "",
      (error: Error) => error.message,
    );
  };

  it("names every missing setting at once, and a file that is not private", async () => {
    await expect(readSharedSettings(home, pilot())).rejects.toThrow(
      "shared.env is missing beside pilot.env",
    );
    const text = await problems({
      SHARED_PG_PORT: undefined,
      SHARED_SECRETS_DIR: undefined,
    });
    expect(text).toContain("SHARED_PG_PORT is missing");
    expect(text).toContain("SHARED_SECRETS_DIR is missing");
    await write(settings());
    await chmod(join(home, "shared.env"), 0o640);
    await expect(readSharedSettings(home, pilot())).rejects.toThrow(
      "chmod 600",
    );
  });

  it.each([
    [{ SHARED_AUTHORING_PORT: "43111" }, "must differ from CLOUD_API_PORT"],
    [{ SHARED_AUTHORING_PORT: "43114" }, "must differ from OPERATOR_PORT"],
    [{ SHARED_AUTHORING_PORT: "5432" }, "must differ from SHARED_PG_PORT"],
    [{ SHARED_AUTHORING_PORT: "80" }, "port from 1024"],
    [{ SHARED_OPERATOR_LOGIN: "vera_catalog_owner" }, "PostgreSQL superuser"],
    [{ SHARED_PASSWORD: "x" }, "SHARED_PASSWORD does not belong"],
    [{ SHARED_ASSETS_ROOT: "relative" }, "plain absolute path"],
    // Both test folders are on one disk, which the journal must never be.
    [{}, "two separate disks"],
  ] as [Record<string, string>, string][])(
    "refuses %j",
    async (change, expected) => {
      expect(await problems(change)).toContain(expected);
    },
  );

  it("lets both journal folders share a disk only when told, apart, and with copies in iCloud Drive (#1238)", async () => {
    const on = { SHARED_JOURNAL_SAME_DISK: "on" };
    const cloud = join(root, "Library/Mobile Documents/com~apple~CloudDocs");
    const key = {
      PILOT_BACKUP_DESTINATION: join(cloud, "backups"),
      PILOT_BACKUP_KEY_FILE: join(home, "backup.key"),
    };
    const real = process.env.HOME;
    process.env.HOME = root;
    try {
      expect(await problems(on, key)).toBe("");
      expect((await readSharedSettings(home, key)).journalSnapshot).toEqual({
        folder: join(cloud, "backups"),
        keyFile: join(home, "backup.key"),
      });
      expect(await problems(on)).toContain("PILOT_BACKUP_KEY_FILE");
      for (const folder of [join(root, "backups"), cloud + "-other/backups"])
        expect(
          await problems(on, { ...key, PILOT_BACKUP_DESTINATION: folder }),
        ).toContain("to be a folder in iCloud Drive");
      expect(
        await problems({ SHARED_JOURNAL_SAME_DISK: "yes" }, key),
      ).toContain("exactly on or off");
      expect(
        await problems({ SHARED_JOURNAL_SAME_DISK: "off" }, key),
      ).toContain("two separate disks");
      await mkdir(join(root, "journal/inner"), { mode: 0o700 });
      const second = (path: string) =>
        problems({ ...on, SHARED_JOURNAL_SECOND: join(root, path) }, key);
      expect(await second("journal/inner")).toContain(
        "must not contain each other",
      );
      const synced = "Library/Mobile Documents/journal";
      await mkdir(join(root, synced), { recursive: true, mode: 0o700 });
      expect(await second(synced)).toContain("must be outside iCloud Drive");
    } finally {
      if (real === undefined) delete process.env.HOME;
      else process.env.HOME = real;
    }
  });

  it("refuses a second source for the front door, open folders, and secrets beside backups", async () => {
    expect(await problems({}, { AUTHORING_PORT: "1" })).toContain(
      "remove AUTHORING_PORT",
    );
    await chmod(join(root, "journal"), 0o755);
    await rm(join(root, "assets"), { recursive: true });
    await mkdir(join(root, "backups/secrets"), { mode: 0o700 });
    const text = await problems({
      SHARED_SECRETS_DIR: join(root, "backups/secrets"),
    });
    expect(text).toContain("SHARED_JOURNAL_PRIMARY is open to other people");
    expect(text).toContain("SHARED_ASSETS_ROOT is missing");
    expect(text).toContain(
      "SHARED_SECRETS_DIR must not be inside the backup folder",
    );
  });
});

it("reads one secret from one private file, and never repeats it", async () => {
  const from = { secretsDir: join(root, "secrets") };
  const good = randomBytes(32).toString("base64url");
  const file = join(root, "secrets/front-door.secret");
  await writeFile(file, good + "\n", { mode: 0o600 });
  expect(await readSharedSecret(from, "front-door.secret")).toBe(good);
  for (const wrong of ["a".repeat(50), good + " ", good + "\n" + good]) {
    await writeFile(file, wrong);
    const error = await readSharedSecret(from, "front-door.secret").catch(
      (e: Error) => e.message,
    );
    expect(error).toContain("front-door.secret must hold one random value");
    expect(error).not.toContain(good);
  }
});

describe("LaunchAgents", () => {
  const launchd = {
    nodePath: "/usr/local/bin/node",
    repoRoot: "/Users/me/release & more",
    envFile: "/Users/me/pilot.env",
    logDir: "/Users/me/logs",
    path: "/usr/bin:/bin",
    cloudflaredPath: "/usr/local/bin/cloudflared",
    backupHour: 3,
    drillWeekday: 0,
    liveBackup: true,
  };
  it("exist for the broker and Authoring only in shared mode", () => {
    for (const job of ["broker", "authoring"] as const) {
      expect(() => renderPlist(job, launchd)).toThrow("shared catalog");
      const plist = renderPlist(job, { ...launchd, shared: true });
      expect(plist).toContain(`com.vera-research.pilot.${job}`);
      expect(plist).toContain("<key>Disabled</key><true/>");
      expect(plist).toContain(`<string>run-${job}</string>`);
      expect(plist).toContain("release &amp; more");
      expect(plist).toContain("<key>ExitTimeOut</key><integer>150</integer>");
    }
    expect(PILOT_JOBS).not.toContain("broker");
  });
  it("leave the other five as they were, except the API's time to stop", () => {
    for (const job of PILOT_JOBS) {
      const now = renderPlist(job, launchd);
      const shared = renderPlist(job, { ...launchd, shared: true });
      expect(now).not.toContain("<integer>150</integer>");
      const hourly = "<dict><key>Minute</key><integer>15</integer></dict>";
      if (job === "backup") expect(shared).toContain(hourly);
      expect(
        shared.replace("<integer>150</integer>", "<integer>40</integer>"),
      ).toBe(now);
      expect(shared === now).toBe(job !== "api");
    }
  });
  it("need their own enable override", () => {
    const output = `"com.vera-research.pilot.broker" => enabled\n"com.vera-research.pilot.authoring" => disabled`;
    expect(hasEnabledOverride(output, "broker")).toBe(true);
    expect(hasEnabledOverride(output, "authoring")).toBe(false);
  });
});

it("prunes only listed shared backups, by today's rule, and keeps one it is told to", () => {
  const now = new Date("2026-12-23T04:00:00Z");
  const list = Array.from({ length: 80 }, (_, day): SharedBackupEntry => {
    const pair = { research: "/r", authoring: "/a" };
    const operation = randomUUID();
    return {
      operation,
      at: new Date(now.getTime() - day * 86_400_000).toISOString(),
      file: `vera-shared-${operation}.verabk`,
      kind: "backup",
      releases: pair,
      roots: pair,
      approved: { roleAclDigest: "", schemaDigest: "" },
    };
  });
  const doomed = sharedBackupsToPrune(list);
  expect(doomed.length).toBeGreaterThan(15);
  for (const recent of list.slice(0, 30)) expect(doomed).not.toContain(recent);
  const kept = doomed[0]!;
  expect(sharedBackupsToPrune(list, [kept.operation])).toEqual(doomed.slice(1));
});

it("tells the new pair from the old one when only Authoring changed", () => {
  const releases = { research: "1".repeat(40), authoring: "3".repeat(40) };
  const to = {
    releases,
    roots: { research: "/releases/1-second", authoring: "/releases/3" },
    approved: { roleAclDigest: "", schemaDigest: "" },
    candidateName: "vera_shared_x",
  };
  const old = { research: "/releases/1-first", authoring: "/releases/2" };
  expect(isPairOf({ to }, { roots: to.roots })).toBe(true);
  // The same Research commit, built twice: this is the pair put back.
  expect(isPairOf({ to }, { roots: old })).toBe(false);
});

describe("the host's notes", () => {
  it("let only one operation run, and tell a running one from an interrupted one", async () => {
    const mine = await beginOperation(home, {
      operation: randomUUID(),
      kind: "backup",
    });
    await expect(
      beginOperation(home, { operation: randomUUID(), kind: "update" }),
    ).rejects.toThrow("stopped part-way");
    const path = join(home, "state/shared-operation.json");
    const parent = {
      ...mine,
      owner: {
        ...mine.owner,
        pid: process.ppid,
        startedAtMs: (await processStartedAt(process.ppid))!,
      },
    };
    await writeFile(path, JSON.stringify(parent), { mode: 0o600 });
    await expect(
      beginOperation(home, { operation: randomUUID(), kind: "update" }),
    ).rejects.toThrow("A shared backup is running");
    await writeFile(path, "{torn");
    await expect(readOperation(home)).rejects.toThrow("cannot be trusted");
    expect(await readRecord(home)).toBeUndefined();
  });

  it("never removes the new operation when two commands reclaim one interrupted backup", async () => {
    const path = operationPath(home);
    const old = await beginOperation(home, {
      operation: randomUUID(),
      kind: "backup",
      live: true,
    });
    await writeFile(
      path,
      JSON.stringify({
        ...old,
        owner: { ...old.owner, pid: 2 ** 22 + 1 },
      }),
    );
    const actual =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    let signalCaptured!: () => void;
    const captured = new Promise<void>((resolve) => {
      signalCaptured = resolve;
    });
    let resumeRead!: () => void;
    const resume = new Promise<void>((resolve) => {
      resumeRead = resolve;
    });
    const read = vi.mocked(open);
    const move = vi.mocked(rename);
    let reads = 0;
    read.mockImplementation(async (...args) => {
      const file = await actual.open(...args);
      if (args[0] === path && ++reads === 2) {
        // Keep reading the old inode while another command takes ownership.
        signalCaptured();
        await resume;
      }
      return file;
    });
    const delayed = Promise.allSettled([
      beginOperation(home, { operation: randomUUID(), kind: "restore" }),
    ]);
    let visibleDuringReclaim = true;
    try {
      await captured;
      const active = await beginOperation(home, {
        operation: randomUUID(),
        kind: "update",
      });
      move.mockImplementation(async (from, to) => {
        await actual.rename(from, to);
        if (from === path)
          visibleDuringReclaim =
            (await readOperation(home))?.operation === active.operation;
      });
      resumeRead();
      expect(await delayed).toEqual([
        expect.objectContaining({ status: "rejected" }),
      ]);
      expect(visibleDuringReclaim).toBe(true);
      expect(await readOperation(home)).toEqual(active);
    } finally {
      resumeRead();
      await delayed;
      read.mockImplementation(actual.open);
      move.mockImplementation(actual.rename);
    }
  });

  it("know when a process is gone, or its number belongs to a later one", async () => {
    const first = await processStartedAt(process.pid);
    expect(await processStartedAt(process.pid)).toBe(first);
    expect(await leaseholderIsGone(process.pid, Date.now())).toBe(false);
    expect(await leaseholderIsGone(process.pid, first! - 60_000)).toBe(true);
    expect(await leaseholderIsGone(2 ** 22 + 1, Date.now())).toBe(true);
  });
});

describe("the gate after every service was stopped", () => {
  const database = {
    systemIdentifier: "1",
    databaseOid: "1",
    databaseName: "synthetic",
  };
  const identity = { deployment: randomUUID(), database, epoch: 1 };
  const openGate = async () => {
    const gate = new SharedAdmissionGate(join(home, "shared/gate"));
    await gate.openVerified(
      await gate.initializeClosed(identity, randomUUID()),
      () => Promise.resolve("b".repeat(64)),
    );
    return gate;
  };
  const drained = (
    gate: SharedAdmissionGate,
    closed: Parameters<SharedAdmissionGate["assertDrained"]>[0],
  ) =>
    gate.withTerminalDrainFence(closed, [], (receipts) =>
      Promise.resolve(receipts.length),
    );

  it("counts a receipt, retires the dead, and refuses the living", async () => {
    const gate = await openGate();
    const clean = await gate.admit(identity, "authoring", "startup");
    const dead = await gate.admit(identity, "broker", "startup");
    expect(await gate.leaseholders()).toHaveLength(2);
    const closed = await gate.close(identity, randomUUID());
    await expect(drained(gate, closed)).rejects.toThrow();
    await clean.release();
    await expect(
      gate.retireDeadLeases(closed, [], () => Promise.resolve(false)),
    ).rejects.toThrow();
    await expect(drained(gate, closed)).rejects.toThrow();
    expect(
      await gate.retireDeadLeases(closed, [], () => Promise.resolve(true)),
    ).toBe(1);
    expect(await drained(gate, closed)).toBe(1);
    void dead;
  });

  it("refuses a lease that vanished without a receipt or a note", async () => {
    const gate = await openGate();
    const lease = await gate.admit(identity, "authoring", "startup");
    const closed = await gate.close(identity, randomUUID());
    await rm(join(home, "shared/gate/leases", lease.id + ".json"));
    expect(await gate.leaseholders()).toEqual([]);
    await expect(drained(gate, closed)).rejects.toThrow();
  });

  it("has its inventory on disk before it is closed", async () => {
    const gate = await openGate();
    const operation = randomUUID();
    await writeFile(join(home, "shared/gate/leases/torn.json"), "{", {
      mode: 0o600,
    });
    await expect(gate.close(identity, operation)).rejects.toThrow();
    // It failed while listing, so it never said "closed".
    expect(await gate.current()).toMatchObject({ mode: "open" });
    // The uncertain write keeps the mutex, so nobody is admitted either way.
    await expect(gate.admit(identity, "research", "http")).rejects.toThrow();
    expect(await gate.removeAbandonedMutex()).toBe(true);
    expect(await gate.removeAbandonedMutex()).toBe(false);
  });
});

it("clears a journal lock only while both copies agree", async () => {
  // /dev/shm is the second disk on Linux; a Mac has none to spare for a test.
  const second = await mkdtemp("/dev/shm/vera-journal-").catch(() => undefined);
  if (!second) return;
  try {
    const paths = {
      primary: join(root, "journal"),
      independent: second,
      deployment: randomUUID(),
    };
    await initializeAuthorityJournal(paths, randomBytes(32), 1000);
    const journal = new AuthorityJournal(paths);
    const lock = join(paths.primary, "writer.lock");
    await mkdir(lock, { mode: 0o700 });
    await expect(journal.verify()).rejects.toThrow();
    const file = join(paths.primary, "journal.ndjson");
    const good = await readFile(file);
    await writeFile(file, Buffer.concat([good, Buffer.from("{}\n")]));
    await expect(journal.removeAbandonedWriterLock()).rejects.toThrow();
    expect(await readdir(paths.primary)).toContain("writer.lock");
    await writeFile(file, good);
    expect(await journal.removeAbandonedWriterLock()).toBe(true);
    await journal.verify();
  } finally {
    await rm(second, { recursive: true, force: true });
  }
});
