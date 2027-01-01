// Operator rehearsal (#1207). This entry point never uses the real pilot's env.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { connect } from "node:net";
import { constants, setPriority, uptime, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import {
  serverBinaryFolder,
  stopOwnedPostgres,
} from "../disposable-postgres.ts";
import { renderPlist } from "../launchd.ts";
import { redactText } from "../log-redaction.ts";
import { readReleaseCommit } from "../update.ts";
import {
  checkJobs,
  checkPorts,
  checkPortsList,
  cleanScratch,
  checkRoot,
  createScratch,
  missingService,
  openScratch,
  scopedLaunchctl,
  vacantLabels,
  within,
  withCheckLock,
  type CheckScratch,
} from "./mac-check-safety.ts";
import {
  captureLostHost,
  downloadLostHost,
  rehearseLostHost,
} from "./mac-check-lost-host.ts";
import { createSnapshotRehearsal } from "./mac-check-snapshot-root.ts";
import { drainDelayMs } from "./mac-check-drain.ts";
import { requireRehearsalResearch } from "./mac-check-release.ts";
import {
  checkSecondDevice,
  mountSecondDevice,
  onMac,
  requireVacant,
  unmountSecondDevice,
} from "./mac-check-device.ts";
import {
  researchCheckout,
  startSyntheticMac,
  type SyntheticMac,
} from "./shared-mac.ts";

const run = promisify(execFile);
const checks = [
  "activate",
  "install",
  "launchctl",
  "ps",
  "stop",
  "kill",
  "backup",
  "drill",
  "restore",
  "update",
  "backup-time",
  "lost-host",
  "lost-host-snapshot",
  "before-restart",
  "after-restart",
] as const;
type Check = (typeof checks)[number];
const regular = checks.slice(0, -2);
const defaults = regular.filter(
  (check) => check !== "lost-host" && check !== "lost-host-snapshot",
);
const uid = userInfo().uid;
const domain = `gui/${uid}`;
const target = (scratch: CheckScratch, job: (typeof checkJobs)[number]) =>
  `${domain}/${scratch.label(job)}`;
const systemEnv = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" };
const realLaunchctl = (args: string[]) =>
  run("/bin/launchctl", args, { env: systemEnv, timeout: 180_000 });
const bootAt = () => Date.now() - uptime() * 1_000;
const present = (path: string) =>
  lstat(path).then(
    () => true,
    (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return false;
      throw e;
    },
  );
const message = (error: unknown) =>
  redactText((error instanceof Error ? error.message : String(error)).trim());
function assert(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}
function options(args: string[]) {
  const opts: {
    only?: Check;
    platformOnly?: boolean;
    mode?: "clean" | "before-restart" | "after-restart";
    research?: string;
    authoring?: string;
  } = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--platform-only") {
      assert(!opts.platformOnly, "Choose one platform-only check");
      opts.platformOnly = true;
    } else if (flag === "--only") {
      const name = args[++i] as Check;
      assert(!opts.only && regular.includes(name), "Unknown --only check");
      opts.only = name;
    } else if (
      flag === "--research-release" ||
      flag === "--authoring-release"
    ) {
      const key = flag === "--research-release" ? "research" : "authoring";
      const path = args[++i];
      assert(
        !opts[key] && path && !path.startsWith("--"),
        `${flag} requires a release folder`,
      );
      opts[key] = path;
    } else if (
      flag === "--clean" ||
      flag === "--before-restart" ||
      flag === "--after-restart"
    ) {
      assert(!opts.mode, "Choose one mode");
      opts.mode =
        flag === "--clean"
          ? "clean"
          : flag === "--before-restart"
            ? "before-restart"
            : "after-restart";
    } else throw new Error(`Unknown option ${flag}`);
  }
  assert(
    !opts.platformOnly ||
      !(opts.mode || opts.only || opts.research || opts.authoring),
    "Platform-only mode takes no other options",
  );
  assert(
    !opts.mode || !(opts.only || opts.research || opts.authoring),
    "Restart and cleanup modes take no other options",
  );
  assert(
    Boolean(opts.research) === Boolean(opts.authoring),
    "Supply both update release folders",
  );
  assert(
    !["update", "lost-host", "lost-host-snapshot"].includes(opts.only ?? "") ||
      opts.research,
    "Update and lost-host checks require both release folders",
  );
  assert(
    !opts.only ||
      ["update", "lost-host", "lost-host-snapshot"].includes(opts.only) ||
      !opts.research,
    "Release folders are only used by update or lost-host",
  );
  return opts;
}

