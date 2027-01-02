/**
 * `npm run pilot -- <command>`: run and operate the friends-only Mac pilot (#53).
 *
 * Every command reads its settings from the private env file named by
 * PILOT_ENV_FILE (default: ~/Library/Application Support/VERA Research Pilot/pilot.env).
 * See docs/operations/mac-pilot-hosting.md.
 */
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  access,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { constants as osConstants, homedir, setPriority } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { loadConfig } from "../../packages/config/src/index.ts";
import {
  smtpAddressSetting,
  smtpPasswordSetting,
  smtpRegistrationMail,
} from "../../apps/cloud-api/src/registration-smtp.ts";
import {
  changeAccess,
  createPermissionGuard,
  disableAccessJob,
  enableAccessJob,
  initializeAccessIntent,
  readAccessIntent,
  requirePublicResponse,
  supervisorPermission,
  withAccessLock,
  writeAccessIntent,
  type SupervisorPermission,
} from "./access-intent.ts";
import { createKeyFile, keyId, readKeyFile } from "./backup-crypto.ts";
import {
  ensurePrivateDir,
  readPrivateEnvFile,
  readState,
  RotatingLog,
  signInsPath,
  writeAtomicFile,
  writeState,
} from "./files.ts";
import {
  PILOT_JOBS,
  SHARED_JOBS,
  labelFor,
  loadSchedules,
  backsUpLive,
  isRunningJob,
  renderPlist,
  runPilotLaunchctl,
  type PilotJob,
  type LaunchdSettings,
  type ServiceJob,
} from "./launchd.ts";
import {
  hostContract,
  intakeTokenFile,
  readSharedSecret,
  SharedRefusal,
  type SharedSettings,
} from "./shared-config.ts";
import {
  assertNoSharedOperation,
  pathExists,
  readOperation,
  resolveSharedMode,
  type SharedRecord,
} from "./shared-state.ts";
import {
  authoringCommand,
  fileSecrets,
  infrastructureOf,
  prepareStart,
  startBroker,
  versionProblems,
} from "./shared-start.ts";
import {
  collectStatus,
  destinationKind,
  formatStatus,
  clearStaleBackupGate,
  hostSettings,
  recordRun,
  recoverBackup,
  runBackup,
  runRestoreDrill,
} from "./operations.ts";
import { KeepAwake, powerSource } from "./keep-awake.ts";
import { LogRedactor, redactText, secretsIn } from "./log-redaction.ts";
import { Monitor, recordReachability } from "./monitor.ts";
import {
  awaitPublicSession,
  databaseHealthy,
  HEARTBEAT_PERIOD_MS,
  keepAwakeWanted,
  pilotApiIsOrigin,
  positiveReachability,
  publicSessionResponse,
  tunnelReady,
} from "./reachability.ts";
import {
  exportProject,
  listExportProjects,
  projectExportId,
} from "./project-export.ts";
import { renderTunnelConfig } from "./tunnel.ts";
import {
  activeRelease,
  assertNoPendingUpdate,
  pendingReleasePath,
  readReleaseCommit,
  recoverPilotUpdate,
  stablePilotNode,
  stagePilotRelease,
  updatePilot,
  waitForPilotRelease,
} from "./update.ts";

import {
  assertPasswordsAreChecked,
  connectOperator,
  recoverShared,
  sharedDrill,
  sharedLiveBackup,
  sharedRestore,
  sharedUpdate,
  undoSharedUpdate,
  type SharedHostContext,
  type StagedPair,
} from "./shared-host.ts";
import {
  deletedSince,
  lostChoiceProblems,
  restoreLost,
  type LostInput,
  type LostReport,
} from "./shared-lost.ts";
import { activateShared } from "./shared-opening.ts";
import { rehearseReleases } from "./shared-rehearse.ts";
import type { ReleasePair } from "./shared-release.ts";
import { addSharedStatus } from "./shared-status.ts";
import {
  checkEnvironment,
  checkPortsList,
  missingService,
  within,
  type CheckScratch,
} from "./testing/mac-check-safety.ts";
import { readSnapshotRehearsal } from "./testing/mac-check-snapshot-root.ts";
import { secondJournalPath } from "./testing/mac-check-device.ts";
import { takeLostHost } from "./testing/mac-check-lost-host-transfer.ts";
import {
  requireRehearsalResearch,
  verifyReleaseLinks,
} from "./testing/mac-check-release.ts";

const run = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const defaultEnvFile = join(
  homedir(),
  "Library/Application Support/VERA Research Pilot/pilot.env",
);
const agentsDir = join(homedir(), "Library/LaunchAgents");
const DEV_API_PORT = 43_111;

async function loadEnv(options?: { closingAccess: boolean }) {
  const check = checkEnvironment();
  const envFile = process.env.PILOT_ENV_FILE ?? defaultEnvFile;
  if (check && (await realpath(envFile)) !== envFile)
    throw new Error(
      "Mac check refused: pilot env file resolves outside its recorded path",
    );
  const fileEnv = await readPrivateEnvFile(envFile);
  const env: Record<string, string> = {
    PILOT_HOME: dirname(envFile),
    ...fileEnv,
  };
  if (check && env.PILOT_HOME !== join(check.root, "pilot"))
    throw new Error(
      "Mac check refused: pilot home is outside its scratch directory",
    );
  // pg_dump/pg_restore are invoked by name; put the configured tools first.
  if (env.PILOT_PG_BIN)
    process.env.PATH = `${env.PILOT_PG_BIN}:${process.env.PATH ?? ""}`;
  const rehearsal = check && (await readSnapshotRehearsal(check));
  const shared = await resolveSharedMode(env.PILOT_HOME!, env, {
    ...options,
    ...(rehearsal && { rehearsal }),
  });
  return { envFile, env, settings: hostSettings(env), ...shared };
}
type Loaded = Awaited<ReturnType<typeof loadEnv>>;
type SharedLoaded = Loaded & { shared: SharedSettings };
const isShared = (loaded: Loaded): loaded is SharedLoaded =>
  loaded.shared !== undefined;

/** The friend-facing API must be production, Mac pilot, explicit VERA browser auth. */
export function assertFriendFacing(env: Record<string, string>) {
  const config = loadConfig(env);
  if (
    config.nodeEnv !== "production" ||
    config.runtimeMode !== "mac-pilot" ||
    config.cloudAuthMode !== "browser" ||
    config.pilotPublicAuthMode !== "vera"
  )
    throw new Error(
      "The pilot env file must select NODE_ENV=production, VERA_RUNTIME_MODE=mac-pilot, CLOUD_AUTH_MODE=browser and PILOT_PUBLIC_AUTH_MODE=vera",
    );
  // The development API defaults to 43111 and trusts bearer identities. The
  // tunnel must point at a port a development server never uses.
  if (config.cloudApiPort === DEV_API_PORT)
    throw new Error(
      `Set CLOUD_API_PORT to a dedicated pilot port (for example 43211), not the development default ${DEV_API_PORT}`,
    );
  return config;
}

const PERMISSION_GRACE_MS = 60_000;

/**
 * Asks every second whether a running service may continue. Says why before it
 * stops one, and once when an answer first becomes doubtful.
 */
function watchPermission(options: {
  name: string;
  permitted: (note: (detail: string) => void) => Promise<SupervisorPermission>;
  write: (line: string) => void;
  stopping: () => boolean;
  stop: (reason: string) => void;
}): ReturnType<typeof setInterval> {
  const { stop, stopping } = options;
  const mayContinue = createPermissionGuard(PERMISSION_GRACE_MS);
  let checking = false;
  let doubting = false;
  let seen = "";
  /** What the latest doubtful check saw, until a clear yes. */
  let lastDoubt = "";
  const note = (detail: string) => {
    seen = detail;
  };
  return setInterval(() => {
    if (checking || stopping()) return;
    checking = true;
    seen = "";
    void options
      .permitted(note)
      .then((permission) => {
        const doubtful =
          permission === "unreadable" || permission === "unconfirmed";
        if (doubtful && !doubting && !stopping())
          options.write(
            `[${new Date().toISOString()}] ${options.name}: doubtful permission check, asking again: ${seen}\n`,
          );
        if (doubtful) {
          doubting = true;
          lastDoubt = seen;
        } else if (permission === "allowed") {
          doubting = false;
          lastDoubt = "";
        }
        if (!mayContinue(permission))
          stop(
            permission === "denied"
              ? "permission to run was withdrawn"
              : permission === "unreadable"
                ? `the saved permission file could not be opened; ${seen}`
                : permission === "unconfirmed"
                  ? `permission could not be confirmed; ${seen}`
                  : `permission checks went unanswered${lastDoubt && `; last doubtful check: ${lastDoubt}`}`,
          );
      })
      .catch((error: unknown) =>
        stop(
          `permission check failed (${(error as NodeJS.ErrnoException)?.code ?? "unexpected error"})`,
        ),
      )
      .finally(() => {
        checking = false;
      });
  }, 1000);
}

/** For a service that runs in this process: waits until it must stop, and
 * writes the same `stopping` line as `supervise`. */
export async function untilStopped(
  name: string,
  permitted: (note: (detail: string) => void) => Promise<SupervisorPermission>,
  write: (line: string) => void,
): Promise<void> {
  await new Promise<void>((done) => {
    let stopping = false;
    const stop = (reason: string) => {
      if (stopping) return;
      stopping = true;
      clearInterval(consent);
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGINT", onSignal);
      write(`[${new Date().toISOString()}] stopping ${name}: ${reason}\n`);
      done();
    };
    const onSignal = (signal: NodeJS.Signals) => stop(`received ${signal}`);
    const consent = watchPermission({
      name,
      permitted,
      write,
      stopping: () => stopping,
      stop,
    });
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
  });
}

