/**
 * `npm run pilot -- <command>`: run and operate the friends-only Mac pilot (#53).
 *
 * Every command reads its settings from the private env file named by
 * PILOT_ENV_FILE (default: ~/Library/Application Support/VERA Research Pilot/pilot.env).
 * See docs/operations/mac-pilot-hosting.md.
 */
import { execFile, spawn } from "node:child_process";
import { access, rename, writeFile } from "node:fs/promises";
import { constants as osConstants, homedir, setPriority } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { loadConfig } from "../../packages/config/src/index.ts";
import {
  changeAccess,
  createPermissionGuard,
  disableAccessJob,
  enableAccessJob,
  initializeAccessIntent,
  readAccessIntent,
  supervisorPermission,
  withAccessLock,
  type AccessJob,
  type SupervisorPermission,
} from "./access-intent.ts";
import { createKeyFile, keyId, readKeyFile } from "./backup-crypto.ts";
import {
  ensurePrivateDir,
  readPrivateEnvFile,
  readState,
  RotatingLog,
  writeAtomicFile,
  writeState,
} from "./files.ts";
import { PILOT_JOBS, labelFor, renderPlist, type PilotJob } from "./launchd.ts";
import {
  collectStatus,
  destinationKind,
  formatStatus,
  clearStaleBackupGate,
  hostSettings,
  recoverBackup,
  runBackup,
  runRestoreDrill,
} from "./operations.ts";
import { KeepAwake, powerSource } from "./keep-awake.ts";
import { LogRedactor, redactText, secretsIn } from "./log-redaction.ts";
import { Monitor, recordReachability } from "./monitor.ts";
import {
  databaseHealthy,
  HEARTBEAT_PERIOD_MS,
  keepAwakeWanted,
  pilotApiIsOrigin,
  positiveReachability,
  protectedResponse,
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

const run = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const defaultEnvFile = join(
  homedir(),
  "Library/Application Support/VERA Research Pilot/pilot.env",
);
const agentsDir = join(homedir(), "Library/LaunchAgents");
const DEV_API_PORT = 43_111;

async function loadEnv() {
  const envFile = process.env.PILOT_ENV_FILE ?? defaultEnvFile;
  const fileEnv = await readPrivateEnvFile(envFile);
  const env: Record<string, string> = {
    PILOT_HOME: dirname(envFile),
    ...fileEnv,
  };
  // pg_dump/pg_restore are invoked by name; put the configured tools first.
  if (env.PILOT_PG_BIN)
    process.env.PATH = `${env.PILOT_PG_BIN}:${process.env.PATH ?? ""}`;
  return { envFile, env, settings: hostSettings(env) };
}

/** The friend-facing API must be production, Mac pilot, browser auth and Access. */
export function assertFriendFacing(env: Record<string, string>) {
  const config = loadConfig(env);
  if (
    config.nodeEnv !== "production" ||
    config.runtimeMode !== "mac-pilot" ||
    config.cloudAuthMode !== "browser" ||
    !config.cloudflareAccessAud
  )
    throw new Error(
      "The pilot env file must select NODE_ENV=production, VERA_RUNTIME_MODE=mac-pilot, CLOUD_AUTH_MODE=browser and Cloudflare Access",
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
  const mayContinue = createPermissionGuard(PERMISSION_GRACE_MS);
  const child = spawn(options.command, options.args, {
    cwd: repoRoot,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const secrets = [...secretsIn(options.env), ...(options.secrets ?? [])];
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
    // Clean shutdown gets 30s (launchd ExitTimeOut is 40s) before SIGKILL.
    forceStop = setTimeout(() => child.kill("SIGKILL"), 30_000);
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
  let checkingConsent = false;
  let doubting = false;
  /** What the latest doubtful check saw, until a clear yes. */
  let lastDoubt = "";
  const consent = options.permitted
    ? setInterval(() => {
        if (checkingConsent || stopping) return;
        checkingConsent = true;
        seen = "";
        void options.permitted!(note)
          .then((permission) => {
            const doubtful =
              permission === "unreadable" || permission === "unconfirmed";
            if (doubtful && !doubting && !stopping)
              void log.write(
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
            checkingConsent = false;
          });
      }, 1000)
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

const childEnvFrom = (env: Record<string, string>): Record<string, string> => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: homedir(),
  LANG: process.env.LANG ?? "en_US.UTF-8",
  ...env,
});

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
  const { env, settings } = await loadEnv();
  const permitted = (note?: (detail: string) => void) =>
    pilotPermission(settings.home, "api", note);
  if (!(await mayStart("Research API", permitted))) return 1;
  const childEnv = childEnvFrom(env);
  const release = await readReleaseCommit(repoRoot);
  // Monitoring credentials belong only to this private supervisor, not the API.
  for (const key of Object.keys(childEnv))
    if (key.startsWith("PILOT_MONITOR_")) delete childEnv[key];
  delete childEnv.PILOT_RELEASE_COMMIT;
  if (release) childEnv.PILOT_RELEASE_COMMIT = release;
  childEnv.PILOT_RELEASE_PENDING_FILE = pendingReleasePath(repoRoot);
  // Outside the database and its backup, so a restore cannot revive a sign-in.
  childEnv.PILOT_SIGN_INS_FILE = join(settings.home, "state", "sign-ins.enc");
  assertFriendFacing(childEnv);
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
      args: ["--import", "tsx", "apps/cloud-api/src/main.ts"],
      env: childEnv,
      secrets: secretsIn(env),
      log,
      permitted,
    });
  } finally {
    clearInterval(gateSweep);
  }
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
              publicProtectedResponse,
            ] =
              allowed && ready && pid
                ? await Promise.all([
                    isOrigin(),
                    databaseHealthy(settings.operatorPort),
                    protectedResponse(
                      settings.publicOrigin,
                      settings.monitor?.access,
                      fetch,
                      signal,
                    ),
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
                publicProtectedResponse,
              });
            if (!signal.aborted) {
              await recordReachability(settings.home, {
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
          at: new Date().toISOString(),
          positive: false,
          assertion: false,
        }).catch(() => undefined);
      }
    },
  });
}

