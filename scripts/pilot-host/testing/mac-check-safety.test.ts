import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  newestServerBinaries,
  stopOwnedPostgres,
} from "../disposable-postgres.ts";
import {
  checkPorts,
  cleanScratch,
  createScratch,
  openScratch,
  scopedLaunchctl,
  vacantLabels,
  withCheckLock,
} from "./mac-check-safety.ts";

let base: string;
let scratch: Awaited<ReturnType<typeof createScratch>>;
beforeEach(async () => {
  // The nested stand-in socket needs a short path on macOS.
  const temp = await realpath(
    process.platform === "darwin" ? "/tmp" : tmpdir(),
  );
  base = await mkdtemp(join(temp, "mac-check-test-"));
  scratch = await createScratch(join(base, "check"), "a".repeat(16));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

it("refuses a live folder, including a symlink to it, and leaves its files alone", async () => {
  const live = join(base, "Library/Application Support/VERA Research Pilot");
  await mkdir(live, { recursive: true });
  const pilot = join(live, "pilot.env");
  await writeFile(pilot, "live");
  const alias = join(base, "alias");
  await symlink(live, alias);
  for (const path of [live, alias]) {
    await expect(createScratch(path, scratch.token)).rejects.toThrow();
    expect(() => openScratch(path)).toThrow();
    await expect(scratch.remove(path)).rejects.toThrow();
  }
  await symlink(live, join(scratch.root, "linked"));
  await scratch.remove();
  expect(await readFile(pilot, "utf8")).toBe("live");
});

const fs =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, mkdir: vi.fn(fs.mkdir), rm: vi.fn(fs.rm) };
});
vi.mock("node:child_process", { spy: true });

it("recovers scratch interrupted before its ownership was fully published", async () => {
  const location = join(base, "second");
  vi.mocked(mkdir).mockImplementationOnce(async (path, options) => {
    await fs.mkdir(path, options);
    throw new Error("interrupted after mkdir");
  });
  await expect(createScratch(location, scratch.token)).rejects.toThrow(
    "interrupted after mkdir",
  );
  const root = join(base, await readlink(location));
  const stop = vi.fn();
  expect(await cleanScratch(location, stop)).toBe(true);
  expect(stop).not.toHaveBeenCalled();
  await expect(readlink(location)).rejects.toThrow(/ENOENT/u);
  await expect(readFile(root)).rejects.toThrow(/ENOENT/u);

  await mkdir(location, { mode: 0o700 });
  await expect(createScratch(location, scratch.token)).rejects.toThrow(
    /EEXIST/u,
  );
  await expect(cleanScratch(location, stop)).rejects.toThrow(
    "foreign scratch location",
  );
});

it.each([false, true])(
  "keeps the scratch receipt when removal is interrupted (root removed: %s)",
  async (removed) => {
    const data = join(scratch.root, "data");
    const first = join(scratch.root, "first");
    await writeFile(first, "deleted before interruption");
    await writeFile(data, "unfinished rehearsal");
    vi.mocked(rm).mockImplementationOnce(async (path, options) => {
      if (removed) await fs.rm(path, options);
      else await fs.rm(first);
      throw new Error("interrupted during removal");
    });
    await expect(scratch.remove()).rejects.toThrow(
      "interrupted during removal",
    );
    const location = join(base, "check");
    expect(await readlink(location)).toBe(scratch.root.split("/").at(-1));
    if (!removed)
      expect(await readFile(data, "utf8")).toBe("unfinished rehearsal");
    await expect(readFile(first)).rejects.toThrow(/ENOENT/u);
    const stop = vi.fn();
    expect(await cleanScratch(location, stop)).toBe(true);
    expect(stop).not.toHaveBeenCalled();
    await expect(readFile(data)).rejects.toThrow(/ENOENT/u);
    expect(await cleanScratch(location, vi.fn())).toBe(false);
  },
);

