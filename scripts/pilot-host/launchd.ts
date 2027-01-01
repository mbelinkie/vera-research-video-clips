/**
 * Per-user LaunchAgents for the Mac pilot (#53). No root, no system daemons.
 *
 * Secrets never appear in a plist: every job receives only the path of the
 * private env file and reads credentials from it at start. launchd restarts
 * the API and tunnel after a crash and on login; backups and restore drills
 * run on a calendar at reduced CPU and I/O priority. launchd runs a calendar
 * job once on wake if the Mac slept through it.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { checkEnvironment, within } from "./testing/mac-check-safety.ts";

const exec = promisify(execFile);
// The rehearsal checks this declaration before running a staged Research host.
// Protocol 2 records generated plists and routes every launchctl call for the
// scoped labels through the rehearsal's own executable.
export const macCheckLaunchctlProtocol = 2;
/** #1237: this code's `backup` copies while people keep saving. Releases
 * without this line pause saves for every backup, so they stay nightly. */
export const liveBackupProtocol = 1;
/** #1239: and so does the shared one. Releases that have only the line above
 * close both services for every shared backup. */
export const sharedLiveBackupProtocol = 1;
/** Whether the code a LaunchAgent will run, not the code writing it, backs up
 * without pausing saves. */
export async function backsUpLive(
  root: string,
  shared = false,
): Promise<boolean> {
  const source = await readFile(
    join(root, "scripts/pilot-host/launchd.ts"),
    "utf8",
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return shared
    ? /^export const sharedLiveBackupProtocol = 1;$/mu.test(source)
    : /^export const liveBackupProtocol = 1;$/mu.test(source);
}
export function runPilotLaunchctl(args: string[], timeout?: number) {
  const check = checkEnvironment();
  return exec(check ? check.root + "/bin/launchctl" : "launchctl", args, {
    timeout,
  });
}

export const LABEL_PREFIX = "com.vera-research.pilot";
export type StandaloneJob = "api" | "tunnel" | "worker" | "backup" | "drill";
/** #287: only with the shared catalog, and only installed with it. */
export type SharedOnlyJob = "broker" | "authoring";
export type PilotJob = StandaloneJob | SharedOnlyJob;
/** Jobs that need the saved consent and an explicit enable override. */
export type ServiceJob = "api" | "tunnel" | "worker" | SharedOnlyJob;
export const SHARED_JOBS: readonly SharedOnlyJob[] = ["broker", "authoring"];
export const PILOT_JOBS: readonly StandaloneJob[] = [
  "api",
  "worker",
  "tunnel",
  "backup",
  "drill",
];
export const labelFor = (job: PilotJob) =>
  checkEnvironment()?.label(job) ?? `${LABEL_PREFIX}.${job}`;

/** launchctl print-disabled uses boolean or enabled/disabled spelling
 * depending on macOS version. Missing, duplicate or unfamiliar output is
 * not an explicit enable override. */
export function hasEnabledOverride(output: string, job: ServiceJob): boolean {
  const label = labelFor(job);
  const matches = output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`"${label}" =>`));
  return (
    matches.length === 1 &&
    [`"${label}" => false`, `"${label}" => enabled`].includes(matches[0]!)
  );
}

/** macOS plainly says the job is switched off, rather than not listing it. */
export function hasDisabledOverride(output: string, job: ServiceJob): boolean {
  const off = ["true", "disabled"].map(
    (value) => `"${labelFor(job)}" => ${value}`,
  );
  return output.split(/\r?\n/u).some((line) => off.includes(line.trim()));
}

/** `launchctl print` gives a pid only while the job is running. */
export const isRunningJob = (output: string) => /^\s*pid = \d+/mu.test(output);

/** #1237: `load` leaves a loaded job alone, so the rewritten backup schedule
 * needs an unload first. That stops a running job, so a running backup keeps
 * its old schedule and this returns false. The drill's schedule did not
 * change: it is only loaded, never stopped. */
export async function loadSchedules(control: {
  running(job: PilotJob): Promise<boolean>;
  unload(job: PilotJob): Promise<unknown>;
  load(job: PilotJob): Promise<unknown>;
}): Promise<boolean> {
  await control.load("drill");
  if (await control.running("backup")) return false;
  await control.unload("backup");
  await control.load("backup");
  return true;
}

