import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  SharedAdmissionGate,
  type AdmissionIdentity,
} from "./shared-admission-fence.ts";
import {
  runSharedMaintenanceDrain,
  sharedJobs,
  type OwnedJob,
} from "./shared-maintenance-coordinator.ts";
import { sharedLaunchdControl, labelFor } from "./launchd.ts";
import { fencedRoles } from "./shared-maintenance.ts";
import type { DatabaseFenceConnection } from "./shared-database-fence.ts";

async function fixture(
  scenario:
    | "success"
    | "resume"
    | "missing"
    | "wrong-db"
    | "failed-stop"
    | "tampered"
    | "lost-receipt",
) {
  const home = await mkdtemp(
    join(await realpath(tmpdir()), "shared-maintenance-"),
  );
  const gate = new SharedAdmissionGate(home);
  const identity: AdmissionIdentity = {
    deployment: randomUUID(),
    epoch: 1,
    database: {
      systemIdentifier: "12345",
      databaseOid: "17890",
      databaseName: "synthetic",
    },
  };
  const children: ChildProcess[] = [];
  const operation = randomUUID();
  const events: string[] = [];
  let connected = false;
  let callback = false;
  let rolesClosed = false;
  let released = false;
  let closes = 0;
  let inspections = 0;
  const jobs: OwnedJob[] = [];
  try {
    const initial = await gate.initializeClosed(identity, randomUUID());
    await gate.openVerified(initial, () => Promise.resolve("a".repeat(64)));
    for (const job of sharedJobs) {
      const service = job.startsWith("research") ? "research" : job;
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `
        import {SharedAdmissionGate} from ${JSON.stringify(new URL("./shared-admission-fence.ts", import.meta.url).href)};
        const lease = await new SharedAdmissionGate(${JSON.stringify(home)}).admit(${JSON.stringify(identity)}, ${JSON.stringify(service)}, "startup");
        process.on("message", async (msg) => {
          if (msg === "drain") await lease.release();
          process.disconnect();
        });
        process.send("ready");
      `,
        ],
        { stdio: ["ignore", "ignore", "inherit", "ipc"] },
      );
      children.push(child);
      const ready = await Promise.race([
        once(child, "message"),
        once(child, "exit"),
      ]);
      expect(ready[0]).toBe("ready");
      jobs.push({
        job,
        service: service as OwnedJob["service"],
        pid: child.pid!,
        startedAtMs: Date.now(),
      });
    }
    const operator: DatabaseFenceConnection = {
      release() {
        released = true;
      },
      query<Row extends Record<string, unknown>>(
        sql: string,
      ): Promise<{ rows: Row[] }> {
        let rows: unknown[] = [];
        if (sql.includes("pg_control_system"))
          rows = [
            {
              ...identity.database,
              databaseOid:
                scenario === "wrong-db"
                  ? "99999"
                  : identity.database.databaseOid,
              sessionUser: "operator",
              currentUser: "operator",
              operator: true,
            },
          ];
        else if (sql.includes("has_database_privilege"))
          rows = fencedRoles.map((name) => ({
            name,
            safe: true,
            isolated: true,
            canLogin: !rolesClosed,
            canConnect: !rolesClosed,
          }));
        else if (sql.startsWith("REVOKE CONNECT")) {
          rolesClosed = true;
          closes++;
        } else if (sql.includes("pg_prepared_xacts")) rows = [{ count: 0 }];
        return Promise.resolve({ rows: rows as Row[] });
      },
    };
    const options = {
      home,
      gate,
      identity,
      operation,
      operatorLogin: "operator",
      connectOperator() {
        connected = true;
        events.push("database");
        return Promise.resolve(operator);
      },
      jobs: {
        inspect(job: OwnedJob["job"]) {
          inspections++;
          return Promise.resolve(jobs.find((p) => p.job === job)!);
        },
        async stopExact(job: OwnedJob) {
          if (scenario === "failed-stop" && job.job === "authoring")
            throw new Error("stop refused");
          const child = children[jobs.indexOf(job)]!;
          const exited = once(child, "exit");
          child.send(
            scenario === "missing" && job.job === "research-worker"
              ? "crash"
              : "drain",
          );
          await exited;
          events.push(job.job);
          if (scenario === "lost-receipt" && job.job === "research-worker") {
            const dir = join(home, "drain-" + operation);
            for (const name of await readdir(dir)) {
              if (name === "startup.json") continue;
              const receipt = JSON.parse(
                await readFile(join(dir, name), "utf8"),
              ) as { startup: { pid: number } };
              if (receipt.startup.pid === job.pid)
                await unlink(join(dir, name));
            }
          }
        },
        isGone: (pid: number) =>
          Promise.resolve(
            !children.some((c) => c.pid === pid && c.exitCode === null),
          ),
        assertStopped(job: OwnedJob) {
          const child =
            children[
              jobs.findIndex((p) => p.pid === job.pid && p.job === job.job)
            ]!;
          if (child.exitCode === null)
            return Promise.reject(new Error("still running"));
          return Promise.resolve();
        },
      },
    };
    const run = runSharedMaintenanceDrain(options, async (drain) => {
      callback = true;
      expect(drain.terminal).toHaveLength(4);
      expect(drain.database.roles).toHaveLength(3);
      expect(
        JSON.parse(
          await readFile(
            join(home, "state", "shared-drain-" + operation + ".json"),
            "utf8",
          ),
        ),
      ).toEqual(drain);
      if (scenario === "tampered") {
        const lease = drain.terminal[0]!.startup.lease;
        await writeFile(
          join(home, "drain-" + operation, lease + ".json"),
          "{}",
          { mode: 0o600 },
        );
      }
      return "snapshot";
    });
    if (scenario === "success" || scenario === "resume") {
      await expect(run).resolves.toBe("snapshot");
      expect(events.slice(-2)).toEqual(["broker", "database"]);
      expect(callback && released && rolesClosed).toBe(true);
      if (scenario === "resume") {
        const recordedEvents = [...events];
        await expect(
          runSharedMaintenanceDrain(options, async (drain) => {
            expect(drain.terminal).toHaveLength(4);
            return "reverified";
          }),
        ).resolves.toBe("reverified");
        expect(inspections).toBe(4);
        expect(closes).toBe(1);
        expect(events).toEqual([...recordedEvents, "database"]);
        rolesClosed = false;
        let unexpected = false;
        await expect(
          runSharedMaintenanceDrain(options, async () => {
            unexpected = true;
          }),
        ).rejects.toThrow();
        expect(unexpected).toBe(false);
        expect(closes).toBe(1);
      }
    } else {
      await expect(run).rejects.toThrow();
      expect(callback).toBe(scenario === "tampered");
      expect(connected).toBe(
        scenario === "wrong-db" || scenario === "tampered",
      );
      if (
        scenario === "failed-stop" ||
        scenario === "missing" ||
        scenario === "lost-receipt"
      )
        expect(events).not.toContain("broker");
    }
    // Failure AND success remain closed; maintenance cannot promote itself.
    await expect(gate.admit(identity, "authoring", "http")).rejects.toThrow();
    await expect(
      gate.admit({ ...identity, epoch: 2 }, "research", "http"),
    ).rejects.toThrow();
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
    }
    await rm(home, { recursive: true, force: true });
  }
}

