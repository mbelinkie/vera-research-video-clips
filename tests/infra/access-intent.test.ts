import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  accessIntentPath,
  pilotUpdateJournalPath,
  changeAccess,
  createPermissionGuard,
  initializeAccessIntent,
  readAccessIntent,
  requirePublicResponse,
  supervisorPermission,
  withAccessLock,
  writeAccessIntent,
  type AccessLaunchd,
} from "../../scripts/pilot-host/access-intent.ts";
import {
  hasEnabledOverride,
  labelFor,
  type PilotJob,
} from "../../scripts/pilot-host/launchd.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "vera-intent-"));
  roots.push(home);
  const loaded = new Set<PilotJob>();
  const enabled = new Set<PilotJob>();
  const events: string[] = [];
  const fail = new Set<string>();
  const launchd: AccessLaunchd = {
    loaded: async (job) => loaded.has(job),
    setEnabled: async (job, on) => {
      const event = `${on ? "enable" : "disable"}:${job}`;
      events.push(event);
      if (fail.has(event)) throw new Error(event);
      if (on) enabled.add(job);
      else enabled.delete(job);
    },
    load: async (job) => {
      events.push(`load:${job}`);
      if (!enabled.has(job) || fail.has(`load:${job}`))
        throw new Error("load failed");
      loaded.add(job);
    },
    unload: async (job) => {
      events.push(`unload:${job}`);
      if (fail.has(`unload:${job}`)) throw new Error("unload failed");
      loaded.delete(job);
    },
  };
  const command = (action: Parameters<typeof changeAccess>[2], origin = true) =>
    withAccessLock(home, () =>
      changeAccess(home, launchd, action, async () => origin),
    );
  const migrate = (adoptOpen = false, origin = true) =>
    withAccessLock(home, () =>
      initializeAccessIntent(home, launchd, {
        adoptOpen,
        checkOrigin: async () => origin,
        log: () => undefined,
      }),
    );
  const state = () => readAccessIntent(home);
  const login = async () => {
    loaded.clear();
    const { intent } = await state();
    for (const job of ["api", "tunnel"] as const)
      if (enabled.has(job) && intent[job]) await launchd.load(job);
  };
  return {
    home,
    loaded,
    enabled,
    events,
    fail,
    command,
    migrate,
    state,
    login,
    launchd,
  };
}

