// #287: shared mode as the Mac runs it. The generated LaunchAgents start the real
// commands of real release folders on a real PostgreSQL. launchd itself is a small
// stand-in (testing/fake-launchd.mjs), so macOS keeps its own short checklist.
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  lstat,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { canRunStack } from "../front-door/stack.ts";
import {
  hostNodeIsNewEnough,
  startSyntheticMac,
  type SyntheticMac,
} from "./testing/shared-mac.ts";

vi.setConfig({ testTimeout: 150_000, hookTimeout: 150_000 });
const jobs = [
  "api",
  "worker",
  "authoring",
  "broker",
  "tunnel",
  "backup",
  "drill",
] as const;
type Fence = { mode: string; epoch: number; operation: string };
const fenceOf = async (mac: SyntheticMac) =>
  JSON.parse(
    await readFile(join(mac.home, "shared/gate/fence.json"), "utf8"),
  ) as Fence;
const noOperation = (mac: SyntheticMac) =>
  expect(
    lstat(join(mac.home, "state/shared-operation.json")),
  ).rejects.toThrow();
const opened = async (mac: SyntheticMac) => {
  const { code, output } = await mac.pilot(
    "shared-activate",
    mac.live,
    mac.at("pictures"),
  );
  expect(output).toContain("The shared catalog is open.");
  expect(code, output).toBe(0);
};
const run = describe.skipIf(!canRunStack || !hostNodeIsNewEnough);

