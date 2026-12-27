import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  awaitPublicSession,
  databaseHealthy,
  HEARTBEAT_GRACE_MS,
  HEARTBEAT_PERIOD_MS,
  keepAwakeWanted,
  latestBackupOutcome,
  pilotApiIsOrigin,
  positiveReachability,
  publicSessionResponse,
  tunnelReady,
} from "../../scripts/pilot-host/reachability.ts";
import { KeepAwake } from "../../scripts/pilot-host/keep-awake.ts";
import {
  Monitor,
  monitorConfig,
  readMonitorStatus,
  recordReachability,
} from "../../scripts/pilot-host/monitor.ts";

const reach = "11111111-1111-4111-8111-111111111111";
const backup = "22222222-2222-4222-8222-222222222222";
const settings = monitorConfig({
  PILOT_MONITOR_REACHABILITY_ID: reach,
  PILOT_MONITOR_BACKUP_ID: backup,
  PILOT_MONITOR_MANAGEMENT_KEY: "synthetic-key",
});
const healthy = {
  accessWanted: true,
  exactOrigin: true,
  operatorDatabaseHealthy: true,
  tunnelRunning: true,
  tunnelReady: true,
  publicSessionResponse: true,
};
const roots: string[] = [];
async function home() {
  const root = await mkdtemp(join(tmpdir(), "pilot-monitor-test-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

describe("reachability gates", () => {
  it("waits only a bounded number of attempts for a public response", async () => {
    const observe = vi.fn().mockResolvedValue(false);
    const delay = vi.fn().mockResolvedValue(undefined);
    expect(await awaitPublicSession(observe, delay, 3)).toBe(false);
    expect(observe).toHaveBeenCalledTimes(3);
    expect(delay).toHaveBeenCalledTimes(2);
    observe
      .mockReset()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    expect(await awaitPublicSession(observe, delay, 3)).toBe(true);
    expect(observe).toHaveBeenCalledTimes(2);
  });
  it("requires every independent observation", () => {
    expect(positiveReachability(healthy)).toBe(true);
    for (const key of Object.keys(healthy) as (keyof typeof healthy)[])
      expect(positiveReachability({ ...healthy, [key]: false })).toBe(false);
  });
  it("requires the exact operator origin and port, without redirects", async () => {
    const publicOrigin = "https://research.example.test";
    const publicPort = 43211;
    const reply = (body: object) => async () => Response.json(body);
    expect(
      await pilotApiIsOrigin(
        43114,
        publicOrigin,
        publicPort,
        reply({ publicOrigin, publicPort, pilotPublicAuthMode: "vera" }),
      ),
    ).toBe(true);
    expect(
      await pilotApiIsOrigin(
        43114,
        publicOrigin,
        publicPort,
        reply({
          publicOrigin: "https://other.example.test",
          publicPort,
          pilotPublicAuthMode: "vera",
        }),
      ),
    ).toBe(false);
    expect(
      await pilotApiIsOrigin(
        43114,
        publicOrigin,
        publicPort,
        reply({ publicOrigin, publicPort: 43111, pilotPublicAuthMode: "vera" }),
      ),
    ).toBe(false);
    for (const mode of [undefined, null, "access", "VERA"]) {
      expect(
        await pilotApiIsOrigin(
          43114,
          publicOrigin,
          publicPort,
          reply({ publicOrigin, publicPort, pilotPublicAuthMode: mode }),
        ),
      ).toBe(false);
    }
    expect(
      await pilotApiIsOrigin(
        43114,
        publicOrigin,
        publicPort,
        async () => new Response("", { status: 302 }),
      ),
    ).toBe(false);
  });
  it("rejects redirects, HTML, cached JSON and a signed-in response; never sends credentials", async () => {
    const origin = "https://research.example.test";
    const valid = () =>
      Response.json(
        { authenticated: false, registered: false },
        { headers: { "cache-control": "no-store" } },
      );
    const fake = vi.fn<typeof fetch>().mockImplementation(async () => valid());
    expect(await publicSessionResponse(origin, fake)).toBe(true);
    expect(fake).toHaveBeenCalledWith(
      origin + "/cloud-api/api/session",
      expect.objectContaining({
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        headers: { "Cache-Control": "no-cache", Accept: "application/json" },
      }),
    );
    expect(
      await publicSessionResponse("http://research.example.test", fake),
    ).toBe(false);
    expect(await publicSessionResponse(undefined, fake)).toBe(false);
    // A fetch implementation that follows a redirect could otherwise hand
    // back valid-looking anonymous JSON from a different endpoint.
    const redirected = valid();
    Object.defineProperty(redirected, "redirected", { value: true });
    for (const response of [
      redirected,
      new Response("login", { status: 302 }),
      new Response("<html>login</html>", {
        headers: { "content-type": "text/html" },
      }),
      Response.json({ authenticated: false, registered: false }),
      Response.json(
        { authenticated: false, registered: false },
        { headers: { "cache-control": "no-store", "cf-cache-status": "HIT" } },
      ),
      Response.json(
        { authenticated: false, registered: false },
        { headers: { "cache-control": "no-store", age: "2" } },
      ),
      Response.json(
        { authenticated: false, registered: false },
        {
          headers: { "cache-control": "no-store", "cf-cache-status": "STALE" },
        },
      ),
      Response.json(
        { authenticated: true, registered: true },
        { headers: { "cache-control": "no-store" } },
      ),
    ]) {
      fake.mockResolvedValueOnce(response);
      expect(await publicSessionResponse(origin, fake)).toBe(false);
    }
    fake.mockRejectedValueOnce(new Error("secret must not escape"));
    expect(await publicSessionResponse(origin, fake)).toBe(false);
    expect(
      await databaseHealthy(1234, async () =>
        Response.json({ service: "cloud-api-operator", status: "ok" }),
      ),
    ).toBe(true);
    expect(
      await databaseHealthy(1234, async () =>
        Response.json(
          { service: "cloud-api-operator", status: "catalog_unavailable" },
          { status: 503 },
        ),
      ),
    ).toBe(false);
    expect(
      await tunnelReady(1234, async () => new Response("", { status: 503 })),
    ).toBe(false);
    expect(
      await tunnelReady(1234, async () => new Response("", { status: 200 })),
    ).toBe(true);
  });
  it("does not infer a green backup from older or tied success", () => {
    const a = { at: "2026-12-08T08:00:00.000Z" },
      b = { at: "2026-12-09T08:00:00.000Z" };
    expect(latestBackupOutcome({ lastSuccess: a, lastFailure: b })).toEqual({
      kind: "failure",
      at: b.at,
    });
    expect(latestBackupOutcome({ lastSuccess: b, lastFailure: a })).toEqual({
      kind: "success",
      at: b.at,
    });
    expect(latestBackupOutcome({ lastSuccess: b, lastFailure: b })).toEqual({
      kind: "failure",
      at: b.at,
    });
    expect(latestBackupOutcome({})).toBeUndefined();
  });
});
describe("owned AC-only assertion", () => {
  it("starts only on ready AC, releases on battery, restarts after child exit, and cannot restart after shutdown", () => {
    const wanted = {
      accessWanted: true,
      tunnelRunning: true,
      tunnelReady: true,
    };
    const children: (EventEmitter & {
      pid: number;
      killed: boolean;
      kill: ReturnType<typeof vi.fn>;
    })[] = [];
    const start = vi.fn((pid: number) => {
      expect(pid).toBe(42);
      const child = Object.assign(new EventEmitter(), {
        pid: 100 + children.length,
        killed: false,
        kill: vi.fn(() => true),
      });
      child.kill.mockImplementation(() => {
        child.killed = true;
        return true;
      });
      children.push(child);
      return child as unknown as ChildProcess;
    });
    const assertion = new KeepAwake(42, start);
    for (const power of ["battery", "unknown"] as const)
      assertion.reconcile(keepAwakeWanted({ ...wanted, power }));
    expect(start).not.toHaveBeenCalled();
    assertion.reconcile(keepAwakeWanted({ ...wanted, power: "ac" }));
    assertion.reconcile(true);
    expect(start).toHaveBeenCalledTimes(1);
    assertion.reconcile(keepAwakeWanted({ ...wanted, power: "battery" }));
    expect(children[0]!.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    assertion.reconcile(true);
    expect(start).toHaveBeenCalledTimes(1);
    children[0]!.emit("exit", 0);
    assertion.reconcile(true);
    expect(start).toHaveBeenCalledTimes(2);
    children[1]!.emit("error", new Error("spawn failed"));
    assertion.reconcile(true);
    expect(start).toHaveBeenCalledTimes(3);
    assertion.stop();
    assertion.reconcile(true);
    expect(children[2]!.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(start).toHaveBeenCalledTimes(3);
    new KeepAwake(undefined, start).reconcile(true);
    expect(start).toHaveBeenCalledTimes(3);
    expect(
      keepAwakeWanted({ ...wanted, power: "ac", accessWanted: false }),
    ).toBe(false);
    expect(
      keepAwakeWanted({ ...wanted, power: "ac", tunnelReady: false }),
    ).toBe(false);
  });
});
describe("independent monitor protocol", () => {
  it("keeps configured monitoring distinct from missing, negative and stale public proof", async () => {
    const root = await home();
    const now = new Date("2026-12-09T12:00:00Z");
    const expectProof = async (positive: boolean, at = now) =>
      expect(await readMonitorStatus(root, settings, at)).toMatchObject({
        configuration: "configured",
        publicProof: positive,
      });
    await expectProof(false);
    await recordReachability(root, {
      mode: "vera",
      at: now.toISOString(),
      positive: false,
      assertion: true,
    });
    await expectProof(false);
    await recordReachability(root, {
      mode: "vera",
      at: now.toISOString(),
      positive: true,
      assertion: true,
    });
    await expectProof(true);
    await expectProof(false, new Date(now.getTime() + 121_000));
  });

  it("rejects old Access samples and proof from another origin", async () => {
    const root = await home();
    const now = new Date("2026-12-09T12:00:00Z");
    const origin = "https://research.example.test";
    await mkdir(join(root, "state"));
    await writeFile(
      join(root, "state", "reachability.json"),
      JSON.stringify({
        at: now.toISOString(),
        positive: true,
        assertion: true,
      }),
      { mode: 0o600 },
    );
    expect(
      (await readMonitorStatus(root, settings, now, origin)).publicProof,
    ).toBe(false);
    await recordReachability(root, {
      mode: "vera",
      origin,
      at: now.toISOString(),
      positive: true,
      assertion: true,
    });
    expect(
      (await readMonitorStatus(root, undefined, now, origin)).publicProof,
    ).toBe(true);
    expect(
      (
        await readMonitorStatus(
          root,
          settings,
          now,
          "https://other.example.test",
        )
      ).publicProof,
    ).toBe(false);
  });
  it("validates config and does not conflate the two checks", () => {
    expect(settings.invalid).toBe(false);
    expect(
      monitorConfig({
        PILOT_MONITOR_REACHABILITY_ID: "https://invalid.test/secret",
        PILOT_MONITOR_BACKUP_ID: backup,
      }),
    ).toMatchObject({ invalid: true, reach: undefined, backup });
    expect(
      monitorConfig({
        PILOT_MONITOR_REACHABILITY_ID: reach,
        PILOT_MONITOR_BACKUP_ID: reach,
      }),
    ).toMatchObject({ invalid: true, reach: undefined, backup: undefined });
  });
  it("arms without fake success; fake external clock raises one down and one recovery; sticky pause rejects late ping", async () => {
    const root = await home();
    let time = 0,
      last = -1,
      deadline = Infinity,
      state = "paused";
    const alerts: string[] = [];
    const advance = (ms: number) => {
      time += ms;
      if (state !== "paused" && state !== "down" && time > deadline) {
        state = "down";
        alerts.push("down");
      }
    };
    const fake = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://healthchecks.io/")) {
        expect(init?.headers).toEqual({ "X-Api-Key": "synthetic-key" });
        if (url.endsWith("/pause")) {
          state = "paused";
          return Response.json({});
        }
        if (url.endsWith("/resume")) {
          state = "new";
          deadline = Infinity;
          return Response.json({});
        }
        return Response.json({
          status: state,
          manual_resume: true,
          timeout: 60,
          grace: 900,
          next_ping: Number.isFinite(deadline) ? "scheduled" : null,
        });
      }
      expect(init?.body).toBe("");
      expect(init?.redirect).toBe("error");
      expect(init?.headers).toEqual({});
      if (state === "paused") return new Response("OK");
      if (url.endsWith("/start")) {
        deadline = time + HEARTBEAT_GRACE_MS;
        return new Response("OK");
      }
      if (state === "down") alerts.push("up");
      state = "up";
      last = time;
      deadline = last + HEARTBEAT_PERIOD_MS + HEARTBEAT_GRACE_MS;
      return new Response("OK");
    });
    const monitor = new Monitor(root, settings, fake, () => new Date(time));
    expect(await monitor.access("resume")).toBe(true);
    expect(last).toBe(-1);
    expect(await monitor.ping()).toBe(true);
    advance(15 * 60_000);
    expect(alerts).toEqual([]);
    advance(2 * 60_000);
    expect(alerts).toEqual(["down"]);
    advance(60_000);
    expect(alerts).toEqual(["down"]);
    expect(await monitor.ping()).toBe(true);
    expect(alerts).toEqual(["down", "up"]);
    expect(await monitor.access("pause")).toBe(true);
    await monitor.ping(); // simulates an already-transmitted packet after pause
    advance(25 * 60_000);
    expect(state).toBe("paused");
    expect(alerts).toEqual(["down", "up"]);
    const status = await readMonitorStatus(root, settings, new Date(time));
    expect(status.access).toMatchObject({
      action: "pause",
      result: "accepted",
    });
    expect(JSON.stringify(status)).not.toContain(reach);
    expect(JSON.stringify(status)).not.toContain("synthetic");
  });
  it("does not record or issue a canceled ping; reports failed provider requests without leaking URLs or errors", async () => {
    const root = await home();
    const controller = new AbortController();
    const fake = vi.fn<typeof fetch>(async () => {
      controller.abort();
      throw new Error("synthetic-secret " + reach);
    });
    const monitor = new Monitor(root, settings, fake);
    expect(await monitor.ping(controller.signal)).toBe(false);
    expect(await monitor.ping(controller.signal)).toBe(false);
    expect(fake).toHaveBeenCalledTimes(1);
    expect((await readMonitorStatus(root, settings)).reach).toBeUndefined();
    expect(await monitor.ping()).toBe(false);
    const file = await readFile(
      join(root, "state", "monitor-reachability.json"),
      "utf8",
    );
    expect(file).toContain("failed");
    expect(file).not.toContain("synthetic-secret");
    expect(file).not.toContain(reach);
    const now = new Date("2026-12-09T12:00:00Z");
    await recordReachability(root, {
      mode: "vera",
      at: now.toISOString(),
      positive: true,
      assertion: true,
    });
    expect((await readMonitorStatus(root, settings, now)).publicProof).toBe(
      true,
    );
    expect(
      (
        await readMonitorStatus(
          root,
          settings,
          new Date(now.getTime() + 121_000),
        )
      ).publicProof,
    ).toBe(false);
  });
  it("retries unacknowledged terminal backup results, dedupes accepted ones and cannot overwrite newer success", async () => {
    const root = await home();
    const fake = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("synthetic-secret"))
      .mockImplementation(async () => new Response("OK"));
    const monitor = new Monitor(root, settings, fake);
    const failure = { lastFailure: { at: "2026-12-08T08:00:00.000Z" } };
    await monitor.reportBackup(failure);
    expect((await readMonitorStatus(root, settings)).backup?.result).toBe(
      "failed",
    );
    await monitor.reportBackup(failure);
    await monitor.reportBackup(failure);
    expect(fake).toHaveBeenCalledTimes(2);
    const success = {
      ...failure,
      lastSuccess: { at: "2026-12-09T08:00:00.000Z" },
    };
    await monitor.reportBackup(success);
    await monitor.reportBackup(failure);
    expect(fake).toHaveBeenCalledTimes(3);
    expect(fake.mock.calls.map(([url]) => url)).toEqual([
      "https://hc-ping.com/" + backup + "/fail",
      "https://hc-ping.com/" + backup + "/fail",
      "https://hc-ping.com/" + backup,
    ]);
    expect((await readMonitorStatus(root, settings)).backup).toMatchObject({
      action: "backup-success",
      result: "accepted",
    });
  });
});