describe("durable pilot access", () => {
  it("fails closed for missing, malformed, incompatible or nonprivate state", async () => {
    const f = await fixture();
    expect(await f.state()).toEqual({
      kind: "missing",
      intent: { version: 1, api: false, tunnel: false },
    });
    await writeAccessIntent(f.home, { version: 1, api: true, tunnel: true });
    for (const text of [
      "{",
      '{"version":2,"api":true,"tunnel":true}',
      '{"version":1,"api":false,"tunnel":true}',
      '{"version":1,"api":"true","tunnel":true}',
    ]) {
      await writeFile(accessIntentPath(f.home), text);
      expect((await f.state()).kind).toBe("invalid");
      expect((await f.state()).intent.tunnel).toBe(false);
    }
    await writeAccessIntent(f.home, { version: 1, api: true, tunnel: true });
    await chmod(accessIntentPath(f.home), 0o644);
    expect((await f.state()).kind).toBe("invalid");
  });

  it("keeps the local worker through disconnect and shuts it down before the API on stop", async () => {
    const f = await fixture();
    await f.command("start");
    await f.launchd.setEnabled("worker", true);
    await f.launchd.load("worker");
    await f.command("disconnect");
    expect(f.loaded.has("worker")).toBe(true);
    await f.command("stop");
    expect(f.enabled.has("worker")).toBe(false);
    expect(f.loaded.has("worker")).toBe(false);
    expect(f.events.indexOf("unload:worker")).toBeLessThan(
      f.events.indexOf("unload:api"),
    );
  });

  it("restores open access, then preserves pause and stop across login", async () => {
    const f = await fixture();
    await f.migrate();
    await f.login();
    expect([...f.loaded]).toEqual([]);
    await f.command("start");
    await expect(f.command("connect", false)).rejects.toThrow(
      "pilot API is not running",
    );
    expect((await f.state()).intent.tunnel).toBe(false);
    await f.command("connect");
    await f.login();
    expect([...f.loaded]).toEqual(["api", "tunnel"]);
    await f.command("disconnect");
    await f.login();
    expect([...f.loaded]).toEqual(["api"]);
    expect(f.enabled.has("tunnel")).toBe(false);
    await f.command("stop");
    await f.login();
    expect([...f.loaded]).toEqual([]);
    await f.command("start");
    await f.login();
    expect([...f.loaded]).toEqual(["api"]);
  });

  it("requires explicit, exact-origin confirmation of an already-loaded legacy tunnel", async () => {
    const f = await fixture();
    f.loaded.add("api");
    f.loaded.add("tunnel");
    await expect(f.migrate()).rejects.toThrow("consent is unknown");
    expect((await f.state()).kind).toBe("missing");
    await expect(f.migrate(true, false)).rejects.toThrow("exact pilot origin");
    await f.migrate(true);
    await f.login();
    expect([...f.loaded]).toEqual(["api", "tunnel"]);
    await f.command("disconnect");
    await expect(f.migrate(true)).rejects.toThrow("already exists");
    expect((await f.state()).intent.tunnel).toBe(false);
  });

  it("never adopts an installed but unloaded legacy tunnel", async () => {
    const f = await fixture();
    f.loaded.add("api");
    f.enabled.add("tunnel");
    await f.migrate();
    await f.login();
    expect([...f.loaded]).toEqual(["api"]);
  });

  it("requires an observed public response and closes durable intent on failed or thrown probes", async () => {
    const f = await fixture();
    await f.command("start");
    for (const observe of [
      async () => false,
      async () => {
        throw new Error("provider unavailable");
      },
    ]) {
      await f.command("connect");
      await expect(
        withAccessLock(f.home, () =>
          requirePublicResponse(f.home, f.launchd, observe),
        ),
      ).rejects.toThrow("outside access has been paused");
      expect((await f.state()).intent).toEqual({
        version: 1,
        api: true,
        tunnel: false,
      });
      expect(f.loaded.has("tunnel")).toBe(false);
      expect(f.enabled.has("tunnel")).toBe(false);
      await f.login();
      expect([...f.loaded]).toEqual(["api"]);
    }
    await f.command("connect");
    await withAccessLock(f.home, () =>
      requirePublicResponse(f.home, f.launchd, async () => true),
    );
    expect((await f.state()).intent.tunnel).toBe(true);
    expect(f.loaded.has("tunnel")).toBe(true);
  });

  it("rolls failed open back and keeps a failed close closed at login", async () => {
    const f = await fixture();
    await f.command("start");
    f.fail.add("load:tunnel");
    await expect(f.command("connect")).rejects.toThrow("load failed");
    expect((await f.state()).intent.tunnel).toBe(false);
    expect(f.enabled.has("tunnel")).toBe(false);
    f.fail.clear();
    await f.command("connect");
    f.fail.add("unload:tunnel");
    await expect(f.command("disconnect")).rejects.toThrow(
      "Could not fully close",
    );
    expect((await f.state()).intent.tunnel).toBe(false);
    expect(f.enabled.has("tunnel")).toBe(false);
    await f.login();
    expect([...f.loaded]).toEqual(["api"]);
  });

  it("simulates an interruption between close override and state write, or state and open override", async () => {
    const f = await fixture();
    await f.command("start");
    await f.command("connect");
    await f.launchd.setEnabled("tunnel", false);
    await f.login();
    expect([...f.loaded]).toEqual(["api"]);
    await writeAccessIntent(f.home, { version: 1, api: true, tunnel: false });
    await f.launchd.setEnabled("tunnel", true);
    await f.login();
    expect([...f.loaded]).toEqual(["api"]);
  });

  it("rejects new openings during a pending update but permits intentional closure", async () => {
    const f = await fixture();
    await f.command("start");
    await f.command("connect");
    await writeFile(pilotUpdateJournalPath(f.home), "interrupted journal");
    await expect(f.command("connect")).rejects.toThrow("needs recovery");
    await expect(f.command("start")).rejects.toThrow("needs recovery");
    await f.command("disconnect");
    expect((await f.state()).intent).toEqual({
      version: 1,
      api: true,
      tunnel: false,
    });
    await f.command("stop");
    expect((await f.state()).intent.api).toBe(false);
  });

  it("serializes command and update ownership without stealing the lock", async () => {
    const f = await fixture();
    await withAccessLock(f.home, async () => {
      await expect(f.command("connect")).rejects.toThrow(
        "running or was interrupted",
      );
      expect((await f.state()).kind).toBe("missing");
    });
    await f.command("start");
  });

  it("requires a precise explicit enable override, not another job or unknown text", () => {
    const key = labelFor("tunnel");
    for (const value of ["false", "enabled"])
      expect(
        hasEnabledOverride(
          `disabled services = {\n  "${key}" => ${value}\n}`,
          "tunnel",
        ),
      ).toBe(true);
    for (const output of [
      "",
      `"${key}" => true`,
      `"${key}" => disabled`,
      `"${key}.other" => false`,
      `"${key}" => false\n"${key}" => true`,
    ])
      expect(hasEnabledOverride(output, "tunnel")).toBe(false);
  });

  it("tells a withdrawn permission from a check macOS was too busy to answer", async () => {
    const f = await fixture();
    const enabled = async () => `"${labelFor("api")}" => enabled`;
    const busy = async () => {
      throw new Error("launchctl timed out");
    };
    expect(await supervisorPermission(f.home, "api", enabled)).toBe(
      "unconfirmed",
    );
    await writeAccessIntent(f.home, { version: 1, api: true, tunnel: false });
    expect(await supervisorPermission(f.home, "api", enabled)).toBe("allowed");
    expect(await supervisorPermission(f.home, "tunnel", enabled)).toBe(
      "denied",
    );
    expect(await supervisorPermission(f.home, "api", busy)).toBe("unknown");
    expect(
      await supervisorPermission(
        f.home,
        "api",
        async () => `"${labelFor("api")}" => disabled`,
      ),
    ).toBe("unconfirmed");
    // A disconnect recorded while macOS is not answering still counts.
    expect(
      await supervisorPermission(f.home, "api", async () => {
        await writeAccessIntent(f.home, {
          version: 1,
          api: false,
          tunnel: false,
        });
        throw new Error("launchctl timed out");
      }),
    ).toBe("denied");
  });

  it("keeps running through unanswered checks, but not indefinitely", () => {
    let now = 0;
    const mayContinue = createPermissionGuard(60_000, () => now);
    expect(mayContinue("unknown")).toBe(true);
    now = 59_000;
    expect(mayContinue("unknown")).toBe(true);
    expect(mayContinue("allowed")).toBe(true);
    now = 118_000;
    expect(mayContinue("unknown")).toBe(true);
    for (let check = 2; check < 10; check++)
      expect(mayContinue("unknown")).toBe(true);
    now = 119_000;
    expect(mayContinue("unknown")).toBe(false);
    expect(mayContinue("allowed")).toBe(true);
    expect(mayContinue("denied")).toBe(false);
  });

  it("does not mistake a frozen Mac or a busy disk for a withdrawal", async () => {
    let now = 0;
    const mayContinue = createPermissionGuard(60_000, () => now);
    expect(mayContinue("allowed")).toBe(true);
    now = 600_000;
    expect(mayContinue("unknown")).toBe(true);
    const closed = { version: 1, api: false, tunnel: false } as const;
    const enabled = async () => `"${labelFor("api")}" => enabled`;
    const permission = (busy: boolean) =>
      supervisorPermission("/unused", "api", enabled, async () => ({
        kind: "invalid",
        intent: closed,
        ...(busy ? { busy: true as const } : {}),
      }));
    expect(await permission(true)).toBe("unknown");
    expect(await permission(false)).toBe("unconfirmed");
  });

  it("asks again after a doubtful check, but never after a recorded no", async () => {
    const mayContinue = createPermissionGuard(60_000, () => 0);
    const checks = (...list: Parameters<typeof mayContinue>[0][]) =>
      list.map((permission) => mayContinue(permission));
    expect(
      checks("unconfirmed", "unreadable", "unconfirmed", "allowed"),
    ).toEqual([true, true, true, true]);
    // Doubtful checks count only in a row: an unanswered one starts again.
    const four = Array(4).fill("unconfirmed") as "unconfirmed"[];
    expect(checks(...four, "unknown", ...four)).toEqual(Array(9).fill(true));
    expect(checks("unreadable")).toEqual([false]);
    expect(checks("allowed", "denied")).toEqual([true, false]);

    // Alternating forever is still not a yes.
    let now = 0;
    const mixed = createPermissionGuard(60_000, () => now);
    for (let check = 0; check < 59; check++) {
      now += 1000;
      expect(mixed(check % 2 ? "unknown" : "unconfirmed")).toBe(true);
    }
    now += 1000;
    expect(mixed("unknown")).toBe(false);

    const f = await fixture();
    await writeAccessIntent(f.home, { version: 1, api: true, tunnel: false });
    const seen: string[] = [];
    const reading = (output: string) =>
      supervisorPermission(
        f.home,
        "api",
        async () => output,
        readAccessIntent,
        requirePublicResponse,
        (detail) => seen.push(detail),
      );
    const key = labelFor("api");
    expect(await reading("")).toBe("unconfirmed");
    expect(await reading(`"${key}.other" => enabled`)).toBe("unconfirmed");
    expect(await reading(`"${key}" => disabled`)).toBe("unconfirmed");
    expect(await reading(`"${key}" => enabled\n"${key}" => true`)).toBe(
      "unconfirmed",
    );
    expect(seen).toEqual([
      `macOS did not list ${key} once as enabled (0 characters, 0 mentions)`,
      expect.stringContaining("1 mentions"),
      `macOS listed ${key} as disabled`,
      `macOS listed ${key} as disabled`,
    ]);
  });
});
