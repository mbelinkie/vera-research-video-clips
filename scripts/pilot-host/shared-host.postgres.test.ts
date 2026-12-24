// #287: shared mode as the Mac runs it. The generated LaunchAgents start the real
// commands of real release folders on a real PostgreSQL. launchd itself is a small
// stand-in (testing/fake-launchd.mjs), so macOS keeps its own short checklist.
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startSyntheticMac, type SyntheticMac } from "./testing/shared-mac.ts";
import { jobs, noOperation, opened, run } from "./testing/shared-mac-suite.ts";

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

  it("lets the owner revoke a pairing it offered", async () => {
    const me = await mac.signIn();
    const offers = `/authoring/projects/${mac.projectId}/agent-pairing-offers`;
    const offered = await me.call("POST", offers, {
      agentLabel: "Synthetic Mac",
      protocolVersion: "stt-build-agent/v1",
    });
    expect(offered.status, offered.text).toBe(201);
    const { offerId } = JSON.parse(offered.text) as { offerId: string };
    const revoked = await me.call("DELETE", `${offers}/${offerId}`);
    expect(revoked.status, revoked.text).toBe(200);
    expect(JSON.parse(revoked.text)).toEqual({ revoked: true });
  });

  it("files a problem report through the front door, and says when it has no key to file one with", async () => {
    const me = await mac.signIn();
    const report = (headers = {}) =>
      me.call(
        "POST",
        "/api/problem-reports",
        {
          projectId: mac.projectId,
          description: "The timeline froze\nI had just added a row.",
          context: {
            mode: "authoring",
            page: `/p/${mac.projectId}/authoring`,
            appVersion: "authoring-next",
          },
        },
        headers,
      );
    expect(await report()).toMatchObject({
      status: 201,
      text: '{"status":"sent"}',
    });
    const [filed, ...more] = await mac.reports();
    expect(more).toEqual([]);
    expect(filed).toMatchObject({
      url: "https://api.github.com/repos/mbelinkie/vera-intake/issues",
      method: "POST",
      key: createHash("sha256").update(mac.intakeToken).digest("hex"),
      issue: {
        title: "The timeline froze",
        labels: ["source:in-app-report", "mode:authoring"],
      },
    });
    expect(filed!.issue.body).toContain(`project ID: ${mac.projectId}`);
    expect(filed!.issue.body).toContain("role: producer");
    expect((await report({ "x-vera-csrf": "forged" })).status).toBe(403);
    expect(await mac.reports()).toHaveLength(1);
    const setUp = async () => (await mac.pilot("status")).output;
    expect(await setUp()).toContain("Report a problem: set up");

    // Without the key everything else still starts, and says so.
    const key = mac.at("secrets/intake.token");
    await rm(key);
    try {
      expect((await mac.pilot("stop")).code).toBe(0);
      expect((await mac.pilot("start")).code).toBe(0);
      await vi.waitFor(
        async () => {
          const output = await setUp();
          expect(output).toContain("answers Research: ok");
          expect(output).toContain("Report a problem: NOT set up");
          expect(output).toContain("intake.token");
        },
        { timeout: 60_000, interval: 1_000 },
      );
      expect(await mac.log("authoring.log")).toContain(
        "Report a problem is not set up",
      );
      const again = await mac.signIn();
      const refused = await again.call("POST", "/api/problem-reports", {
        projectId: mac.projectId,
        description: "Again",
        context: { mode: "authoring", page: "/", appVersion: "1" },
      });
      expect(refused.status).toBe(503);
      expect(refused.text).toContain("aren't set up on this server");
    } finally {
      await writeFile(key, mac.intakeToken + "\n", { mode: 0o600 });
      await mac.pilot("stop");
      expect((await mac.pilot("start")).code).toBe(0);
    }
    await vi.waitFor(
      async () => expect(await setUp()).toContain("answers Research: ok"),
      { timeout: 60_000, interval: 1_000 },
    );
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
    // Stands in for the hosted listener's file, which this suite never signs in to.
    await writeFile(join(mac.home, "state/sign-ins.enc"), "saved sign-ins", {
      mode: 0o600,
    });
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
    // Kept by a backup; a restore must not leave anyone signed in.
    const signIns = join(mac.home, "state/sign-ins.enc");
    expect(await readFile(signIns, "utf8")).toBe("saved sign-ins");
    const { code, output } = await mac.pilot("restore", backup);
    expect(code, output).toBe(0);
    expect(output).toContain("everyone signs in again");
    await expect(lstat(signIns)).rejects.toThrow();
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