it("publishes a complete lock in one step and lets cleanup take over a dead runner", async () => {
  const path = join(base, "check.lock");
  const started = "Tue Dec 29 20:00:00 2026";
  const startTime = async (pid: number) =>
    pid === process.pid ? started : undefined;
  await symlink(`1\n${started}`, path);
  await withCheckLock(join(base, "check"), startTime, async () => {
    expect(await readlink(path)).toBe(`${process.pid}\n${started}`);
    await expect(
      withCheckLock(join(base, "check"), startTime, vi.fn()),
    ).rejects.toThrow("another Mac check is running");
  });
  await expect(readlink(path)).rejects.toThrow(/ENOENT/u);
  await writeFile(path, "");
  await expect(
    withCheckLock(join(base, "check"), startTime, vi.fn()),
  ).rejects.toThrow("foreign lock");
  expect(await readFile(path, "utf8")).toBe("");
});

it.each(["127.0.0.1", "0.0.0.0"])(
  "refuses an occupied pilot port on %s and releases both probes",
  async (host) => {
    const live = createServer();
    await new Promise<void>((done) => live.listen(0, host, done));
    const address = live.address();
    try {
      if (!address || typeof address === "string") throw new Error("No port");
      await expect(checkPorts([address.port])).rejects.toThrow(
        /port.*in use/iu,
      );
      expect(live.listening).toBe(true);
    } finally {
      await new Promise<void>((done) => live.close(() => done()));
    }
    await expect(checkPorts([address.port])).resolves.toBeUndefined();
    await expect(checkPorts([address.port])).resolves.toBeUndefined();
  },
);

it("never forwards live labels, foreign domains, paths or process targets", async () => {
  const run = vi.fn(async () => ({ stdout: "" }));
  const launch = scopedLaunchctl(scratch, 501, run);
  for (const args of [
    ["bootout", "gui/501/com.vera-research.pilot.api"],
    ["enable", "gui/501/com.vera-research.pilot.api"],
    ["print", "gui/501/com.vera-research.pilot.api"],
    ["kill", "SIGKILL", "123"],
    ["print-disabled", "gui/502"],
    ["bootstrap", "gui/501", join(base, "com.vera-research.pilot.api.plist")],
    ["bootout", "gui/501"],
  ])
    await expect(launch(args)).rejects.toThrow(/refus/iu);
  expect(run).not.toHaveBeenCalled();
});

it("refuses to stop a reserved label loaded from somebody else's plist", async () => {
  const label = scratch.label("api");
  const target = "gui/501/" + label;
  const run = vi.fn(async () => ({
    stdout: `${target} = {\n\tpath = ${base}/foreign.plist\n\tpid = 123\n}\n`,
  }));
  const launch = scopedLaunchctl(scratch, 501, run);
  await expect(launch(["kill", "SIGKILL", target])).rejects.toThrow(/refus/iu);
  await expect(launch(["bootout", target])).rejects.toThrow(/refus/iu);
  expect(run.mock.calls).toEqual([[["print", target]], [["print", target]]]);
});

it("refuses a live plist placed at the reserved bootstrap path", async () => {
  const path = scratch.plist("api");
  await mkdir(join(scratch.root, "Library/LaunchAgents"), { recursive: true });
  await writeFile(
    path,
    "<key>Label</key><string>com.vera-research.pilot.api</string>",
  );
  const run = vi.fn(async () => ({ stdout: "" }));
  await expect(
    scopedLaunchctl(scratch, 501, run)(["bootstrap", "gui/501", path]),
  ).rejects.toThrow(/refus/iu);
  expect(run).not.toHaveBeenCalled();
});