export type LaunchdSettings = {
  nodePath: string;
  repoRoot: string;
  envFile: string;
  logDir: string;
  /** PATH for jobs; must include PostgreSQL client tools and cloudflared. */
  path: string;
  cloudflaredPath: string;
  backupHour: number;
  drillWeekday: number;
  /** #287: leaves both services time for a full drain. */
  shared?: boolean;
  /** `backsUpLive(repoRoot, shared)`. Without it backups are nightly, not hourly. */
  liveBackup?: boolean;
};

const escapeXml = (value: string) =>
  value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");

function assertSafe(settings: LaunchdSettings): void {
  for (const [name, value] of Object.entries(settings))
    if (typeof value === "string" && (!value || /[\0\n\r]/u.test(value)))
      throw new Error(`Invalid launchd setting ${name}`);
  for (const name of [
    "nodePath",
    "repoRoot",
    "envFile",
    "logDir",
    "cloudflaredPath",
  ] as const)
    if (!settings[name].startsWith("/"))
      throw new Error(`launchd setting ${name} must be an absolute path`);
  if (
    !Number.isInteger(settings.backupHour) ||
    settings.backupHour < 0 ||
    settings.backupHour > 23
  )
    throw new Error("Backup hour must be 0-23");
  if (
    !Number.isInteger(settings.drillWeekday) ||
    settings.drillWeekday < 0 ||
    settings.drillWeekday > 6
  )
    throw new Error("Drill weekday must be 0-6 (Sunday = 0)");
}

const array = (values: string[]) =>
  `<array>${values.map((v) => `<string>${escapeXml(v)}</string>`).join("")}</array>`;

