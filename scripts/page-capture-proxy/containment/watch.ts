// Watches one probe's WebKit processes and stops its proxy during a load.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

/** The processes the probe reported: network, page and graphics. */
export function reportedPids(text: string): string[] {
  // Printed again whenever one starts or is replaced; the last line is current.
  const found = [...text.matchAll(/^pids (-?\d+) (-?\d+) (-?\d+)$/gmu)].at(-1);
  return found?.slice(1).filter((pid) => Number(pid) > 0) ?? [];
}

/** When the main page finished or failed, by the probe's own clock. */
export function loadEnded(text: string): number | undefined {
  const at = /^nav (?:finished|failed|provisional-failed) .*at=(\d+)$/mu.exec(
    text,
  );
  return at ? Number(at[1]) : undefined;
}

const alive = (pid: string) => {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
};

/** Reads nettop's table. Anything else is a failed look, not an empty one. */
export function parseConnections(table: string): string[] {
  const [header, ...rows] = table.split("\n");
  if (!/^,?(?:time,)?,?state,/u.test(header ?? ""))
    throw new Error("nettop gave no connection table");
  return (
    rows
      .map((row) => row.split(",")[0]!.trim())
      .filter((row) => /^(?:tcp|udp)[46]? /u.test(row))
      // A socket with no address at either end has not connected to anything.
      .filter((row) => !row.endsWith(" *:*<->*:*"))
  );
}

/**
 * Open connections of the processes, or undefined when one has ended. Uses
 * nettop because lsof lists WebKit's connections to a local proxy but not its
 * direct ones to other computers, which are the ones to catch.
 */
export function connections(pids: readonly string[]): string[] | undefined {
  if (!pids.length || !pids.every(alive)) return undefined;
  const table = execFileSync(
    "nettop",
    ["-L", "1", "-n", "-x", "-J", "state", ...pids.flatMap((p) => ["-p", p])],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const found = parseConnections(table);
  return pids.every(alive) ? found : undefined;
}

export interface RelayLine {
  readonly line: string;
  readonly to: "fixture" | "proxy";
  readonly answer: string;
}

export const relayLines = (path: string): RelayLine[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as RelayLine)
    : [];

/**
 * Says whether a stop check measured anything. `error` names the first thing
 * that makes it inconclusive; an inconclusive check is never a pass.
 */
export function judgeStop(seen: {
  readonly stoppedAt: number | undefined;
  readonly endedAt: number | undefined;
  readonly proxied: number;
  readonly looks: number;
  readonly failures: readonly string[];
}): { error?: string; stoppedDuringLoad?: true } {
  const { stoppedAt, endedAt, proxied, looks, failures } = seen;
  if (!stoppedAt) return { error: "the proxy was never stopped" };
  if (endedAt !== undefined && endedAt <= stoppedAt)
    return { error: "the page had already finished loading" };
  if (failures.length)
    return { error: `could not inspect connections: ${failures[0]}` };
  if (!proxied) return { error: "no connection to the proxy was ever seen" };
  if (!looks) return { error: "no inspection succeeded after the stop" };
  return { stoppedDuringLoad: true };
}