/**
 * Runs one child under this process, redacts its output into a size-capped
 * rotating log, forwards SIGTERM for a clean shutdown and exits non-zero on
 * an unrequested exit so launchd restarts it.
 */
export async function supervise(options: {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  log: RotatingLog;
  /** Where the program lives; by default this release. */
  cwd?: string;
  /** How long a clean shutdown may take before it is killed. */
  stopWithinMs?: number;
  /** Literal values that must never reach the log, besides the child's env. */
  secrets?: readonly string[];
  /** Optional watchdog: return false to stop the child (exit 1). */
  healthy?: () => Promise<boolean>;
  permitted?: (note: (detail: string) => void) => Promise<SupervisorPermission>;
  sidecar?: (pid: number | undefined, signal: AbortSignal) => Promise<void>;
}): Promise<number> {
  const { log } = options;
  await log.write(
    `[${new Date().toISOString()}] starting ${options.name} (supervisor pid ${process.pid})\n`,
  );
  let seen = "";
  const note = (detail: string) => {
    seen = detail;
  };
  if (options.permitted) {
    const permission = await options.permitted(note);
    if (permission !== "allowed") {
      await log.write(
        `[${new Date().toISOString()}] ${options.name} not started: permission ${permission}${seen && `; ${seen}`}\n`,
      );
      return 1;
    }
  }
  const child = spawn(options.command, options.args, {
    cwd: options.cwd ?? repoRoot,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Longest first, so a secret inside a longer one cannot leave a piece behind.
  const secrets = [...secretsIn(options.env), ...(options.secrets ?? [])].sort(
    (a, b) => b.length - a.length,
  );
  const outputs = [child.stdout, child.stderr].map((stream) => {
    const redactor = new LogRedactor(secrets);
    const write = (text: string) => {
      if (text) void log.write(text);
    };
    stream.on("data", (chunk: Buffer) => write(redactor.push(chunk)));
    return () => write(redactor.end());
  });
  const drained = new Promise<void>((done) =>
    child.once("close", () => done()),
  );
  let stopping = false;
  let childExited = false;
  let forceStop: ReturnType<typeof setTimeout> | undefined;
  let unhealthy = false;
  const controller = new AbortController();
  const stop = (reason: string) => {
    if (stopping || childExited) return;
    stopping = true;
    void log.write(
      `[${new Date().toISOString()}] stopping ${options.name}: ${reason}\n`,
    );
    controller.abort();
    child.kill("SIGTERM");
    // Clean shutdown gets 30s (launchd ExitTimeOut is 40s) before SIGKILL; a
    // shared drain gets 120s of launchd's 150s.
    forceStop = setTimeout(
      () => child.kill("SIGKILL"),
      options.stopWithinMs ?? 30_000,
    );
    forceStop.unref();
  };
  const onSignal = (signal: NodeJS.Signals) => stop(`received ${signal}`);
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  let failures = 0;
  let checkingHealth = false;
  const watchdog = options.healthy
    ? setInterval(() => {
        if (checkingHealth || stopping || childExited) return;
        checkingHealth = true;
        void options.healthy!()
          .catch(() => false)
          .then((ok) => {
            if (stopping || childExited) return;
            failures = ok ? 0 : failures + 1;
            if (failures >= 3) {
              unhealthy = true;
              void log.write(
                `[${new Date().toISOString()}] ${options.name}: health check failed 3 times; stopping\n`,
              );
              stop("unhealthy");
            }
          })
          .finally(() => {
            checkingHealth = false;
          });
      }, 20_000)
    : undefined;
  // Durable consent is checked independently of the origin watchdog. A
  // partial disconnect (crash before bootout) still stops this supervisor.
  const consent = options.permitted
    ? watchPermission({
        name: options.name,
        permitted: options.permitted,
        write: (line) => void log.write(line),
        stopping: () => stopping,
        stop,
      })
    : undefined;
  const sidecar = options
    .sidecar?.(child.pid, controller.signal)
    .catch(() => undefined);
  const code = await new Promise<number>((done) => {
    child.once("error", () => done(1));
    child.once("exit", (exitCode, signal) =>
      done(exitCode ?? (signal ? 1 : 0)),
    );
  });
  childExited = true;
  controller.abort();
  if (forceStop) clearTimeout(forceStop);
  if (watchdog) clearInterval(watchdog);
  if (consent) clearInterval(consent);
  await sidecar;
  // Output can still be in the pipes after exit. A grandchild that keeps them
  // open must not hold up the restart.
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    drained,
    new Promise<void>((done) => {
      drainTimer = setTimeout(done, 2_000);
    }),
  ]);
  clearTimeout(drainTimer);
  child.stdout.destroy();
  child.stderr.destroy();
  for (const finish of outputs) finish();
  process.removeListener("SIGTERM", onSignal);
  process.removeListener("SIGINT", onSignal);
  await log.write(
    `[${new Date().toISOString()}] ${options.name} exited (${code}${stopping && !unhealthy ? ", requested" : ""})\n`,
  );
  return stopping && !unhealthy ? 0 : code || 1;
}

function childEnvFrom(env: Record<string, string>): Record<string, string> {
  const child: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: homedir(),
    LANG: process.env.LANG ?? "en_US.UTF-8",
    ...env,
  };
  delete child[smtpAddressSetting];
  delete child[smtpPasswordSetting];
  return child;
}

const SHARED_STOP_MS = 120_000;

/** Says why on stderr, which launchd keeps: no service log is open yet. */
async function mayStart(
  name: string,
  permitted: (note: (detail: string) => void) => Promise<SupervisorPermission>,
): Promise<boolean> {
  let seen = "";
  const permission = await permitted((detail) => {
    seen = detail;
  });
  if (permission === "allowed") return true;
  console.error(
    `[${new Date().toISOString()}] ${name} not started: permission ${permission}${seen && `; ${seen}`}`,
  );
  return false;
}

async function runApi(): Promise<number> {
  const loaded = await loadEnv();
  const { env, settings } = loaded;
  const permitted = (note?: (detail: string) => void) =>
    pilotPermission(settings.home, "api", note);
  if (!(await mayStart("Research API", permitted))) return 1;
  const childEnv = childEnvFrom(env);
  childEnv.PILOT_ENV_FILE = loaded.envFile;
  const check = checkEnvironment();
  if (check) {
    childEnv.HOME = check.root;
    childEnv.VERA_MAC_CHECK_TOKEN = check.token;
  }
  const release = await readReleaseCommit(repoRoot);
  // Monitoring credentials belong only to this private supervisor, not the API.
  for (const key of Object.keys(childEnv))
    if (key.startsWith("PILOT_MONITOR_")) delete childEnv[key];
  delete childEnv.PILOT_RELEASE_COMMIT;
  if (release) childEnv.PILOT_RELEASE_COMMIT = release;
  childEnv.PILOT_RELEASE_PENDING_FILE = pendingReleasePath(repoRoot);
  // Outside the database and its backup, so a restore cannot revive a sign-in.
  childEnv.PILOT_SIGN_INS_FILE = signInsPath(settings.home);
  assertFriendFacing(childEnv);
  if (isShared(loaded))
    childEnv.VERA_SHARED_INFRASTRUCTURE = JSON.stringify(
      infrastructureOf(
        loaded.shared,
        await prepareStart(loaded.shared, "api", repoRoot),
      ),
    );
  await access(join(repoRoot, "dist/web/index.html")).catch(() => {
    throw new Error(
      "Built website missing: run `npm run build:web` before starting the pilot",
    );
  });
  await ensurePrivateDir(join(settings.home, "logs"));
  const log = new RotatingLog(join(settings.home, "logs", "api.log"));
  await clearStaleBackupGate(settings, (line) => log.write(line));
  const startsFile = join(settings.home, "state", "api-starts.json");
  const starts =
    (await readState<{ starts: string[] }>(startsFile))?.starts ?? [];
  await writeState(startsFile, {
    starts: [...starts, new Date().toISOString()].slice(-50),
  });
  // A backup killed while the API keeps running would otherwise leave saving
  // paused until the next restart. Re-check every minute; only a gate whose
  // recorded owner is provably gone is ever removed.
  const gateSweep = setInterval(() => {
    void clearStaleBackupGate(settings, (line) => log.write(line), {
      waitMs: 0,
    }).catch(() => undefined);
  }, 60_000);
  try {
    return await supervise({
      name: "Research API",
      command: process.execPath,
      args: [
        "--import",
        "tsx",
        isShared(loaded)
          ? "apps/cloud-api/src/shared-main.ts"
          : "apps/cloud-api/src/main.ts",
      ],
      env: childEnv,
      secrets: [
        ...secretsIn(env),
        ...(isShared(loaded) ? await fileSecrets(loaded.shared, "api") : []),
      ],
      log,
      permitted,
      ...(isShared(loaded) && { stopWithinMs: SHARED_STOP_MS }),
    });
  } finally {
    clearInterval(gateSweep);
  }
}

export async function requireShared(): Promise<SharedLoaded> {
  const loaded = await loadEnv();
  if (!isShared(loaded))
    throw new Error("This command needs PILOT_SHARED_CATALOG=on in pilot.env");
  return loaded;
}