it.each([
  "success",
  "resume",
  "missing",
  "wrong-db",
  "failed-stop",
  "tampered",
  "lost-receipt",
] as const)("cross-service durable terminal drain: %s", fixture, 15_000);

it("launchd refuses changed process identity and unrecognized print failures", async () => {
  let pid = 123;
  let loaded = true;
  let unexpected = false;
  const labels = {
    "research-api": labelFor("api"),
    "research-worker": labelFor("worker"),
    authoring: "test.authoring",
    broker: "test.broker",
  };
  const adapter = sharedLaunchdControl(
    501,
    labels,
    (args) => {
      if (unexpected) return Promise.reject(new Error("permission denied"));
      if (args[0] === "print")
        return loaded
          ? Promise.resolve({ stdout: `${args[1]} = {\n pid = ${pid}\n}` })
          : Promise.reject(new Error("Could not find service"));
      loaded = false;
      return Promise.resolve({ stdout: "" });
    },
    () => Promise.resolve(loaded ? 123456 : undefined),
  );
  const first = await adapter.inspect("research-api");
  pid++;
  await expect(adapter.stopExact(first)).rejects.toThrow();
  expect(loaded).toBe(true);
  const second = await adapter.inspect("research-api");
  await adapter.stopExact(second);
  unexpected = true;
  await expect(adapter.assertStopped(second)).rejects.toThrow(
    "permission denied",
  );
});
