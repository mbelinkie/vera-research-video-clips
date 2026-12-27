/** Durable Producer consent, independent of the currently loaded LaunchAgents. */
import { constants } from "node:fs";
import { lstat, mkdir, open, rmdir } from "node:fs/promises";
import { join } from "node:path";

import { ensurePrivateDir, writeState } from "./files.ts";
import {
  hasDisabledOverride,
  hasEnabledOverride,
  labelFor,
  type PilotJob,
  type ServiceJob,
} from "./launchd.ts";

export type AccessIntent = { version: 1; api: boolean; tunnel: boolean };
export type AccessState =
  | { kind: "known"; intent: AccessIntent }
  | {
      kind: "missing" | "invalid";
      intent: AccessIntent;
      /** The Mac could not read the file just now; its contents are unknown. */
      busy?: true;
      /** The Mac refused to open the file. Still closed, but not a withdrawal. */
      unreadable?: true;
      /** What was wrong, for the log. Never the file's contents. */
      detail?: string;
    };
export type AccessJob = "api" | "tunnel";
export type AccessLaunchd = {
  loaded(job: PilotJob): Promise<boolean>;
  load(job: PilotJob): Promise<void>;
  unload(job: PilotJob): Promise<void>;
  setEnabled(job: ServiceJob, enabled: boolean): Promise<void>;
};
const closed = (): AccessIntent => ({ version: 1, api: false, tunnel: false });
export const accessIntentPath = (home: string) =>
  join(home, "state", "access-intent.json");

export const pilotUpdateLockPath = (home: string) =>
  join(home, "state", "update.lock");

export const pilotUpdateJournalPath = (home: string) =>
  join(home, "state", "update.json");

export async function assertNoPendingUpdate(home: string) {
  try {
    await lstat(pilotUpdateJournalPath(home));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error(
    "A pilot update is in progress or needs recovery. Check `npm run pilot -- status`.",
  );
}

export async function readAccessIntent(home: string): Promise<AccessState> {
  try {
    const file = await open(
      accessIntentPath(home),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid()) ||
        stat.size > 4096
      )
        return {
          kind: "invalid",
          intent: closed(),
          detail: `mode ${(stat.mode & 0o777).toString(8)}, ${stat.size} bytes`,
        };
      const value: unknown = JSON.parse(await file.readFile("utf8"));
      if (
        typeof value === "object" &&
        value !== null &&
        "version" in value &&
        value.version === 1 &&
        "api" in value &&
        typeof value.api === "boolean" &&
        "tunnel" in value &&
        typeof value.tunnel === "boolean" &&
        (!value.tunnel || value.api) &&
        Object.keys(value).length === 3
      )
        return {
          kind: "known",
          intent: { version: 1, api: value.api, tunnel: value.tunnel },
        };
      return {
        kind: "invalid",
        intent: closed(),
        detail: "unexpected contents",
      };
    } finally {
      await file.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    return {
      kind: code === "ENOENT" ? "missing" : "invalid",
      intent: closed(),
      ...(code === "ENOENT" ? {} : { detail: code || "not valid JSON" }),
      ...(["EAGAIN", "EINTR", "EIO", "EMFILE", "ENFILE", "ENOMEM"].includes(
        code,
      )
        ? { busy: true as const }
        : {}),
      ...(["EACCES", "EPERM"].includes(code)
        ? { unreadable: true as const }
        : {}),
    };
  }
}

/** "denied" is a recorded no: the consent file says off. Every deliberate stop
 * writes that and has launchd signal the job, so neither waits for a retry.
 * "unknown" means macOS did not answer. "unreadable" and "unconfirmed" mean no
 * clear yes could be read, which one bad reading can also look like. Nothing
 * but "allowed" ever starts a job. */
export type SupervisorPermission =
  "allowed" | "denied" | "unreadable" | "unconfirmed" | "unknown";