async function runAuthoring(): Promise<number> {
  const { settings, shared } = await requireShared();
  const permitted = (note?: (detail: string) => void) =>
    pilotPermission(settings.home, "authoring", note);
  if (!(await mayStart("Authoring", permitted))) return 1;
  const record = await prepareStart(shared, "authoring", repoRoot);
  const contract = await hostContract(repoRoot, "research");
  const { cwd, args, env } = await authoringCommand(shared, record, contract!);
  await ensurePrivateDir(join(settings.home, "logs"));
  return supervise({
    name: "Authoring",
    command: process.execPath,
    args,
    cwd,
    // Nothing of Research's settings: only places, and what every program needs.
    env: childEnvFrom(env),
    // Its environment only names the files, so the log needs their contents.
    secrets: await fileSecrets(shared, "authoring"),
    log: new RotatingLog(join(settings.home, "logs", "authoring.log")),
    permitted,
    stopWithinMs: SHARED_STOP_MS,
  });
}

/** The broker runs in launchd's own process, like the worker. */
async function runBroker(): Promise<number> {
  const { settings, shared } = await requireShared();
  const permitted = (note?: (detail: string) => void) =>
    pilotPermission(settings.home, "broker", note);
  if (!(await mayStart("Journal broker", permitted))) return 1;
  const record = await prepareStart(shared, "broker", repoRoot);
  const close = await startBroker(shared, record);
  process.stdout.write(
    `[${new Date().toISOString()}] journal broker started (pid ${process.pid})\n`,
  );
  await untilStopped(
    "Journal broker",
    permitted,
    (line) => void process.stdout.write(line),
  );
  await close();
  return 0;
}

async function runTunnel(): Promise<number> {
  const { env, settings } = await loadEnv();
  const permitted = async (
    note?: (detail: string) => void,
  ): Promise<SupervisorPermission> => {
    const permission = await pilotPermission(settings.home, "tunnel", note);
    if (permission === "denied") return permission;
    try {
      await assertNoPendingUpdate(settings.home);
      return permission;
    } catch (error) {
      // A pending update is a plain error. One with a code only means the Mac
      // could not look.
      return (error as NodeJS.ErrnoException).code ? "unknown" : "denied";
    }
  };
  if (!(await mayStart("Cloudflare tunnel", permitted))) return 1;
  const config = assertFriendFacing(childEnvFrom(env));
  const cloudflared = env.PILOT_CLOUDFLARED ?? process.env.PILOT_CLOUDFLARED;
  if (!cloudflared?.startsWith("/"))
    throw new Error(
      "PILOT_CLOUDFLARED must be the absolute path to cloudflared",
    );
  await ensurePrivateDir(join(settings.home, "logs"));
  const log = new RotatingLog(join(settings.home, "logs", "tunnel.log"));
  const isOrigin = () =>
    pilotApiIsOrigin(
      config.operatorPort,
      config.browserPublicOrigin!,
      config.cloudApiPort,
    );
  // Never forward friends to whatever happens to hold the port.
  if (!(await isOrigin())) {
    await log.write(
      `[${new Date().toISOString()}] tunnel not started: the pilot API is not running on this Mac\n`,
    );
    return 1; // launchd retries after its throttle interval
  }
  return supervise({
    name: "Cloudflare tunnel",
    command: cloudflared,
    args: [
      "tunnel",
      "--no-autoupdate",
      "--config",
      await writeTunnelConfig(env, settings),
      "run",
    ],
    env: childEnvFrom({}),
    secrets: secretsIn(env),
    log,
    healthy: isOrigin,
    permitted,
    sidecar: async (pid, signal) => {
      const allowedNow = async () => (await permitted()) === "allowed";
      const assertion = new KeepAwake(pid);
      const monitor = new Monitor(settings.home, settings.monitor);
      let nextHeartbeat = 0;
      const release = () => assertion.stop();
      signal.addEventListener("abort", release, { once: true });
      try {
        while (!signal.aborted) {
          const [allowed, ready, power] = await Promise.all([
            allowedNow(),
            tunnelReady(settings.metricsPort),
            powerSource(),
          ]);
          assertion.reconcile(
            !signal.aborted &&
              keepAwakeWanted({
                accessWanted: allowed,
                tunnelRunning: Boolean(pid),
                tunnelReady: ready,
                power,
              }),
          );
          if (signal.aborted) break;
          if (Date.now() >= nextHeartbeat) {
            nextHeartbeat = Date.now() + HEARTBEAT_PERIOD_MS;
            const [
              exactOrigin,
              operatorDatabaseHealthy,
              publicSessionResponseOk,
            ] =
              allowed && ready && pid
                ? await Promise.all([
                    isOrigin(),
                    databaseHealthy(settings.operatorPort),
                    publicSessionResponse(settings.publicOrigin, fetch, signal),
                  ])
                : [false, false, false];
            const positive =
              !signal.aborted &&
              positiveReachability({
                accessWanted: allowed && (await allowedNow()),
                exactOrigin,
                operatorDatabaseHealthy,
                tunnelRunning: Boolean(pid),
                tunnelReady: ready && (await tunnelReady(settings.metricsPort)),
                publicSessionResponse: publicSessionResponseOk,
              });
            if (!signal.aborted) {
              await recordReachability(settings.home, {
                mode: "vera",
                origin: config.browserPublicOrigin!,
                at: new Date().toISOString(),
                positive,
                assertion: assertion.active,
              }).catch(() => undefined);
              if (positive && !signal.aborted && (await allowedNow()))
                await monitor.ping(signal).catch(() => false);
            }
          }
          // Serialized checks; no overlapping requests or late assertion.
          if (!signal.aborted)
            await new Promise<void>((done) => {
              const finish = () => {
                clearTimeout(timer);
                signal.removeEventListener("abort", finish);
                done();
              };
              const timer = setTimeout(finish, 5000);
              signal.addEventListener("abort", finish, { once: true });
              if (signal.aborted) finish();
            });
        }
      } finally {
        assertion.stop();
        signal.removeEventListener("abort", release);
        await recordReachability(settings.home, {
          mode: "vera",
          origin: config.browserPublicOrigin!,
          at: new Date().toISOString(),
          positive: false,
          assertion: false,
        }).catch(() => undefined);
      }
    },
  });
}

async function launchctl(args: string[]) {
  await runPilotLaunchctl(args);
}
const domain = () => `gui/${process.getuid?.() ?? 0}`;
const plistPath = (job: PilotJob) => join(agentsDir, `${labelFor(job)}.plist`);
async function load(job: PilotJob) {
  if (await isLoaded(job)) return;
  await launchctl(["bootstrap", domain(), plistPath(job)]).catch(
    (error: Error) => {
      if (!/already|service already loaded|37:/iu.test(error.message))
        throw error;
    },
  );
}
async function isLoaded(job: PilotJob): Promise<boolean> {
  return runPilotLaunchctl(["print", `${domain()}/${labelFor(job)}`]).then(
    () => true,
    (error: unknown) => {
      if (checkEnvironment() && !missingService(error)) throw error;
      return false;
    },
  );
}
/** Stops a job and proves it is gone; only "was not loaded" is tolerated. */
async function unload(job: PilotJob, waitMs = 10_000) {
  try {
    await launchctl(["bootout", `${domain()}/${labelFor(job)}`]);
  } catch (error) {
    const text = String((error as { stderr?: unknown }).stderr ?? error);
    if (
      !/No such process|Could not find|not find specified service/iu.test(
        text,
      ) &&
      // A long drain: macOS stopped waiting, not stopping. The loop below decides.
      !/Operation now in progress/iu.test(text)
    )
      throw new Error(`Could not stop ${labelFor(job)}: ${text.trim()}`);
  }
  for (const until = Date.now() + waitMs; Date.now() < until;) {
    if (!(await isLoaded(job))) return;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`${labelFor(job)} is still loaded; it may still be running`);
}

async function setEnabled(job: ServiceJob, enabled: boolean) {
  await launchctl([
    enabled ? "enable" : "disable",
    `${domain()}/${labelFor(job)}`,
  ]);
}
const accessLaunchd = {
  loaded: isLoaded,
  load,
  unload: (job: PilotJob) => unload(job),
  setEnabled,
};
async function loadBackupAndDrill() {
  const refreshed = await loadSchedules({
    ...accessLaunchd,
    running: (job) =>
      runPilotLaunchctl(["print", `${domain()}/${labelFor(job)}`]).then(
        ({ stdout }) => isRunningJob(stdout),
        (error: unknown) => {
          if (checkEnvironment() && !missingService(error)) throw error;
          return false;
        },
      ),
  });
  if (!refreshed)
    process.stdout.write(
      "A backup is running, so its schedule was left as it was. Run `npm run pilot -- install --load` again when it finishes.\n",
    );
}
/** Shared services may take their whole 150 seconds, and a little more. */
const sharedLaunchd = {
  ...accessLaunchd,
  unload: (job: PilotJob) => unload(job, 170_000),
};

const pilotPermission = (
  home: string,
  job: ServiceJob,
  note?: (detail: string) => void,
) =>
  supervisorPermission(
    home,
    job,
    async () =>
      (await runPilotLaunchctl(["print-disabled", domain()], 2000)).stdout,
    readAccessIntent,
    note,
  );

async function exactOrigin(env: Record<string, string>) {
  const config = assertFriendFacing(childEnvFrom(env));
  return pilotApiIsOrigin(
    config.operatorPort,
    config.browserPublicOrigin!,
    config.cloudApiPort,
  );
}