it.each([
  "identical replacement",
  "foreign replacement",
  "in-place modification",
])("refuses a plist after %s at the recorded path", async (change) => {
  const path = scratch.plist("api");
  const generated = `<dict>
      <key>Label</key><string>${scratch.label("api")}</string>
      <key>HOME</key><string>${scratch.root}</string>
      <key>PILOT_ENV_FILE</key><string>${scratch.root}/pilot/pilot.env</string>
      <key>VERA_MAC_CHECK_TOKEN</key><string>${scratch.token}</string>
      <key>WorkingDirectory</key><string>${scratch.root}/pilot/releases/synthetic</string>
      <key>ProgramArguments</key><array><string>/bin/true</string></array>
      <key>StandardOutPath</key><string>${scratch.root}/out</string>
    </dict>`;
  await scratch.writePlist("api", generated);
  const run = vi.fn(async () => ({ stdout: "" }));
  const uid = userInfo().uid;
  const args = ["bootstrap", `gui/${uid}`, path];
  const launch = scopedLaunchctl(scratch, uid, run);
  await launch(args);
  expect(run).toHaveBeenCalledOnce();
  run.mockClear();
  const foreign = generated
    .replace("/bin/true", "/bin/sh")
    .replace(scratch.root + "/out", base + "/pilot.log");
  if (change === "in-place modification") {
    await writeFile(path, foreign);
  } else {
    await writeFile(
      path + ".foreign",
      change === "identical replacement" ? generated : foreign,
    );
    await rename(path + ".foreign", path);
  }
  await expect(launch(args)).rejects.toThrow(/refus/iu);
  expect(run).not.toHaveBeenCalled();
});