async function until<T>(
  read: () => Promise<T | undefined>,
  detail: string,
  timeout = 60_000,
) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await sleep(150);
  } while (Date.now() < end);
  throw new Error(detail);
}
const ps = (args: string[]) => run("/bin/ps", args, { env: systemEnv });
async function startTime(pid: number, allowMissing = false) {
  return await ps(["-p", String(pid), "-o", "lstart=", "-o", "stat="]).then(
    ({ stdout }) => {
      const match = /^(.{24})\s+([^\s]+)/u.exec(stdout.trim());
      return match && !match[2]!.startsWith("Z") ? match[1] : undefined;
    },
    (error: { code?: number }) => {
      if (allowMissing && error.code === 1) return undefined;
      throw error;
    },
  );
}

async function safeSource(path: string) {
  const home = join(userInfo().homedir, "Library/Application Support");
  const scratch = checkRoot();
  const safe = (candidate: string) =>
    candidate !== home &&
    !within(home, candidate) &&
    !within(candidate, home) &&
    candidate !== scratch &&
    !candidate.startsWith(scratch + "-") &&
    !within(scratch, candidate) &&
    !within(candidate, scratch);
  assert(
    safe(resolve(path)),
    "Mac check refused: release input overlaps the pilot or the check home",
  );
  const root = await realpath(path);
  assert(
    safe(root),
    "Mac check refused: release input resolves to the pilot or the check home",
  );
  // Workspaces may link packages within their own tree. Dependency folders
  // themselves must be installed in the supplied checkout.
  const dependencies = join(root, "node_modules");
  assert(
    (await lstat(dependencies)).isDirectory() &&
      (await realpath(dependencies)) === dependencies,
    `Install dependencies in ${root} first`,
  );
  return root;
}

