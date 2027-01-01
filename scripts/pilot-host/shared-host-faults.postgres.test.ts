// #287: what happens when a piece is missing, crashes, or the power goes. See
// shared-host.postgres.test.ts for how these run.
import { connect } from "node:net";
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
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startSyntheticMac, type SyntheticMac } from "./testing/shared-mac.ts";
import {
  fenceOf,
  jobs,
  noOperation,
  opened,
  run,
} from "./testing/shared-mac-suite.ts";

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
            (p) => !/off-device|successful|(?:backup|drill) FAILED/u.test(p),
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
    const intake = secret("intake.token");
    await writeFile(intake, "synthetic_invalid_permissions\n", { mode: 0o600 });
    try {
      await chmod(intake, 0o644);
      await refused("authoring", "intake.token can be read by other people");
    } finally {
      await rm(intake);
    }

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

  it("still backs up and drills both when Authoring keeps crashing, and says it is down", async () => {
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
    const live = await mac.pilot("backup");
    expect(live.code, live.output).toBe(0);
    const { code, output } = await mac.pilot("drill");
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
      const { code, output } = await mac.pilot("drill");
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
    // The dead lease it left is retired by the next drill.
    expect((await mac.pilot("drill")).code).toBe(0);
  });

  it.each(["before the copy", "during the copy"])(
    "comes back from a power cut %s, after a login that reloads everything",
    async (moment) => {
      const { epoch } = await fenceOf(mac);
      const host = await mac.pilotProcess("drill");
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
        "A shared drill stopped part-way. Run `npm run pilot -- shared-recover`.",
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

  it("settles a membership change that a crashed broker left open", async () => {
    // Ask the real broker for a permit, then kill it before any outcome.
    const database = async () =>
      (
        await mac.state<{ identity: { database: { databaseName: string } } }>(
          "shared-release",
        )
      ).identity.database.databaseName;
    const [person] = await mac.query<{ user: string; generation: number }>(
      await database(),
      'SELECT id AS "user",admission_generation::int AS generation FROM users',
    );
    const socket = connect(join(mac.home, "shared/run/broker.sock"));
    socket.on("error", () => undefined);
    socket.write(
      JSON.stringify({
        kind: "begin",
        actions: [{ kind: "user-disable", ...person, priorDisabled: false }],
      }) + "\n",
    );
    const [answer] = (await Promise.race([
      once(socket, "data"),
      once(socket, "close"),
    ])) as [unknown];
    expect(String(answer)).toContain("prepared");
    await mac.powerCut();
    socket.destroy();
    const lease = join(mac.home, "shared/gate/leases/broker-operation.json");
    expect((await lstat(lease)).isFile()).toBe(true);
    expect((await fenceOf(mac)).mode).toBe("open");
    await mac.login();
    const { code, output } = await mac.pilot("shared-recover");
    expect(code, output).toBe(0);
    await expect(lstat(lease)).rejects.toThrow();
    await healthy();
    // The change never happened, and changes work again.
    const [after] = await mac.query(
      await database(),
      "SELECT admission_disabled FROM users",
    );
    expect(after).toEqual({ admission_disabled: false });
    expect((await mac.pilot("backup")).code).toBe(0);
  });

  it("finishes an opening that was not written down, and refuses one it does not know", async () => {
    const path = join(mac.home, "state/shared-release.json");
    const before = await readFile(path, "utf8");
    expect((await mac.pilot("drill")).code).toBe(0);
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
