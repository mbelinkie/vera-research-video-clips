// Run registered synthetic verifiers serially. Mutation verifiers edit source
// temporarily and MUST run in an externally provisioned disposable checkout.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const groups = ["postgres", "mutations"];
const pattern = /^test:.+:(postgres|mutations)$/u;
const timeoutMs = 15 * 60_000;
const usage = [
  `Usage: npm run test:verifiers -- [--help | --only <script> | --group ${groups.join("|")}]`,
  `       node scripts/run-verifiers.mjs [--help | --only <script> | --group ${groups.join("|")}]`,
  "",
  "Without options: run all registered verifiers (postgres first, then mutations).",
  "  --help            Print this help without running any verifier.",
  "  --only <script>   Run one exact registered script (e.g. test:page:postgres).",
  "  --group <group>   Run the postgres or mutations group.",
  "",
  "Registered scripts match test:*:postgres or test:*:mutations.",
  "Choose --only or --group, not both.",
  "",
  "Mutation verifiers require an externally provisioned disposable checkout:",
  "physical, clean, detached, unprivileged Linux under /tmp/vera-validation-managed-*",
  "with its own installed local Vitest and a nonempty VERA_GATE_EXECUTION.",
  "Never run mutations in a retained developer checkout.",
].join("\n");
const envKeys = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TZ",
  "TERM",
  "CI",
  "NO_COLOR",
  "FORCE_COLOR",
  "VERA_GATE_EXECUTION",
  "VERA_TEST_TIMEOUT_MS",
  "FFMPEG_PATH",
  "FFPROBE_PATH",
  "VERA_EXPORT_PG_BIN",
  "VERA_RANGE_PG_BIN",
  "VERA_PAGE_PG_BIN",
  "VERA_PAID_POLICY_PG_BIN",
  "VERA_KEYWORD_SETTINGS_PG_BIN",
  "VERA53_TEST_PG_BIN",
];

export function discover(scripts) {
  return Object.keys(scripts)
    .flatMap((name) => {
      const match = pattern.exec(name);
      return match ? [{ name, group: match[1] }] : [];
    })
    .sort(
      (a, b) =>
        groups.indexOf(a.group) - groups.indexOf(b.group) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
}

export function selectVerifiers(scripts, args) {
  let only, group;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = args[++i];
    if (!value || value.startsWith("--"))
      throw new Error("Missing value for " + flag);
    if (flag === "--only" && only === undefined) only = value;
    else if (
      flag === "--group" &&
      group === undefined &&
      groups.includes(value)
    )
      group = value;
    else throw new Error("Invalid or repeated option: " + flag + " " + value);
  }
  if (only && group) throw new Error("Choose --only or --group, not both");
  const selected = discover(scripts).filter(
    (row) => (!only || row.name === only) && (!group || row.group === group),
  );
  if (!selected.length)
    throw new Error("No matching verifier: " + (only ?? group ?? "all"));
  return selected;
}

export function formatTable(rows) {
  return [
    "| Script | Group | Result | Exit | Seconds |",
    "| --- | --- | --- | ---: | ---: |",
    ...rows.map(
      ({ name, group, result, code, elapsedMs }) =>
        `| ${name} | ${group} | ${result} | ${code ?? "—"} | ${(elapsedMs / 1000).toFixed(2)} |`,
    ),
  ].join("\n");
}

// Do not inherit configured databases, provider keys, cloud credentials,
// arbitrary Node options, or Git directory overrides.
export function verifierEnv(env = process.env) {
  return Object.fromEntries(
    envKeys
      .filter((key) => env[key] !== undefined)
      .map((key) => [key, env[key]]),
  );
}

function inside(root, path) {
  return path.startsWith(root + sep);
}

export function assertMutationCheckout(cwd, env, expectedSha) {
  const root = realpathSync(cwd);
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      env: verifierEnv(env),
      encoding: "utf8",
      timeout: 30_000,
    }).trim();
  const reject = () => {
    throw new Error(
      "Require clean, detached, unprivileged managed Linux checkout with installed local Vitest and VERA_GATE_EXECUTION",
    );
  };
  if (
    process.platform !== "linux" ||
    process.getuid?.() === 0 ||
    root !== resolve(cwd) ||
    !root.startsWith("/tmp/vera-validation-managed-") ||
    !env.VERA_GATE_EXECUTION?.trim() ||
    !existsSync(join(root, "node_modules/vitest/vitest.mjs")) ||
    !inside(root, realpathSync(join(root, "node_modules/vitest/vitest.mjs")))
  )
    reject();
  if (
    git("rev-parse", "--show-toplevel") !== root ||
    git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" ||
    git("status", "--porcelain", "--untracked-files=all")
  )
    reject();
  const sha = git("rev-parse", "HEAD");
  if (expectedSha && expectedSha !== sha)
    throw new Error("Mutation checkout HEAD changed");
  return sha;
}