async function launchctl(args: string[]) {
  await run("launchctl", args);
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
  return run("launchctl", ["print", `${domain()}/${labelFor(job)}`]).then(
    () => true,
    () => false,
  );
}
/** Stops a job and proves it is gone; only "was not loaded" is tolerated. */
async function unload(job: PilotJob) {
  try {
    await launchctl(["bootout", `${domain()}/${labelFor(job)}`]);
  } catch (error) {
    const text = String((error as { stderr?: unknown }).stderr ?? error);
    if (
      !/No such process|Could not find|not find specified service/iu.test(text)
    )
      throw new Error(`Could not stop ${labelFor(job)}: ${text.trim()}`);
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    if (!(await isLoaded(job))) return;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`${labelFor(job)} is still loaded; it may still be running`);
}

async function setEnabled(job: AccessJob | "worker", enabled: boolean) {
  await launchctl([
    enabled ? "enable" : "disable",
    `${domain()}/${labelFor(job)}`,
  ]);
}
const accessLaunchd = { loaded: isLoaded, load, unload, setEnabled };

const pilotPermission = (
  home: string,
  job: AccessJob | "worker",
  note?: (detail: string) => void,
) =>
  supervisorPermission(
    home,
    job,
    async () =>
      (await run("launchctl", ["print-disabled", domain()], { timeout: 2000 }))
        .stdout,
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
  { envFile, env, settings }: Awaited<ReturnType<typeof loadEnv>>,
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
  };
  return launchd;
}