export async function supervisorPermission(
  home: string,
  job: ServiceJob,
  printDisabled: () => Promise<string>,
  read: typeof readAccessIntent = readAccessIntent,
  /** Told what a doubtful check saw. */
  note: (detail: string) => void = () => undefined,
): Promise<SupervisorPermission> {
  const intended = async (): Promise<SupervisorPermission> => {
    const state = await read(home);
    if (state.kind !== "known" && state.busy) return "unknown";
    if (state.kind !== "known") {
      note(
        `permission file ${state.kind}${state.detail ? ` (${state.detail})` : ""}`,
      );
      return state.unreadable ? "unreadable" : "unconfirmed";
    }
    return state.intent[job === "tunnel" ? "tunnel" : "api"]
      ? "allowed"
      : "denied";
  };
  const before = await intended();
  if (before !== "allowed") return before;
  const output = await printDisabled().catch(() => undefined);
  const after = await intended();
  if (after !== "allowed") return after;
  if (output === undefined) return "unknown";
  if (hasEnabledOverride(output, job)) return "allowed";
  note(
    hasDisabledOverride(output, job)
      ? `macOS listed ${labelFor(job)} as disabled`
      : `macOS did not list ${labelFor(job)} once as enabled (${output.length} characters, ${output.split(labelFor(job)).length - 1} mentions)`,
  );
  return "unconfirmed";
}

const MIN_UNAPPROVED = 10;
const MIN_DOUBTFUL = 5;
/** Only a recorded denial stops a running job at once. Doubtful checks count
 * when they come in a row. Any mix of doubtful and unanswered checks stops it
 * after `graceMs` without an approval, so a job can never run on indefinitely.
 * Time alone is not enough: a Mac that froze or slept for a minute has only
 * missed one check. */
export function createPermissionGuard(graceMs: number, now = Date.now) {
  let lastAllowed = now();
  let unapproved = 0;
  let doubtful = 0;
  return (permission: SupervisorPermission): boolean => {
    if (permission === "denied") return false;
    if (permission === "allowed") {
      lastAllowed = now();
      unapproved = 0;
      doubtful = 0;
      return true;
    }
    unapproved++;
    doubtful = permission === "unknown" ? 0 : doubtful + 1;
    if (doubtful >= MIN_DOUBTFUL) return false;
    return unapproved < MIN_UNAPPROVED || now() - lastAllowed < graceMs;
  };
}

export async function writeAccessIntent(home: string, intent: AccessIntent) {
  if (
    intent.version !== 1 ||
    typeof intent.api !== "boolean" ||
    typeof intent.tunnel !== "boolean" ||
    (intent.tunnel && !intent.api)
  )
    throw new Error("Invalid pilot access intent");
  await ensurePrivateDir(join(home, "state"));
  await writeState(accessIntentPath(home), intent);
}

/** Use the existing update lock for all consent-changing commands. A stale
 * lock is deliberately not stolen: follow the existing recovery runbook. */
export async function withAccessLock<T>(home: string, work: () => Promise<T>) {
  await ensurePrivateDir(join(home, "state"));
  const lock = pilotUpdateLockPath(home);
  await mkdir(lock, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST")
      throw new Error(
        "A pilot access change or update is running or was interrupted. See the update recovery runbook.",
      );
    throw error;
  });
  try {
    return await work();
  } finally {
    await rmdir(lock);
  }
}

/** First migration is an operator action, never a supervisor/login action.
 * A loaded tunnel is not itself evidence of consent. The operator must
 * explicitly adopt it after the caller verifies the exact origin. */
export async function initializeAccessIntent(
  home: string,
  launchd: AccessLaunchd,
  options: {
    adoptOpen?: boolean;
    checkOrigin?: () => Promise<boolean>;
    log: (line: string) => void;
  },
): Promise<AccessIntent> {
  const state = await readAccessIntent(home);
  if (state.kind === "known") {
    if (options.adoptOpen)
      throw new Error(
        "Access intent already exists; use connect or disconnect.",
      );
    return state.intent;
  }
  if (options.adoptOpen && state.kind !== "missing")
    throw new Error("Invalid access intent; use start and connect explicitly.");
  const api = state.kind === "missing" && (await launchd.loaded("api"));
  const tunnel = state.kind === "missing" && (await launchd.loaded("tunnel"));
  if (
    options.adoptOpen &&
    (!api || !tunnel || !(await options.checkOrigin?.()))
  )
    throw new Error(
      "Cannot adopt open access: the existing API and tunnel must be loaded and the exact pilot origin healthy.",
    );
  if (tunnel && !options.adoptOpen)
    throw new Error(
      "Legacy tunnel is loaded but consent is unknown. Run install --adopt-open to confirm it, or disconnect to close it.",
    );
  const intent: AccessIntent = {
    version: 1,
    api,
    tunnel: Boolean(options.adoptOpen),
  };
  // Disable legacy plists before recording closed intent; old code has no
  // supervisor guard. An explicit adoption may preserve an existing service.
  if (!intent.tunnel) await disableAccessJob(launchd, "tunnel");
  if (!intent.api) await disableAccessJob(launchd, "api");
  await writeAccessIntent(home, intent);
  if (intent.api) await launchd.setEnabled("api", true);
  if (intent.tunnel) await launchd.setEnabled("tunnel", true);
  options.log(
    `Initialized access intent: API ${intent.api ? "on" : "off"}, tunnel ${intent.tunnel ? "open" : "closed"}.`,
  );
  return intent;
}

