import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BackupCryptoError,
  createKeyFile,
  decryptFile,
  encryptFile,
  readKeyFile,
} from "../../scripts/pilot-host/backup-crypto.ts";
import * as backupCrypto from "../../scripts/pilot-host/backup-crypto.ts";
import {
  parseEnvFile,
  readPrivateEnvFile,
  RotatingLog,
  writeState,
} from "../../scripts/pilot-host/files.ts";
import * as pilotData from "../../scripts/pilot-data.ts";
import {
  accessIntentPath,
  readAccessIntent,
  writeAccessIntent,
  type AccessLaunchd,
} from "../../scripts/pilot-host/access-intent.ts";
import {
  backsUpLive,
  labelFor,
  PILOT_JOBS,
  loadSchedules,
  isRunningJob,
  renderPlist,
  type PilotJob,
} from "../../scripts/pilot-host/launchd.ts";
import {
  BackupNotPossible,
  clearStaleBackupGate,
  collectStatus,
  ownerStillRunning,
  processStartMs,
  destinationKind,
  formatStatus,
  hostSettings,
  runBackup,
} from "../../scripts/pilot-host/operations.ts";
import {
  backupName,
  backupsToPrune,
  parseBackupName,
} from "../../scripts/pilot-host/retention.ts";
import { renderTunnelConfig } from "../../scripts/pilot-host/tunnel.ts";
import { recordReachability } from "../../scripts/pilot-host/monitor.ts";
import {
  activeReleasePath,
  pendingReleasePath,
  pilotUpdateJournalPath,
  recoverPilotUpdate,
  readReleaseCommit,
  stagePilotRelease,
} from "../../scripts/pilot-host/update.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
const newRoot = async () => {
  const root = await mkdtemp(join(tmpdir(), "vera53-host-"));
  roots.push(root);
  return root;
};

it("builds an Authoring release from its own main, without a website or Git", async () => {
  const root = await realpath(await newRoot());
  const repo = join(root, "timeline");
  const home = join(root, "pilot");
  const source = "packages/project-service-host/src";
  await mkdir(join(repo, source), { recursive: true });
  await mkdir(home);
  const git = (...args: string[]) =>
    promisify(execFile)(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: repo },
    );
  const pkg = { name: "authoring-fixture", version: "1.0.0" };
  await git("init", "--initial-branch=main");
  await git("remote", "add", "origin", repo);
  await writeFile(join(repo, "package.json"), JSON.stringify(pkg));
  await writeFile(
    join(repo, "package-lock.json"),
    JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { "": pkg } }),
  );
  await git("add", ".");
  await git("commit", "-m", "Before the start command existed");
  await expect(
    stagePilotRelease(repo, home, process.execPath, "authoring"),
  ).rejects.toThrow();
  expect(await readdir(join(home, "releases"))).toEqual([]);
  await writeFile(join(repo, source, "serve-shared.ts"), "");
  await git("add", ".");
  await git("commit", "-m", "Fixture main");
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  const release = await stagePilotRelease(
    repo,
    home,
    process.execPath,
    "authoring",
  );
  expect(release.commit).toBe(head);
  expect(await readReleaseCommit(release.root)).toBe(head);
  // An earlier commit on main can be built by name; anything else is refused.
  await writeFile(join(repo, "later.txt"), "later");
  await git("add", ".");
  await git("commit", "-m", "Later on main");
  const exact = (revision: string) =>
    stagePilotRelease(repo, home, process.execPath, "authoring", revision);
  const earlier = await exact(head);
  expect(earlier.commit).toBe(head);
  expect(await readdir(earlier.root)).not.toContain("later.txt");
  await git("checkout", "-b", "elsewhere");
  await git("commit", "--allow-empty", "-m", "Never on main");
  const stray = (await git("rev-parse", "HEAD")).stdout.trim();
  await expect(exact(stray)).rejects.toThrow("never on main");
  await git("checkout", "main");
  const files = await readdir(release.root);
  expect(files).not.toContain(".git");
  // The marker that keeps saving closed belongs to the Research release alone.
  expect(files).not.toContain(".pilot-pending");
}, 60_000);

/** A checkout whose website build copies a page and notes its VITE_ settings. */
async function websiteRepo() {
  const root = await realpath(await newRoot());
  const repo = join(root, "checkout");
  const home = join(root, "pilot");
  await mkdir(repo);
  await mkdir(home);
  const run = promisify(execFile);
  const git = (...args: string[]) => run("git", args, { cwd: repo });
  const pkg = { name: "pilot-build-fixture", version: "1.0.0" };
  await git("init", "--initial-branch=main");
  await git("remote", "add", "origin", repo);
  await writeFile(
    join(repo, "package.json"),
    JSON.stringify({ ...pkg, scripts: { "build:web": "node build.mjs" } }),
  );
  await writeFile(
    join(repo, "package-lock.json"),
    JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { "": pkg } }),
  );
  await writeFile(
    join(repo, "build.mjs"),
    `import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist/web", { recursive: true });
copyFileSync("site.html", "dist/web/index.html");
const set = Object.entries(process.env).filter(([key]) => key.startsWith("VITE_"));
writeFileSync("dist/web/settings.json", JSON.stringify(Object.fromEntries(set)));
`,
  );
  await writeFile(join(repo, "site.html"), "Recorded main");
  await git(
    "add",
    "package.json",
    "package-lock.json",
    "build.mjs",
    "site.html",
  );
  await git(
    "-c",
    "user.name=Pilot fixture",
    "-c",
    "user.email=pilot@example.test",
    "-c",
    "commit.gpgSign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-m",
    "Fixture main",
  );
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  return { repo, home, git, head };
}

it("builds fetched main into a pending release outside the checkout", async () => {
  const { repo, home, git, head } = await websiteRepo();
  await git("switch", "--detach", "HEAD");
  await writeFile(join(repo, "site.html"), "Detached revision");
  await git("add", "site.html");
  await git(
    "-c",
    "user.name=Pilot fixture",
    "-c",
    "user.email=pilot@example.test",
    "-c",
    "commit.gpgSign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-m",
    "Different local revision",
  );
  await writeFile(join(repo, "site.html"), "Uncommitted edit");

  const release = await stagePilotRelease(repo, home, process.execPath);
  expect(release.root).toMatch(`${home}/releases/`);
  expect(release.commit).toBe(head);
  expect(await readReleaseCommit(release.root)).toBe(head);
  expect(
    await readFile(join(release.root, "dist/web/index.html"), "utf8"),
  ).toBe("Recorded main");
  expect(await readFile(join(repo, "site.html"), "utf8")).toBe(
    "Uncommitted edit",
  );
  expect(await stat(pendingReleasePath(release.root))).toBeDefined();
}, 15_000);

it("builds with Help off unless the pilot's own settings name it (#840)", async () => {
  const { repo, home } = await websiteRepo();
  // The build gets no VITE_ setting from whoever runs the update.
  const settings = async (root: string) =>
    JSON.parse(await readFile(join(root, "dist/web/settings.json"), "utf8"));
  vi.stubEnv("VITE_RESEARCH_HELP", "on");
  vi.stubEnv("VITE_PUBLIC_TOKEN", "not-allowed");
  try {
    const off = await stagePilotRelease(repo, home, process.execPath);
    expect(await settings(off.root)).toEqual({});
    const on = await stagePilotRelease(
      repo,
      home,
      process.execPath,
      "research",
      undefined,
      "https://help.example",
    );
    expect(await settings(on.root)).toEqual({
      VITE_RESEARCH_HELP: "https://help.example",
    });
  } finally {
    vi.unstubAllEnvs();
  }
}, 15_000);