run("both services from their own LaunchAgents", () => {
  let mac: SyntheticMac;
  let backup: string;
  let saved: string[];
  beforeAll(async () => {
    mac = await startSyntheticMac();
    await opened(mac);
  });
  afterAll(() => mac?.stop());

  it("reaches both modes after one sign-in, and Authoring only through the front door", async () => {
    const me = await mac.signIn();
    expect(await me.call("GET", `/p/${mac.projectId}/research`)).toMatchObject({
      status: 200,
      text: "Research page",
    });
    const page = await me.call("GET", `/p/${mac.projectId}/authoring`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('src="/next/app.js"');
    expect(await me.history()).toHaveLength(1);
    // Straight to Authoring's port, as a tunnel pointed there would arrive.
    const authoring = mac.ports.authoring;
    for (const path of [
      `/p/${mac.projectId}/authoring`,
      `/authoring/projects/${mac.projectId}/document`,
      "/v1/agent-pairing/consume",
      "/next/app.js",
    ])
      for (const headers of [
        { host: "research.example.test" },
        { host: `127.0.0.1:${authoring}`, "cf-connecting-ip": "203.0.113.9" },
      ] as Record<string, string>[]) {
        const { status } = await mac.ask(authoring, "GET", path, headers);
        expect([400, 403], `${path} ${JSON.stringify(headers)}`).toContain(
          status,
        );
      }
    // The public listener, with the tunnel switch off, never serves Authoring.
    const { status } = await mac.ask(
      mac.ports.api,
      "GET",
      `/p/${mac.projectId}/authoring`,
      { host: "research.example.test" },
    );
    expect([401, 403]).toContain(status);
  });

  it("puts no secret in a plist, a log, a state file or a command line", async () => {
    const texts = await Promise.all(jobs.map((job) => mac.plist(job)));
    for (const folder of ["logs", "state"])
      for (const name of await readdir(join(mac.home, folder))) {
        const file = join(mac.home, folder, name);
        if ((await lstat(file)).isFile())
          texts.push(await readFile(file, "utf8"));
      }
    for (const process of await readdir("/proc"))
      if (/^\d+$/u.test(process))
        texts.push(
          await readFile(`/proc/${process}/cmdline`, "utf8").catch(() => ""),
        );
    for (const secret of mac.secrets)
      expect(texts.filter((text) => text.includes(secret))).toEqual([]);
    for (const job of ["authoring", "broker"] as const) {
      const plist = await mac.plist(job);
      expect(plist).toContain("<key>Disabled</key><true/>");
      expect(plist).toContain(`<string>run-${job}</string>`);
      expect(plist).not.toContain("shared.env");
    }
  });

  it("backs up both while someone types, and loses nothing that was accepted", async () => {
    const me = await mac.signIn();
    const editor = await me.edit();
    let typed = "";
    let accepted = "";
    const typing = setInterval(() => {
      if (!editor.unsynced()) accepted = typed;
      const word = ` w${typed.length}`;
      typed += word;
      editor.type(word);
    }, 40);
    await new Promise((done) => setTimeout(done, 1_500));
    const running = mac.pilot("backup");
    // The service ends the connection itself, before anything is copied.
    await editor.closed;
    clearInterval(typing);
    const { code, output } = await running;
    expect(code, output).toBe(0);
    await noOperation(mac);
    expect(accepted.length).toBeGreaterThan(20);
    const again = await mac.signIn();
    saved = await again.history();
    expect(saved.length).toBeGreaterThan(1);
    expect(saved.at(-1)).toContain(accepted);
    expect(
      saved.at(-1)!.endsWith(typed) ||
        typed.startsWith(saved.at(-1)!.slice(saved.at(-1)!.indexOf(" w0"))),
    ).toBe(true);
    [backup] = (await mac.state<{ operation: string }[]>("shared-backups")).map(
      (entry) => entry.operation,
    ) as [string];
    const state = await mac.state<{ lastSuccess: { name: string } }>("backup");
    expect(state.lastSuccess.name).toBe(`vera-shared-${backup}.verabk`);
  });

  it("restores that script with its whole history, and says what a restore costs", async () => {
    const me = await mac.signIn();
    const editor = await me.edit();
    editor.type(" Written after the backup.");
    await vi.waitFor(
      async () =>
        expect((await me.history()).at(-1)).toContain("Written after"),
      { timeout: 10_000, interval: 500 },
    );
    editor.close();
    const { code, output } = await mac.pilot("restore", backup);
    expect(code, output).toBe(0);
    expect(output).toContain("everyone signs in again");
    const again = await mac.signIn();
    expect(await again.history()).toEqual(saved);
    const record = await mac.state<{
      identity: { database: { databaseName: string } };
    }>("shared-release");
    expect(record.identity.database.databaseName).not.toBe(mac.live);
    // It keeps working: another save, from the restored database.
    const editing = await again.edit();
    editing.type(" Carried on.");
    await vi.waitFor(() => expect(editing.unsynced()).toBe(false));
    editing.close();
    expect((await mac.pilot("restore", "0".repeat(8))).output).toContain(
      "not listed",
    );
    expect((await mac.pilot("recover", "/a", "/b")).output).toContain(
      "restore OPERATION",
    );
  });

  it("drills the backup of both, and status reports the pair", async () => {
    const { code, output } = await mac.pilot("drill");
    expect(code, output).toBe(0);
    expect(output).toContain("compared row by row");
    const { output: text } = await mac.pilot("status", "--json");
    const status = JSON.parse(text) as Record<string, any>;
    expect(status.shared).toMatchObject({
      gate: "open",
      operation: null,
      authoringAnswers: "ok",
      releases: { research: "1".repeat(40), authoring: "2".repeat(40) },
      jobs: { broker: { running: true }, authoring: { running: true } },
    });
    expect(status.shared.backups).toHaveLength(2);
    // Only that this folder is on the same disk, which is true here.
    expect(status.problems).toEqual([
      expect.stringContaining("not off-device"),
    ]);
    const { length } = await mac.query(
      "postgres",
      "SELECT 1 FROM pg_database WHERE datname LIKE 'vera_shared_drill%'",
    );
    expect(length).toBe(0);
  });

  it("stops and starts everything by the saved consent, and refuses to be switched off", async () => {
    expect((await mac.pilot("stop")).code).toBe(0);
    for (const job of ["api", "worker", "authoring", "broker"] as const)
      expect(await mac.pid(job), job).toBe(0);
    // A backup of a stopped Mac works, and starts nothing by itself.
    const { code, output } = await mac.pilot("backup");
    expect(code, output).toBe(0);
    expect(await mac.pid("authoring")).toBe(0);
    await mac.writeEnv({ PILOT_SHARED_CATALOG: undefined });
    try {
      for (const command of ["start", "backup", "status", "run-api"])
        expect((await mac.pilot(command)).output).toContain(
          "Set PILOT_SHARED_CATALOG=on again",
        );
    } finally {
      await mac.writeEnv();
    }
    expect((await mac.pilot("start")).code).toBe(0);
    await vi.waitFor(
      async () =>
        expect((await mac.pilot("status")).output).toContain(
          "answers Research: ok",
        ),
      { timeout: 60_000, interval: 1_000 },
    );
  });
});

run("when something is wrong", () => {
  let mac: SyntheticMac;
  beforeAll(async () => {
    mac = await startSyntheticMac();
    await opened(mac);
  });
  afterAll(() => mac?.stop());
  const healthy = () =>
    vi.waitFor(
      async () => {
        const { output } = await mac.pilot("status", "--json");
        const { problems, shared } = JSON.parse(output) as Record<string, any>;
        expect(
          (problems as string[]).filter(
            (p) => !/off-device|successful|API is|Research API/u.test(p),
          ),
        ).toEqual([]);
        expect(shared.authoringAnswers).toBe("ok");
      },
      { timeout: 60_000, interval: 1_000 },
    );

  it("names each missing or unsafe piece at start, for the process that needs it", async () => {
    const secret = (name: string) => mac.at("secrets", name);
    const refused = async (job: string, ...named: string[]) => {
      const { code, output } = await mac.pilot(`run-${job}`);
      expect(code).toBe(1);
      for (const text of named) expect(output).toContain(text);
      for (const value of mac.secrets) expect(output).not.toContain(value);
    };
    await chmod(secret("front-door.secret"), 0o644);
    await refused("api", "front-door.secret can be read by other people");
    await refused("authoring", "front-door.secret can be read by other people");
    await chmod(secret("front-door.secret"), 0o600);

    const broker = await readFile(secret("broker.password"), "utf8");
    const research = await readFile(secret("research.password"), "utf8");
    await rm(secret("broker.password"));
    await refused("broker", "broker.password is missing");
    await symlink(secret("research.password"), secret("broker.password"));
    await refused("broker", "broker.password is not an ordinary file");
    await rm(secret("broker.password"));
    await writeFile(secret("broker.password"), "short", { mode: 0o600 });
    await refused("broker", "broker.password must hold one password");
    await writeFile(secret("broker.password"), broker);

    // Two password files swapped: each is well formed, and neither works.
    await writeFile(secret("research.password"), broker);
    await refused("api", "did not accept the Research login");
    await writeFile(secret("research.password"), research);

    await mac.writeEnv({}, { SHARED_AUTHORING_PORT: undefined });
    await refused("api", "SHARED_AUTHORING_PORT is missing in shared.env");
    await mac.writeEnv({}, { SHARED_AUTHORING_PORT: String(mac.ports.api) });
    await refused(
      "tunnel",
      "SHARED_AUTHORING_PORT must differ from CLOUD_API_PORT",
    );
    await mac.writeEnv({ AUTHORING_PORT: "40000" });
    await refused("api", "remove AUTHORING_PORT from pilot.env");
    await mac.writeEnv({}, { SHARED_JOURNAL_SECOND: mac.at("assets") });
    await refused("broker", "two separate disks");
    await mac.writeEnv();

    // Versions: another build in the recorded folder, and another contract.
    const manifest = join(mac.first.authoring.root, ".pilot-release.json");
    const kept = await readFile(manifest, "utf8");
    await writeFile(manifest, JSON.stringify({ commit: "9".repeat(40) }));
    await refused(
      "api",
      "versions do not match",
      "999999999999",
      "222222222222",
    );
    await writeFile(manifest, kept);
    const contract = join(
      mac.first.authoring.root,
      "packages/project-service-host/shared-host.json",
    );
    // A hard link to the checkout: replace it, never write through it.
    const original = await readFile(contract, "utf8");
    await rm(contract);
    await writeFile(contract, '{ "contract": 2 }');
    await refused(
      "authoring",
      "Research needs host contract 1, Authoring has 2",
    );
    await rm(contract);
    await writeFile(contract, original);
    // A release folder that is not the one that was opened.
    const other = await mac.release("research", "8".repeat(40));
    const stray = spawn(
      process.execPath,
      ["--import", "tsx", "scripts/pilot-host/cli.ts", "run-api"],
      {
        cwd: other.root,
        env: {
          HOME: mac.root,
          PATH: `${mac.bin}:/usr/bin:/bin`,
          PILOT_ENV_FILE: join(mac.home, "pilot.env"),
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let said = "";
    stray.stderr.on("data", (chunk) => (said += chunk));
    await once(stray, "close");
    expect(said).toContain("versions do not match");
    // Every one of these left the running services alone.
    await mac.pilot("stop");
    await mac.pilot("start");
    await healthy();
  });

  it("starts in any order: Research waits for the broker, and a crashed broker comes back", async () => {
    await mac.pilot("stop");
    for (const job of ["api", "broker", "authoring", "worker"] as const)
      await mac.launchctl("enable", mac.target(job));
    await writeFile(
      join(mac.home, "state/access-intent.json"),
      JSON.stringify({ version: 1, api: true, tunnel: false }),
      { mode: 0o600 },
    );
    const load = (job: (typeof jobs)[number]) =>
      mac.launchctl("bootstrap", "gui/0", mac.plistPath(job));
    await load("api");
    await new Promise((done) => setTimeout(done, 3_000));
    expect(await mac.pid("api")).toBeGreaterThan(0);
    await load("worker");
    await load("authoring");
    await load("broker");
    await healthy();
    const before = await mac.pid("broker");
    process.kill(before, "SIGKILL");
    await vi.waitFor(
      async () => {
        const now = await mac.pid("broker");
        expect(now).toBeGreaterThan(0);
        expect(now).not.toBe(before);
      },
      { timeout: 20_000, interval: 300 },
    );
    await healthy();
  });

  it("still backs up both when Authoring keeps crashing, and says it is down", async () => {
    await chmod(mac.at("secrets", "authoring.password"), 0o640);
    process.kill(await mac.pid("authoring"), "SIGKILL");
    await vi.waitFor(
      async () => {
        const { output } = await mac.pilot("status");
        expect(output).toContain("authoring.password can be read");
      },
      { timeout: 30_000, interval: 1_000 },
    );
    // Research alone keeps working.
    const me = await mac.signIn();
    expect((await me.call("GET", `/p/${mac.projectId}/research`)).status).toBe(
      200,
    );
    expect((await me.call("GET", `/p/${mac.projectId}/authoring`)).status).toBe(
      503,
    );
    await mac.writeStartTimeout(8_000);
    const { code, output } = await mac.pilot("backup");
    expect(output).toContain("of Research and Authoring verified");
    expect(output).toContain("Authoring is not answering Research");
    expect(code).toBe(1);
    await noOperation(mac);
    await chmod(mac.at("secrets", "authoring.password"), 0o600);
    await healthy();
  });

  it("closes nothing while a service still runs outside launchd", async () => {
    const before = await fenceOf(mac);
    const record = await mac.state<{ identity: unknown }>("shared-release");
    const stray = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import {SharedAdmissionGate} from ${JSON.stringify(new URL("./shared-admission-fence.ts", import.meta.url).href)};
         await new SharedAdmissionGate(${JSON.stringify(join(mac.home, "shared/gate"))}).admit(${JSON.stringify(record.identity)}, "authoring", "startup");
         process.stdout.write("held"); setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    await once(stray.stdout, "data");
    try {
      const { code, output } = await mac.pilot("backup");
      expect(code).toBe(1);
      expect(output).toContain(
        `Authoring is still running outside launchd (pid ${stray.pid}). Nothing was closed.`,
      );
      expect(await fenceOf(mac)).toEqual(before);
    } finally {
      stray.kill("SIGKILL");
      await once(stray, "close");
    }
    expect((await mac.pilot("shared-recover")).code).toBe(0);
    await healthy();
    // The dead lease it left is retired by the next backup.
    expect((await mac.pilot("backup")).code).toBe(0);
  });

  it.each(["before the copy", "during the copy"])(
    "comes back from a power cut %s, after a login that reloads everything",
    async (moment) => {
      const { epoch } = await fenceOf(mac);
      const host = await mac.pilotProcess("backup");
      const marker =
        moment === "before the copy"
          ? async () => (await fenceOf(mac)).mode === "closed"
          : async () =>
              (await readdir(join(mac.home, "staging"))).some((n) =>
                n.startsWith("shared-backup-"),
              );
      await vi.waitFor(async () => expect(await marker()).toBe(true), {
        timeout: 40_000,
        interval: 10,
      });
      process.kill(-host.pid!, "SIGKILL");
      await mac.powerCut();
      expect((await fenceOf(mac)).mode).toBe("closed");
      await mac.login();
      expect((await mac.pilot("run-api")).output).toContain(
        "nothing is working on it",
      );
      const status = await mac.pilot("status");
      expect(status.output).toContain(
        "A shared backup stopped part-way. Run `npm run pilot -- shared-recover`.",
      );
      expect((await mac.pilot("backup")).output).toContain("stopped part-way");
      const { code, output } = await mac.pilot("shared-recover");
      expect(code, output).toBe(0);
      expect(await fenceOf(mac)).toMatchObject({
        mode: "open",
        epoch: epoch + 1,
      });
      expect(
        (await readdir(join(mac.home, "staging"))).filter((n) =>
          n.startsWith("shared-"),
        ),
      ).toEqual([]);
      await noOperation(mac);
      await healthy();
      expect(await (await mac.signIn()).history()).toHaveLength(1);
    },
  );

  it("reopens after the broker closed the gate on a change it could not confirm", async () => {
    await mac.script(
      `import {SharedAdmissionGate} from "./scripts/pilot-host/shared-admission-fence.ts";
       import {readRecord} from "./scripts/pilot-host/shared-state.ts";
       const {identity} = await readRecord(${JSON.stringify(mac.home)});
       await new SharedAdmissionGate(${JSON.stringify(join(mac.home, "shared/gate"))}).close(identity, crypto.randomUUID());`,
    );
    expect((await mac.pilot("backup")).output).toContain("shared-recover");
    const { code, output } = await mac.pilot("shared-recover");
    expect(code, output).toBe(0);
    await healthy();
  });

  it("finishes an opening that was not written down, and refuses one it does not know", async () => {
    const path = join(mac.home, "state/shared-release.json");
    const before = await readFile(path, "utf8");
    expect((await mac.pilot("backup")).code).toBe(0);
    await mac.pilot("stop");
    await writeFile(path, before);
    const record = JSON.parse(before) as { operation: string };
    // Nothing says which operation opened it: refuse and change nothing.
    const fence = await fenceOf(mac);
    const unknown = await mac.pilot("shared-recover");
    expect(unknown.code).toBe(1);
    expect(unknown.output).toContain("do not belong together");
    expect(await fenceOf(mac)).toEqual(fence);
    expect(await readFile(path, "utf8")).toBe(before);
    // With the operation's own note it is a known state.
    await writeFile(
      join(mac.home, "state/shared-operation.json"),
      JSON.stringify({
        format: 1,
        operation: fence.operation,
        kind: "backup",
        owner: { pid: 999_999, startedAtMs: 1, bootAtMs: 1 },
        startedAt: new Date().toISOString(),
        from: JSON.parse(before),
      }),
      { mode: 0o600 },
    );
    expect(record.operation).not.toBe(fence.operation);
    await writeFile(
      join(mac.home, "state/access-intent.json"),
      JSON.stringify({ version: 1, api: true, tunnel: false }),
      { mode: 0o600 },
    );
    const { code, output } = await mac.pilot("shared-recover");
    expect(code, output).toBe(0);
    await healthy();
  });
});

run("an update of both services", () => {
  let mac: SyntheticMac;
  beforeAll(async () => {
    mac = await startSyntheticMac();
    await opened(mac);
  });
  afterAll(() => mac?.stop());
  /** What `update` does, with releases that are already built. */
  const update = (pair: unknown) =>
    mac.script(
      `import {requireShared, sharedContext, rehearsal} from "./scripts/pilot-host/cli.ts";
       import {sharedUpdate} from "./scripts/pilot-host/shared-host.ts";
       const loaded = await requireShared();
       const live = loaded.record.identity.database.databaseName;
       const context = {...await sharedContext(loaded), startTimeoutMs: 20_000};
       await sharedUpdate(context, async () => (${JSON.stringify(pair)}), (from, to) => rehearsal(loaded, live)(from.roots, to));
       process.exit(0);`,
    );
  const migration = async (root: string) =>
    writeFile(
      join(root, "packages/db-cloud/migrations/9000_synthetic_update.sql"),
      "CREATE TABLE synthetic_update(id uuid PRIMARY KEY);\n",
    );
  const type = async (text: string) => {
    const me = await mac.signIn();
    const editor = await me.edit();
    editor.type(text);
    await vi.waitFor(
      async () => expect((await me.history()).at(-1)).toContain(text),
      {
        timeout: 10_000,
        interval: 300,
      },
    );
    editor.close();
    return me.history();
  };
  let history: string[];

  it("refuses releases that do not belong together before anything stops", async () => {
    const pid = await mac.pid("api");
    const authoring = await mac.release(
      "authoring",
      "a".repeat(40),
      async (root) => {
        const path = join(
          root,
          "packages/project-service-host/shared-host.json",
        );
        await rm(path);
        await writeFile(path, '{ "contract": 2 }');
      },
    );
    await expect(
      update({ research: mac.first.research, authoring }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("Authoring has 2"),
    });
    expect(await mac.pid("api")).toBe(pid);
    await noOperation(mac);
  });

  it("puts the old pair and every save back when the new one cannot open", async () => {
    history = await type(" Before the update.");
    const research = await mac.release("research", "3".repeat(40), migration);
    // Its rehearsal passes; on the real copy a leftover makes the migration fail.
    await mac.query(
      mac.live,
      "CREATE TABLE public.synthetic_update(id uuid); ALTER TABLE public.synthetic_update OWNER TO vera_catalog_owner",
    );
    await expect(
      update({ research, authoring: mac.first.authoring }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("The previous release is running"),
    });
    await noOperation(mac);
    expect(await (await mac.signIn()).history()).toEqual(history);
    expect(await mac.plist("api")).toContain(mac.first.research.root);
    const { name } = await mac
      .state<{ identity: { database: { databaseName: string } } }>(
        "shared-release",
      )
      .then((r) => ({ name: r.identity.database.databaseName }));
    await mac.query(name, "DROP TABLE public.synthetic_update");
  });

  it("keeps saving closed when the new pair opens but does not start, and undo brings the old one back", async () => {
    const research = await mac.release("research", "4".repeat(40), migration);
    const authoring = await mac.release(
      "authoring",
      "5".repeat(40),
      async (root) => {
        const path = join(root, "packages/project-service-host/src/serve.ts");
        const source = await readFile(path, "utf8");
        await rm(path);
        // It loads and answers --check; only a real start fails.
        await writeFile(
          path,
          source.replace(
            "infrastructure: SharedCatalogHostInfrastructure): Promise<QaRunningServer> {",
            "infrastructure: SharedCatalogHostInfrastructure): Promise<QaRunningServer> {\n  if (Date.now()) throw new QaStartupRefusal();",
          ),
        );
      },
    );
    await expect(update({ research, authoring })).rejects.toMatchObject({
      stderr: expect.stringMatching(
        /saving is still closed.*Authoring is not answering/su,
      ),
    });
    const me = await mac.ask(mac.ports.owner, "GET", "/api/session");
    expect(me.status).toBe(503);
    expect((await mac.pilot("backup")).output).toContain("update --undo");
    expect((await mac.pilot("status")).output).toContain(
      "An update is open but not finished",
    );
    const undone = await mac.pilot("update", "--undo");
    expect(undone.code, undone.output).toBe(0);
    await noOperation(mac);
    expect(await (await mac.signIn()).history()).toEqual(history);
    const record = await mac.state<{ releases: unknown }>("shared-release");
    expect(record.releases).toEqual({
      research: "1".repeat(40),
      authoring: "2".repeat(40),
    });
    expect((await mac.pilot("update", "--undo")).output).toContain(
      "no unfinished update",
    );
  });

  it("installs both, runs both migrations on a copy, and opens for saving only then", async () => {
    history = await type(" On the old pair.");
    const pair = {
      research: await mac.release("research", "6".repeat(40), migration),
      authoring: await mac.release("authoring", "7".repeat(40)),
    };
    const { stdout } = await update(pair);
    expect(stdout).toContain(`Research ${"6".repeat(40)} and Authoring`);
    await noOperation(mac);
    await expect(
      lstat(join(pair.research.root, ".pilot-pending")),
    ).rejects.toThrow();
    for (const job of jobs)
      expect(await mac.plist(job)).toContain(pair.research.root);
    const record = await mac.state<{
      releases: unknown;
      identity: { database: { databaseName: string } };
    }>("shared-release");
    expect(record.releases).toEqual({
      research: "6".repeat(40),
      authoring: "7".repeat(40),
    });
    const [table] = await mac.query(
      record.identity.database.databaseName,
      "SELECT to_regclass('public.synthetic_update') IS NOT NULL AS present",
    );
    expect(table).toEqual({ present: true });
    expect(await (await mac.signIn()).history()).toEqual(history);
    expect((await type(" On the new pair.")).at(-1)).toContain("On the new");
    // And the next night works from the new releases.
    const { code, output } = await mac.pilot("backup");
    expect(code, output).toBe(0);
    expect((await mac.pilot("update", "--undo")).output).toContain(
      "no unfinished update",
    );
  });
});