export function renderPlist(job: PilotJob, settings: LaunchdSettings): string {
  assertSafe(settings);
  const check = checkEnvironment();
  if (
    check &&
    (settings.envFile !== join(check.root, "pilot/pilot.env") ||
      settings.logDir !== join(check.root, "pilot/logs") ||
      !within(join(check.root, "pilot/releases"), settings.repoRoot))
  )
    throw new Error("Mac check refused: LaunchAgent paths are outside scratch");
  if (!settings.shared && (job === "broker" || job === "authoring"))
    throw new Error(`${job} runs only with the shared catalog`);
  // A shared drain may use 90 seconds; its supervisor gives up after 120. A
  // transcription cut short is simply claimed again, so the worker keeps 40.
  const exitTimeOut =
    settings.shared && ["api", "broker", "authoring"].includes(job) ? 150 : 40;
  const host = (command: string) => [
    settings.nodePath,
    "--import",
    "tsx",
    `${settings.repoRoot}/scripts/pilot-host/cli.ts`,
    command,
  ];
  // The tunnel also runs under our supervisor: it only forwards while the
  // pilot API is confirmed behind it, and its logs are size-capped.
  const program = host(
    job === "backup" || job === "drill" ? job : `run-${job}`,
  );
  const always = job !== "backup" && job !== "drill";
  // No first-login access without an explicit persistent enable override.
  const disabled = always ? "<key>Disabled</key><true/>" : "";
  // A Mac check runs its jobs only on demand, so it gets no calendar.
  const schedule = check
    ? ""
    : job === "backup"
      ? // #1237, #1239: hourly. An older release pauses saves or closes both
        // services while it copies, so it stays nightly.
        `<key>StartCalendarInterval</key><dict>${!settings.liveBackup ? `<key>Hour</key><integer>${settings.backupHour}</integer>` : ""}<key>Minute</key><integer>15</integer></dict>`
      : job === "drill"
        ? `<key>StartCalendarInterval</key><dict><key>Weekday</key><integer>${settings.drillWeekday}</integer><key>Hour</key><integer>${(settings.backupHour + 1) % 24}</integer><key>Minute</key><integer>15</integer></dict>`
        : "";
  // The API and tunnel supervisors write size-capped rotating logs; launchd's
  // own file only captures supervisor start-up errors and backup summaries.
  const log = `${settings.logDir}/${job}.launchd.log`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
<key>Label</key><string>${labelFor(job)}</string>
<key>ProgramArguments</key>${array(program)}
<key>WorkingDirectory</key><string>${escapeXml(settings.repoRoot)}</string>
<key>EnvironmentVariables</key><dict>${check ? `<key>HOME</key><string>${escapeXml(check.root)}</string><key>VERA_MAC_CHECK_TOKEN</key><string>${check.token}</string><key>TMPDIR</key><string>${escapeXml(check.root)}</string>` : ""}<key>PATH</key><string>${escapeXml(settings.path)}</string><key>PILOT_ENV_FILE</key><string>${escapeXml(settings.envFile)}</string><key>PILOT_CLOUDFLARED</key><string>${escapeXml(settings.cloudflaredPath)}</string></dict>
<key>StandardOutPath</key><string>${escapeXml(log)}</string>
<key>StandardErrorPath</key><string>${escapeXml(log)}</string>
<key>Umask</key><integer>63</integer>
${disabled}
${
  always
    ? `${check ? "<key>Nice</key><integer>10</integer><key>LowPriorityIO</key><true/>" : ""}<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>15</integer><key>ExitTimeOut</key><integer>${exitTimeOut}</integer><key>ProcessType</key><string>Standard</string>`
    : `<key>RunAtLoad</key><false/>${schedule}<key>Nice</key><integer>10</integer><key>LowPriorityIO</key><true/><key>ProcessType</key><string>Background</string>`
}
</dict>
</plist>
`;
}

// Shared maintenance uses exact owned labels, not a broad process search or
// a generic "not running" inference. The host supplies its approved label map.
import type {
  OwnedJob,
  SharedJob,
  SharedLaunchdControl,
} from "./shared-maintenance-coordinator.ts";
import { sharedMaintenanceRefusal } from "./shared-maintenance.ts";

type SharedLaunchctl = (args: string[]) => Promise<{ stdout: string }>;
type SharedProcessStart = (pid: number) => Promise<number | undefined>;

export function sharedLaunchdControl(
  uid: number,
  labels: Readonly<Record<SharedJob, string>>,
  run: SharedLaunchctl,
  processStart: SharedProcessStart,
): SharedLaunchdControl {
  const fail = sharedMaintenanceRefusal;
  if (
    !Number.isSafeInteger(uid) ||
    uid <= 0 ||
    labels["research-api"] !== labelFor("api") ||
    labels["research-worker"] !== labelFor("worker") ||
    new Set(Object.values(labels)).size !== 4 ||
    Object.values(labels).some(
      (label) => !/^[a-zA-Z0-9][a-zA-Z0-9.-]+$/u.test(label),
    )
  )
    throw fail();
  const target = (job: SharedJob) => `gui/${uid}/${labels[job]}`;
  async function print(job: SharedJob): Promise<string | undefined> {
    try {
      return (await run(["print", target(job)])).stdout;
    } catch (error) {
      const message = String((error as { stderr?: unknown }).stderr ?? error);
      if (/Could not find (specified )?service|No such process/iu.test(message))
        return undefined;
      throw error;
    }
  }
  async function inspect(job: SharedJob): Promise<OwnedJob> {
    const stdout = await print(job);
    const matches = [
      ...(stdout ?? "").matchAll(/^\s*pid = ([1-9][0-9]*)\s*$/gmu),
    ];
    if (
      !stdout ||
      matches.length !== 1 ||
      !stdout.includes(target(job) + " = {")
    )
      throw fail();
    const pid = Number(matches[0]![1]);
    const startedAtMs = await processStart(pid);
    if (!Number.isSafeInteger(pid) || !startedAtMs) throw fail();
    return {
      job,
      service:
        job === "research-api" || job === "research-worker" ? "research" : job,
      pid,
      startedAtMs,
    };
  }
  async function assertStopped(job: OwnedJob) {
    if (
      (await print(job.job)) !== undefined ||
      (await processStart(job.pid)) !== undefined
    )
      throw fail();
  }
  return {
    inspect,
    assertStopped,
    async isGone(pid, leasedAtMs) {
      const startedAtMs = await processStart(pid);
      // Start times are whole seconds; allow for that before calling it reuse.
      return startedAtMs === undefined || startedAtMs > leasedAtMs + 2_000;
    },
    async stopExact(job) {
      const current = await inspect(job.job);
      if (current.pid !== job.pid || current.startedAtMs !== job.startedAtMs)
        throw fail();
      // Bootout requests graceful termination. A killed or crashed process
      // cannot satisfy the separately persisted startup terminal receipt.
      await run(["bootout", target(job.job)]);
      await assertStopped(job);
    },
  };
}