async function pilotCliFixture(isolatePath = false) {
  const root = await realpath(await newRoot());
  const home = join(root, "pilot");
  const bin = join(root, "bin");
  const envFile = join(home, "pilot.env");
  await mkdir(home, { mode: 0o700 });
  await mkdir(bin);
  const fakeLaunchctl = join(bin, "launchctl");
  const marker = join(root, "launchctl-called");
  const stableNode = join(root, "node");
  // npm may run Vitest with the checkout-local Node used for packaging.
  // Model the durable host Node separately, outside the checkout, without
  // relaxing the installer's realpath check or relying on a system path.
  if (isolatePath) await copyFile(process.execPath, stableNode);
  await writeFile(
    fakeLaunchctl,
    `#!/bin/sh
touch "$VERA_TEST_LAUNCHCTL_MARKER"
printf 'disabled services = {\n "com.vera-research.pilot.tunnel" => enabled\n}\n'
`,
    { mode: 0o700 },
  );
  const config = {
    NODE_ENV: "production",
    VERA_RUNTIME_MODE: "mac-pilot",
    DATABASE_MODE: "postgres",
    OBJECT_STORE_MODE: "local",
    PILOT_PG_URL:
      "postgresql://test:password@127.0.0.1:5432/vera50_test_config",
    PILOT_OBJECT_ROOT: join(home, "objects"),
    PILOT_BACKUP_DESTINATION: join(root, "backups"),
    PILOT_BACKUP_KEY_FILE: join(home, "backup.key"),
    LOCAL_UPLOAD_SIGNING_SECRET: "not-a-real-secret-32-characters-long",
    CLOUD_AUTH_MODE: "browser",
    CLOUD_API_PORT: "43211",
    BROWSER_PUBLIC_ORIGIN: "https://research.example",
    BROWSER_CALLBACK_URL: "https://research.example/cloud-api/auth/callback",
    BROWSER_LOGOUT_URL: "https://research.example/",
    COGNITO_ISSUER:
      "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Example",
    COGNITO_DOMAIN: "https://vera.auth.us-east-1.amazoncognito.com",
    COGNITO_CLIENT_ID: "test-client",
    COGNITO_CLIENT_SECRET: "test-only-not-real",
    PILOT_PUBLIC_AUTH_MODE: "vera",
    PILOT_CLOUDFLARED: "/usr/bin/false",
  };
  await writeFile(
    envFile,
    Object.entries(config)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n"),
    { mode: 0o600 },
  );
  const run = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "scripts/pilot-host/cli.ts", ...args],
      {
        env: {
          HOME: root,
          PATH: isolatePath ? bin : `${bin}:/usr/bin:/bin`,
          PILOT_ENV_FILE: envFile,
          VERA_TEST_LAUNCHCTL_MARKER: marker,
          ...(isolatePath ? { npm_node_execpath: stableNode } : {}),
        },
        timeout: 10_000,
      },
    );
  return { root, home, fakeLaunchctl, marker, stableNode, run };
}