export async function disableAccessJob(
  launchd: AccessLaunchd,
  job: ServiceJob,
) {
  // Even a failed override must not prevent an attempted runtime stop.
  try {
    await launchd.setEnabled(job, false);
  } finally {
    await launchd.unload(job);
  }
}

export async function enableAccessJob(launchd: AccessLaunchd, job: ServiceJob) {
  await launchd.setEnabled(job, true);
  await launchd.load(job);
}

/** Called with the shared lock held; opening requires the caller's exact
 * origin check. Persist consent before enabling; failed opens roll back.
 * Closing disables the legacy login path before bootout and records closed
 * intent even if launchctl fails. */
export async function changeAccess(
  home: string,
  launchd: AccessLaunchd,
  command: "start" | "stop" | "connect" | "disconnect",
  checkOrigin?: () => Promise<boolean>,
) {
  const state = await readAccessIntent(home);
  const previous = state.intent;
  if (command === "stop" || command === "disconnect") {
    const api =
      command === "disconnect" &&
      (state.kind === "known"
        ? previous.api
        : state.kind === "missing" && (await launchd.loaded("api")));
    const next: AccessIntent = { version: 1, api, tunnel: false };
    const errors: unknown[] = [];
    const attempt = async (work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        errors.push(error);
      }
    };
    await attempt(() => launchd.setEnabled("tunnel", false));
    if (!api) await attempt(() => launchd.setEnabled("api", false));
    await attempt(() => writeAccessIntent(home, next));
    if (api && state.kind === "missing")
      await attempt(() => launchd.setEnabled("api", true));
    await attempt(() => launchd.unload("tunnel"));
    if (!api) {
      await attempt(() => disableAccessJob(launchd, "worker"));
      await attempt(() => launchd.unload("api"));
    }
    if (errors.length)
      throw new AggregateError(
        errors,
        "Could not fully close pilot access; check status and retry.",
      );
    return;
  }
  await assertNoPendingUpdate(home);
  if (command === "connect" && !(await checkOrigin?.()))
    throw new Error(
      "The pilot API is not running on this Mac; run `npm run pilot -- start` first",
    );
  if (
    command === "connect" &&
    (state.kind === "invalid" || (state.kind === "known" && !previous.api))
  )
    throw new Error("The pilot API is intentionally stopped; run start first.");
  if (command === "start" && !previous.tunnel)
    await disableAccessJob(launchd, "tunnel");
  const next: AccessIntent = {
    version: 1,
    api: true,
    tunnel: command === "connect" || previous.tunnel,
  };
  const job = command === "connect" ? "tunnel" : "api";
  await writeAccessIntent(home, next);
  try {
    if (command === "connect") await launchd.setEnabled("api", true);
    await enableAccessJob(launchd, job);
  } catch (error) {
    // A partial enable/bootstrap must never leave a newly authorized job
    // configured to launch next login after reporting that opening failed.
    if (!previous[job]) {
      const rollback: AccessIntent =
        job === "api" ? closed() : { ...next, tunnel: false };
      try {
        await writeAccessIntent(home, rollback);
      } finally {
        await disableAccessJob(launchd, job);
      }
    }
    throw error;
  }
}

/** Called under the access lock after an explicit connect. Local readiness
 * alone cannot establish a public response. A failed observation (including
 * a thrown probe) closes both the durable consent and loaded tunnel. */
export async function requirePublicResponse(
  home: string,
  launchd: AccessLaunchd,
  observe: () => Promise<boolean>,
): Promise<void> {
  if (await observe().catch(() => false)) return;
  await changeAccess(home, launchd, "disconnect");
  throw new Error(
    "Public VERA session check did not pass; outside access has been paused. Check the tunnel and cache configuration before explicitly reopening.",
  );
}