async function releaseInput(path: string, product: "research" | "authoring") {
  const root = await safeSource(path);
  if (product === "research") await requireRehearsalResearch(root);
  const entry = join(
    root,
    product === "research"
      ? "dist/web/index.html"
      : "packages/project-service-host/src/serve-shared.ts",
  );
  await access(entry);
  const manifest = join(root, ".pilot-release.json");
  if (await present(manifest))
    assert(
      (await lstat(manifest)).isFile() &&
        (await realpath(manifest)) === manifest,
      "Mac check refused: release manifest must be a regular file",
    );
  const commit =
    (await readReleaseCommit(root)) ??
    (await run("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim();
  assert(/^[a-f0-9]{40}$/u.test(commit), `No release commit found in ${root}`);
  assert(
    !commit.startsWith((product === "research" ? "1" : "2").repeat(12)),
    "The update release name collides with the initial check release",
  );
  return { root, commit };
}

function controller(scratch: CheckScratch) {
  const fake = join(
    researchCheckout,
    "scripts/pilot-host/testing/fake-launchd.mjs",
  );
  const raw = (args: string[]) =>
    onMac
      ? realLaunchctl(args)
      : run(process.execPath, [fake, join(scratch.root, "launchd"), ...args], {
          env: systemEnv,
          timeout: 180_000,
        });
  return { raw, launch: scopedLaunchctl(scratch, uid, raw) };
}

async function stopScratch(scratch: CheckScratch, leaveFiles: boolean) {
  scratch.verify();
  const { raw, launch } = controller(scratch);
  const socket = join(scratch.root, "launchd/launchd.sock");
  const standInAvailable = async () => {
    if (!(await present(socket))) return false;
    assert(
      (await lstat(socket)).isSocket() &&
        (await realpath(dirname(socket))) === dirname(socket),
      "Mac check refused: foreign stand-in socket",
    );
    return raw(["print-disabled", domain]).then(
      () => true,
      (error: { stderr?: string }) => {
        if (error.stderr?.trim() === "launchd is not running") return false;
        throw error;
      },
    );
  };
  if (onMac || (await standInAvailable())) {
    const loaded = [];
    // Prove all loaded jobs before stopping any. Ignore only explicit absence.
    for (const job of checkJobs) {
      const service = target(scratch, job);
      if (
        await launch(["print", service]).then(
          () => true,
          (error: unknown) => {
            if (missingService(error)) return false;
            throw error;
          },
        )
      )
        loaded.push(service);
    }
    for (const service of loaded) {
      try {
        await launch(["bootout", service]);
      } catch (error) {
        if (!/Operation now in progress/iu.test(message(error))) throw error;
      }
      await until(
        () =>
          launch(["print", service]).then(
            () => undefined,
            (error: unknown) => {
              if (missingService(error)) return true;
              throw error;
            },
          ),
        `Could not prove ${service} stopped`,
        170_000,
      );
    }
    if (!onMac) {
      assert(
        (await lstat(socket)).isSocket() &&
          (await realpath(dirname(socket))) === dirname(socket),
        "Mac check refused: foreign stand-in socket",
      );
      await raw(["shutdown"]);
    } else {
      // launchctl keeps explicit overrides. They belong to this run's token
      // and cannot be used by a later run or by the live pilot.
      for (const job of ["api", "worker", "authoring", "broker"] as const)
        await launch(["disable", target(scratch, job)]);
    }
  }
  const { stdout } = await ps(["-ww", "-axo", "command="]);
  assert(
    !stdout
      .split("\n")
      .some(
        (line) =>
          line.includes(scratch.root + "/pilot/releases/") &&
          line.includes("/scripts/pilot-host/cli.ts"),
      ),
    "A check command is still running. Wait for it to exit, then run --clean.",
  );
  const binReceipt = join(scratch.root, "pg-bin");
  if (await present(binReceipt)) {
    const bin = (await readFile(binReceipt, "utf8")).trim();
    assert(
      bin.startsWith("/") && bin === (await realpath(bin)),
      "PostgreSQL binary receipt changed",
    );
    for (const name of await readdir(scratch.root))
      if (name === "pg" || /^vera1256-pg-[A-Za-z0-9]+$/u.test(name))
        stopOwnedPostgres(bin, join(scratch.root, name));
  }
  await unmountSecondDevice(scratch, leaveFiles);
}

type ScratchDisposition = "remove" | "preserve" | "await-reboot";

export async function finishCheck(
  scratch: CheckScratch,
  disposition: ScratchDisposition,
  stop = stopScratch,
) {
  if (disposition === "await-reboot") return;
  await stop(scratch, disposition === "preserve");
  if (disposition === "remove") await scratch.remove();
}

async function prepareProbes(scratch: CheckScratch) {
  const { root } = scratch;
  await writeFile(
    join(root, "pause-dump.mjs"),
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(root, "dump-paused"))}, String(process.pid), { mode: 0o600 });
setInterval(() => {}, 1_000);
`,
    { flag: "wx", mode: 0o600 },
  );
}

const pidIn = (text: string) =>
  Number(/^\s*pid = (\d+)\s*$/mu.exec(text)?.[1] ?? 0);
const succeeded = async (
  mac: Pick<SyntheticMac, "pilot">,
  ...args: string[]
) => {
  const { code, output } = await mac.pilot(...args);
  assert(code === 0, output || `pilot ${args[0]} exited ${code}`);
  return output.trim();
};
const fence = async (mac: Pick<SyntheticMac, "home">) =>
  JSON.parse(
    await readFile(join(mac.home, "shared/gate/fence.json"), "utf8"),
  ) as { mode: string; epoch: number; operation: string };
const healthy = async (mac: Pick<SyntheticMac, "signIn" | "projectId">) =>
  until(async () => {
    try {
      const session = await mac.signIn();
      const response = await session.call(
        "GET",
        `/p/${mac.projectId}/research`,
      );
      if (response.status === 200) return await session.history();
    } catch {
      // A new process may still be starting.
    }
    return undefined;
  }, "Research and Authoring did not both answer through the owner front door");

const plutil = (path: string) =>
  run("/usr/bin/plutil", ["-lint", "--", path], { env: systemEnv });

/** Public hosted macOS runner smoke check. It needs no launchd GUI domain. */
async function platformOnly(location: string) {
  assert(onMac, "Platform-only checks require macOS");
  await requireVacant(location);
  console.log(
    `Checking plist syntax, ps and the journal device at ${location}. Allow about 64 MiB.`,
  );
  // The same scoped renderer as install --dry-run, without launching a service.
  await withCheckLock(location, startTime, async () => {
    const scratch = await createScratch(
      location,
      randomBytes(8).toString("hex"),
    );
    const { root } = scratch;
    try {
      process.env.VERA_MAC_CHECK_TOKEN = scratch.token;
      process.env.HOME = root;
      const envFile = join(root, "pilot/pilot.env");
      process.env.PILOT_ENV_FILE = envFile;
      const second = await mountSecondDevice(scratch, false);
      assert(
        (await stat(second)).dev !== (await stat(root)).dev,
        "Journal devices are the same",
      );
      console.log(
        "journal-device PASSED | Mounted a separate 64 MiB disk image",
      );
      for (const job of checkJobs) {
        const path = join(root, scratch.label(job) + ".plist");
        await writeFile(
          path,
          renderPlist(job, {
            nodePath: process.execPath,
            repoRoot: join(root, "pilot/releases/sample"),
            envFile,
            logDir: join(root, "pilot/logs"),
            path: systemEnv.PATH,
            cloudflaredPath: "/bin/false",
            backupHour: 3,
            drillWeekday: 0,
            shared: true,
          }),
          { flag: "wx", mode: 0o600 },
        );
        await plutil(path);
      }
      console.log(
        "plist-lint PASSED | plutil accepted all seven generated plists",
      );
      const started = await startTime(process.pid);
      await sleep(1_100);
      assert(
        started && started === (await startTime(process.pid)),
        "ps lstart changed",
      );
      console.log(`ps PASSED | lstart returned ${started} twice`);
    } finally {
      await unmountSecondDevice(scratch, false);
      await scratch.remove();
    }
  });
  console.log("launchd and PostgreSQL checks NOT RUN | Platform-only mode");
}

async function install(mac: SyntheticMac, scratch: CheckScratch) {
  const text = await succeeded(mac, "install", "--dry-run");
  const files = text.split(/^--- /mu).slice(1);
  assert(
    files.length === checkJobs.length,
    "Dry run did not print seven plists",
  );
  const lint = join(scratch.root, "lint");
  await mkdir(lint, { mode: 0o700 });
  for (const job of checkJobs) {
    const name = scratch.plist(job);
    const output = files.find((file) => file.startsWith(name + "\n"));
    assert(
      output &&
        output.includes(
          `<key>Label</key><string>${scratch.label(job)}</string>`,
        ),
      `Unexpected plist for ${job}`,
    );
    if (onMac) {
      const path = join(lint, basename(name));
      await writeFile(path, output.slice(name.length + 1), {
        flag: "wx",
        mode: 0o600,
      });
      await plutil(path);
    }
  }
  return onMac
    ? "Seven generated plists passed plutil -lint"
    : "Seven dry-run plists use the reserved labels. plutil lint NOT RUN on Linux.";
}

async function printedPid(mac: SyntheticMac) {
  const pid = pidIn(await mac.launchctl("print", mac.target("api")));
  assert(pid > 0, "launchctl did not show an API supervisor PID");
  return pid;
}
async function pidCheck(mac: SyntheticMac) {
  const pid = await printedPid(mac);
  const first = await startTime(pid);
  await sleep(1_100);
  const second = await startTime(pid);
  assert(
    first && first === second && (await printedPid(mac)) === pid,
    "ps did not identify the same running supervisor twice",
  );
  return `PID ${pid}, lstart ${first} on both reads`;
}
async function apiChild(mac: SyntheticMac) {
  const parent = await printedPid(mac);
  const { stdout } = await ps(["-ww", "-axo", "pid=,ppid=,command="]);
  const children = stdout
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line))
    .filter(
      (row) =>
        Number(row?.[2]) === parent &&
        row?.[3]?.endsWith("apps/cloud-api/src/shared-main.ts"),
    );
  assert(
    children.length === 1,
    "Could not identify the API child of the owned supervisor",
  );
  const child = Number(children[0]![1]);
  const started = await startTime(child);
  assert(
    started && (await printedPid(mac)) === parent,
    "Supervisor or child changed before the process check",
  );
  return { parent, child, started };
}

async function killCheck(mac: SyntheticMac) {
  const { parent, child, started } = await apiChild(mac);
  await mac.launchctl("kill", "SIGKILL", mac.target("api"));
  await until(
    async () => ((await startTime(child, true)) !== started ? true : undefined),
    "The original API child survived killing its supervisor",
  );
  await healthy(mac);
  return `Killing supervisor ${parent} ended child ${child}. The front door answered again.`;
}

async function timedBackup(mac: SyntheticMac) {
  const portOpen = (port: number) =>
    new Promise<boolean>((done) => {
      const socket = connect({ port, host: "127.0.0.1" });
      const finish = (open: boolean) => {
        socket.destroy();
        done(open);
      };
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
      socket.setTimeout(500, () => finish(false));
    });
  let finished = false;
  let closed = 0;
  let firstOpen = 0;
  const polling = (async () => {
    while (!finished && !firstOpen) {
      const [research, authoring] = await Promise.all([
        portOpen(mac.ports.owner),
        portOpen(mac.ports.authoring),
      ]);
      if (!research && !authoring) closed ||= performance.now();
      if (closed && (research || authoring)) firstOpen = performance.now();
      if (!finished) await sleep(25);
    }
  })();
  try {
    const backup = await succeeded(mac, "backup");
    assert(!closed, "A listener closed during the hourly backup");
    const evidence = await succeeded(mac, "drill");
    await healthy(mac);
    finished = true;
    await polling;
    assert(
      closed && firstOpen,
      "Could not observe both listeners closed during the drill",
    );
    return `Both listeners stayed open during the backup, and were closed for about ${((firstOpen - closed) / 1_000).toFixed(2)} s during the drill, with synthetic data. ${backup} ${evidence}`;
  } finally {
    finished = true;
    await polling;
  }
}

type StopMac = Pick<SyntheticMac, "at" | "pilot" | "projectId" | "signIn">;

export async function stopCheck(mac: StopMac, child: number) {
  const receipt = `${child}\n${randomBytes(16).toString("hex")}`;
  const request = mac.at("slow-drain");
  const finished = mac.at("drain-finished");
  assert(
    !(await present(finished)),
    "A previous drain completion still exists",
  );
  await writeFile(request, receipt, { flag: "wx", mode: 0o600 });
  const started = performance.now();
  await succeeded(mac, "stop");
  const elapsed = performance.now() - started;
  assert(
    (await present(finished)) && (await readFile(finished, "utf8")) === receipt,
    "The original Research child did not record a fresh drain completion",
  );
  assert(elapsed >= drainDelayMs, "stop returned before the delayed drain");
  await rm(request);
  await succeeded(mac, "start");
  await healthy(mac);
  return `stop waited ${(elapsed / 1_000).toFixed(2)} s for Research child ${child} to complete a ${drainDelayMs / 1_000} s injected drain; both apps came back.`;
}

type RestoreMac = Pick<
  SyntheticMac,
  "pilot" | "projectId" | "signIn" | "state"
>;

export async function restoreCheck(mac: RestoreMac) {
  const backedUp = await healthy(mac);
  const [entry] = await mac.state<{ operation: string }[]>("shared-backups");
  assert(entry, "Nothing to restore");
  const session = await mac.signIn();
  const editor = await session.edit();
  const edit = ` Synthetic edit after backup ${randomBytes(8).toString("hex")}.`;
  try {
    editor.type(edit);
    await until(
      async () => {
        const history = await session.history();
        return history.length > backedUp.length &&
          history.at(-1)?.includes(edit)
          ? true
          : undefined;
      },
      "The edit made after the backup was not saved",
      10_000,
    );
  } finally {
    editor.close();
  }
  const output = await succeeded(mac, "restore", entry.operation);
  assert(
    JSON.stringify(await healthy(mac)) === JSON.stringify(backedUp),
    "Restore did not bring back the backed-up script history",
  );
  return (
    output +
    " Verified that restore removed the saved post-backup edit and recovered the backed-up script history."
  );
}

type RestartMac = Pick<
  SyntheticMac,
  "at" | "home" | "launchctl" | "plistPath" | "powerCut" | "target"
>;

export async function prepareRestart(
  mac: RestartMac,
  checkout: string,
  realRestart: boolean,
) {
  await writeFile(mac.at("pause-dump"), "", { flag: "wx", mode: 0o600 });
  // The drill still closes both services for its copy; a backup does not (#1239).
  await mac.launchctl("bootstrap", domain, mac.plistPath("drill"));
  await mac.launchctl("kickstart", mac.target("drill"));
  await until(
    async () => ((await present(mac.at("dump-paused"))) ? true : undefined),
    "The drill did not reach its PostgreSQL dump",
  );
  const closed = await fence(mac);
  assert(
    closed.mode === "closed",
    "The drill started copying before both services were closed",
  );
  const dump = Number(await readFile(mac.at("dump-paused"), "utf8"));
  const started = await startTime(dump);
  assert(started, "Could not identify the paused dump");
  await writeFile(
    mac.at("restart.json"),
    JSON.stringify({
      boot: bootAt(),
      epoch: closed.epoch,
      operation: closed.operation,
      checkout,
    }),
    { flag: "wx", mode: 0o600 },
  );
  assert(
    (await startTime(dump, true)) === started,
    "Paused dump exited before the restart handoff",
  );
  if (realRestart)
    return {
      disposition: "await-reboot" as const,
      evidence:
        "The drill is paused inside its dump with both services closed. Restart the Mac, then run --after-restart.",
    };
  await mac.powerCut();
  await until(
    async () => ((await startTime(dump, true)) !== started ? true : undefined),
    "The simulated restart did not interrupt the paused dump",
  );
  return {
    disposition: "preserve" as const,
    evidence:
      "The stand-in interrupted the paused drill with both services closed. Run --after-restart.",
  };
}

async function checkVacantLab(location: string, token: string) {
  await requireVacant(location);
  await checkSecondDevice(token);
  for (const job of checkJobs)
    await requireVacant(
      join(
        userInfo().homedir,
        "Library/LaunchAgents",
        `com.vera-research.mac-check.${token}.${job}.plist`,
      ),
    );
  if (onMac) await vacantLabels(realLaunchctl, uid, token);
}

async function main(args: string[]) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(
      "npm run pilot:mac-check -- [--only CHECK | --platform-only | --before-restart | --after-restart | --clean]",
    );
    console.log(
      "Update and lost-host checks take --research-release DIR --authoring-release DIR. Checks: " +
        checks.join(", "),
    );
    return;
  }
  const opts = options(args);
  assert(uid > 0, "Run the Mac check as an ordinary login user");
  const location = checkRoot();
  if (opts.platformOnly) {
    await platformOnly(location);
    return;
  }
  if (opts.mode === "clean") {
    await withCheckLock(location, startTime, async () => {
      const removed = await cleanScratch(location, async (scratch) => {
        console.log(`Removing owned check jobs and scratch at ${scratch.root}`);
        await stopScratch(scratch, false);
      });
      console.log(
        removed
          ? "clean PASSED | The rehearsal scratch was removed"
          : "clean PASSED | No check scratch found",
      );
    });
    return;
  }
  const resume = opts.mode === "after-restart";
  const selected = opts.mode ? [opts.mode] : opts.only ? [opts.only] : defaults;
  const statuses = new Map<Check, string>(
    checks.map((check) => [check, "NOT RUN | Not selected"]),
  );
  const record = (check: Check, evidence: string) => {
    statuses.set(check, evidence);
    console.log(`${check} ${evidence}`);
  };
  try {
    for (const check of selected)
      statuses.set(check, "NOT RUN | Prerequisite failed");
    const node = process.versions.node.split(".").map(Number);
    assert(
      node[0] === 24 && node[1]! >= 19,
      "Use Node 24.19 or later in the Node 24 series",
    );
    const bin = serverBinaryFolder();
    assert(bin, "Install PostgreSQL server programs before running the check");
    const prior = resume ? openScratch(location) : undefined;
    const token = prior?.token ?? randomBytes(8).toString("hex");
    if (!resume) await checkVacantLab(location, token);
    const restart =
      prior &&
      (JSON.parse(await readFile(join(prior.root, "restart.json"), "utf8")) as
        | { checkout: string; boot: number; epoch: number; operation: string }
        | undefined);
    if (restart && onMac)
      assert(
        Math.abs(bootAt() - restart.boot) > 2_000,
        "Restart the Mac before running --after-restart",
      );
    await checkPorts(checkPortsList);
    const source = restart?.checkout ?? process.env.VERA_AUTHORING_CHECKOUT;
    assert(
      source,
      "Set VERA_AUTHORING_CHECKOUT to a Script to Timeline checkout with dependencies installed",
    );
    const checkout = await safeSource(source);
    await safeSource(researchCheckout);
    const research = opts.research
      ? await releaseInput(opts.research, "research")
      : undefined;
    const authoring = opts.authoring
      ? await releaseInput(opts.authoring, "authoring")
      : undefined;
    const roots = [
      researchCheckout,
      checkout,
      research?.root,
      authoring?.root,
    ].filter((value): value is string => Boolean(value));
    const { stdout } = await run("/usr/bin/du", ["-sk", ...new Set(roots)], {
      env: systemEnv,
      timeout: 60_000,
    });
    const kib = stdout
      .trim()
      .split("\n")
      .reduce((sum, line) => sum + Number(line.split(/\s/u)[0]), 0);
    const duplicate = roots.length > new Set(roots).size ? 2 : 1;
    console.log(
      `Checking ${selected.join(", ")} using ${onMac ? "macOS launchd and a 64 MiB disk image" : "the Linux launchd stand-in and /dev/shm"}.`,
    );
    console.log(
      `Private scratch beside ${location}. Allow about ${Math.ceil((kib * duplicate) / 1024 + 256)} MiB for release copies, PostgreSQL and the journal. No builds or test suites.`,
    );
    const postgresVersion = (
      await run(join(bin, "initdb"), ["--version"], { env: systemEnv })
    ).stdout.trim();
    console.log(
      `PostgreSQL: ${postgresVersion} at ${bin}; password authentication required.`,
    );
    setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
    await withCheckLock(location, startTime, async () => {
      if (opts.only === "lost-host" || opts.only === "lost-host-snapshot") {
        const check = opts.only;
        assert(
          research && authoring,
          "Lost-host requires both prepared releases",
        );
        const initialReleases = { research, authoring };
        const cloud =
          check === "lost-host-snapshot"
            ? await createSnapshotRehearsal(token)
            : undefined;
        const withLab = async <T>(
          labToken: string,
          work: (mac: SyntheticMac, scratch: CheckScratch) => Promise<T>,
        ) => {
          const scratch = await createScratch(location, labToken);
          try {
            await writeFile(join(scratch.root, "pg-bin"), bin, {
              flag: "wx",
              mode: 0o600,
            });
            let second;
            if (cloud) {
              await cloud.bind(scratch);
              second = join(scratch.root, "journal-second");
              await mkdir(second, { mode: 0o700 });
            } else {
              second = await mountSecondDevice(scratch, false);
            }
            const mac = await startSyntheticMac({
              check: {
                scratch,
                checkout: authoring.root,
                second,
                resume: false,
                initialReleases,
                ...(cloud && { snapshotDestination: cloud.folder }),
              },
            });
            return await work(mac, scratch);
          } finally {
            await finishCheck(scratch, "remove");
          }
        };
        try {
          const evidence = await withLab(token, async (mac, scratch) => {
            await succeeded(mac, "shared-activate", mac.live, mac.pictures);
            await healthy(mac);
            return captureLostHost(mac, scratch, cloud);
          });
          if (cloud) await downloadLostHost(evidence, cloud);
          const fresh = randomBytes(8).toString("hex");
          assert(fresh !== token, "Fresh lab token collided");
          await checkVacantLab(location, fresh);
          await checkPorts(checkPortsList);
          const result = await withLab(fresh, (mac, scratch) =>
            rehearseLostHost(mac, scratch, evidence, cloud),
          );
          if (cloud && onMac)
            console.log(
              "Encrypted synthetic iCloud artifacts retained in " +
                cloud.folder,
            );
          record(check, "PASSED | " + result);
        } catch (error) {
          record(check, "FAILED | " + message(error));
          throw error;
        } finally {
          await cloud?.clean();
        }
        return;
      }
      const scratch = prior ?? (await createScratch(location, token));
      scratch.verify();
      const { root } = scratch;
      let disposition: ScratchDisposition = resume ? "preserve" : "remove";
      try {
        if (!resume) {
          await writeFile(join(root, "pg-bin"), bin, {
            flag: "wx",
            mode: 0o600,
          });
          await prepareProbes(scratch);
        } else
          assert(
            (await readFile(join(root, "pg-bin"), "utf8")) === bin,
            "Use the same PostgreSQL installation after restart",
          );
        const second = await mountSecondDevice(scratch, resume);
        const mac = await startSyntheticMac({
          check: { scratch, checkout, second, resume },
        });
        const step = async (
          check: Check,
          work: () => Promise<string>,
          prerequisite = false,
        ) => {
          if (!prerequisite && !selected.includes(check)) return;
          try {
            record(check, "PASSED | " + (await work()));
          } catch (error) {
            record(check, "FAILED | " + message(error));
            throw error;
          }
        };
        if (resume) {
          await step("after-restart", async () => {
            const interrupted = await fence(mac);
            assert(
              interrupted.mode === "closed" &&
                interrupted.epoch === restart!.epoch &&
                interrupted.operation === restart!.operation,
              "The interrupted drill's gate did not stay at its recorded fence",
            );
            await rm(mac.at("pause-dump"), { force: true });
            for (const job of ["api", "worker", "authoring", "broker"] as const)
              await mac.launchctl("enable", mac.target(job));
            await mac.login();
            const output = await succeeded(mac, "shared-recover");
            const recovered = await fence(mac);
            // Closing advances the epoch. Reopening uses that same fence.
            assert(
              recovered.mode === "open" &&
                recovered.epoch === interrupted.epoch &&
                recovered.operation === interrupted.operation,
              "Recovery did not reopen from the interrupted drill",
            );
            await healthy(mac);
            return (
              (onMac
                ? "After Mac restart. "
                : "After simulated restart in a fresh process. ") + output
            );
          });
          disposition = "remove";
          return;
        }
        const activate = async () => {
          const output = await succeeded(
            mac,
            "shared-activate",
            mac.live,
            mac.pictures,
          );
          await healthy(mac);
          return output;
        };
        await step("activate", activate, true);
        if (opts.mode === "before-restart") {
          await step("before-restart", async () => {
            const handoff = await prepareRestart(mac, checkout, onMac);
            disposition = handoff.disposition;
            return handoff.evidence;
          });
          return;
        }
        await step("install", () => install(mac, scratch));
        await step("launchctl", async () => {
          const pid = await printedPid(mac);
          const disabled = await mac.launchctl("print-disabled", domain);
          for (const job of ["broker", "authoring"] as const)
            assert(
              new RegExp(
                `"${scratch.label(job)}" => (?:false|enabled)\\b`,
                "u",
              ).test(disabled),
              `print-disabled did not show an enabled override for ${job}`,
            );
          return `API PID ${pid}. Both new per-run labels listed as enabled.`;
        });
        await step("ps", () => pidCheck(mac));
        await step("stop", async () =>
          stopCheck(mac, (await apiChild(mac)).child),
        );
        await step("kill", () => killCheck(mac));
        const backup = () => succeeded(mac, "backup");
        await step("backup", backup);
        await step("drill", async () => {
          if (!selected.includes("backup")) await step("backup", backup, true);
          const output = await succeeded(mac, "drill");
          assert(
            output.includes("compared row by row"),
            "Drill did not report a row comparison",
          );
          return output;
        });
        await step("restore", async () => {
          if (!selected.includes("backup")) await step("backup", backup, true);
          return restoreCheck(mac);
        });
        if (selected.includes("update") && !(research && authoring))
          record("update", "NOT RUN | Supply both prepared release folders");
        if (research && authoring)
          await step("update", async () => {
            const before = await healthy(mac);
            const nextResearch = await mac.release(
              "research",
              research.commit,
              undefined,
              research.root,
            );
            const nextAuthoring = await mac.release(
              "authoring",
              authoring.commit,
              undefined,
              authoring.root,
            );
            const output = await succeeded(
              mac,
              "update",
              "--mac-check-releases",
              nextResearch.root,
              nextAuthoring.root,
            );
            const state = await mac.state<{
              releases: { research: string; authoring: string };
            }>("shared-release");
            assert(
              state.releases.research === research.commit &&
                state.releases.authoring === authoring.commit,
              "Update did not open the supplied pair",
            );
            assert(
              JSON.stringify(await healthy(mac)) === JSON.stringify(before),
              "Script history changed during the update",
            );
            return output;
          });
        await step("backup-time", () => timedBackup(mac));
      } finally {
        await finishCheck(scratch, disposition);
      }
    });
  } finally {
    for (const [name, status] of statuses)
      if (
        status.startsWith("NOT RUN") &&
        !(name === "update" && status.includes("Supply both"))
      )
        console.log(`${name} ${status}`);
  }
}

if (import.meta.main)
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(message(error));
    process.exitCode = 1;
    // A stand-in left running after a safety refusal must remain available for
    // --clean, and must not hold the command open.
    process.exit(1);
  });
