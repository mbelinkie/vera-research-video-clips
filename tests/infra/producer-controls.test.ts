import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  main as pilotMain,
  parseProjectExportArgs,
} from "../../scripts/pilot-host/cli.ts";
import { parseEnvFile } from "../../scripts/pilot-host/files.ts";
import {
  acceptanceComment,
  ALL_ITEMS,
  newRecord,
  recordItem,
  signOff,
  undoItem,
  type AcceptanceRecord,
} from "../../scripts/producer-controls/acceptance.ts";
import {
  configuredUrl,
  createDatabaseAccounts,
} from "../../scripts/producer-controls/database-accounts.ts";
import {
  DemoProvider,
  readySnapshot,
  scenario,
  SCENARIOS,
  type ScenarioId,
} from "../../scripts/producer-controls/demo.ts";
import {
  chooseProjectExport,
  classifySettingsProblems,
  compareMemberships,
  completeSettings,
  LiveProvider,
  probeEdge,
  setEnvValue,
  settingsTemplate,
} from "../../scripts/producer-controls/live.ts";
import {
  diagnosticSummary,
  openAccessGate,
  overview,
  scrub,
  setupSteps,
  type ActionId,
  type Snapshot,
} from "../../scripts/producer-controls/model.ts";
import {
  launcherRepoPath,
  stopRunningControls,
} from "../../scripts/producer-controls/launcher.ts";
import {
  launcherScript,
  startControls,
} from "../../scripts/producer-controls/server.ts";

