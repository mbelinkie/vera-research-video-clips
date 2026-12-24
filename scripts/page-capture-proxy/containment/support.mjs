// Shared by run.mjs and public.mjs.
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Starts the proxy under test behind its relay. */
export async function startFront(loader, log) {
  const front = spawn(
    process.execPath,
    [
      "--import",
      pathToFileURL(loader).href,
      fileURLToPath(new URL("front.ts", import.meta.url)),
      log,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const { relay } = JSON.parse(
    await new Promise((resolve, reject) => {
      front.stdout.once("data", (data) => resolve(String(data)));
      front.once("error", reject);
      front.once("exit", () => reject(new Error("The proxy did not start")));
    }),
  );
  return { front, relay };
}

/**
 * The page engine's network sockets, or null when they could not be inspected.
 * "Looked and saw none" and "could not look" must never read the same, so this
 * lists every open file and requires the network process to appear.
 */
export function engineSockets(probeOutput) {
  const pids = /pids (-?\d+) (-?\d+) (-?\d+)/u.exec(probeOutput)?.slice(1);
  if (!pids || Number(pids[0]) <= 0) return null;
  const { stdout } = spawnSync(
    "lsof",
    ["-nP", "-p", pids.filter((pid) => Number(pid) > 0).join(",")],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const rows = (stdout ?? "")
    .split("\n")
    .map((row) => row.trim().split(/\s+/u))
    .filter(([, pid]) => pids.includes(pid));
  if (!rows.some(([, pid]) => pid === pids[0])) return null;
  return rows
    .filter((row) => row[4] === "IPv4" || row[4] === "IPv6")
    .map((row) => row.slice(7).join(" "));
}
