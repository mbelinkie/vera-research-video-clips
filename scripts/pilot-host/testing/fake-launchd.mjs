// Tests only (#287). A small stand-in for launchd and `launchctl`, for Linux: it
// runs the generated plists with exactly the program, folder and environment they
// name, restarts them, stops them within ExitTimeOut, and prints what the host
// reads. It proves the files, not macOS. `serve <folder>` is launchd; anything
// else is one launchctl command.
import { spawn } from "node:child_process";
import { mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { createServer, connect } from "node:net";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";

const [folder, mode, ...args] = process.argv.slice(2);
const socket = join(folder, "launchd.sock");
if (mode !== "serve") {
  const client = connect(socket);
  let answer = "";
  client.on("data", (chunk) => (answer += chunk));
  client.on("error", () => {
    process.stderr.write("launchd is not running\n");
    process.exit(1);
  });
  client.on("end", () => {
    const { code, out, err } = JSON.parse(answer);
    process.stdout.write(out);
    process.stderr.write(err);
    process.exitCode = code;
  });
  client.write(JSON.stringify([mode, ...args]) + "\n");
} else {
  rmSync(socket, { force: true });
  const loaded = new Map();
  const overrides = new Map();
  const unescape = (text) =>
    text
      .replace(/&lt;/gu, "<")
      .replace(/&gt;/gu, ">")
      .replace(/&quot;/gu, '"')
      .replace(/&apos;/gu, "'")
      .replace(/&amp;/gu, "&");
  /** The subset of plist the host writes; anything else is a failed test. */
  function parse(text) {
    const tokens = [
      ...text.matchAll(
        /<(dict|array)>|<\/(dict|array)>|<(key|string|integer)>([^<]*)<\/\3>|<(true|false)\/>/gu,
      ),
    ];
    let at = 0;
    const value = () => {
      const [, open, , kind, content, flag] = tokens[at++];
      if (flag) return flag === "true";
      if (kind === "integer") return Number(content);
      if (kind) return unescape(content);
      if (open === "array") {
        const list = [];
        while (tokens[at][2] !== "array") list.push(value());
        at++;
        return list;
      }
      const dict = {};
      while (tokens[at][2] !== "dict") {
        if (tokens[at][3] !== "key") throw new Error("Invalid plist");
        const key = unescape(tokens[at++][4]);
        dict[key] = value();
      }
      at++;
      return dict;
    };
    const plist = value();
    if (at !== tokens.length) throw new Error("Invalid plist");
    return plist;
  }
  function launch(job) {
    const { plist } = job;
    mkdirSync(dirname(plist.StandardErrorPath), { recursive: true });
    const child = spawn(
      "/bin/sh",
      [
        "-c",
        `umask ${plist.Umask.toString(8)}; exec "$@"`,
        "sh",
        ...plist.ProgramArguments,
      ],
      {
        cwd: plist.WorkingDirectory,
        // As launchd does: nothing of this process's own environment.
        env: { HOME: process.env.HOME, ...plist.EnvironmentVariables },
        detached: true,
        stdio: [
          "ignore",
          openSync(plist.StandardOutPath, "a"),
          openSync(plist.StandardErrorPath, "a"),
        ],
      },
    );
    job.child = child;
    job.runs++;
    child.on("exit", (code) => {
      // As launchd does unless a job asks otherwise (AbandonProcessGroup).
      signalGroup(child, "SIGKILL");
      job.lastExit = code ?? 1;
      job.child = undefined;
      job.exited?.();
      if (plist.KeepAlive && !job.stopping)
        // Two seconds here; the plist's own 15 are launchd's business.
        job.timer = setTimeout(() => launch(job), 2_000);
    });
  }
  const signalGroup = (child, signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      /* already gone */
    }
  };
  const fail = (err, code = 113) => ({ code, out: "", err: err + "\n" });
  const ok = (out = "") => ({ code: 0, out, err: "" });
  const label = (target) => target.split("/").at(-1);
  async function command([verb, target, path]) {
    if (verb === "enable" || verb === "disable") {
      overrides.set(label(target), verb === "enable");
      return ok();
    }
    if (verb === "print-disabled")
      return ok(
        "disabled services = {\n" +
          [...overrides]
            .map(([k, v]) => `\t"${k}" => ${v ? "enabled" : "disabled"}\n`)
            .join("") +
          "}\n",
      );
    if (verb === "bootstrap") {
      const plist = parse(readFileSync(path, "utf8"));
      if (loaded.has(plist.Label))
        return fail("Bootstrap failed: 37: Operation already in progress", 37);
      if (!(overrides.get(plist.Label) ?? !plist.Disabled))
        return fail("Bootstrap failed: 5: Input/output error", 5);
      const job = { plist, path, runs: 0 };
      loaded.set(plist.Label, job);
      if (plist.RunAtLoad) launch(job);
      return ok();
    }
    if (verb === "shutdown") {
      // Match the per-login reservation and token made by mac-check-safety.ts.
      const scratchFolder = new RegExp(
        `^/.*/vmc-${userInfo().uid}-[a-f0-9]{16}/launchd$`,
        "u",
      );
      if (!scratchFolder.test(folder))
        return fail(
          "Refusing to stop a stand-in outside a Mac check folder",
          1,
        );
      if (loaded.size)
        return fail("Refusing to stop a stand-in with loaded jobs", 1);
      server.close();
      return ok();
    }
    if (verb === "kill") {
      if (target !== "SIGKILL") return fail("Unexpected signal", 1);
      const owned = loaded.get(label(path));
      if (!owned?.child) return fail("No such process");
      owned.child.kill("SIGKILL");
      return ok();
    }
    const job = loaded.get(label(target));
    if (!job)
      return fail(
        `Could not find service "${label(target)}" in domain for port`,
      );
    if (verb === "print")
      return ok(
        `${target} = {\n\tpath = ${job.path}\n\tstate = ${job.child ? "running" : "waiting"}\n\truns = ${job.runs}\n${job.child ? `\tpid = ${job.child.pid}\n` : ""}\tlast exit code = ${job.lastExit ?? "(never exited)"}\n}\n`,
      );
    if (verb === "kickstart") {
      if (!job.child) launch(job);
      return ok();
    }
    if (verb === "bootout") {
      job.stopping = true;
      clearTimeout(job.timer);
      if (job.child) {
        const { child } = job;
        const gone = new Promise((done) => (job.exited = done));
        child.kill("SIGTERM");
        const kill = setTimeout(
          () => signalGroup(child, "SIGKILL"),
          (job.plist.ExitTimeOut ?? 20) * 1000,
        );
        await gone;
        clearTimeout(kill);
        // launchd ends whatever the job left in its own process group.
        signalGroup(child, "SIGKILL");
      }
      loaded.delete(job.plist.Label);
      return ok();
    }
    return fail("Unknown launchctl command", 1);
  }
  // A power cut: everything dies at once, and nothing is told.
  process.on("SIGUSR2", () => {
    for (const job of loaded.values()) {
      job.stopping = true;
      clearTimeout(job.timer);
      if (job.child) signalGroup(job.child, "SIGKILL");
    }
    loaded.clear();
  });
  const server = createServer({ allowHalfOpen: true }, (client) => {
    let text = "";
    client.on("error", () => undefined);
    client.on("data", (chunk) => {
      text += chunk;
      if (!text.endsWith("\n")) return;
      command(JSON.parse(text)).then(
        (answer) => client.end(JSON.stringify(answer)),
        (error) => client.end(JSON.stringify(fail(String(error), 1))),
      );
    });
  }).listen(socket, () => process.stdout.write("ready\n"));
}