it("keeps the live job in the same stand-in running when the check removes its job", async () => {
  const fake = fileURLToPath(new URL("./fake-launchd.mjs", import.meta.url));
  const daemon = spawn(process.execPath, [fake, base, "serve"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  await once(daemon.stdout, "data");
  const uid = userInfo().uid;
  const domain = `gui/${uid}`;
  const live = "com.vera-research.pilot.api";
  const raw = (args: string[]) =>
    promisify(execFile)(process.execPath, [fake, base, ...args]);
  const launch = scopedLaunchctl(scratch, uid, raw);
  const release = join(scratch.root, "pilot/releases/synthetic");
  await mkdir(release, { recursive: true });
  const makePlist = (label: string, check = false) => `<dict>
    <key>Label</key><string>${label}</string>
    <key>ProgramArguments</key><array><string>/bin/sleep</string><string>60</string></array>
    <key>WorkingDirectory</key><string>${check ? release : base}</string>
    <key>EnvironmentVariables</key><dict>
    <key>HOME</key><string>${check ? scratch.root : base}</string>
    <key>PILOT_ENV_FILE</key><string>${check ? scratch.root : base}/pilot/pilot.env</string>
    <key>VERA_MAC_CHECK_TOKEN</key><string>${scratch.token}</string></dict>
    <key>StandardOutPath</key><string>${base}/out</string>
    <key>StandardErrorPath</key><string>${base}/err</string>
    <key>Umask</key><integer>63</integer>
    <key>RunAtLoad</key><true/>
    </dict>`;
  const livePlist = join(base, live + ".plist");
  const ours = `${domain}/${scratch.label("api")}`;
  try {
    await writeFile(livePlist, makePlist(live));
    await raw(["bootstrap", domain, livePlist]);
    const before = (await raw(["print", `${domain}/${live}`])).stdout;
    await vacantLabels(raw, uid, scratch.token);
    await scratch.writePlist("api", makePlist(scratch.label("api"), true));
    await launch(["bootstrap", domain, scratch.plist("api")]);
    await expect(vacantLabels(raw, uid, scratch.token)).rejects.toThrow(
      "already loaded",
    );
    await expect(launch(["bootout", `${domain}/${live}`])).rejects.toThrow(
      "foreign launchctl target",
    );
    await launch(["kill", "SIGKILL", ours]);
    await launch(["bootout", ours]);
    expect((await raw(["print", `${domain}/${live}`])).stdout).toBe(before);
  } finally {
    await raw(["bootout", ours]).catch(() => undefined);
    await raw(["bootout", `${domain}/${live}`]).catch(() => undefined);
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const exited = once(daemon, "exit");
      daemon.kill("SIGTERM");
      await exited;
    }
  }
});

it.each([true, false])(
  "only shuts down an empty stand-in in a rehearsal folder (owned: %s)",
  async (owned) => {
    const uid = userInfo().uid;
    const domain = `gui/${uid}`;
    const reservation = join(base, `vmc-${uid}`);
    const rehearsal = await createScratch(reservation, "36343da886c64d93");
    const folder = join(
      owned ? rehearsal.root : reservation + "-abcdef",
      "launchd",
    );
    await mkdir(folder, { recursive: true });
    const fake = fileURLToPath(new URL("./fake-launchd.mjs", import.meta.url));
    const daemon = spawn(process.execPath, [fake, folder, "serve"], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = once(daemon, "exit");
    const raw = (...args: string[]) =>
      promisify(execFile)(process.execPath, [fake, folder, ...args]);
    try {
      await once(daemon.stdout, "data");
      if (owned) {
        const label = rehearsal.label("api");
        const plist = rehearsal.plist("api");
        await rehearsal.writePlist(
          "api",
          `<dict><key>Label</key><string>${label}</string></dict>`,
        );
        await raw("bootstrap", domain, plist);
        await expect(raw("shutdown")).rejects.toThrow(
          "Refusing to stop a stand-in with loaded jobs",
        );
        await raw("bootout", `${domain}/${label}`);
        await raw("shutdown");
        expect(await exited).toEqual([0, null]);
      } else {
        await expect(raw("shutdown")).rejects.toThrow(
          "Refusing to stop a stand-in outside a Mac check folder",
        );
        await raw("print-disabled", domain);
      }
    } finally {
      if (daemon.exitCode === null && daemon.signalCode === null)
        daemon.kill("SIGTERM");
      await exited;
    }
  },
);

it("picks the newest complete PostgreSQL installation, including Postgres.app style versions", async () => {
  const locations = [];
  for (const [name, version] of [
    ["16", "16.11"],
    ["19", "19.0"],
    ["18", "18.4"],
    ["20", "20.0"],
  ]) {
    const bin = join(
      base,
      "Postgres.app",
      "Contents",
      "Versions",
      name!,
      "bin",
    );
    locations.push(bin);
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(bin, "initdb"),
      `#!/bin/sh\nprintf 'initdb (PostgreSQL) ${version}\\n'\n`,
      { mode: 0o700 },
    );
    for (const tool of ["postgres", "pg_ctl", "pg_dump", "pg_restore", "psql"])
      if (!(name === "20" && tool === "pg_ctl"))
        await symlink("/bin/true", join(bin, tool));
  }
  expect(newestServerBinaries(locations)).toBe(locations[1]);
});

it("refuses a pid file pointing to a process it did not start", async () => {
  const data = join(scratch.root, "data");
  await mkdir(data);
  await symlink("/bin/true", join(scratch.root, "postgres"));
  await writeFile(
    join(data, "postmaster.pid"),
    `${process.pid}\n${data}\n${Math.floor(Date.now() / 1_000)}\n`,
  );
  expect(() => stopOwnedPostgres(scratch.root, scratch.root)).toThrow(
    "not this PostgreSQL cluster",
  );
});

it.each([
  ["macOS", "     "],
  ["Linux", " "],
])("stops the owned PostgreSQL process with %s ps spacing", async (_, gap) => {
  const data = join(scratch.root, "data");
  const postgres = join(scratch.root, "postgres");
  const date = "Tue Dec 29 20:00:00 2026";
  const started = Date.parse(date + " GMT") / 1_000;
  await mkdir(data);
  await symlink("/bin/true", postgres);
  await writeFile(join(data, "postmaster.pid"), `123\n${data}\n${started}\n`);
  const exec = vi.mocked(execFileSync);
  exec
    .mockReturnValueOnce(`${date}${gap}${postgres} -D ${data} -p 27176\n`)
    .mockReturnValueOnce("");
  try {
    stopOwnedPostgres(scratch.root, scratch.root);
    expect(exec).toHaveBeenLastCalledWith(
      join(scratch.root, "pg_ctl"),
      ["-w", "-D", data, "-m", "immediate", "stop"],
      expect.objectContaining({ cwd: scratch.root }),
    );
  } finally {
    exec.mockReset();
  }
});