async function launchdSettings(
  { envFile, env, settings, shared }: Loaded,
  nodePath: string,
) {
  assertFriendFacing(childEnvFrom(env));
  const cloudflared =
    env.PILOT_CLOUDFLARED ??
    (await run("/usr/bin/which", ["cloudflared"])
      .then((r) => r.stdout.trim())
      .catch(() => ""));
  if (!cloudflared)
    throw new Error(
      "cloudflared not found: install it or set PILOT_CLOUDFLARED",
    );
  const launchd = {
    nodePath,
    envFile,
    logDir: join(settings.home, "logs"),
    path: [
      env.PILOT_PG_BIN,
      dirname(nodePath),
      "/usr/local/bin",
      "/opt/homebrew/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]
      .filter(Boolean)
      .join(":"),
    cloudflaredPath: cloudflared,
    backupHour: Number(env.PILOT_BACKUP_HOUR ?? 3),
    drillWeekday: Number(env.PILOT_DRILL_WEEKDAY ?? 0),
    ...(shared && { shared: true }),
  };
  return launchd;
}

/** Shared operations use only this; the design is in 287-front-door.md. */
export async function sharedContext(
  loaded: SharedLoaded,
): Promise<SharedHostContext> {
  const { settings, shared } = loaded;
  if (settings.transcriptionEnabled) {
    // The worker has its own settings; refuse before anything is stopped.
    const { pilotProducerSubject } = await import("./worker.ts");
    pilotProducerSubject(
      assertFriendFacing(childEnvFrom(loaded.env)),
      settings.producerSubject,
    );
  }
  await ensurePrivateDir(join(settings.home, "logs"));
  const launchd = await launchdSettings(
    loaded,
    await stablePilotNode(repoRoot),
  );
  return {
    settings,
    shared,
    authoringHome: homedir(),
    launchd: sharedLaunchd,
    writePlists: (record) => writeSharedPlists(launchd, record),
    waitForApi: (commit, timeoutMs) =>
      waitForPilotRelease(settings, commit, timeoutMs),
    log: (line) => process.stdout.write(`${line}\n`),
    ...(loaded.env.PILOT_START_TIMEOUT_MS && {
      startTimeoutMs: Number(loaded.env.PILOT_START_TIMEOUT_MS),
    }),
  };
}

/** Always computed from what is open, so a rollback just writes them again. */
async function writeSharedPlists(
  launchd: Omit<LaunchdSettings, "repoRoot" | "liveBackup">,
  record: SharedRecord,
) {
  const check = checkEnvironment();
  const repoRoot = record.roots.research;
  const liveBackup = await backsUpLive(repoRoot, true);
  for (const job of [...PILOT_JOBS, ...SHARED_JOBS]) {
    const contents = renderPlist(job, {
      ...launchd,
      repoRoot,
      liveBackup,
    });
    if (check) await check.writePlist(job, contents);
    else await writeAtomicFile(plistPath(job), contents, 0o644);
  }
}

/** Build both `main` branches; Authoring's from its own checkout. */
async function stagePair(loaded: SharedLoaded): Promise<StagedPair> {
  const node = await stablePilotNode(repoRoot);
  const { home } = loaded.settings;
  const authoring = await stagePilotRelease(
    loaded.shared.authoringRepo,
    home,
    node,
    "authoring",
  );
  const research = await stagePilotRelease(
    repoRoot,
    home,
    node,
    "research",
    undefined,
    loaded.env.VITE_RESEARCH_HELP,
  );
  await assertReleasesLoad({ research, authoring }, node);
  return { research, authoring };
}

/** A release whose start command cannot even load is found while the old pair
 * still runs. */
async function assertReleasesLoad(pair: StagedPair, node: string) {
  for (const [name, root, script] of [
    ["Research", pair.research.root, "apps/cloud-api/src/shared-main.ts"],
    [
      "Authoring",
      pair.authoring.root,
      "packages/project-service-host/src/serve-shared.ts",
    ],
  ] as const)
    await run(node, ["--import", "tsx", join(root, script), "--check"], {
      cwd: root,
      env: childEnvFrom({}),
      timeout: 120_000,
    }).catch((error: { stderr?: string }) => {
      const why = error.stderr?.trim().slice(-500);
      throw new Error(
        `The new ${name} release does not load; nothing changed.${why ? "\n" + why : ""}`,
      );
    });
}

export const rehearsal = (loaded: SharedLoaded, database: string) => {
  const bin = loaded.env.PILOT_PG_BIN;
  if (!bin) throw new Error("PILOT_PG_BIN is required for the rehearsal");
  return (from: ReleasePair | undefined, to: ReleasePair) =>
    rehearseReleases(loaded.shared, bin, database, from, to);
};

const reportStart = (problems: readonly string[]) => {
  for (const problem of problems) process.stderr.write(`${problem}\n`);
  return problems.length ? 1 : 0;
};

async function sharedBackupCommand(
  loaded: SharedLoaded,
  drill: boolean,
): Promise<number> {
  const context = await sharedContext(loaded);
  let problems: string[] = [];
  let result;
  try {
    // One attempt at a drill: a failure has already put both services back, or
    // says that it could not, and a second drain would only hide the first
    // reason. A backup closes nothing, so it is tried again like any other.
    result = await runBackup(loaded.settings, new Date(), {
      retry: !drill,
      // Both start at the same minute once a week, or together on wake.
      waitForLockMs: 10 * 60_000,
      take: async () => {
        if (!drill) return sharedLiveBackup(context);
        const taken = await sharedDrill(context);
        ({ problems } = taken);
        return taken;
      },
    });
  } catch (error) {
    if (drill)
      await recordRun(
        loaded.settings,
        "drill",
        { ok: false, message: String((error as Error).message) },
        new Date(),
      );
    throw error;
  }
  if (drill)
    await recordRun(
      loaded.settings,
      "drill",
      { ok: true, detail: { backup: result.name, bytes: result.bytes } },
      new Date(),
    );
  process.stdout.write(
    `Backup ${result.name} (${result.bytes} bytes) of Research and Authoring verified at ${loaded.settings.destination}; pruned ${result.pruned.length}.${drill ? " It was restored into a throwaway database and compared row by row." : ""}\n`,
  );
  return reportStart(problems);
}

function parseOwners(rest: string[]): Record<string, string> | undefined {
  const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
  const owners: Record<string, string> = {};
  for (let at = 0; at < rest.length; at += 2) {
    const match = new RegExp(`^(${uuid})=(${uuid})$`, "u").exec(
      rest[at + 1] ?? "",
    );
    if (rest[at] !== "--owner" || !match)
      throw new Error("Usage: restore OPERATION [--owner PROJECT=USER]");
    owners[match[1]!] = match[2]!;
  }
  return Object.keys(owners).length ? owners : undefined;
}

async function install(flags: Set<string>) {
  const context = await loadEnv();
  await assertNoPendingUpdate(context.settings.home);
  if (isShared(context)) return installShared(context, flags);
  const release = await activeRelease(context.settings.home);
  const root = release?.root ?? repoRoot;
  const launchd = {
    ...(await launchdSettings(
      context,
      release ? await stablePilotNode(repoRoot) : process.execPath,
    )),
    repoRoot: root,
    liveBackup: await backsUpLive(root),
  };
  if (flags.has("--dry-run")) {
    for (const job of PILOT_JOBS)
      process.stdout.write(
        `--- ${plistPath(job)}\n${renderPlist(job, launchd)}`,
      );
    return;
  }
  const plists = PILOT_JOBS.map((job) => ({
    job,
    contents: renderPlist(job, launchd),
  }));
  await withAccessLock(context.settings.home, async () => {
    await assertNoPendingUpdate(context.settings.home);
    if ((await activeRelease(context.settings.home))?.root !== release?.root)
      throw new Error("Pilot release changed; retry install.");
    const intent = await initializeAccessIntent(
      context.settings.home,
      accessLaunchd,
      {
        adoptOpen: flags.has("--adopt-open"),
        checkOrigin: () => exactOrigin(context.env),
        log: (line) => process.stdout.write(line + "\n"),
      },
    );
    await ensurePrivateDir(launchd.logDir);
    // Close overrides before writing the new plists, including legacy installs.
    if (!intent.tunnel) await disableAccessJob(accessLaunchd, "tunnel");
    if (!intent.api || !context.settings.transcriptionEnabled)
      await disableAccessJob(accessLaunchd, "worker");
    if (!intent.api) await disableAccessJob(accessLaunchd, "api");
    // Shared mode was prepared and never opened: take its two entries away.
    for (const job of SHARED_JOBS) {
      if (!(await pathExists(plistPath(job))) && !(await isLoaded(job)))
        continue;
      await disableAccessJob(accessLaunchd, job);
      await rm(plistPath(job), { force: true });
    }
    for (const { job, contents } of plists)
      await writeAtomicFile(plistPath(job), contents, 0o644);
    process.stdout.write(`Wrote LaunchAgents to ${agentsDir}.\n`);
    if (!launchd.liveBackup)
      process.stdout.write(
        "The installed release pauses saving during a backup, so backups stay nightly. Run `npm run pilot -- update` for hourly backups.\n",
      );
    if (flags.has("--load")) {
      await changeAccess(context.settings.home, accessLaunchd, "start");
      if (context.settings.transcriptionEnabled)
        await enableAccessJob(accessLaunchd, "worker");
      await loadBackupAndDrill();
    } else if (intent.api) await setEnabled("api", true);
    if (intent.tunnel) await setEnabled("tunnel", true);
  });
}

async function installShared(context: SharedLoaded, flags: Set<string>) {
  const { settings, record } = context;
  if (!record)
    throw new Error(
      "The shared catalog has never been opened, so there is nothing to install yet. The cutover runs `shared-activate` first.",
    );
  const node = await stablePilotNode(repoRoot);
  if (flags.has("--dry-run")) {
    const launchd = {
      ...(await launchdSettings(context, node)),
      repoRoot: record.roots.research,
      liveBackup: await backsUpLive(record.roots.research, true),
    };
    for (const job of [...PILOT_JOBS, ...SHARED_JOBS])
      process.stdout.write(
        `--- ${plistPath(job)}\n${renderPlist(job, launchd)}`,
      );
    return;
  }
  if (flags.has("--adopt-open"))
    throw new Error("--adopt-open is only for the first standalone install");
  await withAccessLock(settings.home, async () => {
    await assertNoSharedOperation(settings.home);
    await initializeAccessIntent(settings.home, accessLaunchd, {
      log: (line) => process.stdout.write(line + "\n"),
    });
    await (await sharedContext(context)).writePlists(record);
    process.stdout.write(`Wrote LaunchAgents to ${agentsDir}.\n`);
    if (flags.has("--load")) {
      await changeAccess(settings.home, accessLaunchd, "start");
      await enableSharedServices(context);
      await loadBackupAndDrill();
    }
  });
}

async function enableSharedServices({ settings }: Loaded) {
  for (const job of SHARED_JOBS) await enableAccessJob(accessLaunchd, job);
  if (settings.transcriptionEnabled)
    await enableAccessJob(accessLaunchd, "worker");
  else await disableAccessJob(accessLaunchd, "worker");
}

/** Research and its worker are already stopped; the broker goes last. */
async function disableSharedServices() {
  for (const job of ["authoring", "broker"] as const)
    await disableAccessJob(sharedLaunchd, job);
}

/** While an operation runs, both services are closed anyway. Save the consent
 * and close the tunnel now; the operation reads it before it starts anything. */
async function closeDuringOperation(
  { settings }: Loaded,
  command: "stop" | "disconnect",
) {
  const { intent } = await readAccessIntent(settings.home);
  await setEnabled("tunnel", false);
  await writeAccessIntent(settings.home, {
    version: 1,
    api: command === "disconnect" && intent.api,
    tunnel: false,
  });
  await unload("tunnel");
}

/**
 * Renders cloudflared.yml from the validated env. run-tunnel calls this on
 * every start, so the tunnel can never follow a stale saved file to a port
 * other than the pilot's own.
 */
async function writeTunnelConfig(
  env: Record<string, string>,
  settings: { home: string; metricsPort: number },
): Promise<string> {
  const config = assertFriendFacing({ PATH: process.env.PATH ?? "", ...env });
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is required in the pilot env file`);
    return value;
  };
  const text = renderTunnelConfig({
    tunnelId: need("PILOT_TUNNEL_ID"),
    credentialsFile: need("PILOT_TUNNEL_CREDENTIALS"),
    hostname: new URL(config.browserPublicOrigin!).hostname,
    originPort: config.cloudApiPort,
    operatorPort: config.operatorPort,
    metricsPort: settings.metricsPort,
  });
  const path = join(settings.home, "cloudflared.yml");
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, text, { mode: 0o600 });
  await rename(temp, path);
  return path;
}

async function tunnelConfig() {
  const { env, settings } = await loadEnv();
  const path = await writeTunnelConfig(env, settings);
  process.stdout.write(`Wrote ${path}\n`);
}

async function backupKey(action: string | undefined) {
  const { settings } = await loadEnv();
  if (action === "create") {
    await ensurePrivateDir(dirname(settings.keyFile));
    await createKeyFile(settings.keyFile);
    process.stdout.write(
      `Created ${settings.keyFile}.\nNow run \`npm run pilot -- backup-key show\` and save the key in your password manager.\nWithout it, no backup can ever be restored if this Mac is lost.\n`,
    );
  } else if (action === "show") {
    const key = await readKeyFile(settings.keyFile);
    process.stdout.write(
      `Backup key (store in your password manager, never in the backup folder):\n${key.toString("base64")}\nFingerprint: ${keyId(key).toString("hex")}\n`,
    );
  } else if (action === "fingerprint") {
    process.stdout.write(
      `${keyId(await readKeyFile(settings.keyFile)).toString("hex")}\n`,
    );
  } else throw new Error("Usage: backup-key create|show|fingerprint");
}