// Linux process group membership, ignoring dead zombies (which the runner
// cannot reap after reparenting). Never signal processes outside our group.
function liveGroup(pid, detached, child) {
  if (!pid) return false;
  if (!detached) return child.exitCode === null && child.signalCode === null;
  if (process.platform === "linux") {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/u.test(entry)) continue;
      let stat;
      try {
        stat = readFileSync("/proc/" + entry + "/stat", "utf8");
      } catch (error) {
        if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code))
          continue;
        throw error;
      }
      const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(group) === pid && state !== "Z" && state !== "X") return true;
    }
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

export async function runChild(
  name,
  {
    cwd,
    env,
    timeoutMs,
    graceMs = 2000,
    reapMs = 5000,
    stdio = "inherit",
    signal,
  },
) {
  if (signal?.aborted)
    return { result: "FAIL", code: null, error: "Interrupted" };
  const detached = process.platform !== "win32";
  const child = spawn("npm", ["run", name], {
    cwd,
    env,
    detached,
    stdio,
    shell: false,
  });
  let spawnError, closeResult, stopTimer, abortListener;
  const closed = new Promise((resolveClose) => {
    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("close", (code, exitSignal) => {
      closeResult = { code, signal: exitSignal };
      resolveClose(closeResult);
    });
  });
  const stopped = new Promise((resolveStop) => {
    stopTimer = setTimeout(() => resolveStop("TIMEOUT"), timeoutMs);
    abortListener = () => resolveStop("Interrupted");
    signal?.addEventListener("abort", abortListener, { once: true });
    if (signal?.aborted) abortListener();
  });
  const reason = await Promise.race([closed.then(() => null), stopped]);
  clearTimeout(stopTimer);
  signal?.removeEventListener("abort", abortListener);
  const alive = () => liveGroup(child.pid, detached, child);
  let error = spawnError?.message;
  if (reason || alive()) {
    error = reason || "Verifier left running descendants";
    const send = (sig) => {
      if (!child.pid) return;
      try {
        if (detached) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch (err) {
        if (err.code !== "ESRCH") error += "; " + err.message;
      }
    };
    send("SIGTERM");
    const graceDeadline = performance.now() + graceMs;
    while (alive() && performance.now() < graceDeadline) await delay(25);
    if (alive()) send("SIGKILL");
    const reapDeadline = performance.now() + reapMs;
    while ((!closeResult || alive()) && performance.now() < reapDeadline)
      await delay(25);
    if (!closeResult || alive()) {
      child.unref();
      return {
        ...closeResult,
        code: closeResult?.code ?? null,
        result: reason === "TIMEOUT" ? "TIMEOUT" : "FAIL",
        error: error + "; owned process group not reaped",
        unsafe: true,
      };
    }
  }
  const code = closeResult?.code ?? null;
  const exitSignal = closeResult?.signal ?? null;
  return {
    code,
    signal: exitSignal,
    result:
      reason === "TIMEOUT"
        ? "TIMEOUT"
        : !error && code === 0 && !exitSignal
          ? "PASS"
          : "FAIL",
    error: error ?? (exitSignal ? "Signal " + exitSignal : undefined),
  };
}

function ownedPidFiles(root) {
  const found = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...ownedPidFiles(path));
    else if (entry.name === "postmaster.pid") found.push(path);
  }
  return found;
}

