import { join } from "node:path";
import { readState, writeState } from "./files.ts";
import { latestBackupOutcome, type ProbeFetch } from "./reachability.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type MonitorConfig = {
  reach?: string | undefined;
  backup?: string | undefined;
  managementKey?: string | undefined;
  access?: { id: string; secret: string } | undefined;
  invalid: boolean;
};
export function monitorConfig(
  env: Record<string, string | undefined>,
): MonitorConfig {
  const reach = env.PILOT_MONITOR_REACHABILITY_ID;
  const backup = env.PILOT_MONITOR_BACKUP_ID;
  const id = env.PILOT_MONITOR_ACCESS_CLIENT_ID;
  const secret = env.PILOT_MONITOR_ACCESS_CLIENT_SECRET;
  const managementKey = env.PILOT_MONITOR_MANAGEMENT_KEY;
  const sameCheck = Boolean(
    reach && backup && reach.toLowerCase() === backup.toLowerCase(),
  );
  const invalidReach =
    Boolean(reach && (!uuid.test(reach) || !id || !secret || !managementKey)) ||
    Boolean(id) !== Boolean(secret) ||
    sameCheck;
  const invalidBackup = Boolean(backup && !uuid.test(backup)) || sameCheck;
  return {
    invalid: invalidReach || invalidBackup,
    reach: !invalidReach ? reach : undefined,
    backup: !invalidBackup ? backup : undefined,
    managementKey: !invalidReach ? managementKey : undefined,
    access: !invalidReach && id && secret ? { id, secret } : undefined,
  };
}
export type Receipt = {
  at: string;
  result: "accepted" | "failed";
  action: "ping" | "pause" | "resume" | "backup-success" | "backup-failure";
  outcomeAt?: string;
};
export type ReachabilityState = {
  at: string;
  positive: boolean;
  assertion: boolean;
};
const statePath = (home: string, name: string) =>
  join(home, "state", name + ".json");
export async function recordReachability(
  home: string,
  value: ReachabilityState,
) {
  await writeState(statePath(home, "reachability"), value);
}
export async function readMonitorStatus(
  home: string,
  config: MonitorConfig | undefined,
  now = new Date(),
) {
  const sample = await readState<ReachabilityState>(
    statePath(home, "reachability"),
  );
  const fresh =
    sample &&
    Number.isFinite(Date.parse(sample.at)) &&
    now.getTime() >= Date.parse(sample.at) &&
    now.getTime() - Date.parse(sample.at) <= 120_000;
  const receipt = async (name: string): Promise<Receipt | undefined> => {
    const r = await readState<Receipt>(statePath(home, name));
    if (
      !r ||
      !Number.isFinite(Date.parse(r.at)) ||
      !["accepted", "failed"].includes(r.result) ||
      !["ping", "pause", "resume", "backup-success", "backup-failure"].includes(
        r.action,
      )
    )
      return undefined;
    return {
      at: r.at,
      result: r.result,
      action: r.action,
      ...(r.outcomeAt && Number.isFinite(Date.parse(r.outcomeAt))
        ? { outcomeAt: r.outcomeAt }
        : {}),
    };
  };
  const reach = await receipt("monitor-reachability");
  const access = await receipt("monitor-access");
  const backup = await receipt("monitor-backup");
  return {
    configuration: config?.reach
      ? ("configured" as const)
      : config?.invalid
        ? ("invalid" as const)
        : ("not-configured" as const),
    backupConfigured: Boolean(config?.backup),
    publicProof: Boolean(config?.reach && fresh && sample.positive === true),
    assertion:
      fresh && sample.assertion === true
        ? ("observed" as const)
        : ("unverified" as const),
    reach,
    access,
    backup,
  };
}
export class Monitor {
  constructor(
    private readonly home: string,
    private readonly config: MonitorConfig | undefined,
    private readonly fetcher: ProbeFetch = fetch,
    private readonly now = () => new Date(),
  ) {}
  private async send(url: string, key?: string, signal?: AbortSignal) {
    if (signal?.aborted) return false;
    try {
      const response = await this.fetcher(url, {
        method: "POST",
        body: "",
        redirect: "error",
        headers: key ? { "X-Api-Key": key } : {},
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(4000)])
          : AbortSignal.timeout(4000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }
  private async receipt(
    name: string,
    action: Receipt["action"],
    ok: boolean,
    outcomeAt?: string,
  ) {
    await writeState(statePath(this.home, name), {
      at: this.now().toISOString(),
      action,
      result: ok ? "accepted" : "failed",
      ...(outcomeAt ? { outcomeAt } : {}),
    } satisfies Receipt);
    return ok;
  }
  async ping(signal?: AbortSignal) {
    const id = this.config?.reach;
    if (!id || signal?.aborted) return false;
    const ok = await this.send("https://hc-ping.com/" + id, undefined, signal);
    if (signal?.aborted) return false;
    return this.receipt("monitor-reachability", "ping", ok);
  }
  async access(action: "pause" | "resume") {
    const id = this.config?.reach;
    const key = this.config?.managementKey;
    if (!id || !key) return false;
    // Require sticky pause, so a late packet cannot re-arm a paused check.
    // Inspect the provider configuration rather than silently trusting it.
    const base = `https://healthchecks.io/api/v3/checks/${id}`;
    const inspect = async () => {
      const response = await this.fetcher(base, {
        headers: { "X-Api-Key": key },
        redirect: "error",
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) throw new Error("Monitor configuration unavailable");
      return (await response.json()) as {
        manual_resume?: boolean;
        timeout?: number;
        grace?: number;
        status?: string;
        next_ping?: string | null;
      };
    };
    let ok = false;
    try {
      if (action === "pause") {
        // Close access even if this fails; never let monitoring drive consent.
        const paused = await this.send(base + "/pause", key);
        if (paused) {
          const check = await inspect();
          ok = check.status === "paused" && check.manual_resume === true;
        }
      } else {
        let check = await inspect();
        if (
          check.manual_resume !== true ||
          check.timeout !== 60 ||
          check.grace !== 900
        )
          throw new Error("Monitor configuration mismatch");
        if (check.status === "paused") {
          if (!(await this.send(base + "/resume", key)))
            throw new Error("Monitor resume failed");
          check = await inspect();
        }
        // Resume resets to 'new' (no deadline). /start establishes a
        // grace deadline without claiming public reachability. Do not
        // reset a running/down check on repeated connect.
        if (check.status === "new" && !check.next_ping)
          ok = await this.send("https://hc-ping.com/" + id + "/start");
        else ok = ["up", "grace", "down", "new"].includes(check.status ?? "");
      }
    } catch {
      /* No raw provider response, URL or exception is persisted. */
    }
    return this.receipt("monitor-access", action, ok);
  }
  /** Called under the existing backup lock, after the terminal state write. */
  async reportBackup(state: Parameters<typeof latestBackupOutcome>[0]) {
    const id = this.config?.backup;
    const outcome = latestBackupOutcome(state);
    if (!id || !outcome) return;
    const prior = await readState<Receipt>(
      statePath(this.home, "monitor-backup"),
    );
    const action =
      outcome.kind === "success" ? "backup-success" : "backup-failure";
    if (
      prior?.outcomeAt &&
      Date.parse(prior.outcomeAt) > Date.parse(outcome.at)
    )
      return;
    if (
      prior?.result === "accepted" &&
      prior.action === action &&
      prior.outcomeAt === outcome.at
    )
      return;
    const ok = await this.send(
      "https://hc-ping.com/" + id + (outcome.kind === "failure" ? "/fail" : ""),
    );
    await this.receipt("monitor-backup", action, ok, outcome.at);
  }
}
