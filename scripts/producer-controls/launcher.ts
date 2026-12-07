/**
 * The Producer Controls launcher app (`npm run controls -- install-app`):
 * writing its AppleScript, and reading back which checkout it runs so
 * `pilot status` can warn when that is an old worktree (#295).
 */
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export const launcherAppPath = (home = homedir()) =>
  join(home, "Applications", "VERA Producer Controls.app");

// One-time launcher: an app in ~/Applications, so the Producer never needs
// Terminal again. It starts the panel if it isn't running, then opens it.

export function launcherScript(options: {
  repoRoot: string;
  nodePath: string;
  port: number;
  logFile: string;
}): string {
  const q = (value: string) => JSON.stringify(value);
  const url = `http://127.0.0.1:${options.port}/`;
  return [
    `set repoPath to ${q(options.repoRoot)}`,
    `set nodePath to ${q(options.nodePath)}`,
    `set logPath to ${q(options.logFile)}`,
    "try",
    `  do shell script "/usr/bin/curl -fsS --max-time 1 ${url}healthz"`,
    "on error",
    // Only the server is backgrounded, with every stream detached, so
    // `do shell script` returns at once instead of waiting on the server.
    `  do shell script "cd " & quoted form of repoPath & " || exit 1; /usr/bin/nohup " & quoted form of nodePath & " --import tsx scripts/producer-controls/server.ts --no-open < /dev/null >> " & quoted form of logPath & " 2>&1 &"`,
    "  repeat 20 times",
    "    delay 0.5",
    "    try",
    `      do shell script "/usr/bin/curl -fsS --max-time 1 ${url}healthz"`,
    "      exit repeat",
    "    end try",
    "  end repeat",
    "end try",
    `open location ${q(url)}`,
  ].join("\n");
}

// The launcher's first line is `set repoPath to <JSON string>`, which is
// also a valid AppleScript string literal.
export function launcherRepoPath(script: string): string | undefined {
  const literal = /^set repoPath to (".*")\s*$/mu.exec(script)?.[1];
  if (!literal) return undefined;
  try {
    const value: unknown = JSON.parse(literal);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

// undefined when the app is not installed or cannot be read.
export async function readLauncherRepoPath(
  app = launcherAppPath(),
): Promise<string | undefined> {
  const compiled = join(app, "Contents", "Resources", "Scripts", "main.scpt");
  if (
    !(await stat(compiled).then(
      () => true,
      () => false,
    ))
  )
    return undefined;
  try {
    const { stdout } = await run("/usr/bin/osadecompile", [compiled], {
      timeout: 5_000,
      maxBuffer: 256 * 1024,
    });
    return launcherRepoPath(stdout);
  } catch {
    return undefined;
  }
}

// A launcher detaches its server, so reinstalling the app alone leaves an
// older copy's server answering on the port, and the new launcher would
// just open it (#295). Stop only a listener that is Producer Controls.
export async function stopRunningControls(
  port: number,
  deps: {
    exec: (file: string, args: string[]) => Promise<string>;
    kill: (pid: number) => void;
  } = {
    exec: async (file, args) =>
      (await run(file, args, { timeout: 5_000, maxBuffer: 64 * 1024 })).stdout,
    kill: (pid) => process.kill(pid, "SIGTERM"),
  },
): Promise<number[]> {
  const listeners = await deps
    .exec("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"])
    .catch(() => "");
  const stopped: number[] = [];
  for (const pid of listeners.split(/\s+/u).filter((p) => /^\d+$/u.test(p))) {
    const command = await deps
      .exec("/bin/ps", ["-o", "command=", "-p", pid])
      .catch(() => "");
    if (!command.includes("scripts/producer-controls/server.ts")) continue;
    deps.kill(Number(pid));
    stopped.push(Number(pid));
  }
  return stopped;
}