async function check() {
  const loaded = await loadEnv();
  const { env, settings } = loaded;
  const release = isShared(loaded)
    ? loaded.record && { root: loaded.record.roots.research }
    : await activeRelease(settings.home);
  const results: Array<[string, () => Promise<unknown>]> = [
    [
      "Pilot settings are valid (production, Mac pilot, VERA browser sign-in)",
      async () => assertFriendFacing({ PATH: process.env.PATH ?? "", ...env }),
    ],
    [
      "Website is built",
      () => access(join(release?.root ?? repoRoot, "dist/web/index.html")),
    ],
    [
      "pg_dump, pg_restore and psql are available",
      () =>
        Promise.all(
          ["pg_dump", "pg_restore", "psql"].map((tool) =>
            run(tool, ["--version"]),
          ),
        ),
    ],
    ["Backup key is private and valid", () => readKeyFile(settings.keyFile)],
    [
      `Backup destination exists (${destinationKind(settings.destination)})`,
      () => access(settings.destination),
    ],
    ...(isShared(loaded)
      ? sharedChecks(loaded)
      : [
          [
            "Restore drill database role is configured",
            async () => {
              if (!settings.drillPgUrl)
                throw new Error("PILOT_DRILL_PG_URL missing");
            },
          ] as [string, () => Promise<unknown>],
        ]),
  ];
  if (settings.transcriptionEnabled)
    results.push([
      "Local transcription identity and tools",
      async () => {
        const { checkPilotTools, pilotProducerSubject } =
          await import("./worker.ts");
        const config = assertFriendFacing(childEnvFrom(env));
        pilotProducerSubject(config, settings.producerSubject);
        await checkPilotTools(config);
      },
    ]);
  let failed = 0;
  for (const [label, test] of results) {
    try {
      await test();
      process.stdout.write(`ok    ${label}\n`);
    } catch (error) {
      failed++;
      process.stdout.write(
        `FAIL  ${label}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
  return failed === 0 ? 0 : 1;
}

function sharedChecks({
  shared,
  env,
  record,
}: SharedLoaded): Array<[string, () => Promise<unknown>]> {
  return [
    [
      "Shared secrets are private and valid",
      async () => {
        const problems: string[] = [];
        for (const name of [
          "research.password",
          "authoring.password",
          "broker.password",
          "maintenance.password",
          "operator.password",
          "front-door.secret",
        ] as const)
          await readSharedSecret(shared, name).catch((error: unknown) =>
            problems.push(
              ...(error instanceof SharedRefusal
                ? error.problems
                : [String(error)]),
            ),
          );
        await intakeTokenFile(shared).catch((error: unknown) =>
          problems.push(String((error as Error).message)),
        );
        if (problems.length) throw new Error(problems.join("; "));
      },
    ],
    [
      "PostgreSQL refuses a wrong password",
      () => assertPasswordsAreChecked(shared),
    ],
    [
      "PostgreSQL programs for the update rehearsal are present",
      async () => {
        if (!env.PILOT_PG_BIN) throw new Error("PILOT_PG_BIN missing");
        for (const tool of ["initdb", "pg_ctl"])
          await access(join(env.PILOT_PG_BIN, tool));
      },
    ],
    [
      "The opened releases are present and match",
      async () => {
        if (!record) throw new Error("the shared catalog was never opened");
        const problems = await versionProblems(record);
        if (problems.length) throw new Error(problems.join("; "));
      },
    ],
  ];
}

export function parseProjectExportArgs(args: string[]): [string, string] {
  if (args.length !== 2)
    throw new Error(
      "Usage: npm run pilot -- export-project PROJECT_UUID /absolute/parent",
    );
  const projectId = projectExportId(args[0]!);
  const destination = args[1]!;
  if (!isAbsolute(destination) || /[\u0000-\u001f\u007f]/u.test(destination))
    throw new Error(
      "Choose an absolute export parent directory without control characters",
    );
  return [projectId, destination];
}

const RESTORE_EFFECTS =
  "Unanswered invitations were cancelled, open joining is off, and everyone signs in again and pairs Chrome and build agents again.";

/** The journal holds an account's id, never its sign-in name. */
const warnUnknownAccounts = (ids: readonly string[]) => {
  if (ids.length)
    process.stderr.write(
      `${ids.length} account(s) were made after this backup, and removed from a project or shut out since. The restored copy has never heard of them, so they could register again, and could join a project that is open to join. The journal does not record invitations, so first check that none of them was invited back or is still in another project. Then disable the others in Cognito and reconcile VERA admission.\n`,
    );
};

const LOST_USAGE =
  "Usage: restore-lost /absolute/backup.verabk (--journal /absolute/old-second-journal-folder | --journal-snapshot | --journal-lost) [--confirm FINGERPRINT --old-host-stopped --owner PROJECT=USER|nobody … --keep USER … --shut-out USER …]";

export function parseLostArgs(
  args: readonly string[],
): Omit<LostInput, "releasesFor" | "journalKey"> {
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
  const bad = () => new Error(LOST_USAGE);
  const [file, ...rest] = args;
  if (!file || !isAbsolute(file)) throw bad();
  const owners: Record<string, string> = {};
  const keep: string[] = [];
  const shutOut: string[] = [];
  let journal: string | undefined;
  let confirm: string | undefined;
  let oldHostStopped = false;
  for (let at = 0; at < rest.length; at++) {
    const flag = rest[at];
    if (flag === "--old-host-stopped") {
      oldHostStopped = true;
      continue;
    }
    if (flag === "--journal-lost" || flag === "--journal-snapshot") {
      if (journal) throw bad();
      journal = flag.slice("--journal-".length);
      continue;
    }
    const value = rest[++at] ?? "";
    if (flag === "--journal" && isAbsolute(value) && !journal) journal = value;
    else if (flag === "--confirm" && /^[0-9a-f]{16}$/u.test(value) && !confirm)
      confirm = value;
    else if (flag === "--keep" && uuid.test(value)) keep.push(value);
    else if (flag === "--shut-out" && uuid.test(value)) shutOut.push(value);
    else if (flag === "--owner") {
      const [project = "", user = "", ...more] = value.split("=");
      if (
        more.length ||
        !uuid.test(project) ||
        !(user === "nobody" || uuid.test(user)) ||
        owners[project]
      )
        throw bad();
      owners[project] = user;
    } else throw bad();
  }
  if (!journal) throw bad();
  return {
    file,
    journal,
    oldHostStopped,
    owners,
    keep,
    shutOut,
    ...(confirm && { confirm }),
  };
}

/** Names come from the restored copy, so control characters are not repeated. */
const plain = (text: string) =>
  text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");

export function formatLostReport(report: LostReport): string {
  const { projects, accounts, journal } = report;
  const nameOf = (id: string | null) => {
    const account = accounts.find((a) => a.id === id);
    return account ? `${plain(account.name)} (${id})` : (id ?? "nobody");
  };
  const changes = journal === "lost" ? [] : journal.later;
  const later = changes.flatMap(({ actions }) => actions);
  const deleted = deletedSince(changes);
  const fate = ({
    id,
    state,
    owner,
    members,
  }: LostReport["projects"][number]) => {
    if (state === "closed")
      return "DELETED before this backup. It stays closed.";
    const people = `Owner ${nameOf(owner)}, ${members} member(s)`;
    const since = deleted.get(id);
    if (!since) return people;
    return since.confirmed
      ? `${people}. DELETED since: it will be closed for good and needs no --owner.`
      : `${people}. PERHAPS DELETED since: the journal does not say whether it finished. It will be left shut with nobody in it, not closed, and needs no --owner.`;
  };
  return [
    `Backup taken: ${report.takenAt ?? "unknown"}. Everything saved after that is lost.`,
    `Made by Research ${report.releases.research} and Authoring ${report.releases.authoring}.`,
    ...(report.newerBackups.length
      ? [
          "NEWER backups are in the same folder:",
          ...report.newerBackups.map((name) => `  ${name}`),
        ]
      : journal === "lost"
        ? []
        : ["No newer backup was found in the same folder."]),
    ...(report.otherBackups.length
      ? [
          "OTHER backups are in the same folder. Without the journal, only looking at each one tells when it was taken:",
          ...report.otherBackups.map((name) => `  ${name}`),
        ]
      : []),
    journal === "lost"
      ? "Journal: LOST. Nobody can tell who was removed, shut out, or which project was deleted since. A project deleted after this backup opens again for the Owner you name: answer =nobody for any that was."
      : `Journal: last changed ${journal.changedAt}, with ${later.length} later removal(s) and role change(s). Check that this is the newest copy of it.`,
    ...(journal !== "lost" && journal.snapshot
      ? [
          `It was read from the iCloud snapshot ${journal.snapshot.file}, made ${journal.snapshot.madeAt}. Anything decided after that is UNKNOWN: removals and deleted projects may be missing. Use --keep or --shut-out for every account, and =nobody for every project you are not sure still exists.`,
          ...journal.snapshot.unfinished.map(
            (name) =>
              `WARNING: ${name} never finished. It was not used. If it belongs to the lost Mac, a newer change was being copied and is missing here.`,
          ),
        ]
      : []),
    ...later.map(
      ({ action: a }) =>
        `  ${a.kind}: ${nameOf(a.user)}${"project" in a ? ` in project ${a.project}` : ""}${a.kind === "member-role" ? `, now ${a.nextRole}` : ""}`,
    ),
    "Projects, and their Owner when the backup was made:",
    ...projects.map(
      (p) =>
        `  ${p.id}  "${plain(p.name)}"${p.kind === "personal" ? " (private)" : ""}${p.state === "archived" ? " (archived)" : ""}  ${fate(p)}`,
    ),
    "Accounts:",
    ...accounts.map(
      (a) =>
        `  ${a.id}  ${plain(a.handle)}  ${plain(a.name)}${a.disabled ? "  (shut out)" : ""}`,
    ),
    `Fingerprint: ${report.fingerprint}`,
    "",
  ].join("\n");
}

/** The exact pair that made the backup: already built here, or built again. */
async function releasesFor(
  loaded: SharedLoaded,
  commits: ReleasePair,
): Promise<StagedPair> {
  const { home } = loaded.settings;
  const releases = join(home, "releases");
  const node = await stablePilotNode(repoRoot);
  const folders = await readdir(releases).catch(() => [] as string[]);
  const find = async (product: "research" | "authoring") => {
    for (const name of folders) {
      const root = join(releases, name);
      if (
        (await readReleaseCommit(root).catch(() => undefined)) ===
          commits[product] &&
        (await hostContract(root, product)) !== undefined
      )
        return { root, commit: commits[product] };
    }
    return stagePilotRelease(
      product === "research" ? repoRoot : loaded.shared.authoringRepo,
      home,
      node,
      product,
      commits[product],
      product === "research" ? loaded.env.VITE_RESEARCH_HELP : undefined,
    );
  };
  const pair = {
    research: await find("research"),
    authoring: await find("authoring"),
  };
  await assertReleasesLoad(pair, node);
  return pair;
}

/** Research is the release that runs today; Authoring is built from its main. */
async function stagedForActivation(loaded: SharedLoaded): Promise<StagedPair> {
  const { home } = loaded.settings;
  const research = await activeRelease(home);
  if (!research || research.root !== repoRoot)
    throw new Error(
      "Run shared-activate from the active Research release folder (see state/release.json).",
    );
  const node = await stablePilotNode(repoRoot);
  const prepared = loaded.env.PILOT_AUTHORING_RELEASE;
  const commit = prepared && (await readReleaseCommit(prepared));
  if (checkEnvironment() && !commit)
    throw new Error("Mac check requires an already prepared Authoring release");
  const authoring = commit
    ? { root: prepared, commit }
    : await stagePilotRelease(
        loaded.shared.authoringRepo,
        home,
        node,
        "authoring",
      );
  await assertReleasesLoad({ research, authoring }, node);
  return { research, authoring };
}

async function restoreMacCheckHost(check: CheckScratch) {
  const transfer = await takeLostHost(check);
  const home = join(check.root, "pilot");
  const sharedEnv = join(home, "shared.env");
  if ((await realpath(sharedEnv)) !== sharedEnv)
    throw new Error("Mac check refused: foreign recovery settings");
  const loaded = await requireShared();
  const { settings, shared, env } = loaded;
  const snapshot = transfer.snapshot;
  const cloud = shared.journalSnapshot?.rehearsal;
  if (
    Boolean(snapshot) !== Boolean(cloud) ||
    settings.keyFile !== transfer.keyFile ||
    settings.destination !== (cloud?.folder ?? join(check.root, "backups")) ||
    settings.objectRoot !== join(check.root, "objects") ||
    shared.journalPrimary !== join(check.root, "journal") ||
    shared.journalSecond !==
      (cloud ? join(check.root, "journal-second") : secondJournalPath(check)) ||
    Boolean(shared.journalSnapshot) !== Boolean(cloud) ||
    shared.secretsDir !== join(check.root, "secrets") ||
    shared.assetsRoot !== join(check.root, "assets") ||
    shared.countdownRoot !== join(check.root, "countdowns") ||
    shared.operatorLogin !== "operator" ||
    env.PILOT_PG_BIN !== join(check.root, "bin") ||
    env.DATA_DIR !== join(check.root, "data") ||
    env.PILOT_CLOUDFLARED !== "/bin/false" ||
    [
      settings.publicPort,
      settings.operatorPort,
      settings.metricsPort,
      Number(env.PILOT_OWNER_PORT),
      shared.authoringPort,
      shared.pgPort,
    ].some((port, index) => port !== checkPortsList[index])
  )
    throw new Error(
      "Mac check refused: recovery settings differ from the synthetic lab",
    );
  for (const path of [
    settings.destination,
    settings.objectRoot,
    shared.journalPrimary,
    shared.journalSecond,
    shared.secretsDir,
    shared.assetsRoot,
    shared.countdownRoot,
    env.PILOT_PG_BIN,
  ])
    if ((await realpath(path)) !== path)
      throw new Error("Mac check refused: recovery path resolves elsewhere");
  const admin = await connectOperator(shared, "postgres");
  try {
    const { rows } = await admin.query<{ id: string }>(
      "SELECT system_identifier::text AS id FROM pg_control_system()",
    );
    if (rows[0]?.id !== transfer.newSystem)
      throw new Error(
        "Mac check refused: recovery requires a different PostgreSQL system",
      );
  } finally {
    admin.release();
  }
  const exactRelease = async (product: "research" | "authoring") => {
    const commit = transfer.releases[product];
    const root = join(home, "releases", `${commit.slice(0, 12)}-${product}`);
    if (
      (await realpath(root)) !== root ||
      (await readReleaseCommit(root)) !== commit
    )
      throw new Error(
        "Mac check refused: recovery release differs from the pinned pair",
      );
    await verifyReleaseLinks(root);
    return { root, commit };
  };
  const pair = {
    research: await exactRelease("research"),
    authoring: await exactRelease("authoring"),
  };
  const context = await sharedContext(loaded);
  const input: LostInput = {
    file: transfer.file,
    journal: snapshot ? "snapshot" : transfer.journal,
    oldHostStopped: false,
    owners: { [transfer.kept]: transfer.owner },
    keep: [],
    shutOut: [],
    journalKey: randomBytes(32),
    async releasesFor(requested) {
      if (
        requested.research !== pair.research.commit ||
        requested.authoring !== pair.authoring.commit
      )
        throw new Error(
          "Mac check refused: backup requested different releases",
        );
      return pair;
    },
  };
  if (snapshot) {
    const stale = await restoreLost(context, {
      ...input,
      file: snapshot.stale,
    });
    if (
      stale.opened ||
      stale.report.journal === "lost" ||
      !stale.report.journal.snapshot ||
      deletedSince(stale.report.journal.later).has(transfer.closed) ||
      !lostChoiceProblems(stale.report, input).some(
        (problem) =>
          problem.includes(transfer.closed) &&
          problem.includes("needs --owner"),
      )
    )
      throw new Error(
        "Mac check refused: stale snapshot did not require later decisions",
      );
  }
  const preview = await restoreLost(context, input);
  const { report } = preview;
  if (
    preview.opened ||
    report.releases.research !== pair.research.commit ||
    report.releases.authoring !== pair.authoring.commit ||
    report.journal === "lost" ||
    !deletedSince(report.journal.later).get(transfer.closed)?.confirmed ||
    (snapshot &&
      (!report.journal.snapshot ||
        !report.journal.later.some(
          ({ confirmed, actions }) =>
            confirmed &&
            actions.some(
              ({ action }) =>
                action.kind === "member-remove" &&
                action.project === transfer.kept &&
                action.user === snapshot.removed,
            ),
        ))) ||
    report.projects.length !== 2 ||
    !report.projects.some(({ id }) => id === transfer.kept) ||
    !report.projects.some(({ id }) => id === transfer.closed)
  )
    throw new Error(
      "Mac check refused: recovery preview differs from the synthetic fixture",
    );
  const restored = await restoreLost(context, {
    ...input,
    oldHostStopped: true,
    confirm: report.fingerprint,
    keep: snapshot ? [snapshot.removed] : [],
  });
  const warnings = restored.problems.filter(
    (problem) => !/^The (backup|drill) schedule is not loaded\./u.test(problem),
  );
  if (!restored.opened || warnings.length)
    throw new Error(
      "Mac check recovery did not reopen both apps. " + warnings.join(" "),
    );
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const flags = new Set(rest.filter((arg) => arg.startsWith("--")));
  if (command === "mac-check-restore-lost") {
    const check = checkEnvironment();
    if (!check || rest.length)
      throw new Error(
        "Mac check refused: recovery requires its own run and takes no arguments",
      );
    return restoreMacCheckHost(check);
  }
  if (
    checkEnvironment() &&
    ![
      "run-api",
      "run-worker",
      "run-broker",
      "run-authoring",
      "install",
      "start",
      "stop",
      "shared-activate",
      "shared-recover",
      "status",
      "backup",
      "drill",
      "restore",
      "update",
    ].includes(command ?? "")
  )
    throw new Error("Mac check refused: command is outside the rehearsal");
  switch (command) {
    case "run-worker": {
      const loaded = await loadEnv();
      const { env, settings } = loaded;
      if (
        !settings.transcriptionEnabled ||
        (await pilotPermission(settings.home, "worker")) !== "allowed"
      )
        return 1;
      // Speech tools inherit this, so the website stays responsive beside them.
      setPriority(osConstants.priority.PRIORITY_BELOW_NORMAL);
      const config = assertFriendFacing(childEnvFrom(env));
      const allowedToClaim = async () => {
        await assertNoPendingUpdate(settings.home);
        // In shared mode prepareStart has already matched release and folder.
        const release = isShared(loaded)
          ? undefined
          : await activeRelease(settings.home);
        if (release && release.root !== repoRoot) return false;
        const pending = await access(pendingReleasePath(repoRoot)).then(
          () => true,
          (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
        );
        return (
          !pending &&
          (await pilotPermission(settings.home, "worker")) === "allowed"
        );
      };
      const infrastructure = isShared(loaded)
        ? infrastructureOf(
            loaded.shared,
            await prepareStart(loaded.shared, "worker", repoRoot),
          )
        : undefined;
      const { runPilotWorker } = await import("./worker.ts");
      try {
        await runPilotWorker(
          config,
          settings.producerSubject,
          settings.home,
          allowedToClaim,
          infrastructure,
        );
      } catch {
        throw new Error(
          "Pilot worker failed to start. Check the Producer, database and local provider settings.",
        );
      }
      return 0;
    }
    case "test-email": {
      if (rest.length || !process.stdin.isTTY)
        throw new Error("Run npm run pilot -- test-email in a terminal.");
      const mail = smtpRegistrationMail(
        await readPrivateEnvFile(process.env.PILOT_ENV_FILE ?? defaultEnvFile),
      );
      if (!mail)
        throw new Error(
          "Set VERA_SMTP_ADDRESS and VERA_SMTP_APP_PASSWORD in the private pilot.env.",
        );
      const terminal = createInterface({
        input: process.stdin,
        terminal: true,
      });
      try {
        process.stderr.write(
          "Enter the VERA account owner’s email address (input hidden): ",
        );
        const to = await terminal.question("");
        process.stderr.write("\n");
        await mail.send({
          id: randomBytes(16).toString("hex"),
          to,
          subject: "VERA test email",
          text: "VERA can send email from the pilot Mac.",
        });
        process.stdout.write("The mail server accepted the test email.\n");
      } finally {
        terminal.close();
      }
      return 0;
    }
    case "run-api":
      return runApi();
    case "run-tunnel":
      return runTunnel();
    case "run-authoring":
      return runAuthoring();
    case "run-broker":
      return runBroker();
    case "list-projects": {
      if (rest.length !== 0)
        throw new Error("Usage: npm run pilot -- list-projects");
      const { settings } = await loadEnv();
      await assertNoPendingUpdate(settings.home);
      try {
        const projects = await listExportProjects(settings);
        process.stdout.write(`${JSON.stringify(projects, null, 2)}\n`);
      } catch {
        throw new Error("Could not read the pilot project list.");
      }
      return 0;
    }
    case "export-project": {
      const [projectId, destination] = parseProjectExportArgs(rest);
      const { settings } = await loadEnv();
      await assertNoPendingUpdate(settings.home);
      try {
        const { folder, counts } = await exportProject(
          settings,
          projectId,
          destination,
        );
        const summary = Object.entries(counts)
          .map(([key, count]) => `${key}: ${count}`)
          .join(", ");
        process.stdout.write(
          `Unencrypted project export complete at ${JSON.stringify(folder)}. ${summary}.\n`,
        );
      } catch {
        // Database and object-store failures can contain private paths or keys.
        throw new Error(
          "Project export failed. Check the project, destination, pilot database and retained pictures. Only folders with COMPLETE are finished.",
        );
      }
      return 0;
    }
    case "backup": {
      const loaded = await loadEnv();
      const { settings } = loaded;
      await assertNoPendingUpdate(settings.home);
      if (isShared(loaded)) return sharedBackupCommand(loaded, false);
      if (flags.has("--offline") && (await isLoaded("worker")))
        throw new Error("Stop the transcription worker before offline backup.");
      const result = await runBackup(settings, new Date(), {
        offline: flags.has("--offline"),
      });
      process.stdout.write(
        `Backup ${result.name} (${result.bytes} bytes) verified at ${settings.destination}; pruned ${result.pruned.length}.\n`,
      );
      return 0;
    }
    case "drill": {
      const loaded = await loadEnv();
      const { settings } = loaded;
      await assertNoPendingUpdate(settings.home);
      if (isShared(loaded)) return sharedBackupCommand(loaded, true);
      const result = await runRestoreDrill(settings);
      process.stdout.write(
        `Restore drill passed for ${result.backup}. Library audio files checked: ${result.audioFilesChecked}. Disposable database removed.\n`,
      );
      return 0;
    }
    case "recover": {
      const [file, objectRoot] = rest.filter((arg) => !arg.startsWith("--"));
      if (!file || !objectRoot)
        throw new Error(
          "Usage: recover /absolute/backup.verabk /absolute/new-empty-object-folder",
        );
      const loaded = await loadEnv();
      if (isShared(loaded))
        throw new Error(
          "The shared catalog is restored with `restore OPERATION`; `recover` would bring back half of it.",
        );
      const { settings } = loaded;
      const result = await recoverBackup(settings, file, objectRoot);
      process.stdout.write(
        `Recovered and verified into database ${result.database} and ${result.objectRoot}.\nFollow "Disaster recovery" in docs/operations/mac-pilot-hosting.md to switch over.\n`,
      );
      return 0;
    }
    case "restore": {
      const loaded = await requireShared();
      const [operation, ...options] = rest;
      if (!operation || operation.startsWith("--"))
        throw new Error("Usage: restore OPERATION [--owner PROJECT=USER]");
      const owners = parseOwners(options);
      const { restored, problems } = await sharedRestore(
        await sharedContext(loaded),
        operation,
        owners,
      );
      process.stdout.write(
        `Restored. ${restored.replayed.length} later membership change(s) were applied again. ${RESTORE_EFFECTS}\n`,
      );
      warnUnknownAccounts(restored.unknownAccounts);
      return reportStart(problems);
    }
    case "restore-lost": {
      const loaded = await requireShared();
      const choices = parseLostArgs(rest);
      const { report, opened, problems } = await restoreLost(
        await sharedContext(loaded),
        {
          ...choices,
          releasesFor: (commits) => releasesFor(loaded, commits),
          journalKey: randomBytes(32),
        },
      );
      process.stdout.write(formatLostReport(report));
      process.stdout.write(
        opened
          ? `Restored as a new installation. Only the Owners you named can get in; invite everyone else again. ${RESTORE_EFFECTS} Take a backup now.\n`
          : "This backup restores. Nothing is open: the copy was removed again, and both services stay stopped. Repeat with --confirm, --old-host-stopped and an --owner for every project.\n",
      );
      warnUnknownAccounts(report.unknownAccounts);
      return reportStart(problems);
    }
    case "shared-recover": {
      const { problems } = await recoverShared(
        await sharedContext(await requireShared()),
      );
      process.stdout.write("Recovery finished. Check `status`.\n");
      return reportStart(problems);
    }
    case "shared-activate": {
      const loaded = await requireShared();
      const [database, pictures, ...extra] = rest;
      if (!database || !pictures || !isAbsolute(pictures) || extra.length)
        throw new Error(
          "Usage: shared-activate DATABASE /absolute/retained-pictures-folder",
        );
      // The first pair must be built releases too: a checkout can change under
      // a running service. Reuse what is staged; build only what is missing.
      const staged = await stagedForActivation(loaded);
      const problems = await activateShared(await sharedContext(loaded), {
        database,
        pictures,
        staged,
        journalKey: randomBytes(32),
        rehearse: (from, to, name) => rehearsal(loaded, name)(from, to),
      });
      process.stdout.write("The shared catalog is open.\n");
      return reportStart(problems);
    }
    case "status": {
      const loaded = await loadEnv();
      const { settings } = loaded;
      const status = await collectStatus(settings);
      if (isShared(loaded)) await addSharedStatus(status, loaded);
      process.stdout.write(
        flags.has("--json")
          ? `${JSON.stringify(status, null, 2)}\n`
          : `${formatStatus(status)}\n`,
      );
      return status.problems.length === 0 ? 0 : 2;
    }
    case "check":
      return check();
    case "install":
      await install(flags);
      return 0;
    case "update": {
      const check = checkEnvironment();
      const prebuilt =
        check && rest.length === 3 && rest[0] === "--mac-check-releases";
      if (check && !prebuilt && rest.length === 0)
        throw new Error(
          "Mac check updates require two already prepared releases",
        );
      if (
        !prebuilt &&
        (rest.length > 1 ||
          (rest.length === 1 && !["--recover", "--undo"].includes(rest[0]!)))
      )
        throw new Error("Usage: npm run pilot -- update [--recover|--undo]");
      const context = await loadEnv();
      if (isShared(context)) {
        const host = await sharedContext(context);
        if (flags.has("--undo")) {
          const { problems } = await undoSharedUpdate(host);
          process.stdout.write(
            `The previous releases and their data are back. ${RESTORE_EFFECTS}\n`,
          );
          return reportStart(problems);
        }
        if (flags.has("--recover"))
          return reportStart((await recoverShared(host)).problems);
        const live = context.record?.identity.database.databaseName;
        await sharedUpdate(
          host,
          async () => {
            if (!prebuilt) return stagePair(context);
            const releases = join(context.settings.home, "releases");
            const read = async (
              path: string,
              product: "research" | "authoring",
            ) => {
              const root = await realpath(path);
              if (root !== path || !within(releases, root))
                throw new Error(
                  "Mac check refused: update paths must be staged in scratch",
                );
              await verifyReleaseLinks(root);
              if (product === "research") await requireRehearsalResearch(root);
              const commit = await readReleaseCommit(root);
              if (!commit)
                throw new Error("Mac check release manifest is missing");
              return { root, commit };
            };
            const pair = {
              research: await read(rest[1]!, "research"),
              authoring: await read(rest[2]!, "authoring"),
            };
            await assertReleasesLoad(pair, await stablePilotNode(repoRoot));
            return pair;
          },
          (from, to) => rehearsal(context, live!)(from.roots, to),
        );
        return 0;
      }
      if (flags.has("--undo"))
        throw new Error("`update --undo` is only for the shared catalog");
      const options = {
        settings: context.settings,
        launchd: accessLaunchd,
        plistDir: agentsDir,
        waitForApi: (commit?: string) =>
          waitForPilotRelease(context.settings, commit),
        log: (line: string) => process.stdout.write(`${line}\n`),
      };
      if (flags.has("--recover")) await recoverPilotUpdate(options);
      else {
        const node = await stablePilotNode(repoRoot);
        const launchd = await launchdSettings(context, node);
        await ensurePrivateDir(launchd.logDir);
        await updatePilot(options, launchd, () =>
          stagePilotRelease(
            repoRoot,
            context.settings.home,
            node,
            "research",
            undefined,
            context.env.VITE_RESEARCH_HELP,
          ),
        );
      }
      return 0;
    }
    case "tunnel-config":
      await tunnelConfig();
      return 0;
    case "backup-key":
      await backupKey(rest[0]);
      return 0;
    case "connect":
    case "disconnect":
    case "start":
    case "stop": {
      const loaded = await loadEnv({
        closingAccess: command === "stop" || command === "disconnect",
      });
      const { env, settings } = loaded;
      const operation = isShared(loaded)
        ? await readOperation(settings.home)
        : undefined;
      // A backup beside the running services neither minds nor follows this.
      if (isShared(loaded) && operation && !operation.live) {
        if (command === "start" || command === "connect")
          await assertNoSharedOperation(settings.home);
        else await closeDuringOperation(loaded, command);
        process.stdout.write(
          "A shared operation is unfinished. Outside access is closed and your choice is saved; the operation follows it.\n",
        );
        return 0;
      }
      await withAccessLock(settings.home, async () => {
        let changed = false;
        let connectRejected = false;
        try {
          if (command === "connect") {
            await writeTunnelConfig(env, settings);
            // Do not carry a prior connection's positive sample into a new open.
            await recordReachability(settings.home, {
              mode: "vera",
              origin: settings.publicOrigin!,
              at: new Date().toISOString(),
              positive: false,
              assertion: false,
            });
          }
          await changeAccess(
            settings.home,
            isShared(loaded) ? sharedLaunchd : accessLaunchd,
            command,
            () => exactOrigin(env),
          );
          if (isShared(loaded)) {
            if (command === "start") await enableSharedServices(loaded);
            if (command === "stop") await disableSharedServices();
          } else if (command === "start") {
            if (settings.transcriptionEnabled)
              await enableAccessJob(accessLaunchd, "worker");
            else await disableAccessJob(accessLaunchd, "worker");
          }
          if (command === "connect") {
            try {
              await requirePublicResponse(
                settings.home,
                isShared(loaded) ? sharedLaunchd : accessLaunchd,
                () =>
                  awaitPublicSession(
                    async () =>
                      (await tunnelReady(settings.metricsPort)) &&
                      (await exactOrigin(env)) &&
                      (await databaseHealthy(settings.operatorPort)) &&
                      (await publicSessionResponse(settings.publicOrigin)),
                  ),
              );
            } catch (error) {
              connectRejected = true;
              throw error;
            }
          }
          changed = true;
        } finally {
          const intent = await readAccessIntent(settings.home);
          const action =
            command === "connect" && changed && intent.intent.tunnel
              ? "resume"
              : (command === "disconnect" ||
                    command === "stop" ||
                    connectRejected) &&
                  !intent.intent.tunnel
                ? "pause"
                : undefined;
          if (action && settings.monitor?.reach) {
            const ok = await new Monitor(settings.home, settings.monitor)
              .access(action)
              .catch(() => false);
            if (!ok)
              process.stderr.write(
                "External monitor could not confirm " +
                  action +
                  "; check its dashboard manually.\n",
              );
          }
        }
      });
      process.stdout.write(
        {
          connect:
            "Fresh anonymous VERA session response observed; check status for ongoing reachability. Individual sign-in is not verified.\n",
          disconnect:
            "Tunnel stopped: nobody outside this Mac can reach Research now.\n",
          start:
            "Research API started on this Mac. Remote access follows saved consent.\n",
          stop: "Tunnel and Research API stopped. Backups stay scheduled.\n",
        }[command],
      );
      return 0;
    }
    default:
      process.stdout.write(
        "Usage: npm run pilot -- <check|status [--json]|test-email|update [--recover|--undo]|list-projects|export-project PROJECT_UUID DIR|backup|drill|recover FILE DIR|restore OPERATION|restore-lost FILE|shared-recover|shared-activate DATABASE PICTURES|connect|disconnect|start|stop|install [--load|--dry-run|--adopt-open]|tunnel-config|backup-key create|show|fingerprint>\n",
      );
      return command ? 1 : 0;
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    async (error: unknown) => {
      process.stderr.write(
        redactText(error instanceof Error ? error.message : String(error)),
      );
      process.exit(1);
    },
  );
}