it("dry-run install does not write files or touch launchd, and direct tunnel start fails closed", async () => {
  const { root, home, marker, run } = await pilotCliFixture();
  const dry = await run("install", "--dry-run", "--load");
  expect(dry.stdout.match(/<key>Label<\/key>/gu)).toHaveLength(5);
  await expect(run("run-worker")).rejects.toMatchObject({ code: 1 });
  expect(await readdir(home)).toEqual(["pilot.env"]);
  await expect(stat(join(root, "Library"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(run("run-tunnel")).rejects.toMatchObject({ code: 1 });
  await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  await writeAccessIntent(home, { version: 1, api: true, tunnel: true });
  const before = await readFile(accessIntentPath(home), "utf8");
  await run("install", "--dry-run");
  expect(await readFile(accessIntentPath(home), "utf8")).toBe(before);
  await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  await writeFile(pilotUpdateJournalPath(home), "interrupted");
  await expect(run("run-tunnel")).rejects.toMatchObject({ code: 1 });
  await expect(stat(marker)).resolves.toBeDefined();
  await expect(stat(join(home, "logs"))).rejects.toMatchObject({
    code: "ENOENT",
  });
}, 30_000);

it("pilot install keeps every standalone LaunchAgent on the active release (#316)", async () => {
  const { root, home, fakeLaunchctl, marker, stableNode, run } =
    await pilotCliFixture(true);
  // The real install path writes plists and checks launchd. Only this fake
  // launchctl is invoked; it models an unloaded, closed pilot on either OS.
  await writeFile(
    fakeLaunchctl,
    `#!/bin/sh
: > "$VERA_TEST_LAUNCHCTL_MARKER"
case "$1" in
  print) exit 1 ;;
  disable|bootout) exit 0 ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  const release = {
    root: join(home, "releases", "active"),
    commit: "a".repeat(40),
  };
  await mkdir(release.root, { recursive: true, mode: 0o700 });
  await writeState(join(release.root, ".pilot-release.json"), {
    commit: release.commit,
  });
  await writeState(activeReleasePath(home), release);
  await writeAccessIntent(home, { version: 1, api: false, tunnel: false });
  const agents = join(root, "Library", "LaunchAgents");
  await mkdir(agents, { recursive: true });
  // Include the worker added since the original four-service issue.
  const jobs = ["api", "worker", "tunnel", "backup", "drill"] as const;
  for (const job of jobs)
    await writeFile(join(agents, `${labelFor(job)}.plist`), "old checkout");

  const installed = await run("install");

  await expect(stat(marker)).resolves.toBeDefined();
  expect((await readdir(agents)).sort()).toEqual(
    jobs.map((job) => `${labelFor(job)}.plist`).sort(),
  );
  for (const job of jobs) {
    const plist = await readFile(
      join(agents, `${labelFor(job)}.plist`),
      "utf8",
    );
    expect(plist, job).toContain(
      `<key>WorkingDirectory</key><string>${release.root}</string>`,
    );
    expect(plist, job).toContain(
      `<string>${release.root}/scripts/pilot-host/cli.ts</string>`,
    );
    expect(plist, job).toContain(`<string>${stableNode}</string>`);
  }
  // #1237: this release predates live backups, so its backup would pause
  // saving every hour. The same install goes hourly once the release can.
  const backup = () =>
    readFile(join(agents, `${labelFor("backup")}.plist`), "utf8");
  expect(installed.stdout).toContain("backups stay nightly");
  expect(await backup()).toContain("<key>Hour</key><integer>3</integer>");
  await mkdir(join(release.root, "scripts/pilot-host"), { recursive: true });
  await copyFile(
    join(process.cwd(), "scripts/pilot-host/launchd.ts"),
    join(release.root, "scripts/pilot-host/launchd.ts"),
  );
  expect((await run("install")).stdout).not.toContain("nightly");
  expect(await backup()).not.toContain("<key>Hour</key>");
}, 30_000);

describe("interrupted update login recovery", () => {
  it.each([
    { committed: true, api: true, tunnel: true },
    { committed: true, api: true, tunnel: false },
    { committed: true, api: false, tunnel: false },
    { committed: false, api: true, tunnel: true },
    { committed: false, api: true, tunnel: false },
    { committed: false, api: false, tunnel: false },
    { committed: false, api: null, tunnel: null },
  ])(
    "restores only saved consent, not previous loaded jobs: %j",
    async ({ committed, api, tunnel }) => {
      const root = await realpath(await newRoot());
      const home = join(root, "pilot");
      const release = {
        root: join(home, "releases", "candidate"),
        commit: "a".repeat(40),
      };
      const plistDir = join(root, "agents");
      await mkdir(release.root, { recursive: true, mode: 0o700 });
      await mkdir(plistDir);
      await writeState(join(release.root, ".pilot-release.json"), {
        commit: release.commit,
      });
      await writeFile(pendingReleasePath(release.root), "");
      const settings = hostSettings({
        PILOT_HOME: home,
        PILOT_PG_URL: "postgres://test:test@localhost:5432/test",
        PILOT_OBJECT_ROOT: join(home, "objects"),
        PILOT_BACKUP_DESTINATION: join(root, "backups"),
        PILOT_BACKUP_KEY_FILE: join(home, "backup.key"),
      });
      settings.transcriptionEnabled = true;
      const journal = pilotUpdateJournalPath(home);
      if (api !== null && tunnel !== null)
        await writeAccessIntent(home, { version: 1, api, tunnel });
      await writeState(journal, {
        release,
        previous: Object.fromEntries(
          PILOT_JOBS.map((job) => [job, { loaded: true, plist: `old-${job}` }]),
        ),
        candidateApiPlist: "candidate-api",
        catalog: JSON.stringify([
          "localhost:5432",
          "/test",
          settings.objectRoot,
          settings.destination,
        ]),
        committed,
      });
      for (const job of PILOT_JOBS)
        await writeFile(
          join(plistDir, `${labelFor(job)}.plist`),
          `candidate-${job}`,
        );
      const enabled = new Set<PilotJob>();
      const loaded = new Set<PilotJob>();
      const launchd: AccessLaunchd = {
        loaded: async (job) => loaded.has(job),
        setEnabled: async (job, on) => {
          if (on) enabled.add(job);
          else enabled.delete(job);
        },
        load: async (job) => {
          if (job === "api" || job === "tunnel")
            expect(enabled.has(job)).toBe(true);
          if (job === "tunnel" || job === "worker")
            await expect(stat(journal)).rejects.toMatchObject({
              code: "ENOENT",
            });
          loaded.add(job);
        },
        unload: async (job) => {
          loaded.delete(job);
        },
      };
      const before = await readAccessIntent(home);
      await recoverPilotUpdate({
        settings,
        launchd,
        plistDir,
        waitForApi: async () => {
          expect(loaded.has("api")).toBe(true);
        },
        log: () => undefined,
      });
      expect(await readAccessIntent(home)).toEqual(before);
      expect(loaded.has("api")).toBe(api === true);
      expect(loaded.has("worker")).toBe(api === true);
      expect(enabled.has("worker")).toBe(api === true);
      expect(loaded.has("tunnel")).toBe(tunnel === true);
      expect(enabled.has("api")).toBe(api === true);
      expect(enabled.has("tunnel")).toBe(tunnel === true);
      expect(loaded.has("backup")).toBe(true);
      expect(loaded.has("drill")).toBe(true);
      await expect(stat(journal)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
});

describe("encrypted backup files", () => {
  const key = randomBytes(32);
  const roundTrip = async (size: number, chunk = 64) => {
    const root = await newRoot();
    const plain = randomBytes(size);
    await writeFile(join(root, "in"), plain);
    await encryptFile(join(root, "in"), join(root, "enc"), key, chunk);
    expect(await readdir(root)).not.toContain("enc.partial");
    const encrypted = await readFile(join(root, "enc"));
    if (size >= 16)
      expect(encrypted.includes(plain.subarray(0, 16))).toBe(false);
    await decryptFile(join(root, "enc"), key, join(root, "out"));
    expect((await readFile(join(root, "out"))).equals(plain)).toBe(true);
    expect((await stat(join(root, "enc"))).mode & 0o777).toBe(0o600);
    return { root, encrypted };
  };

  it("round-trips empty, partial, exact-multiple and multi-chunk files", async () => {
    for (const size of [0, 1, 63, 64, 128, 1000]) await roundTrip(size);
  });

  it("detects tampering, truncation, appended data, reordering and the wrong key", async () => {
    const { root, encrypted } = await roundTrip(300);
    const attempt = async (bytes: Buffer, withKey = key) => {
      const path = join(root, `bad-${randomBytes(4).toString("hex")}`);
      await writeFile(path, bytes);
      const out = `${path}.out`;
      await expect(decryptFile(path, withKey, out)).rejects.toBeInstanceOf(
        BackupCryptoError,
      );
      // Nothing restorable is left behind after a failed decrypt.
      await expect(stat(out)).rejects.toThrow();
      await expect(stat(`${out}.partial`)).rejects.toThrow();
    };
    const flipped = Buffer.from(encrypted);
    flipped[60] = (flipped[60] ?? 0) ^ 1;
    await attempt(flipped);
    await attempt(encrypted.subarray(0, encrypted.length - 1));
    // Drop the whole final record: earlier records alone are not a backup.
    const recordBytes = 5 + 64 + 16;
    await attempt(encrypted.subarray(0, 40 + recordBytes * 4));
    await attempt(Buffer.concat([encrypted, Buffer.from([0])]));
    const swapped = Buffer.concat([
      encrypted.subarray(0, 40),
      encrypted.subarray(40 + recordBytes, 40 + 2 * recordBytes),
      encrypted.subarray(40, 40 + recordBytes),
      encrypted.subarray(40 + 2 * recordBytes),
    ]);
    await attempt(swapped);
    const headerEdit = Buffer.from(encrypted);
    headerEdit[10] = (headerEdit[10] ?? 0) ^ 1; // salt
    await attempt(headerEdit);
    await expect(
      decryptFile(join(root, "enc"), randomBytes(32)),
    ).rejects.toThrow("different backup key");
    await attempt(Buffer.from("not a backup at all, definitely not"));
  });

  it("never overwrites an existing backup or key", async () => {
    const root = await newRoot();
    await writeFile(join(root, "in"), "x");
    await writeFile(join(root, "enc.partial"), "someone else's");
    await expect(
      encryptFile(join(root, "in"), join(root, "enc"), key),
    ).rejects.toThrow();
    // A finished file with the target name is never replaced either.
    await writeFile(join(root, "done"), "existing verified backup");
    await expect(
      encryptFile(join(root, "in"), join(root, "done"), key),
    ).rejects.toThrow("Refusing to replace");
    expect(await readFile(join(root, "done"), "utf8")).toBe(
      "existing verified backup",
    );
    expect(await readdir(root)).not.toContain("done.partial");
    await createKeyFile(join(root, "key"));
    await expect(createKeyFile(join(root, "key"))).rejects.toThrow();
    expect((await readKeyFile(join(root, "key"))).length).toBe(32);
    await chmod(join(root, "key"), 0o644);
    await expect(readKeyFile(join(root, "key"))).rejects.toThrow("chmod 600");
  });
});

describe("backup retention", () => {
  it("names backups sortably and parses only exact names", () => {
    const name = backupName(new Date("2026-11-20T03:15:07.123Z"), "0a1b2c3d");
    expect(name).toBe("vera-research-20261120T031507Z-0a1b2c3d.verabk");
    // Two backups in the same second get different names.
    const at = new Date("2026-11-20T03:15:07Z");
    expect(backupName(at)).not.toBe(backupName(at));
    expect(parseBackupName(name)?.toISOString()).toBe(
      "2026-11-20T03:15:07.000Z",
    );
    for (const bad of [
      `${name}.partial`,
      "vera-research-20261340T031507Z-0a1b2c3d.verabk",
      "vera-research-20261120T031507Z.verabk",
      "vera-research-20261120T031507Z-0A1B2C3D.verabk",
      "notes.txt",
      "../vera-research-20261120T031507Z-0a1b2c3d.verabk",
    ])
      expect(parseBackupName(bad)).toBeUndefined();
  });

  it("keeps newest, daily, weekly and monthly backups and never touches other files", () => {
    const now = new Date("2026-11-20T04:00:00Z");
    const names: string[] = ["readme.txt", "vera-research-x.verabk"];
    // Two backups a day for 400 days.
    for (let hour = 0; hour < 400 * 24; hour += 12)
      names.push(backupName(new Date(now.getTime() - hour * 3_600_000)));
    const doomed = backupsToPrune(names);
    const kept = names.filter((n) => !doomed.includes(n));
    expect(doomed).not.toContain("readme.txt");
    expect(doomed).not.toContain("vera-research-x.verabk");
    const keptBackups = kept.filter((n) => parseBackupName(n));
    // newest 24 + ~30 daily + ~8 weekly + ~12 monthly, with overlaps.
    expect(keptBackups.length).toBeGreaterThanOrEqual(45);
    expect(keptBackups.length).toBeLessThanOrEqual(74);
    expect(kept).toContain(names[2]); // the newest
    const oldest = keptBackups
      .map((n) => parseBackupName(n)!.getTime())
      .sort((a, b) => a - b)[0]!;
    expect(now.getTime() - oldest).toBeGreaterThan(300 * 86_400_000);
    // A single backup is always kept no matter how old.
    expect(backupsToPrune([backupName(new Date("2020-01-01"))])).toEqual([]);
  });

  it("keeps the last 24 hourly and 30 daily backups of an hourly schedule", () => {
    const now = new Date("2026-11-20T23:30:00Z");
    const at = (hoursAgo: number) =>
      new Date(now.getTime() - hoursAgo * 3_600_000);
    const names = Array.from({ length: 90 * 24 }, (_, hour) =>
      backupName(at(hour)),
    );
    const doomed = new Set(backupsToPrune(names));
    const kept = names.filter((name) => !doomed.has(name));
    for (const name of names.slice(0, 24)) expect(kept).toContain(name);
    const days = new Set(
      kept.map((name) => parseBackupName(name)!.toISOString().slice(0, 10)),
    );
    for (let day = 0; day < 30; day++)
      expect(days).toContain(
        at(day * 24)
          .toISOString()
          .slice(0, 10),
      );
    expect(kept.length).toBeLessThanOrEqual(75);
  });

  it("does not lose an hourly backup to extra manual ones", () => {
    const hourly = Array.from({ length: 24 }, (_, hour) =>
      backupName(new Date(Date.UTC(2026, 10, 20, 23 - hour, 15))),
    );
    const manual = Array.from({ length: 30 }, (_, minute) =>
      backupName(new Date(Date.UTC(2026, 10, 20, 23, 16 + minute))),
    );
    const doomed = backupsToPrune([...hourly, ...manual]);
    // The 11:15 pm one has newer backups in its own hour.
    for (const name of hourly.slice(1)) expect(doomed).not.toContain(name);
    expect(doomed).not.toContain(manual.at(-1));
  });

  it("counts only hours, days, weeks and months that have a backup", () => {
    const kept = (dates: Date[]) => {
      const names = dates.map((date) => backupName(date));
      const doomed = new Set(backupsToPrune(names));
      return names.map((name) => !doomed.has(name));
    };
    const all = (count: number) => Array<boolean>(count).fill(true);
    // Four backups on each weekday, asleep at weekends: 30 dates is six weeks.
    const weekdays = Array.from(
      { length: 60 },
      (_, day) => new Date(Date.UTC(2026, 10, 20 - day)),
    )
      .filter((date) => date.getUTCDay() % 6 !== 0)
      .slice(0, 30);
    const hours = weekdays.flatMap((date) =>
      [18, 15, 12, 9].map(
        (hour) => new Date(date.getTime() + hour * 3_600_000),
      ),
    );
    const keptHours = kept(hours);
    expect(keptHours.slice(0, 24)).toEqual(all(24));
    expect(keptHours.filter((_, at) => at % 4 === 0)).toEqual(all(30));
    // Used every second week or month: gaps do not use up a place either.
    const recent = Array.from(
      { length: 30 },
      (_, day) => new Date(Date.UTC(2026, 10, 20 - day)),
    );
    const older = Array.from(
      { length: 9 },
      (_, at) => new Date(Date.UTC(2026, 8 - 2 * at, 15)),
    );
    expect(kept([...recent, ...older])).toEqual(all(39));
  });
});

describe("tunnel configuration", () => {
  const settings = {
    tunnelId: "6ff42ae2-765d-4adf-8112-31c55c1551ef",
    credentialsFile: "/Users/test/.cloudflared/6ff42ae2.json",
    hostname: "research.example.com",
    originPort: 43_211,
    operatorPort: 43_114,
    metricsPort: 43_113,
  };
  it("forwards one exact hostname to loopback, blocks operator paths and ends in 404", () => {
    const text = renderTunnelConfig(settings);
    expect(text).toContain("service: http://127.0.0.1:43211");
    expect(text).not.toContain("43114");
    expect(text).toContain(
      "path: ^/(cloud-api/)?__(maintenance|operator)(/|$)",
    );
    expect(text).not.toMatch(/access:|audTag:|teamName:|required: true/u);
    expect(text.trimEnd().endsWith("- service: http_status:404")).toBe(true);
    expect(text).toContain("metrics: 127.0.0.1:43113");
    expect(text).not.toMatch(/0\.0\.0\.0|\*/u);
  });
  it("rejects wildcards, apex-only, bad ids and port reuse", () => {
    for (const bad of [
      { hostname: "*.example.com" },
      { hostname: "example.com" },
      { hostname: "Research.Example.com" },
      { hostname: "research.example.com\nservice: http://evil" },
      { tunnelId: "not-a-uuid" },
      { credentialsFile: "relative.json" },
      { operatorPort: 43_211 },
      { originPort: 80 },
      { originPort: 43_111 },
    ])
      expect(() => renderTunnelConfig({ ...settings, ...bad })).toThrow(
        "Invalid tunnel settings",
      );
  });
});

describe("launchd jobs", () => {
  const settings = {
    nodePath: "/usr/local/bin/node",
    repoRoot: "/Users/test/VERA Research <app> & co",
    envFile:
      "/Users/test/Library/Application Support/VERA Research Pilot/pilot.env",
    logDir: "/Users/test/Library/Application Support/VERA Research Pilot/logs",
    path: "/Applications/Postgres.app/Contents/Versions/18/bin:/usr/bin:/bin",
    cloudflaredPath: "/usr/local/bin/cloudflared",
    backupHour: 3,
    drillWeekday: 0,
    liveBackup: true,
  };
  it("stays nightly for a release whose backup pauses saves", async () => {
    // The checkout writing the LaunchAgent may be newer than what it runs.
    const release = await newRoot();
    const file = join(release, "scripts/pilot-host/launchd.ts");
    expect(await backsUpLive(release)).toBe(false);
    await mkdir(join(release, "scripts/pilot-host"), { recursive: true });
    await writeFile(file, "export const macCheckLaunchctlProtocol = 1;\n");
    expect(await backsUpLive(release)).toBe(false);
    expect(await backsUpLive(process.cwd())).toBe(true);
    // #1239: a release from between the two closes both services for a shared
    // backup, so with the shared catalog it stays nightly.
    await writeFile(file, "export const liveBackupProtocol = 1;\n");
    expect(await backsUpLive(release)).toBe(true);
    expect(await backsUpLive(release, true)).toBe(false);
    expect(await backsUpLive(process.cwd(), true)).toBe(true);
    expect(
      renderPlist("backup", { ...settings, shared: true, liveBackup: false }),
    ).toContain("<dict><key>Hour</key><integer>3</integer>");
    expect(renderPlist("backup", { ...settings, liveBackup: false })).toContain(
      "<dict><key>Hour</key><integer>3</integer><key>Minute</key>",
    );
  });
  it("keeps the API and tunnel alive, schedules backups gently and never embeds secrets", () => {
    const api = renderPlist("api", settings);
    expect(api).toContain("<key>KeepAlive</key><true/>");
    expect(api).toContain("<key>Disabled</key><true/>");
    expect(api).toContain("<string>run-api</string>");
    expect(api).toContain("VERA Research &lt;app&gt; &amp; co");
    expect(api).toContain("<key>PILOT_ENV_FILE</key>");
    expect(api).not.toMatch(/PASSWORD|SECRET|PILOT_PG_URL/u);
    const worker = renderPlist("worker", settings);
    expect(worker).toContain("<key>Disabled</key><true/>");
    expect(worker).toContain("<key>KeepAlive</key><true/>");
    expect(worker).toContain("<string>run-worker</string>");
    expect(worker).not.toMatch(/SUBJECT|PASSWORD|SECRET|PILOT_PG_URL/u);
    const tunnel = renderPlist("tunnel", settings);
    // The tunnel runs under the supervisor that checks the pilot API is the origin.
    expect(tunnel).toContain("<string>run-tunnel</string>");
    expect(tunnel).toContain("<key>PILOT_CLOUDFLARED</key>");
    expect(tunnel).toContain("<key>KeepAlive</key><true/>");
    expect(tunnel).toContain("<key>Disabled</key><true/>");
    const backup = renderPlist("backup", settings);
    expect(backup).toContain("<key>StartCalendarInterval</key>");
    expect(backup).toContain("<key>LowPriorityIO</key><true/>");
    expect(backup).not.toContain("KeepAlive");
    expect(backup).not.toContain("Disabled");
    // #1237, #1239: every hour, with the shared catalog too.
    expect(backup).toContain("<dict><key>Minute</key><integer>15</integer>");
    expect(backup).not.toContain("<key>Hour</key>");
    expect(renderPlist("backup", { ...settings, shared: true })).toBe(backup);
    expect(renderPlist("drill", settings)).toContain(
      "<key>Weekday</key><integer>0</integer>",
    );
  });
  // As launchd: loading a loaded job keeps the schedule it already has.
  const schedules = async (before: [PilotJob, string][], running = false) => {
    const loaded = new Map<PilotJob, string>(before);
    const stopped: PilotJob[] = [];
    const refreshed = await loadSchedules({
      running: async (job) => running && job === "backup",
      unload: async (job) => {
        stopped.push(job);
        loaded.delete(job);
      },
      load: async (job) => {
        if (!loaded.has(job)) loaded.set(job, "new");
      },
    });
    return { loaded: Object.fromEntries(loaded), stopped, refreshed };
  };
  it("replaces a loaded backup schedule and never stops the drill", async () => {
    expect(
      await schedules([
        ["backup", "old"],
        ["drill", "old"],
      ]),
    ).toEqual({
      loaded: { backup: "new", drill: "old" },
      stopped: ["backup"],
      refreshed: true,
    });
    expect((await schedules([])).loaded).toEqual({
      backup: "new",
      drill: "new",
    });
  });
  it("does not cut off a running backup to change its schedule", async () => {
    expect(await schedules([["backup", "old"]], true)).toEqual({
      loaded: { backup: "old", drill: "new" },
      stopped: [],
      refreshed: false,
    });
    expect(isRunningJob("\tstate = running\n\tpid = 412\n")).toBe(true);
    expect(isRunningJob("\tstate = not running\n\truns = 3\n")).toBe(false);
  });
  it("rejects relative paths and line breaks", () => {
    expect(() =>
      renderPlist("api", { ...settings, repoRoot: "relative" }),
    ).toThrow();
    expect(() => renderPlist("api", { ...settings, path: "a\nb" })).toThrow();
    expect(() =>
      renderPlist("backup", { ...settings, backupHour: 24 }),
    ).toThrow();
  });
});

describe("private env file, logs and settings", () => {
  it("parses literal KEY=VALUE lines and rejects anything else", () => {
    expect(parseEnvFile("# c\nA=1\n\nB=x=y z\n")).toEqual({
      A: "1",
      B: "x=y z",
    });
    expect(() => parseEnvFile("export A=1")).toThrow("line 1");
    expect(() => parseEnvFile("A=1\nA=2")).toThrow("repeats A");
  });
  it("refuses an env file other people can read", async () => {
    const root = await newRoot();
    const file = join(root, "pilot.env");
    await writeFile(file, "A=1\n", { mode: 0o644 });
    await expect(readPrivateEnvFile(file)).rejects.toThrow("chmod 600");
    await chmod(file, 0o600);
    expect(await readPrivateEnvFile(file)).toEqual({ A: "1" });
  });
  it("rotates logs at the size cap and keeps a bounded number", async () => {
    const root = await newRoot();
    const log = new RotatingLog(join(root, "api.log"), 100, 2);
    for (let i = 0; i < 10; i++) await log.write("x".repeat(60));
    const files = (await readdir(root)).sort();
    expect(files).toEqual(["api.log", "api.log.1", "api.log.2"]);
    for (const file of files)
      expect((await stat(join(root, file))).size).toBeLessThanOrEqual(100);
  });
  it("keeps the key away from the backups and the backups away from the data", () => {
    const base = {
      PILOT_HOME: "/p/home",
      PILOT_PG_URL: "postgresql://a:b@127.0.0.1:5432/vera",
      PILOT_OBJECT_ROOT: "/p/objects",
      PILOT_BACKUP_DESTINATION: "/icloud/backups",
      PILOT_BACKUP_KEY_FILE: "/p/home/backup.key",
    };
    expect(hostSettings(base).destination).toBe("/icloud/backups");
    expect(hostSettings(base).authoringPeopleCount).toBe(0);
    const invalid = "not-an-account-id";
    expect(() => hostSettings({ ...base, AUTHORING_PEOPLE: invalid })).toThrow(
      "AUTHORING_PEOPLE must contain only VERA account UUIDs",
    );
    try {
      hostSettings({ ...base, AUTHORING_PEOPLE: invalid });
    } catch (error) {
      expect(String(error)).not.toContain(invalid);
    }
    expect(() =>
      hostSettings({ ...base, PILOT_BACKUP_KEY_FILE: "/icloud/backups/key" }),
    ).toThrow("must not be inside the backup destination");
    expect(() =>
      hostSettings({ ...base, PILOT_BACKUP_DESTINATION: "/p/objects/bk" }),
    ).toThrow("separate from pilot data");
    expect(() => hostSettings({ ...base, PILOT_HOME: "relative" })).toThrow(
      "absolute",
    );
    expect(
      destinationKind(
        "/Users/m/Library/Mobile Documents/com~apple~CloudDocs/VERA",
        "/Users/m",
      ),
    ).toContain("iCloud");
    expect(destinationKind("/Volumes/Backup/VERA")).toBe("external drive");
    expect(destinationKind("/Users/m/Desktop/VERA", "/Users/m")).toContain(
      "WARNING",
    );
  });
});

describe("backup retry", () => {
  const prepareBackup = async () => {
    const root = await newRoot();
    const settings = hostSettings({
      PILOT_HOME: join(root, "home"),
      PILOT_PG_URL: "postgresql://a:b@127.0.0.1:1/vera",
      PILOT_OBJECT_ROOT: join(root, "objects"),
      PILOT_BACKUP_DESTINATION: join(root, "destination"),
      PILOT_BACKUP_KEY_FILE: join(root, "backup.key"),
    });
    await mkdir(settings.objectRoot, { mode: 0o700 });
    await mkdir(settings.destination, { mode: 0o700 });
    await createKeyFile(settings.keyFile);
    return settings;
  };
  const now = new Date("2026-12-04T08:15:00Z");

  it("retries a failed live backup once before recording and notifying", async () => {
    const settings = await prepareBackup();
    const state = join(settings.home, "state", "backup.json");
    const gate = join(settings.objectRoot, ".vera-backup-writes-blocked");
    const snapshot = vi
      .spyOn(pilotData, "backupPilot")
      .mockImplementation(async (_url, _root, _staging, options) => {
        // #1237: nothing pauses saving, and no gate owner is recorded.
        expect(options.live).toBe(true);
        await expect(stat(gate)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(
          stat(join(settings.home, "state", "backup-gate-owner.json")),
        ).rejects.toMatchObject({ code: "ENOENT" });
        throw new Error("connect ECONNREFUSED");
      });
    const sendNotification = vi.fn(async () => {});
    const reportMonitor = vi.fn(async () => {
      expect(
        JSON.parse(await readFile(state, "utf8")).lastFailure.message,
      ).toContain("ECONNREFUSED");
    });
    const waitForRetry = vi.fn(async () => {
      expect(reportMonitor).not.toHaveBeenCalled();
      await expect(stat(state)).rejects.toMatchObject({ code: "ENOENT" });
      const lock = join(settings.home, "state", "backup.lock");
      await expect(stat(lock)).resolves.toBeDefined();
      await expect(readdir(join(settings.home, "staging"))).resolves.toEqual(
        [],
      );
      expect(sendNotification).not.toHaveBeenCalled();
    });
    try {
      await expect(
        runBackup(settings, now, {
          waitForRetry,
          sendNotification,
          reportMonitor,
        }),
      ).rejects.toThrow("ECONNREFUSED");
      expect(reportMonitor).toHaveBeenCalledTimes(1);
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(waitForRetry).toHaveBeenCalledExactlyOnceWith(180_000);
      expect(sendNotification).toHaveBeenCalledExactlyOnceWith(
        "VERA Research backup FAILED",
        expect.stringContaining("ECONNREFUSED"),
      );
      expect(
        JSON.parse(await readFile(state, "utf8")).lastFailure.message,
      ).toContain("ECONNREFUSED");
    } finally {
      snapshot.mockRestore();
    }
  });

  it("gives a probe that times out three tries before refusing a gated backup", async () => {
    const settings = await prepareBackup();
    const probe = vi.fn(async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    vi.stubGlobal("fetch", probe);
    try {
      await expect(
        pilotData.backupPilot(
          settings.pgUrl,
          settings.objectRoot,
          join(settings.destination, "gated"),
          { offline: false, apiOrigin: "http://127.0.0.1:1" },
        ),
      ).rejects.toThrow("Pilot API drain status unreachable (timed out)");
      expect(probe).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("warns about an hourly backup after 3 hours", async () => {
    const settings = await prepareBackup();
    const state = join(settings.home, "state");
    await mkdir(state, { recursive: true, mode: 0o700 });
    await writeState(join(state, "backup.json"), {
      lastSuccess: { at: "2026-12-04T04:15:00Z" },
    });
    const { problems } = await collectStatus(
      settings,
      now,
      async () => ({ loaded: false, running: false }),
      async () => undefined,
    );
    expect(
      problems.filter((line) => line.startsWith("Last good backup")),
    ).toEqual(["Last good backup is 4 hours old"]);
  });

  it("does not wait to try again when someone has to act first", async () => {
    const settings = await prepareBackup();
    const waitForRetry = vi.fn(async () => {});
    const take = vi.fn(async (): Promise<never> => {
      throw new BackupNotPossible("The shared catalog is not open.");
    });
    await expect(
      runBackup(settings, now, {
        take,
        waitForRetry,
        sendNotification: async () => {},
      }),
    ).rejects.toThrow("not open");
    expect(take).toHaveBeenCalledOnce();
    expect(waitForRetry).not.toHaveBeenCalled();
  });

  it("records only a verified success when the second attempt recovers", async () => {
    const settings = await prepareBackup();
    const snapshot = vi
      .spyOn(pilotData, "backupPilot")
      .mockRejectedValueOnce(new Error("Pilot API drain status unreachable"))
      .mockImplementationOnce(async (_url, _root, staging) => {
        await mkdir(staging);
        await writeFile(join(staging, "manifest.json"), "{}");
        return { objects: 0, tables: 0 };
      });
    const sendNotification = vi.fn(async () => {});
    const waitForRetry = vi.fn(async () => {});
    try {
      const reportMonitor = vi.fn(async () => {
        throw new Error("monitor unavailable");
      });
      const result = await runBackup(settings, now, {
        waitForRetry,
        sendNotification,
        reportMonitor,
      });
      expect(reportMonitor).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          lastSuccess: expect.objectContaining({ at: now.toISOString() }),
        }),
      );
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(waitForRetry).toHaveBeenCalledTimes(1);
      expect(sendNotification).not.toHaveBeenCalled();
      expect(await readdir(settings.destination)).toEqual([result.name]);
      const state = join(settings.home, "state", "backup.json");
      expect(JSON.parse(await readFile(state, "utf8"))).toEqual({
        lastSuccess: {
          at: now.toISOString(),
          name: result.name,
          bytes: result.bytes,
          sha256: result.sha256,
          pruned: 0,
        },
      });
    } finally {
      snapshot.mockRestore();
    }
  });

  const emptySnapshot = () =>
    vi
      .spyOn(pilotData, "backupPilot")
      .mockImplementation(async (_url, _root, staging) => {
        await mkdir(staging);
        await writeFile(join(staging, "manifest.json"), "{}");
        return { objects: 0, tables: 0 };
      });

  it("leaves no backup name behind when the destination copy fails its check", async () => {
    const settings = await prepareBackup();
    const good = backupName(new Date("2026-12-04T07:15:00Z"));
    await writeFile(join(settings.destination, good), "earlier backup");
    const snapshot = emptySnapshot();
    const check = vi
      .spyOn(backupCrypto, "decryptFile")
      .mockRejectedValue(new Error("Backup is truncated"));
    try {
      await expect(
        runBackup(settings, now, {
          retry: false,
          sendNotification: async () => {},
        }),
      ).rejects.toThrow("Backup is truncated");
      expect(await readdir(settings.destination)).toEqual([good]);
    } finally {
      check.mockRestore();
      snapshot.mockRestore();
    }
  });

  it("never prunes the backup the last drill restored", async () => {
    const settings = await prepareBackup();
    const proven = backupName(new Date("2026-12-04T01:00:00Z"));
    const newer = Array.from({ length: 30 }, (_, minute) =>
      backupName(new Date(Date.UTC(2026, 11, 4, 2, minute))),
    );
    for (const name of [proven, ...newer])
      await writeFile(join(settings.destination, name), "backup");
    const state = join(settings.home, "state");
    await mkdir(state, { recursive: true, mode: 0o700 });
    await writeState(join(state, "drill.json"), {
      lastSuccess: { at: "2026-12-04T01:05:00Z", backup: proven },
    });
    const snapshot = emptySnapshot();
    try {
      const { pruned } = await runBackup(settings, now);
      expect(pruned.length).toBeGreaterThan(0);
      expect(pruned).not.toContain(proven);
      expect(await readdir(settings.destination)).toContain(proven);
    } finally {
      snapshot.mockRestore();
    }
  });

  it("can fail a pre-update backup immediately while the pilot is offline", async () => {
    const settings = await prepareBackup();
    const snapshot = vi
      .spyOn(pilotData, "backupPilot")
      .mockRejectedValue(new Error("Pre-update backup refused"));
    const waitForRetry = vi.fn(async () => {});
    const sendNotification = vi.fn(async () => {});
    try {
      await expect(
        runBackup(settings, now, {
          offline: true,
          retry: false,
          waitForRetry,
          sendNotification,
        }),
      ).rejects.toThrow("Pre-update backup refused");
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(waitForRetry).not.toHaveBeenCalled();
      expect(sendNotification).toHaveBeenCalledTimes(1);
    } finally {
      snapshot.mockRestore();
    }
  });
});

describe("status report", () => {
  it("reports configured public proof independently of healthy local readiness", async () => {
    const root = await newRoot();
    const now = new Date("2026-12-09T12:00:00Z");
    const publicOrigin = "https://research.example.test";
    const publicPort = 43211;
    await mkdir(join(root, "objects"));
    await writeAccessIntent(root, { version: 1, api: true, tunnel: true });
    // One isolated loopback listener supplies diagnostics, tunnel readiness
    // and the collector's TCP-only database observation. No public requests.
    const server = createServer((req, res) => {
      if (req.url === "/__operator/diagnostics") {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            process: { startedAt: now.toISOString(), counts: {} },
            publicOrigin,
            publicPort,
            pilotPublicAuthMode: "vera",
            maintenance: null,
          }),
        );
      } else if (req.url === "/ready") {
        res.end("ready");
      } else {
        res.writeHead(404).end();
      }
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No loopback port");
      const port = String(address.port);
      const env = {
        PILOT_HOME: root,
        PILOT_PG_URL: `postgresql://a:b@127.0.0.1:${port}/vera`,
        PILOT_OBJECT_ROOT: join(root, "objects"),
        PILOT_BACKUP_DESTINATION: "/Volumes/VERA-test-backups",
        PILOT_BACKUP_KEY_FILE: join(root, "backup.key"),
        OPERATOR_PORT: port,
        PILOT_TUNNEL_METRICS_PORT: port,
        CLOUD_API_PORT: String(publicPort),
        BROWSER_PUBLIC_ORIGIN: publicOrigin,
      };
      const configured = {
        ...env,
        PILOT_MONITOR_REACHABILITY_ID: "11111111-1111-4111-8111-111111111111",
        PILOT_MONITOR_MANAGEMENT_KEY: "synthetic-key",
      };
      const collect = (settings: Record<string, string>, ready = true) =>
        collectStatus(
          hostSettings(settings),
          now,
          async (job) => ({
            loaded: job === "api" || job === "tunnel",
            running: job === "api" || (job === "tunnel" && ready),
          }),
          async () => undefined,
        );
      const line = (status: Awaited<ReturnType<typeof collectStatus>>) =>
        formatStatus(status)
          .split("\n")
          .find((l) => l.startsWith("Friends can reach it right now:"))!;
      await recordReachability(root, {
        mode: "vera",
        origin: publicOrigin,
        at: now.toISOString(),
        positive: false,
        assertion: true,
      });
      const failed = await collect(configured);
      expect(failed.reachableByFriends).toBe(true);
      expect(failed.monitor).toMatchObject({
        configuration: "configured",
        publicProof: false,
      });
      expect(formatStatus(failed)).toContain(
        "Warning: Tunnel connected but anonymous VERA public reachability is unverified.",
      );
      expect(line(failed)).toContain("UNVERIFIED");
      expect(line(failed)).toContain("anonymous VERA public check");
      expect(line(failed)).not.toContain("no external public probe configured");
      expect(line(failed)).not.toContain(
        "recent anonymous VERA public probe passed",
      );

      await recordReachability(root, {
        mode: "vera",
        origin: publicOrigin,
        at: now.toISOString(),
        positive: true,
        assertion: true,
      });
      const passed = await collect(configured);
      expect(passed.reachableByFriends).toBe(true);
      expect(passed.monitor).toMatchObject({
        configuration: "configured",
        publicProof: true,
      });
      expect(line(passed)).toContain(
        "recent anonymous VERA public probe passed (not a friend sign-in)",
      );
      expect(passed.warnings).not.toContain(
        "Tunnel connected but anonymous VERA public reachability is unverified.",
      );

      const absent = await collect(env);
      expect(absent.reachableByFriends).toBe(true);
      expect(absent.monitor).toMatchObject({
        configuration: "not-configured",
        publicProof: true,
      });
      expect(line(absent)).toContain(
        "recent anonymous VERA public probe passed",
      );

      const invalid = await collect({
        ...env,
        PILOT_MONITOR_REACHABILITY_ID: "invalid",
      });
      expect(invalid.reachableByFriends).toBe(true);
      expect(invalid.monitor).toMatchObject({
        configuration: "invalid",
        publicProof: false,
      });
      expect(line(invalid)).toContain("UNVERIFIED");
      expect(line(invalid)).toContain("configuration is invalid");
      expect(line(invalid)).not.toContain(
        "no external public probe configured",
      );
      expect(line(invalid)).not.toContain(
        "recent anonymous VERA public probe passed",
      );

      const offline = await collect(configured, false);
      expect(offline.reachableByFriends).toBe(false);
      expect(offline.monitor.publicProof).toBe(false);
      expect(line(offline)).toContain("NO positive proof");
      // Even a contradictory presentation snapshot must prioritize local readiness.
      expect(line({ ...passed, reachableByFriends: false })).toContain(
        "NO positive proof",
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("reports unavailability and stale or failed backups honestly", async () => {
    const root = await newRoot();
    await mkdir(join(root, "objects"));
    const a = "123e4567-e89b-42d3-a456-426614174000";
    const b = "123e4567-e89b-42d3-a456-426614174001";
    const settings = hostSettings({
      PILOT_HOME: root,
      AUTHORING_PEOPLE: ` ${a.toUpperCase()},${b},${a} `,
      // Nothing listens on these ports in the test.
      PILOT_PG_URL: "postgresql://a:b@127.0.0.1:1/vera",
      PILOT_OBJECT_ROOT: join(root, "objects"),
      PILOT_BACKUP_DESTINATION: "/Volumes/VERA-test-backups",
      PILOT_BACKUP_KEY_FILE: join(root, "backup.key"),
      OPERATOR_PORT: "1",
      PILOT_TUNNEL_METRICS_PORT: "2",
      BROWSER_PUBLIC_ORIGIN: "https://research.example.com",
    });
    const now = new Date("2026-11-20T12:00:00Z");
    await writeState(join(root, "state", "backup.json"), {
      lastSuccess: { at: "2026-11-17T03:15:00Z" },
      lastFailure: {
        at: "2026-11-20T03:15:00Z",
        message: "Backup destination is missing",
      },
    });
    await writeState(join(root, "state", "api-starts.json"), {
      starts: [
        "2026-11-20T11:00:00Z",
        "2026-11-20T11:30:00Z",
        "2026-11-10T00:00:00Z",
      ],
    });
    await mkdir(join(root, "state", "update.lock"));
    const status = await collectStatus(settings, now, async (job) => ({
      loaded: job === "tunnel",
      running: job === "tunnel",
    }));
    expect(status.reachableByFriends).toBe(false);
    expect(status.restartsLast24h).toBe(2);
    expect(settings.authoringPeopleCount).toBe(2);
    expect(status.authoringPeopleCount).toBe(2);
    expect(formatStatus(status)).toContain(
      "Authoring people configured: 2 (applied on restart)",
    );
    for (const output of [
      JSON.stringify(settings),
      JSON.stringify(status),
      formatStatus(status),
    ]) {
      expect(output.toLowerCase()).not.toContain(a);
      expect(output.toLowerCase()).not.toContain(b);
    }
    expect(formatStatus(status)).toContain("state/update.lock exists");
    expect(status.problems.join("\n")).not.toContain("needs recovery");
    expect(status.transcription).toEqual({
      enabled: false,
      queued: null,
      running: null,
    });
    expect(formatStatus(status)).toContain("Local transcription: disabled");
    expect(status.problems[0]).toBe(
      "Latest backup FAILED: Backup destination is missing",
    );
    expect(status.problems).toEqual(
      expect.arrayContaining([
        "Research API is not running",
        "PostgreSQL is not reachable",
        "Tunnel is loaded but not connected to Cloudflare",
        "Last good backup is 81 hours old",
        "Latest backup FAILED: Backup destination is missing",
        "No successful restore drill yet",
      ]),
    );
    const text = formatStatus(status);
    expect(text).toContain("Friends can reach it right now: NO");
    expect(text).toContain("No uptime guarantee");
    expect(text).toContain(
      "Needs attention:\n  • Latest backup FAILED: Backup destination is missing",
    );
    expect(text.indexOf("Latest backup FAILED")).toBeLessThan(
      text.indexOf("Research API running"),
    );
  });

  it("includes a lock-only problem in JSON status and clears it when absent", async () => {
    const root = await newRoot();
    const home = join(root, "pilot");
    const lock = join(home, "state", "update.lock");
    const envFile = join(home, "pilot.env");
    await mkdir(join(home, "objects"), { recursive: true, mode: 0o700 });
    await mkdir(lock, { recursive: true, mode: 0o700 });
    await writeFile(
      envFile,
      [
        "PILOT_PG_URL=postgresql://a:b@127.0.0.1:1/vera",
        `PILOT_OBJECT_ROOT=${join(home, "objects")}`,
        `PILOT_BACKUP_DESTINATION=${join(root, "backups")}`,
        `PILOT_BACKUP_KEY_FILE=${join(home, "backup.key")}`,
        "OPERATOR_PORT=1",
        "PILOT_TUNNEL_METRICS_PORT=2",
      ].join("\n"),
      { mode: 0o600 },
    );
    const run = promisify(execFile);
    const readJsonStatus = async () => {
      let stdout: string;
      let code: number;
      try {
        const result = await run(
          process.execPath,
          ["--import", "tsx", "scripts/pilot-host/cli.ts", "status", "--json"],
          {
            env: { ...process.env, HOME: root, PILOT_ENV_FILE: envFile },
            encoding: "utf8",
            timeout: 15_000,
          },
        );
        stdout = result.stdout;
        code = 0;
      } catch (error) {
        const result = error as { code?: unknown; stdout?: unknown };
        if (result.code !== 2 || typeof result.stdout !== "string") throw error;
        stdout = result.stdout;
        code = 2;
      }
      return { code, status: JSON.parse(stdout) as { problems: string[] } };
    };
    const lockMessage =
      "state/update.lock exists. An access change or update may still be running. Check the update runbook before removing it.";
    const locked = await readJsonStatus();
    expect(locked.code).toBe(2);
    expect(locked.status.problems).toContain(lockMessage);
    expect(locked.status.problems.join("\n")).not.toContain("needs recovery");
    expect((await stat(lock)).isDirectory()).toBe(true);
    expect(
      await stat(pilotUpdateJournalPath(home)).catch(
        (error: NodeJS.ErrnoException) => error.code,
      ),
    ).toBe("ENOENT");
    await rmdir(lock);
    const unlocked = await readJsonStatus();
    expect(unlocked.code).toBe(2);
    expect(unlocked.status.problems).not.toContain(lockMessage);
    expect(unlocked.status.problems.join("\n")).not.toMatch(
      /update\.lock|needs recovery/u,
    );
    expect(unlocked.status.problems).toContain("PostgreSQL is not reachable");
  }, 40_000);

  describe("Producer Controls launcher", () => {
    // The fixture deliberately has no saved access intent or monitor settings.
    const unconfiguredHostWarnings = [
      "Saved access intent is missing or invalid; login restoration stays closed.",
      "External reachability monitoring is not configured correctly.",
      "External backup monitoring is not configured.",
    ];
    const statusWith = async (repoPath: string | undefined) => {
      const root = await newRoot();
      await mkdir(join(root, "objects"));
      const settings = hostSettings({
        PILOT_HOME: root,
        PILOT_PG_URL: "postgresql://a:b@127.0.0.1:1/vera",
        PILOT_OBJECT_ROOT: join(root, "objects"),
        PILOT_BACKUP_DESTINATION: "/Volumes/VERA-test-backups",
        PILOT_BACKUP_KEY_FILE: join(root, "backup.key"),
        OPERATOR_PORT: "1",
        PILOT_TUNNEL_METRICS_PORT: "2",
      });
      return collectStatus(
        settings,
        new Date("2026-11-20T12:00:00Z"),
        async () => ({ loaded: false, running: false }),
        async () => repoPath,
      );
    };

    it("warns in plain words when the app still runs an old worktree", async () => {
      const status = await statusWith(
        "/Users/p/vera-research-video-clips/.worktrees/107-producer-controls",
      );
      expect(status.warnings).toEqual([
        expect.stringContaining(
          "/Users/p/vera-research-video-clips/.worktrees/107-producer-controls",
        ),
        ...unconfiguredHostWarnings,
      ]);
      expect(status.warnings[0]).toContain("npm run controls -- install-app");
      // A warning, not a failure: the runbook reinstalls the app only after
      // `status` passes.
      expect(status.problems.join("\n")).not.toContain("Producer Controls");
      const text = formatStatus(status);
      expect(text).toContain("Producer Controls");
      expect(text).toContain("npm run controls -- install-app");
    });

    it("adds no launcher warning on the durable checkout or when the app is not installed", async () => {
      for (const repoPath of [
        "/Users/p/vera-research-video-clips",
        undefined,
      ]) {
        const status = await statusWith(repoPath);
        expect(status.warnings).toEqual(unconfiguredHostWarnings);
        expect(formatStatus(status)).not.toContain("Producer Controls");
      }
    });
  });
});

describe("stale backup write gate", () => {
  const settingsFor = (root: string) =>
    hostSettings({
      PILOT_HOME: join(root, "home"),
      PILOT_PG_URL: "postgresql://a:b@127.0.0.1:5432/vera",
      PILOT_OBJECT_ROOT: join(root, "objects"),
      PILOT_BACKUP_DESTINATION: "/Volumes/VERA-test-backups",
      PILOT_BACKUP_KEY_FILE: join(root, "home", "backup.key"),
    });
  const gate = (root: string) =>
    join(root, "objects", ".vera-backup-writes-blocked");

  it("removes a gate left by a backup process that no longer exists", async () => {
    const root = await newRoot();
    await mkdir(gate(root), { recursive: true });
    const settings = settingsFor(root);
    // A pid that cannot exist on macOS.
    await writeState(join(root, "home", "state", "backup-gate-owner.json"), {
      pid: 99_999_999,
      startedAtMs: Date.now(),
      bootAtMs: Date.now() - 3_600_000,
    });
    const lines: string[] = [];
    await clearStaleBackupGate(settings, async (line) => {
      lines.push(line);
    });
    await expect(stat(gate(root))).rejects.toThrow();
    expect(lines.join("")).toContain("removed a stale backup write gate");
  });

  it("waits for a live backup and never removes a gate with no recorded owner", async () => {
    const root = await newRoot();
    await mkdir(gate(root), { recursive: true });
    const settings = settingsFor(root);
    await expect(
      clearStaleBackupGate(settings, async () => undefined),
    ).rejects.toThrow("no recorded owner");
    expect((await stat(gate(root))).isDirectory()).toBe(true);
    await writeState(join(root, "home", "state", "backup-gate-owner.json"), {
      pid: process.pid,
      startedAtMs: Date.now(),
      bootAtMs: Date.now(),
    });
    await expect(
      clearStaleBackupGate(settings, async () => undefined, {
        waitMs: 50,
        pollMs: 10,
        stillRunning: async () => true,
      }),
    ).rejects.toThrow("still holding the write gate");
    expect((await stat(gate(root))).isDirectory()).toBe(true);
  });

  it("does nothing when there is no gate", async () => {
    const root = await newRoot();
    await clearStaleBackupGate(settingsFor(root), async () => undefined);
  });
});

describe("backup owner identity", () => {
  const owner = { pid: 4242, startedAtMs: 1_000_000, bootAtMs: 500_000 };
  it("is the same process only with the same boot, pid and start time", async () => {
    expect(
      await ownerStillRunning(
        owner,
        async () => 1_002_000,
        () => 500_500,
      ),
    ).toBe(true);
  });
  it("treats a reused pid (different start time) as not running", async () => {
    expect(
      await ownerStillRunning(
        owner,
        async () => 9_000_000,
        () => 500_500,
      ),
    ).toBe(false);
  });
  it("treats any owner from a previous boot as not running", async () => {
    expect(
      await ownerStillRunning(
        owner,
        async () => 1_000_000,
        () => 9_000_000,
      ),
    ).toBe(false);
  });
  it("treats a pid that isn't running as not running", async () => {
    expect(
      await ownerStillRunning(
        owner,
        async () => undefined,
        () => 500_500,
      ),
    ).toBe(false);
  });
  it("reads this process's real start time from the OS", async () => {
    const started = await processStartMs(process.pid);
    expect(started).toBeDefined();
    expect(
      Math.abs(started! - (Date.now() - process.uptime() * 1000)),
    ).toBeLessThan(5_000);
    expect(await processStartMs(99_999_999)).toBeUndefined();
  });
});