const now = new Date("2026-11-20T12:00:00Z");
const lockMessage =
  "state/update.lock exists. An access change or update may still be running. Check the update runbook before removing it.";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("overview answers the Producer's three questions", () => {
  const expected: Record<ScenarioId, [RegExp, string]> = {
    "first-run": [/Remote access is off/u, "open-filevault"],
    "recovery-needed": [/Remote access is off/u, "test-recovery"],
    ready: [/Remote access is off/u, "open-access"],
    "access-on": [/Anonymous VERA public check passed/u, "pause-access"],
    paused: [/Remote access is off/u, "open-access"],
    "wrong-sign-in": [/something needs fixing/u, "open-cognito"],
    "backup-stale": [/something needs fixing/u, "choose-backup-folder"],
    offline: [/Cloudflare isn't connected/u, "check-again"],
    "research-stopped": [/Research stopped/u, "start-research"],
  };
  it("does not recommend opening access while the pilot update lock needs attention", () => {
    const s = readySnapshot(now);
    s.service.updateLockProblem = lockMessage;
    const o = overview(s, now);
    expect(o.setupComplete).toBe(true);
    expect(o.headline).toBe("Pilot update lock needs attention");
    expect(o.detail).toBe(lockMessage);
    expect(o.detail).not.toContain("Everything checks out");
    expect(o.tone).toBe("warn");
    expect(o.primary).toEqual({ action: "check-again", label: "Check again" });
    expect(o.secondary).not.toContain("open-access");
  });

  it("keeps the healthy no-lock recommendation unchanged", () => {
    const o = overview(readySnapshot(now), now);
    expect(o.headline).toBe("Remote access is off");
    expect(o.detail).toBe(
      "Everything checks out. Open access when you're ready to run the walkthrough with your testers.",
    );
    expect(o.tone).toBe("ok");
    expect(o.primary).toEqual({
      action: "open-access",
      label: "Open access for testing",
      hint: "Invited testers can connect while this Mac is awake and online. You can pause at any time.",
    });
    expect(o.secondary).toEqual(["back-up-now", "check-again"]);
    expect(o.openGate.allowed).toBe(true);
    expect(o.areas.some((area) => area.id === "update-lock")).toBe(false);
  });

  it("adds the attention row and consistent hero for observed update lock problems", () => {
    const s = readySnapshot(now);
    const normal = overview(s, now);
    expect(normal.areas.map((area) => area.id)).toEqual([
      "mac",
      "storage",
      "site",
      "backup",
      "remote",
    ]);
    for (const message of [lockMessage, "Could not check state/update.lock."]) {
      s.service.updateLockProblem = message;
      expect(overview(s, now)).toEqual({
        ...normal,
        headline: "Pilot update lock needs attention",
        detail: message,
        tone: "warn",
        primary: { action: "check-again", label: "Check again" },
        secondary: [],
        areas: [
          ...normal.areas,
          {
            id: "update-lock",
            label: "Pilot update lock",
            state: "attention",
            text: message,
          },
        ],
      });
    }
    delete s.service.updateLockProblem;
    expect(overview(s, now)).toEqual(normal);
  });

  it.each(["expected-open", "access-on", "offline"] as const)(
    "prioritizes the lock warning over %s while keeping Pause access available",
    (id) => {
      const s = id === "expected-open" ? readySnapshot(now) : scenario(id, now);
      if (id === "expected-open") s.service.expectedRemote = "open";
      const normal = overview(s, now);
      if (id === "expected-open")
        expect(normal.primary?.action).toBe("open-access");
      for (const message of [
        lockMessage,
        "Could not check state/update.lock.",
      ]) {
        s.service.updateLockProblem = message;
        expect(overview(s, now)).toEqual({
          ...normal,
          headline: "Pilot update lock needs attention",
          detail: message,
          tone: "warn",
          primary: { action: "check-again", label: "Check again" },
          secondary: ["pause-access"],
          areas: [
            ...normal.areas,
            {
              id: "update-lock",
              label: "Pilot update lock",
              state: "attention",
              text: message,
            },
          ],
        });
      }
      delete s.service.updateLockProblem;
      expect(overview(s, now)).toEqual(normal);
    },
  );

  it.each(["closed", "unknown"] as const)(
    "keeps urgent saved %s consent mismatch ahead of the lock warning",
    (expectedRemote) => {
      const s = scenario("access-on", now);
      s.service.expectedRemote = expectedRemote;
      const normal = overview(s, now);
      expect(normal.tone).toBe("bad");
      expect(normal.primary?.action).toBe("pause-access");
      s.service.updateLockProblem = lockMessage;
      expect(overview(s, now)).toEqual({
        ...normal,
        areas: [
          ...normal.areas,
          {
            id: "update-lock",
            label: "Pilot update lock",
            state: "attention",
            text: lockMessage,
          },
        ],
      });
    },
  );

  it("keeps Research stopped with access on ahead of the lock warning", () => {
    const s = scenario("research-stopped", now);
    const normal = overview(s, now);
    expect(normal.tone).toBe("bad");
    expect(normal.primary?.action).toBe("start-research");
    expect(normal.secondary).toContain("pause-access");
    s.service.updateLockProblem = lockMessage;
    expect(overview(s, now)).toEqual({
      ...normal,
      areas: [
        ...normal.areas,
        {
          id: "update-lock",
          label: "Pilot update lock",
          state: "attention",
          text: lockMessage,
        },
      ],
    });
  });

  it.each(["first-run", "recovery-needed"] as const)(
    "prioritizes the lock warning over %s without changing setup or the gate",
    (id) => {
      const s = scenario(id, now);
      const normal = overview(s, now);
      expect(normal.setupComplete).toBe(false);
      s.service.updateLockProblem = lockMessage;
      expect(overview(s, now)).toEqual({
        ...normal,
        headline: "Pilot update lock needs attention",
        detail: lockMessage,
        tone: "warn",
        primary: { action: "check-again", label: "Check again" },
        secondary: [],
        areas: [
          ...normal.areas,
          {
            id: "update-lock",
            label: "Pilot update lock",
            state: "attention",
            text: lockMessage,
          },
        ],
      });
      delete s.service.updateLockProblem;
      expect(overview(s, now)).toEqual(normal);
    },
  );

  it("warns when configured public probe has no recent pass despite local readiness", () => {
    const s = scenario("access-on", now);
    s.service.monitoring = {
      configuration: "configured",
      backupConfigured: true,
      publicProof: false,
      assertion: "observed",
      reachAction: "resume",
      accessReport: "accepted",
    };
    expect(s.service.reachableByFriends).toBe(true);
    const o = overview(s, now);
    const remote = o.areas.find((a) => a.id === "remote")!;
    expect(o.tone).toBe("warn");
    expect(o.headline).toMatch(/public reachability is unverified/i);
    expect(remote.state).toBe("attention");
    for (const copy of [o.detail, remote.text]) {
      expect(copy).toMatch(/anonymous VERA public check/i);
      expect(copy).not.toMatch(/no external public probe is configured/i);
      expect(copy).not.toMatch(/recent anonymous VERA public probe passed/i);
    }
    expect(o.primary?.action).toBe("check-again");
    expect(o.secondary).toContain("pause-access");
    expect(remote.text).toContain("External reachability monitor configured");
    s.service.monitoring.publicProof = true;
    const recovered = overview(s, now);
    expect(recovered.tone).toBe("live");
    expect(recovered.headline).toMatch(/Anonymous VERA public check passed/u);
    expect(recovered.detail).toContain("not an individual tester's sign-in");
    expect(recovered.primary?.action).toBe("pause-access");
    const recoveredRemote = recovered.areas.find((a) => a.id === "remote")!;
    expect(recoveredRemote.state).toBe("on");
    expect(recoveredRemote.text).toContain(
      "Recent anonymous VERA public probe passed",
    );
    expect(recoveredRemote.text).toContain(
      "friend-specific sign-in is not verified",
    );
  });
  it("does not require an alert monitor, but does require an observed public response", () => {
    const s = scenario("access-on", now);
    s.service.monitoring = {
      ...s.service.monitoring!,
      configuration: "not-configured",
      publicProof: false,
    };
    const o = overview(s, now);
    expect(o.headline).toMatch(/public reachability is unverified/u);
    expect(o.tone).toBe("warn");
    expect(o.areas.find((a) => a.id === "remote")?.state).toBe("attention");
    expect(openAccessGate(s, now)).toEqual(
      openAccessGate(scenario("access-on", now), now),
    );
    s.service.monitoring.publicProof = true;
    const observed = overview(s, now);
    expect(observed.tone).toBe("live");
    expect(observed.headline).toMatch(/Anonymous VERA public check passed/u);
    expect(observed.areas.find((a) => a.id === "remote")?.text).toContain(
      "External reachability monitor not configured.",
    );
  });
  it.each([false, true])(
    "warns on invalid monitor configuration (proof=%s)",
    (publicProof) => {
      const s = scenario("access-on", now);
      s.service.monitoring = {
        ...s.service.monitoring!,
        configuration: "invalid",
        publicProof,
      };
      const o = overview(s, now);
      const remote = o.areas.find((a) => a.id === "remote")!;
      expect(o.tone).toBe("warn");
      expect(remote.state).toBe("attention");
      for (const copy of [o.detail, remote.text]) {
        expect(copy).toMatch(/monitor configuration is invalid/i);
        expect(copy).not.toMatch(
          /no external public probe is configured|recent anonymous VERA public probe passed/i,
        );
      }
      expect(o.primary?.action).toBe("check-again");
      expect(o.secondary).toContain("pause-access");
    },
  );
  it("warns rather than assuming proof or absence when monitoring status is missing", () => {
    const s = scenario("access-on", now);
    delete s.service.monitoring;
    const o = overview(s, now);
    const remote = o.areas.find((a) => a.id === "remote")!;
    expect(o.tone).toBe("warn");
    expect(remote.state).toBe("attention");
    for (const copy of [o.detail, remote.text]) {
      expect(copy).toContain("external monitoring status is unknown");
      expect(copy).not.toMatch(
        /no external public probe is configured|recent anonymous VERA public probe passed/i,
      );
    }
    expect(o.primary?.action).toBe("check-again");
    expect(o.secondary).toContain("pause-access");
  });
  it.each(["closed", "unknown"] as const)(
    "prioritizes saved %s consent over passing public proof",
    (expectedRemote) => {
      const s = scenario("access-on", now);
      s.service.expectedRemote = expectedRemote;
      const o = overview(s, now);
      expect(o.tone).toBe("bad");
      expect(o.headline).toContain("does not match saved consent");
      expect(o.primary?.action).toBe("pause-access");
      expect(o.areas.find((a) => a.id === "remote")?.state).toBe("attention");
    },
  );
  it.each([
    ["offline", "warn", /Cloudflare isn't connected/u, "check-again"],
    ["research-stopped", "bad", /Research stopped/u, "start-research"],
  ] as const)(
    "keeps %s higher priority than a passing public probe",
    (id, tone, headline, action) => {
      const s = scenario(id, now);
      s.service.monitoring = { ...s.service.monitoring!, publicProof: true };
      const o = overview(s, now);
      expect(o.tone).toBe(tone);
      expect(o.headline).toMatch(headline);
      expect(o.primary?.action).toBe(action);
      expect(o.areas.find((a) => a.id === "remote")?.state).toBe("attention");
    },
  );
  it("keeps unloaded expected-open tunnel warning ahead of public proof", () => {
    const s = scenario("access-on", now);
    s.service.remoteLoaded = false;
    s.service.remoteConnected = false;
    s.service.reachableByFriends = false;
    const o = overview(s, now);
    expect(o.tone).toBe("warn");
    expect(o.headline).toContain("tunnel is not loaded");
    expect(o.secondary).toContain("pause-access");
    expect(o.areas.find((a) => a.id === "remote")?.state).toBe("attention");
  });
  for (const id of Object.keys(SCENARIOS) as ScenarioId[])
    it(`${id}: one headline and one next action`, () => {
      const o = overview(scenario(id, now), now);
      expect(o.headline).toMatch(expected[id][0]);
      expect(o.primary?.action).toBe(expected[id][1]);
      expect(o.areas.map((a) => a.label)).toEqual([
        "Mac protection",
        "Research storage",
        "Website and invitation settings",
        "Encrypted backup",
        "Remote access",
      ]);
    });

  it("distinguishes expected access from the observed tunnel and monitor", () => {
    const s = readySnapshot(now);
    s.service.expectedRemote = "open";
    s.service.remoteLoaded = false;
    s.service.remoteConnected = false;
    s.service.reachableByFriends = false;
    expect(overview(s, now).headline).toContain("expected open");
    expect(overview(s, now).secondary).toContain("pause-access");
    s.service.remoteLoaded = true;
    s.service.remoteConnected = true;
    s.service.monitoring = {
      configuration: "configured",
      backupConfigured: true,
      publicProof: false,
      assertion: "unverified",
      accessReport: "failed",
      reachAction: "resume",
    };
    const o = overview(s, now);
    expect(o.headline).toContain("public reachability is unverified");
    expect(o.areas.find((a) => a.id === "remote")?.text).toContain(
      "not acknowledged",
    );
    expect(o.areas.find((a) => a.id === "mac")?.text).toContain(
      "log in at this Mac",
    );
    s.service.expectedRemote = "closed";
    expect(overview(s, now).primary?.action).toBe("pause-access");
  });

  it("labels an untested backup exactly as the brief does", () => {
    const o = overview(scenario("recovery-needed", now), now);
    expect(o.detail).toBe(
      "Local Research is ready. Test recovery before inviting friends in.",
    );
    expect(o.areas.find((a) => a.id === "backup")?.badge).toBe(
      "Recovery test needed",
    );
  });

  it("calls an on-Mac or unknown backup folder what it is", () => {
    const onMac = readySnapshot(now);
    onMac.settings.destinationOffDevice = "no";
    expect(setupSteps(onMac, now).find((s) => s.id === "backup")?.state).toBe(
      "attention",
    );
    const unknown = readySnapshot(now);
    unknown.settings.destinationOffDevice = "unknown";
    const step = setupSteps(unknown, now).find((s) => s.id === "backup")!;
    expect(step.state).toBe("unverified");
    expect(step.summary).toMatch(/^Unverified/u);
  });

  it("shows the exact Cognito sign-in and sign-out values", () => {
    const values = setupSteps(readySnapshot(now), now).find(
      (s) => s.id === "website-address",
    )?.values;
    expect(values).toContainEqual({
      label: "Cognito allowed callback URL",
      value: "https://research.example-producer.test/cloud-api/auth/callback",
    });
    expect(values).toContainEqual({
      label: "Cognito allowed sign-out URL",
      value: "https://research.example-producer.test/",
    });
  });
});

describe("outside access stays off until setup and recovery evidence pass", () => {
  it("allows opening only when every step passes", () => {
    expect(openAccessGate(readySnapshot(now), now).allowed).toBe(true);
    for (const id of [
      "first-run",
      "recovery-needed",
      "wrong-sign-in",
      "backup-stale",
    ] as const)
      expect(openAccessGate(scenario(id, now), now).allowed).toBe(false);
  });

  it("requires the new boundary confirmation and exact local pilot even while paused", () => {
    const s = readySnapshot(now);
    expect(s.edge.publicSession).toBe("unknown");
    expect(openAccessGate(s, now).allowed).toBe(true);
    delete s.confirmations["public-vera-boundary"];
    Object.assign(s.confirmations, { "access-invite-list": now.toISOString() });
    expect(openAccessGate(s, now).allowed).toBe(false);
    s.confirmations["public-vera-boundary"] = now.toISOString();
    s.service.exactPilot = false;
    expect(openAccessGate(s, now).allowed).toBe(false);
    s.service.exactPilot = true;
    s.settings.tunnelConfigured = false;
    expect(openAccessGate(s, now).allowed).toBe(false);
  });

  it("refuses a stale recovery test and an unconfirmed key", () => {
    const stale = readySnapshot(now);
    stale.recovery.lastDrillAt = "2026-11-01T00:00:00Z";
    expect(openAccessGate(stale, now).allowed).toBe(false);
    const key = readySnapshot(now);
    delete key.confirmations["backup-key-saved"];
    expect(openAccessGate(key, now).reasons[0]).toMatch(/backup key/iu);
  });

  it("the server-side action refuses too, whatever the page sends", async () => {
    const demo = new DemoProvider("recovery-needed");
    const result = await demo.act("open-access", {});
    expect(result.ok).toBe(false);
    expect((await demo.snapshot()).service.remoteLoaded).toBe(false);
    expect((await demo.act("test-recovery", {})).ok).toBe(true);
    expect((await demo.act("open-access", {})).ok).toBe(true);
    expect((await demo.snapshot()).service.reachableByFriends).toBe(true);
    expect((await demo.act("pause-access", {})).ok).toBe(true);
    expect((await demo.snapshot()).service.remoteLoaded).toBe(false);
  });
});

describe("#48 walkthrough record", () => {
  const live = (patch: Partial<Snapshot["service"]> = {}): Snapshot => {
    const s = readySnapshot(now);
    s.service = { ...s.service, ...patch };
    return s;
  };
  const on = live({
    remoteLoaded: true,
    remoteConnected: true,
    reachableByFriends: true,
  });

  it("does not record public reachability from local tunnel readiness alone", () => {
    expect(() => recordItem(on, newRecord(now), "access-open", now)).toThrow(
      /fresh public response/u,
    );
    const passed = live({
      remoteLoaded: true,
      remoteConnected: true,
      reachableByFriends: true,
      monitoring: { ...on.service.monitoring!, publicProof: true },
    });
    expect(
      recordItem(passed, newRecord(now), "access-open", now).items[
        "access-open"
      ]?.evidence,
    ).toMatch(/individual sign-in not verified/u);
  });
  it("needs remote access on for tester observations", () => {
    expect(() => recordItem(live(), newRecord(now), "tester-a", now)).toThrow(
      /remote access on/u,
    );
    const r = recordItem(on, newRecord(now), "tester-a", now);
    expect(r.items["tester-a"]?.remoteOn).toBe(true);
  });

  it("enforces order and records check evidence", () => {
    expect(() =>
      recordItem(on, newRecord(now), "owner-sees-clip", now),
    ).toThrow(/first/u);
    const r = recordItem(on, newRecord(now), "setup-complete", now);
    expect(r.items["setup-complete"]?.evidence).toMatch(/setup steps passed/u);
    expect(() =>
      recordItem(
        scenario("recovery-needed", now),
        newRecord(now),
        "setup-complete",
        now,
      ),
    ).toThrow(/Test your backup/u);
  });

  it("undo removes the item and anything recorded after it", () => {
    let r = newRecord(now);
    r = recordItem(on, r, "tester-a", new Date(now.getTime() + 1));
    r = recordItem(on, r, "tester-b", new Date(now.getTime() + 2));
    r = undoItem(r, "tester-a");
    expect(Object.keys(r.items)).toEqual([]);
  });

  it("sign-off needs every item, a name, and then freezes the record", async () => {
    const demo = new DemoProvider("ready");
    expect((await demo.acceptance("sign-off", { by: "P" })).ok).toBe(false);
    await demo.act("open-access", {});
    let tick = 0;
    const step = async () => {
      const state = await demo.state();
      return state.acceptance;
    };
    for (const item of ALL_ITEMS) {
      if (item.id === "restore-copy") await demo.act("restore-test-copy", {});
      if (item.id === "back-online") {
        demo.simulate("sleep");
        demo.simulate("wake");
      }
      if (item.id === "paused") await demo.act("pause-access", {});
      const result = await demo.acceptance("record", { id: item.id });
      expect(result, item.id).toMatchObject({ ok: true });
      tick++;
    }
    expect(tick).toBe(ALL_ITEMS.length);
    expect((await demo.acceptance("sign-off", { by: " " })).ok).toBe(false);
    const signed = await demo.acceptance("sign-off", { by: "Producer" });
    expect(signed.ok).toBe(true);
    const record: AcceptanceRecord = await step();
    expect(record.signOff?.by).toBe("Producer");
    expect(() => undoItem(record, "cut-off")).toThrow(/Signed off/u);
    expect(() =>
      signOff({ startedAt: record.startedAt, items: {} }, "P"),
    ).toThrow(/Every walkthrough step/u);
    const comment = acceptanceComment(await demo.snapshot(), record);
    expect(comment).toContain("signed off");
    expect(comment).not.toContain("example-producer.test");
    expect(comment).not.toMatch(/@example\.test/u);
    expect(comment).toContain("1 revoked since backup");
  });
});

describe("secrets and personal data stay out of what the page shows", () => {
  it("scrubs URL passwords, keys, tokens and emails", () => {
    const text = scrub(
      "postgresql://vera_pilot:hunter2@127.0.0.1/vera key=QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlq tester@example.com eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJlc2lnbmF0dXJl COGNITO_CLIENT_SECRET=abc",
    );
    expect(text).not.toMatch(/hunter2|QUJDREVG|tester@|eyJhbGci|=abc/u);
    expect(text).toContain("postgresql://vera_pilot:•••@");
  });

  it("the diagnostic summary carries no secrets", () => {
    const s = scenario("backup-stale", now);
    s.backup.lastFailureMessage = "failed for owner@example.com";
    const summary = diagnosticSummary(s, now);
    expect(summary).toMatch(/Encrypted backup/u);
    expect(summary).not.toMatch(/owner@example\.com/u);
  });
});

describe("edge checks", () => {
  const origin = "https://research.example.test";
  const options = {
    origin,
    cognitoDomain: "https://pool.auth.test",
    clientId: "c",
  };
  const cognito = (url: string) => {
    if (url.startsWith("https://pool.auth.test/oauth2/authorize"))
      return new Response(null, {
        status: 302,
        headers: { location: "https://pool.auth.test/login?x" },
      });
    if (url.startsWith("https://pool.auth.test/logout"))
      return new Response(null, {
        status: 302,
        headers: { location: origin + "/" },
      });
    throw new Error("unexpected request");
  };
  it("checks Cognito without requiring a live public response while paused", async () => {
    const fake = vi
      .fn<typeof fetch>()
      .mockImplementation(async (url) => cognito(String(url)));
    const edge = await probeEdge(options, fake, now);
    expect(edge).toMatchObject({
      mode: "vera",
      origin,
      publicSession: "unknown",
      signIn: "ok",
      signOut: "ok",
    });
    expect(fake).toHaveBeenCalledTimes(2);
    expect(
      fake.mock.calls.every(([url]) =>
        String(url).startsWith("https://pool.auth.test/"),
      ),
    ).toBe(true);
  });
  it("requires an actual fresh anonymous session once open; redirects and cached responses fail", async () => {
    const valid = () =>
      Response.json(
        { authenticated: false, registered: false },
        { headers: { "cache-control": "no-store" } },
      );
    for (const [response, expected] of [
      [valid(), "ok"],
      [
        new Response(null, {
          status: 302,
          headers: { location: "https://team.cloudflareaccess.com/login" },
        }),
        "problem",
      ],
      [
        Response.json(
          { authenticated: false, registered: false },
          {
            headers: { "cache-control": "no-store", "cf-cache-status": "HIT" },
          },
        ),
        "problem",
      ],
    ] as const) {
      const fake = vi
        .fn<typeof fetch>()
        .mockImplementation(async (url) =>
          String(url) === origin + "/cloud-api/api/session"
            ? response
            : cognito(String(url)),
        );
      const edge = await probeEdge({ ...options, remoteOpen: true }, fake, now);
      expect(edge).toMatchObject({
        publicSession: expected,
        signIn: "ok",
        signOut: "ok",
      });
      expect(fake).toHaveBeenCalledWith(
        origin + "/cloud-api/api/session",
        expect.objectContaining({ credentials: "omit", redirect: "error" }),
      );
    }
  });
  it("names the exact wrong Cognito callback and sign-out", async () => {
    const fake = vi.fn<typeof fetch>().mockImplementation(
      async (url) =>
        new Response(null, {
          status: 302,
          headers: {
            location: String(url).includes("authorize")
              ? "https://pool.auth.test/error?error=redirect_mismatch"
              : "https://pool.auth.test/error",
          },
        }),
    );
    const edge = await probeEdge(options, fake, now);
    expect(edge.signInDetail).toContain(origin + "/cloud-api/auth/callback");
    expect(edge.signOut).toBe("problem");
  });
  it("reports unknown, not ok, when nothing answers and paused", async () => {
    const edge = await probeEdge(
      options,
      async () => {
        throw new Error("offline");
      },
      now,
    );
    expect(edge).toMatchObject({
      publicSession: "unknown",
      signIn: "unknown",
      signOut: "unknown",
    });
  });
});

describe("restore reconciliation", () => {
  it("finds grants revoked or changed since the backup", () => {
    const row = (user: string, role: string) => ({
      project: "P",
      member: user,
      role,
      project_id: "p1",
      user_id: user,
    });
    const result = compareMemberships(
      [row("a", "owner"), row("b", "editor"), row("c", "editor")],
      [row("a", "owner"), row("c", "viewer"), row("d", "viewer")],
    );
    expect(result.unchanged).toBe(1);
    expect(result.restoredOnly.map((r) => r.member)).toEqual(["b"]);
    expect(result.roleChanged).toEqual([
      { project: "P", member: "c", role: "editor", liveRole: "viewer" },
    ]);
    expect(result.liveOnly.map((r) => r.member)).toEqual(["d"]);
  });
});

describe("settings file", () => {
  it("fills in modes and a signing secret without touching other values", () => {
    const text =
      "NODE_ENV=production\n# keep me\nLOCAL_UPLOAD_SIGNING_SECRET=short\n";
    const next = parseEnvFile(completeSettings(text));
    expect(next.DATABASE_MODE).toBe("postgres");
    expect(next.OBJECT_STORE_MODE).toBe("local");
    expect(next.LOCAL_UPLOAD_SIGNING_SECRET).toMatch(/^[0-9a-f]{96}$/u);
    expect(completeSettings(text)).toContain("# keep me");
    const done = completeSettings(text);
    expect(completeSettings(done)).toBe(done);
  });

  it("separates this Mac's settings from Cognito and Cloudflare values", () => {
    const zod = new Error(
      JSON.stringify([
        {
          path: ["cognitoDomain"],
          message: "COGNITO_DOMAIN must be a bare HTTPS Managed Login origin",
        },
        {
          path: ["cloudflareAccessAud"],
          message:
            "CF_ACCESS_AUD must be the Access application's 64-character audience tag",
        },
        {
          path: ["runtimeMode"],
          message: "Mac pilot requires PostgreSQL and local durable objects",
        },
      ]),
    );
    const split = classifySettingsProblems(zod, {
      PILOT_PG_URL: "postgresql://vera_pilot:CHANGE_ME@127.0.0.1/vera_pilot",
      COGNITO_CLIENT_ID: "CHANGE_ME",
    });
    expect(split.provider).toHaveLength(2);
    expect(split.local[0]).toMatch(/VERA fills this in/u);
    // Database passwords are step 3's job, not a step-2 problem.
    expect(split.local).toHaveLength(1);
    expect(split.local.join(" ")).not.toMatch(/\[|\{|"code"/u);
  });

  it("template parses and keeps derived sign-in URLs in step", () => {
    const text = settingsTemplate("/private/pilot");
    const env = parseEnvFile(text);
    expect(env.PILOT_PUBLIC_AUTH_MODE).toBe("vera");
    expect(env).not.toHaveProperty("CF_ACCESS_AUD");
    expect(env.BROWSER_CALLBACK_URL).toBe(
      `${env.BROWSER_PUBLIC_ORIGIN}/cloud-api/auth/callback`,
    );
    const next = setEnvValue(
      text,
      "PILOT_BACKUP_DESTINATION",
      "/Volumes/Drive/VERA",
    );
    expect(parseEnvFile(next).PILOT_BACKUP_DESTINATION).toBe(
      "/Volumes/Drive/VERA",
    );
    expect(next).toContain("# Private: keep this file chmod 600.");
    expect(() => setEnvValue(text, "X", "a\nB=c")).toThrow();
  });

  it("the live provider creates a private file once and validates it", async () => {
    const root = await mkdtemp(join(tmpdir(), "vera107-"));
    roots.push(root);
    const envFile = join(root, "pilot.env");
    const live = new LiveProvider(envFile);
    expect((await live.snapshot()).settingsFile.exists).toBe(false);
    expect((await live.act("create-settings-file", {})).ok).toBe(true);
    expect((await stat(envFile)).mode & 0o777).toBe(0o600);
    expect((await live.act("create-settings-file", {})).ok).toBe(false);
    const snap = await live.snapshot();
    // A fresh file passes step 2 by itself; database passwords (step 3) and
    // Cognito/Cloudflare values (step 4) are reported where they belong.
    expect(snap.settingsFile.problem).toBeUndefined();
    expect(snap.settings.databaseAccountsConfigured).toBe(false);
    expect(snap.settings.providerProblems?.length).toBeGreaterThan(0);
    const steps = setupSteps(snap);
    expect(steps.find((s) => s.id === "settings-file")?.state).toBe("done");
    expect(steps.find((s) => s.id === "website-address")?.summary).toMatch(
      /Fill in the settings file from Cognito and Cloudflare/u,
    );
    const written = parseEnvFile(await readFile(envFile, "utf8"));
    expect(written.DATABASE_MODE).toBe("postgres");
    expect(written.LOCAL_UPLOAD_SIGNING_SECRET).toMatch(/^[0-9a-f]{96}$/u);
    expect(JSON.stringify(snap)).not.toMatch(
      /COGNITO_CLIENT_SECRET|CHANGE_ME@/u,
    );
    expect((await live.act("confirm", { id: "cache-bypass" })).ok).toBe(true);
    expect((await live.act("confirm", { id: "anything" })).ok).toBe(false);
    const state = join(root, "state", "producer-controls.json");
    expect((await stat(state)).mode & 0o777).toBe(0o600);
    expect(
      JSON.parse(await readFile(state, "utf8")).confirmations,
    ).toHaveProperty("cache-bypass");
    expect((await live.act("open-access", {})).ok).toBe(false);
  }, 30_000);
});

describe("portable project export controls", () => {
  const first = "12345678-1234-4234-8234-123456789abc";
  const second = "12345678-1234-4234-8234-123456789abd";
  const projects = [
    { id: first, name: 'Same "quoted" name\nend run' },
    { id: second, name: 'Same "quoted" name\nend run' },
  ];
  const fixture = () => ({
    list: vi.fn(async () => projects),
    dialog:
      vi.fn<(script: string, args?: string[]) => Promise<string | undefined>>(),
    pilot: vi.fn(async (_args: string[], _timeout: number) => ({
      ok: true,
      message: "Exported.",
    })),
  });

  it("parses only an explicit UUID and absolute parent, before reading settings", async () => {
    expect(
      parseProjectExportArgs([first.toUpperCase(), "/tmp/Export Folder"]),
    ).toEqual([first, "/tmp/Export Folder"]);
    for (const args of [
      [],
      [first],
      ["not-a-uuid", "/tmp"],
      [first, "relative"],
      [first, "/tmp", "--extra"],
      [first, "/tmp/\nnew"],
      ["--all", "/tmp"],
    ]) {
      expect(() => parseProjectExportArgs(args)).toThrow();
      await expect(pilotMain(["export-project", ...args])).rejects.toThrow();
    }
    await expect(pilotMain(["list-projects", "--all"])).rejects.toThrow(
      "Usage",
    );
  });

  it("passes names as native argv only, chooses exact duplicate-name UUID and bounds pilot execution", async () => {
    const deps = fixture();
    deps.dialog
      .mockResolvedValueOnce("2")
      .mockResolvedValueOnce("/tmp/Export Folder");
    expect(await chooseProjectExport({}, deps)).toEqual({
      ok: true,
      message: "Exported.",
    });
    const [script, labels] = deps.dialog.mock.calls[0]!;
    expect(script).not.toContain("Same");
    expect(script).toContain("UNENCRYPTED");
    expect(labels).toEqual(
      projects.map(
        ({ name, id }) => `Project: ${name.replace("\n", " ")} (${id})`,
      ),
    );
    expect(deps.dialog.mock.calls[1]![0]).toContain("choose folder");
    expect(deps.pilot).toHaveBeenCalledExactlyOnceWith(
      ["export-project", second, "/tmp/Export Folder"],
      30 * 60_000,
    );
  });

  it("never calls pilot on cancellation, invalid selections, empty list or injected browser input", async () => {
    for (const [selected, folder] of [
      [undefined, undefined],
      ["", undefined],
      ["1", undefined],
      ["3", "/tmp"],
      ["1.0", "/tmp"],
      ["1", "relative"],
    ]) {
      const deps = fixture();
      deps.dialog.mockResolvedValueOnce(selected).mockResolvedValueOnce(folder);
      expect((await chooseProjectExport({}, deps)).ok).toBe(false);
      expect(deps.pilot).not.toHaveBeenCalled();
      if (!selected || selected === "3" || selected === "1.0")
        expect(deps.dialog).toHaveBeenCalledTimes(1);
    }
    const deps = fixture();
    expect(
      (
        await chooseProjectExport(
          { projectId: first, destination: "/tmp" },
          deps,
        )
      ).ok,
    ).toBe(false);
    expect(deps.list).not.toHaveBeenCalled();
    expect(deps.dialog).not.toHaveBeenCalled();
    deps.list.mockResolvedValueOnce([]);
    expect((await chooseProjectExport({}, deps)).message).toMatch(
      /No projects/u,
    );
    expect(deps.dialog).not.toHaveBeenCalled();
    deps.list.mockRejectedValueOnce(
      new Error("postgres://secret@example.com/private"),
    );
    expect((await chooseProjectExport({}, deps)).message).not.toContain(
      "secret",
    );
    expect(deps.pilot).not.toHaveBeenCalled();
  });

  it("demo never writes an export or changes settings and refuses supplied paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "vera-export-demo-"));
    roots.push(root);
    const demo = new DemoProvider("ready");
    const before = await demo.state();
    const settings = (await demo.snapshot()).settings;
    expect((await demo.act("export-project", {})).message).toContain(
      "Demo writes no files",
    );
    expect(
      (
        await demo.act("export-project", {
          projectId: first,
          destination: join(root, "export"),
        })
      ).ok,
    ).toBe(false);
    await expect(stat(join(root, "export"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await demo.state()).toEqual(before);
    expect((await demo.snapshot()).settings).toEqual(settings);
    const live = new LiveProvider(join(root, "missing.env"));
    expect(
      (await live.act("export-project", { destination: root })).message,
    ).toContain("Mac dialogs");
    expect((await live.act("export-project", {})).message).toContain(
      "Fix the settings",
    );
  });
});

describe("local-only server", () => {
  const call = (
    port: number,
    options: {
      path: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    },
  ) =>
    new Promise<{
      status: number;
      body: string;
      headers: Record<string, unknown>;
    }>((done, fail) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path: options.path,
          method: options.method ?? "GET",
          headers: { host: `127.0.0.1:${port}`, ...options.headers },
        },
        (res) => {
          let body = "";
          res.on("data", (c: Buffer) => (body += c.toString()));
          res.on("end", () =>
            done({ status: res.statusCode ?? 0, body, headers: res.headers }),
          );
        },
      );
      req.on("error", fail);
      req.end(options.body);
    });

  it("uses a private synthetic queue with exact origin and stale-selection refusal", async () => {
    const controls = await startControls({
      provider: new DemoProvider(),
      port: 0,
      token: "q".repeat(32),
    });
    try {
      const port = controls.port,
        path = "/api/transcription-queue",
        auth = { "x-controls-token": "q".repeat(32) };
      const list = () => call(port, { path, headers: auth });
      expect((await call(port, { path })).status).toBe(403);
      expect(
        (
          await call(port, {
            path,
            headers: { ...auth, "x-forwarded-host": "wrong" },
          })
        ).status,
      ).toBe(403);
      const before = JSON.parse((await list()).body);
      expect(before.jobs).toHaveLength(2);
      const job = before.jobs[0];
      const command = {
        jobId: job.jobId,
        expectedAttempt: job.attempt,
        expectedGeneration: job.generation,
        idempotencyKey: "demo",
      };
      const post = (body: object, origin?: string) =>
        call(port, {
          path,
          method: "POST",
          headers: {
            ...auth,
            "content-type": "application/json",
            ...(origin ? { origin } : {}),
          },
          body: JSON.stringify(body),
        });
      const origin = "http://127.0.0.1:" + port;
      expect((await post(command)).status).toBe(403);
      expect((await post(command, "https://wrong.example")).status).toBe(403);
      expect((await post({ ...command, extra: "x" }, origin)).status).toBe(400);
      expect(
        (await post({ ...command, expectedAttempt: 99 }, origin)).status,
      ).toBe(409);
      expect((await post(command, origin)).status).toBe(200);
      expect((await post(command, origin)).status).toBe(200);
      const remaining = JSON.parse((await list()).body).jobs;
      expect(remaining).toHaveLength(1);
      expect(remaining[0].state).toBe("running");
      expect(
        (
          await post(
            {
              jobId: remaining[0].jobId,
              expectedAttempt: remaining[0].attempt,
              expectedGeneration: remaining[0].generation,
              idempotencyKey: "running",
            },
            origin,
          )
        ).status,
      ).toBe(200);
      expect(JSON.parse((await list()).body).jobs[0].state).toBe("canceling");
      expect((await call(port, { path: "/app.js" })).body).not.toContain(
        "x-vera-people-token",
      );
    } finally {
      await controls.close();
    }
  });

  it("reports the lock-only problem in live state until the fixture lock is removed", async () => {
    const root = await mkdtemp(join(tmpdir(), "vera507-controls-"));
    roots.push(root);
    const home = join(root, "pilot");
    const envFile = join(home, "pilot.env");
    const lock = join(home, "state", "update.lock");
    await mkdir(join(home, "objects"), { recursive: true, mode: 0o700 });
    await mkdir(lock, { recursive: true, mode: 0o700 });
    await writeFile(
      envFile,
      [
        "PILOT_PG_URL=postgresql://a:b@127.0.0.1:1/vera",
        `PILOT_OBJECT_ROOT=${join(home, "objects")}`,
        `PILOT_BACKUP_DESTINATION=${join(root, "backups")}`,
        `PILOT_BACKUP_KEY_FILE=${join(home, "backup.key")}`,
        "OPERATOR_PORT=1",
        "PILOT_TUNNEL_METRICS_PORT=2",
      ].join("\n"),
      { mode: 0o600 },
    );
    const token = "l".repeat(32);
    const controls = await startControls({
      provider: new LiveProvider(envFile),
      port: 0,
      token,
    });
    try {
      const read = async () => {
        const response = await call(controls.port, {
          path: "/api/state",
          headers: { "x-controls-token": token },
        });
        expect(response.status).toBe(200);
        return JSON.parse(response.body) as {
          snapshot: Snapshot;
          overview: ReturnType<typeof overview>;
        };
      };
      const locked = await read();
      expect(locked.snapshot.service.updateLockProblem).toBe(lockMessage);
      expect(
        locked.overview.areas.filter((area) => area.id === "update-lock"),
      ).toEqual([
        {
          id: "update-lock",
          label: "Pilot update lock",
          state: "attention",
          text: lockMessage,
        },
      ]);
      expect(locked.overview.headline).toBe(
        "Pilot update lock needs attention",
      );
      expect(locked.overview.detail).toBe(lockMessage);
      expect(locked.overview.tone).toBe("warn");
      expect(locked.overview.primary).toEqual({
        action: "check-again",
        label: "Check again",
      });
      expect(JSON.stringify(locked.overview)).not.toContain("needs recovery");
      expect((await stat(lock)).isDirectory()).toBe(true);
      expect(
        await stat(join(home, "state", "update.json")).catch(
          (error: NodeJS.ErrnoException) => error.code,
        ),
      ).toBe("ENOENT");
      await rmdir(lock);
      const unlocked = await read();
      expect(unlocked.snapshot.service).not.toHaveProperty("updateLockProblem");
      expect(unlocked.overview.areas.map((area) => area.id)).toEqual([
        "mac",
        "storage",
        "site",
        "backup",
        "remote",
      ]);
      expect(unlocked.overview.headline).not.toBe(
        "Pilot update lock needs attention",
      );
      expect(unlocked.overview.detail).not.toBe(lockMessage);
      expect(JSON.stringify(unlocked.overview)).not.toContain("needs recovery");
    } finally {
      await controls.close();
    }
  }, 30_000);

  it("serves the page with a token and refuses anything not from this Mac's page", async () => {
    const controls = await startControls({
      provider: new DemoProvider(),
      port: 0,
      token: "t".repeat(32),
    });
    try {
      const port = controls.port;
      const page = await call(port, { path: "/" });
      expect(page.status).toBe(200);
      expect(page.body).toContain("t".repeat(32));
      expect(String(page.headers["content-security-policy"])).toContain(
        "frame-ancestors 'none'",
      );
      expect(page.headers["cache-control"]).toBe("no-store");

      expect((await call(port, { path: "/api/state" })).status).toBe(403);
      const auth = { "x-controls-token": "t".repeat(32) };
      const state = await call(port, { path: "/api/state", headers: auth });
      expect(state.status).toBe(200);
      expect(JSON.parse(state.body).overview.headline).toBeTruthy();

      expect(
        (await call(port, { path: "/", headers: { host: "evil.example:80" } }))
          .status,
      ).toBe(421);
      expect(
        (
          await call(port, {
            path: "/",
            headers: { "cf-connecting-ip": "1.2.3.4" },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call(port, {
            path: "/",
            headers: { "x-forwarded-for": "1.2.3.4" },
          })
        ).status,
      ).toBe(403);

      const post = (body: unknown, headers: Record<string, string> = {}) =>
        call(port, {
          path: "/api/action",
          method: "POST",
          headers: { ...auth, "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      expect(
        (
          await post(
            { action: "check-again" },
            { origin: "https://evil.example" },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await call(port, {
            path: "/api/action",
            method: "POST",
            headers: auth,
            body: "{}",
          })
        ).status,
      ).toBe(415);
      expect((await post({ action: "rm -rf" })).status).toBe(400);
      expect(
        (
          await post(
            { action: "check-again" },
            { origin: `http://127.0.0.1:${port}` },
          )
        ).status,
      ).toBe(202);
    } finally {
      await controls.close();
    }
  });

  it("keeps People private and uses explicit refresh and confirmation in demo", async () => {
    const controls = await startControls({
      provider: new DemoProvider(),
      port: 0,
      token: "p".repeat(32),
    });
    try {
      const port = controls.port;
      const auth = { "x-controls-token": "p".repeat(32) };
      const origin = "http://127.0.0.1:" + port;
      const post = (
        input: unknown,
        headers: Record<string, string> = { origin },
      ) =>
        call(port, {
          path: "/api/people",
          method: "POST",
          headers: { ...auth, "content-type": "application/json", ...headers },
          body: JSON.stringify(input),
        });
      expect((await call(port, { path: "/api/people" })).status).toBe(403);
      expect(
        (await post({ action: "refresh", projectId: null }, {})).status,
      ).toBe(403);
      expect(
        (
          await post(
            { action: "refresh", projectId: null },
            { origin: "http://localhost:" + port },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await post(
            { action: "refresh", projectId: null },
            { origin, "cf-custom": "proxy" },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await post(
            { action: "refresh", projectId: null },
            { origin, "x-forwarded-custom": "proxy" },
          )
        ).status,
      ).toBe(403);
      const initial = JSON.parse(
        (await post({ action: "refresh", projectId: null })).body,
      );
      const projectId = initial.projects[0].id;
      const checked = JSON.parse(
        (await post({ action: "refresh", projectId })).body,
      );
      const email = "partial@example.test";
      const input = {
        action: "invite",
        deployment: checked.deployment,
        projectId,
        email,
        role: "viewer",
      };
      expect((await post(input)).status).toBe(409);
      await post({ action: "refresh", projectId });
      const partial = await post({ ...input, confirmed: true });
      expect(partial.status).toBe(409);
      const record = JSON.parse(partial.body).records[0];
      expect(record.status).toBe("pending");
      expect(
        (
          await post({
            ...input,
            action: "retry",
            confirmed: true,
            operationId: record.target.operationId,
          })
        ).status,
      ).toBe(200);
      const privateState = JSON.parse(
        (await call(port, { path: "/api/people", headers: auth })).body,
      );
      expect(
        privateState.roster.rows.find(
          (r: { email: string }) => r.email === email,
        ).layers,
      ).toEqual({
        account: "present",
        membership: "present",
      });
      expect(
        (await call(port, { path: "/api/state", headers: auth })).body,
      ).not.toContain(email);
      expect(
        (await call(port, { path: "/api/diagnostics", headers: auth })).body,
      ).not.toContain(email);
      expect(
        (
          await post({
            ...input,
            action: "undo",
            confirmed: true,
            operationId: record.target.operationId,
          })
        ).status,
      ).toBe(200);
    } finally {
      await controls.close();
    }
  });

  it("only accepts the local export action with no browser-selected path and serializes operations", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const provider = new DemoProvider("ready");
    const act = vi
      .spyOn(provider, "act")
      .mockImplementation(async (action: ActionId, input) => {
        await pending;
        return {
          ok: true,
          message: `${action}: ${Object.keys(input).length} params`,
        };
      });
    const controls = await startControls({
      provider,
      port: 0,
      token: "e".repeat(32),
    });
    const post = (input: unknown, headers: Record<string, string> = {}) =>
      call(controls.port, {
        path: "/api/action",
        method: "POST",
        body: JSON.stringify({ action: "export-project", input }),
        headers: {
          "x-controls-token": "e".repeat(32),
          "content-type": "application/json",
          origin: `http://127.0.0.1:${controls.port}`,
          ...headers,
        },
      });
    try {
      expect((await post({}, { "x-controls-token": "wrong" })).status).toBe(
        403,
      );
      expect(
        (await post({}, { origin: "https://elsewhere.invalid" })).status,
      ).toBe(403);
      expect((await post({}, { "x-forwarded-for": "1.2.3.4" })).status).toBe(
        403,
      );
      expect((await post({}, { host: "elsewhere.invalid" })).status).toBe(421);
      for (const input of [
        { destination: "/tmp" },
        { projectId: "anything" },
        [],
        null,
        "path",
      ])
        expect((await post(input)).status).toBe(400);
      expect(act).not.toHaveBeenCalled();
      expect((await post({})).status).toBe(202);
      expect(act).toHaveBeenCalledExactlyOnceWith("export-project", {});
      expect((await post({})).status).toBe(409);
    } finally {
      finish();
      await controls.close();
    }
  });

  it("the launcher only ever opens the loopback page", () => {
    const script = launcherScript({
      repoRoot: "/repo with space",
      nodePath: "/usr/local/bin/node",
      port: 43115,
      logFile: "/tmp/l.log",
    });
    expect(script).toContain('open location "http://127.0.0.1:43115/"');
    expect(script).toContain('set repoPath to "/repo with space"');
    expect(script).toContain("quoted form of repoPath");
    // The launcher must not wait on the background server (it froze when
    // the whole `cd && nohup …` list was backgrounded with its pipe open).
    expect(script).toContain(
      'quoted form of repoPath & " || exit 1; /usr/bin/nohup',
    );
    expect(script).toContain(
      '--no-open < /dev/null >> " & quoted form of logPath & " 2>&1 &"',
    );
  });

  it("reads back the repoPath the launcher was written with", () => {
    for (const repoRoot of ["/repo with space", '/odd "quoted" \\ path'])
      expect(
        launcherRepoPath(
          launcherScript({
            repoRoot,
            nodePath: "/usr/local/bin/node",
            port: 43115,
            logFile: "/tmp/l.log",
          }),
        ),
      ).toBe(repoRoot);
    expect(launcherRepoPath('open location "http://127.0.0.1:1/"')).toBe(
      undefined,
    );
  });

  it("reinstalling stops a Producer Controls server left running from an old copy", async () => {
    const calls: string[][] = [];
    const killed: number[] = [];
    const stopped = await stopRunningControls(43115, {
      exec: async (file, args) => {
        calls.push([file, ...args]);
        if (file === "/usr/sbin/lsof") return "4242\n777\n";
        return args.includes("4242")
          ? "/usr/local/bin/node --import tsx scripts/producer-controls/server.ts --no-open\n"
          : "/usr/bin/some-other-app\n";
      },
      kill: (pid) => killed.push(pid),
    });
    expect(calls[0]).toEqual([
      "/usr/sbin/lsof",
      "-nP",
      "-iTCP:43115",
      "-sTCP:LISTEN",
      "-t",
    ]);
    expect(killed).toEqual([4242]);
    expect(stopped).toEqual([4242]);
  });

  it("reinstalling leaves the port alone when nothing is listening", async () => {
    const killed: number[] = [];
    const stopped = await stopRunningControls(43115, {
      exec: async () => {
        throw new Error("lsof exits 1 when nothing listens");
      },
      kill: (pid) => killed.push(pid),
    });
    expect(stopped).toEqual([]);
    expect(killed).toEqual([]);
  });
});

describe("Create database accounts", () => {
  type Call = { sql: string; params?: unknown[] };
  // A fake Postgres.app administrator: answers catalog lookups, expands
  // format() like PostgreSQL would, and records every statement.
  const fakeAdmin = (state: {
    superuser?: boolean;
    roles?: string[];
    dbOwner?: string;
  }) => {
    const calls: Call[] = [];
    const roles = new Set(state.roles ?? []);
    let dbOwner = state.dbOwner;
    const admin = async (sql: string, params?: unknown[]) => {
      calls.push({ sql, ...(params ? { params } : {}) });
      if (sql.includes("rolsuper"))
        return [{ name: "producer", rolsuper: state.superuser ?? true }];
      if (sql.includes("pg_get_userbyid"))
        return dbOwner ? [{ owner: dbOwner }] : [];
      if (sql.startsWith("SELECT 1 FROM pg_roles"))
        return roles.has(String(params?.[0])) ? [{ "?column?": 1 }] : [];
      if (sql.startsWith("SELECT format(")) {
        const [a, b] = (params ?? []).map(String);
        const verb = /'(\w+) (ROLE|DATABASE)/u.exec(sql)!;
        const text = sql.includes("DATABASE")
          ? `CREATE DATABASE "${a}" OWNER "${b}"`
          : `${verb[1]} ROLE "${a}" WITH LOGIN ${/LOGIN (.*) PASSWORD/u.exec(sql)![1]} PASSWORD '${b}'`;
        return [{ sql: text }];
      }
      if (sql.startsWith("CREATE ROLE")) roles.add(/"(\w+)"/u.exec(sql)![1]!);
      if (sql.startsWith("CREATE DATABASE")) dbOwner = "vera_pilot";
      return [];
    };
    return {
      admin,
      calls,
      executed: () =>
        calls.filter((c) => !c.sql.startsWith("SELECT")).map((c) => c.sql),
    };
  };
  let n = 0;
  const deps = (
    admin: (
      sql: string,
      params?: unknown[],
    ) => Promise<Array<Record<string, unknown>>>,
    canLogin = async () => true,
  ) => ({
    admin,
    canLogin,
    host: "127.0.0.1",
    port: 5432,
    password: () => `generated-${++n}`,
  });

  it("creates both least-privileged accounts and the database, then hands back URLs", async () => {
    const fake = fakeAdmin({});
    const result = await createDatabaseAccounts(
      {
        pilotUrl: "postgresql://vera_pilot:CHANGE_ME@127.0.0.1:5432/vera_pilot",
      },
      deps(fake.admin),
    );
    expect(result.changed).toBe(true);
    const sql = fake.executed();
    expect(sql[0]).toMatch(
      /^CREATE ROLE "vera_pilot" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD/u,
    );
    expect(sql[1]).toMatch(
      /^CREATE ROLE "vera_drill" WITH LOGIN NOSUPERUSER CREATEDB NOCREATEROLE PASSWORD/u,
    );
    expect(sql[2]).toBe('CREATE DATABASE "vera_pilot" OWNER "vera_pilot"');
    expect(sql.join(" ")).not.toMatch(/DROP|SUPERUSER(?! )|GRANT/u);
    expect(configuredUrl(result.settings!.PILOT_PG_URL, "vera_pilot")).toBe(
      true,
    );
    expect(new URL(result.settings!.PILOT_DRILL_PG_URL).pathname).toBe(
      "/postgres",
    );
    // The page only ever sees the message, never a password.
    expect(result.message).not.toMatch(/generated-/u);
  });

  it("changes nothing when the saved accounts already work", async () => {
    const fake = fakeAdmin({});
    const result = await createDatabaseAccounts(
      {
        pilotUrl: "postgresql://vera_pilot:ok@127.0.0.1:5432/vera_pilot",
        drillUrl: "postgresql://vera_drill:ok@127.0.0.1:5432/postgres",
      },
      deps(fake.admin),
    );
    expect(result).toMatchObject({ changed: false });
    expect(fake.calls).toHaveLength(0);
  });

  it("resets only VERA's own accounts when the saved passwords don't work", async () => {
    const fake = fakeAdmin({
      roles: ["vera_pilot", "vera_drill"],
      dbOwner: "vera_pilot",
    });
    let first = true;
    const result = await createDatabaseAccounts(
      {
        pilotUrl: "postgresql://vera_pilot:stale@127.0.0.1:5432/vera_pilot",
        drillUrl: "postgresql://vera_drill:stale@127.0.0.1:5432/postgres",
      },
      deps(fake.admin, async () => (first ? ((first = false), false) : true)),
    );
    expect(result.changed).toBe(true);
    expect(fake.executed().map((sql) => sql.split(" WITH")[0])).toEqual([
      'ALTER ROLE "vera_pilot"',
      'ALTER ROLE "vera_drill"',
    ]);
  });

  it("refuses without administrator rights or when the database is someone else's", async () => {
    await expect(
      createDatabaseAccounts({}, deps(fakeAdmin({ superuser: false }).admin)),
    ).rejects.toThrow(/can't create accounts/u);
    const taken = fakeAdmin({ dbOwner: "someone_else" });
    await expect(createDatabaseAccounts({}, deps(taken.admin))).rejects.toThrow(
      /belongs to someone else/u,
    );
    expect(taken.executed()).toEqual([]);
  });

  it("reports failure if the new accounts can't sign in", async () => {
    await expect(
      createDatabaseAccounts(
        {},
        deps(fakeAdmin({}).admin, async () => false),
      ),
    ).rejects.toThrow(/couldn't sign in/u);
  });

  it("step 3 offers the button once PostgreSQL is running", async () => {
    const demo = new DemoProvider("first-run");
    await demo.act("open-postgres", {});
    const before = setupSteps(await demo.snapshot(), now).find(
      (s) => s.id === "research-storage",
    )!;
    expect(before.actions).toContain("create-database-accounts");
    expect(before.help).toBeUndefined();
    expect((await demo.act("create-database-accounts", {})).ok).toBe(true);
    const after = setupSteps(await demo.snapshot(), now).find(
      (s) => s.id === "research-storage",
    )!;
    expect(after.state).toBe("done");
  });
});