// pg_ctl may have detached a postmaster from npm's process group. Confirm the
// PID, data path, process executable, owner and loopback listener before
// invoking the adjacent pg_ctl. Unknown state is unsafe: retain, never rm.
export function cleanupOwnedTemp(root) {
  const real = realpathSync(root);
  const uid = process.getuid?.();
  if (
    real !== root ||
    !basename(root).startsWith("vera-verifier-") ||
    (uid !== undefined && lstatSync(root).uid !== uid)
  )
    throw new Error("Refusing cleanup of unowned temp directory " + root);
  for (const file of ownedPidFiles(root)) {
    if (process.platform !== "linux")
      throw new Error("Cannot prove PostgreSQL cleanup outside Linux");
    const data = dirname(file);
    const info = lstatSync(file);
    if (
      !info.isFile() ||
      info.uid !== uid ||
      lstatSync(data).uid !== uid ||
      !inside(root, realpathSync(data))
    )
      throw new Error("Unverified PostgreSQL pid file " + file);
    const [pidText, recordedData, , port, socket, listen] = readFileSync(
      file,
      "utf8",
    ).split("\n");
    if (
      !/^[1-9]\d*$/u.test(pidText) ||
      recordedData !== data ||
      !/^\d+$/u.test(port) ||
      !inside(root, socket) ||
      !["127.0.0.1", "localhost", "::1"].includes(listen)
    )
      throw new Error("Unverified PostgreSQL cluster " + data);
    const proc = "/proc/" + pidText;
    if (!existsSync(proc)) continue;
    const executable = readlinkSync(join(proc, "exe"));
    const args = readFileSync(join(proc, "cmdline"), "utf8").split("\0");
    if (
      lstatSync(proc).uid !== uid ||
      basename(executable) !== "postgres" ||
      args.indexOf("-D") < 0 ||
      args[args.indexOf("-D") + 1] !== data
    )
      throw new Error("PostgreSQL process identity mismatch " + data);
    const stopped = spawnSync(
      join(dirname(executable), "pg_ctl"),
      ["-D", data, "-m", "fast", "-w", "-t", "30", "stop"],
      { stdio: "inherit", timeout: 40_000, env: verifierEnv() },
    );
    if (stopped.error || stopped.status !== 0 || existsSync(file))
      throw new Error("PostgreSQL shutdown not proven " + data);
  }
  // A postmaster may have detached during startup before writing its pid
  // file. Preserve the directory if any such process still claims our data.
  if (process.platform === "linux") {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/u.test(entry)) continue;
      const proc = join("/proc", entry);
      try {
        if (lstatSync(proc).uid !== uid) continue;
        const args = readFileSync(join(proc, "cmdline"), "utf8").split("\0");
        const index = args.indexOf("-D");
        if (
          index >= 0 &&
          args[index + 1] &&
          inside(root, resolve(args[index + 1])) &&
          basename(readlinkSync(join(proc, "exe"))) === "postgres"
        ) {
          throw new Error(
            "Unstopped owned PostgreSQL process: " + args[index + 1],
          );
        }
      } catch (error) {
        if (!["ENOENT", "ESRCH"].includes(error.code)) throw error;
      }
    }
  }
  rmSync(root, { recursive: true, force: true });
}

export async function runVerifiers(
  selected,
  {
    run = runChild,
    cwd = process.cwd(),
    env = process.env,
    timeoutMs: limit = timeoutMs,
    signal,
    print = console.log,
    beforeEach = () => {},
    afterEach = () => {},
    createTemp = () =>
      mkdtempSync(join(realpathSync(tmpdir()), "vera-verifier-")),
    cleanup = cleanupOwnedTemp,
  } = {},
) {
  const rows = [];
  let unsafe = false;
  for (const entry of selected) {
    const start = performance.now();
    let outcome, temp;
    if (unsafe || signal?.aborted) outcome = { result: "NOT RUN", code: null };
    else {
      try {
        await beforeEach(entry);
        temp = createTemp();
        print("=== " + entry.name + " ===");
        outcome = await run(entry.name, {
          cwd,
          env: { ...verifierEnv(env), TMPDIR: temp },
          timeoutMs: limit,
          signal,
        });
      } catch (error) {
        outcome = {
          result: "FAIL",
          code: null,
          error: String(error),
          unsafe: true,
        };
      }
      try {
        if (temp && !outcome.unsafe) cleanup(temp);
        if (temp && outcome.unsafe) print("Retained owned temp: " + temp);
        await afterEach(entry, outcome);
      } catch (error) {
        outcome = {
          ...outcome,
          result: "FAIL",
          unsafe: true,
          error: [
            outcome.error,
            String(error),
            temp ? "Temp: " + temp : undefined,
          ]
            .filter(Boolean)
            .join("; "),
        };
      }
      unsafe ||= Boolean(outcome.unsafe);
    }
    const row = { ...entry, ...outcome, elapsedMs: performance.now() - start };
    rows.push(row);
    if (row.error) print(row.name + ": " + row.error);
  }
  print(formatTable(rows));
  return {
    rows,
    exitCode:
      rows.length &&
      rows.every((row) => row.result === "PASS") &&
      !signal?.aborted
        ? 0
        : 1,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const cwd = process.cwd();
  const { scripts } = JSON.parse(
    readFileSync(join(cwd, "package.json"), "utf8"),
  );
  const selected = selectVerifiers(scripts, args);
  const env = verifierEnv();
  let sha;
  if (selected.some((row) => row.group === "mutations"))
    sha = assertMutationCheckout(cwd, env);
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const result = await runVerifiers(selected, {
      cwd,
      env,
      signal: controller.signal,
      beforeEach: (entry) => {
        if (entry.group === "mutations") assertMutationCheckout(cwd, env, sha);
      },
      afterEach: (entry) => {
        if (entry.group === "mutations") assertMutationCheckout(cwd, env, sha);
      },
    });
    // Write only the supervisor's table, not arbitrary verifier stdout.
    // Do not expose the Actions summary path to the child environment.
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        formatTable(result.rows) + "\n",
      );
    process.exitCode = result.exitCode;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