async function install(flags: Set<string>) {
  const context = await loadEnv();
  await assertNoPendingUpdate(context.settings.home);
  const release = await activeRelease(context.settings.home);
  const launchd = {
    ...(await launchdSettings(
      context,
      release ? await stablePilotNode(repoRoot) : process.execPath,
    )),
    repoRoot: release?.root ?? repoRoot,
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
    for (const { job, contents } of plists)
      await writeAtomicFile(plistPath(job), contents, 0o644);
    process.stdout.write(`Wrote LaunchAgents to ${agentsDir}.\n`);
    if (flags.has("--load")) {
      await changeAccess(context.settings.home, accessLaunchd, "start");
      if (context.settings.transcriptionEnabled)
        await enableAccessJob(accessLaunchd, "worker");
      for (const job of ["backup", "drill"] as const) await load(job);
    } else if (intent.api) await setEnabled("api", true);
    if (intent.tunnel) await setEnabled("tunnel", true);
  });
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
    accessTeamName: new URL(config.cloudflareAccessTeamDomain!).hostname.split(
      ".",
    )[0]!,
    accessAud: config.cloudflareAccessAud!,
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
  const { env, settings } = await loadEnv();
  const release = await activeRelease(settings.home);
  const results: Array<[string, () => Promise<unknown>]> = [
    [
      "Pilot settings are valid (production, Mac pilot, browser sign-in, Access)",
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
    [
      "Restore drill database role is configured",
      async () => {
        if (!settings.drillPgUrl) throw new Error("PILOT_DRILL_PG_URL missing");
      },
    ],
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

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const flags = new Set(rest.filter((arg) => arg.startsWith("--")));
  switch (command) {
    case "run-worker": {
      const { env, settings } = await loadEnv();
      if (
        !settings.transcriptionEnabled ||
        (await pilotPermission(settings.home, "worker")) !== "allowed"
      )
        return 1;
      // Speech tools inherit this, so the website stays responsive beside them.
      setPriority(osConstants.priority.PRIORITY_BELOW_NORMAL);
      const config = assertFriendFacing(childEnvFrom(env));
      const ready = async () => {
        await assertNoPendingUpdate(settings.home);
        const release = await activeRelease(settings.home);
        if (release && release.root !== repoRoot) return false;
        const pending = await access(pendingReleasePath(repoRoot)).then(
          () => true,
          (error: NodeJS.ErrnoException) => error.code !== "ENOENT",
        );
        return (
          !pending &&
          (await pilotPermission(settings.home, "worker")) === "allowed" &&
          (await exactOrigin(env))
        );
      };
      const { runPilotWorker } = await import("./worker.ts");
      try {
        await runPilotWorker(
          config,
          settings.producerSubject,
          settings.home,
          ready,
        );
      } catch {
        throw new Error(
          "Pilot worker failed to start. Check the Producer, database and local provider settings.",
        );
      }
      return 0;
    }
    case "run-api":
      return runApi();
    case "run-tunnel":
      return runTunnel();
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
      const { settings } = await loadEnv();
      await assertNoPendingUpdate(settings.home);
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
      const { settings } = await loadEnv();
      await assertNoPendingUpdate(settings.home);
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
      const { settings } = await loadEnv();
      const result = await recoverBackup(settings, file, objectRoot);
      process.stdout.write(
        `Recovered and verified into database ${result.database} and ${result.objectRoot}.\nFollow "Disaster recovery" in docs/operations/mac-pilot-hosting.md to switch over.\n`,
      );
      return 0;
    }
    case "status": {
      const { settings } = await loadEnv();
      const status = await collectStatus(settings);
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
      if (rest.length > 1 || (rest.length === 1 && rest[0] !== "--recover"))
        throw new Error("Usage: npm run pilot -- update [--recover]");
      const context = await loadEnv();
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
          stagePilotRelease(repoRoot, context.settings.home, node),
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
      const { env, settings } = await loadEnv();
      await withAccessLock(settings.home, async () => {
        let changed = false;
        try {
          await changeAccess(settings.home, accessLaunchd, command, () =>
            exactOrigin(env),
          );
          if (command === "start") {
            if (settings.transcriptionEnabled)
              await enableAccessJob(accessLaunchd, "worker");
            else await disableAccessJob(accessLaunchd, "worker");
          }
          changed = true;
        } finally {
          const intent = await readAccessIntent(settings.home);
          const action =
            command === "connect" && changed && intent.intent.tunnel
              ? "resume"
              : (command === "disconnect" || command === "stop") &&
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
            "Tunnel requested: check status for observed reachability.\n",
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
        "Usage: npm run pilot -- <check|status [--json]|update [--recover]|list-projects|export-project PROJECT_UUID DIR|backup|drill|recover FILE DIR|connect|disconnect|start|stop|install [--load|--dry-run|--adopt-open]|tunnel-config|backup-key create|show|fingerprint>\n",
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
