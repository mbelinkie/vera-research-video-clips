import { spawn } from "node:child_process";
import type * as FileSystem from "node:fs/promises";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  accessIntentPath,
  readAccessIntent,
  supervisorPermission,
  writeAccessIntent,
} from "../../scripts/pilot-host/access-intent.ts";
import { supervise, untilStopped } from "../../scripts/pilot-host/cli.ts";
import { RotatingLog } from "../../scripts/pilot-host/files.ts";
import { labelFor } from "../../scripts/pilot-host/launchd.ts";

// Permission bits do not stop a test that runs as root, so refuse the open.
const refusal = vi.hoisted(() => ({ code: "", path: "" }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof FileSystem>();
  return {
    ...real,
    async open(...args: Parameters<typeof real.open>) {
      if (refusal.code && args[0] === refusal.path)
        throw Object.assign(new Error("refused"), { code: refusal.code });
      return real.open(...args);
    },
  };
});

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  refusal.code = "";
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function pilot() {
  const home = await mkdtemp(join(tmpdir(), "vera-supervisor-"));
  roots.push(home);
  refusal.path = accessIntentPath(home);
  const path = join(home, "api.log");
  const lines = async () =>
    (await readFile(path, "utf8").catch(() => ""))
      .split("\n")
      .map((line) => line.replace(/^\[[^\]]+\] /u, ""));
  return { home, path, lines };
}
// Only setInterval is ever faked here, so this waits in real time.
async function until(ready: () => boolean | Promise<boolean>) {
  for (let tries = 0; tries < 400; tries++) {
    if (await ready()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error("The supervisor did not get there.");
}
/** Stands in for the API: it runs until it is told to stop. */
const service = {
  name: "Research API",
  command: process.execPath,
  args: ["-e", 'console.log("service ready"); setInterval(() => {}, 1000);'],
  env: {} as Record<string, string>,
};
const on = { version: 1, api: true, tunnel: false } as const;
const permitted =
  (home: string, list = async () => `"${labelFor("api")}" => enabled`) =>
  (note: (detail: string) => void) =>
    supervisorPermission(home, "api", list, readAccessIntent, note);

describe("why a supervisor stopped its service", () => {
  it("logs the signal of a normal stop", async () => {
    const { path, lines } = await pilot();
    const from = (file: string) =>
      JSON.stringify(
        new URL(`../../scripts/pilot-host/${file}`, import.meta.url).href,
      );
    // `npm run pilot -- stop` has launchd send this same signal.
    const supervisor = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { supervise } from ${from("cli.ts")};
         import { RotatingLog } from ${from("files.ts")};
         process.exit(await supervise({
           ...${JSON.stringify(service)},
           log: new RotatingLog(${JSON.stringify(path)}),
         }));`,
      ],
      { stdio: "ignore" },
    );
    const exited = new Promise((done) => supervisor.once("exit", done));
    try {
      await until(async () => (await lines()).includes("service ready"));
      supervisor.kill("SIGTERM");
      expect(await exited).toBe(0);
    } finally {
      supervisor.kill("SIGKILL");
    }
    expect((await lines()).slice(-3)).toEqual([
      "stopping Research API: received SIGTERM",
      expect.stringMatching(/^Research API exited \(\d+, requested\)$/u),
      "",
    ]);
  }, 30_000);

  it.each([
    [
      "",
      `macOS did not list ${labelFor("api")} once as enabled (0 characters, 0 mentions)`,
    ],
    [
      `"${labelFor("api")}" => disabled`,
      `macOS listed ${labelFor("api")} as disabled`,
    ],
  ])(
    "survives one misread check, says what it saw, and stops if it repeats (%s)",
    async (misread, saw) => {
      const { home, path, lines } = await pilot();
      await writeAccessIntent(home, on);
      let empty = 0;
      let checks = 0;
      const running = supervise({
        ...service,
        log: new RotatingLog(path),
        permitted: permitted(home, async () => {
          checks++;
          return empty-- > 0 ? misread : `"${labelFor("api")}" => enabled`;
        }),
      });
      await until(async () => (await lines()).includes("service ready"));
      const doubt = `Research API: doubtful permission check, asking again: ${saw}`;
      empty = 1;
      await until(async () => (await lines()).includes(doubt));
      const after = checks;
      await until(() => checks >= after + 2);
      expect((await lines()).join()).not.toContain("stopping");
      empty = 100;
      expect(await running).toBe(0);
      expect(await lines()).toEqual([
        "starting Research API (supervisor pid " + process.pid + ")",
        "service ready",
        doubt,
        doubt,
        `stopping Research API: permission could not be confirmed; ${saw}`,
        expect.stringMatching(/^Research API exited \(\d+, requested\)$/u),
        "",
      ]);
    },
    30_000,
  );

  it.each([
    [
      true,
      `; last doubtful check: macOS listed ${labelFor("api")} as disabled`,
    ],
    [false, ""],
  ])(
    "stops after a minute without a yes, and keeps what macOS last said (mixed: %s)",
    async (mixed, saw) => {
      const { home, path, lines } = await pilot();
      await writeAccessIntent(home, on);
      let checks = -1; // The first check, before the service starts, says yes.
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      const running = supervise({
        ...service,
        log: new RotatingLog(path),
        permitted: permitted(home, async () => {
          checks++;
          if (checks === 0) return `"${labelFor("api")}" => enabled`;
          if (mixed && checks % 2) return `"${labelFor("api")}" => disabled`;
          throw new Error("launchctl timed out");
        }),
      });
      await until(async () => (await lines()).includes("service ready"));
      for (let second = 1; second <= 60; second++) {
        expect((await lines()).join()).not.toContain("stopping");
        vi.advanceTimersByTime(1000);
        await until(() => checks === second);
        await new Promise((done) => setTimeout(done, 25));
      }
      expect(await running).toBe(0);
      expect((await lines()).slice(-3)).toEqual([
        `stopping Research API: permission checks went unanswered${saw}`,
        expect.stringMatching(/^Research API exited \(\d+, requested\)$/u),
        "",
      ]);
    },
    30_000,
  );

  it("logs a failed health check", async () => {
    const { path, lines } = await pilot();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const healthy = vi.fn(async () => false);
    const running = supervise({
      ...service,
      log: new RotatingLog(path),
      healthy,
    });
    await until(async () => (await lines()).includes("service ready"));
    for (const check of [1, 2, 3]) {
      expect((await lines()).join()).not.toContain("stopping");
      vi.advanceTimersByTime(20_000);
      await until(() => healthy.mock.calls.length === check);
      await new Promise((done) => setTimeout(done, 25));
    }
    expect(await running).toBe(1);
    expect((await lines()).slice(-4)).toEqual([
      "Research API: health check failed 3 times; stopping",
      "stopping Research API: unhealthy",
      expect.stringMatching(/^Research API exited \(\d+\)$/u),
      "",
    ]);
  }, 30_000);

  it.each([
    ["", "permission to run was withdrawn"],
    [
      "EACCES",
      "the saved permission file could not be opened; permission file invalid (EACCES)",
    ],
    [
      "EPERM",
      "the saved permission file could not be opened; permission file invalid (EPERM)",
    ],
  ])(
    "stops when permission is gone, and says how (%s)",
    async (code, reason) => {
      const { home, path, lines } = await pilot();
      await writeAccessIntent(home, on);
      const running = supervise({
        ...service,
        log: new RotatingLog(path),
        permitted: permitted(home),
      });
      await until(async () => (await lines()).includes("service ready"));
      if (code) refusal.code = code;
      else await writeAccessIntent(home, { ...on, api: false });
      expect(await running).toBe(0);
      expect((await lines()).slice(-3)).toEqual([
        `stopping Research API: ${reason}`,
        expect.stringMatching(/^Research API exited \(\d+, requested\)$/u),
        "",
      ]);
    },
    30_000,
  );

  it("never starts a service whose permission file cannot be opened", async () => {
    const { home, path, lines } = await pilot();
    await writeAccessIntent(home, on);
    refusal.code = "EACCES";
    expect((await readAccessIntent(home)).intent).toEqual({
      version: 1,
      api: false,
      tunnel: false,
    });
    expect(
      await supervise({
        ...service,
        log: new RotatingLog(path),
        permitted: permitted(home),
      }),
    ).toBe(1);
    expect((await lines()).join()).not.toContain("service ready");
  });
});

describe("a service that runs in the supervisor's own process", () => {
  it.each([
    ["denied", "permission to run was withdrawn"],
    ["unreadable", "the saved permission file could not be opened; EPERM"],
  ] as const)(
    "says why it stops when permission is %s",
    async (answer, why) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const written: string[] = [];
      let done = false;
      const signals = process.listenerCount("SIGTERM");
      void untilStopped(
        "Journal broker",
        async (note) => {
          if (answer === "unreadable") note("EPERM");
          return answer;
        },
        (line) => written.push(line.replace(/^\[[^\]]+\] /u, "")),
      ).then(() => (done = true));
      await until(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
        return done;
      });
      expect(written.at(-1)).toBe(`stopping Journal broker: ${why}\n`);
      expect(
        written.filter((line) => line.startsWith("stopping")),
      ).toHaveLength(1);
      expect(process.listenerCount("SIGTERM")).toBe(signals);
    },
  );
});
