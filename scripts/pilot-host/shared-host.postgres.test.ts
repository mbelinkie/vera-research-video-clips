// #287: shared mode as the Mac runs it. The generated LaunchAgents start the real
// commands of real release folders on a real PostgreSQL. launchd itself is a small
// stand-in (testing/fake-launchd.mjs), so macOS keeps its own short checklist.
import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startSyntheticMac, type SyntheticMac } from "./testing/shared-mac.ts";
import { jobs, noOperation, opened, run } from "./testing/shared-mac-suite.ts";

run("both services from their own LaunchAgents", () => {
  let mac: SyntheticMac;
  let backup: string;
  let saved: string[];
  beforeAll(async () => {
    mac = await startSyntheticMac({
      async prepareAuthoring(release, scratch) {
        const start = join(
          release,
          "packages/project-service-host/src/serve-shared.ts",
        );
        const fake = new URL("./testing/fake-github.mjs", import.meta.url).href;
        const source = await readFile(start, "utf8");
        // Replace the release copy because the fixture hard-links the checkout.
        await writeFile(
          start + ".fixture",
          `import { keepReports } from ${JSON.stringify(fake)};\nkeepReports(${JSON.stringify(join(scratch, "reports.jsonl"))});\n${source}`,
        );
        await rename(start + ".fixture", start);
      },
    });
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
    // One joined script under its own content name, or the separate files.
    expect(page.text).toMatch(
      /<script type="module" src="\/next\/(?:app|bundle\.[A-Z0-9]+)\.js">/u,
    );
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
    // With the tunnel switch off, page links go to Research and API calls are refused.
    const publicHost = { host: "research.example.test" };
    const gatedPage = await mac.ask(
      mac.ports.api,
      "GET",
      `/p/${mac.projectId}/authoring`,
      publicHost,
    );
    expect(gatedPage.status).toBe(303);
    expect(gatedPage.headers.location).toBe(`/p/${mac.projectId}/research`);
    const gatedDocument = await mac.ask(
      mac.ports.api,
      "GET",
      `/authoring/projects/${mac.projectId}/document`,
      publicHost,
    );
    expect(gatedDocument.status).toBe(403);
    expect(JSON.parse(gatedDocument.text)).toMatchObject({
      error: { code: "authoring_not_available" },
    });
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
      expect(
        texts.some((text) => text.includes(secret)),
        "a host file or command line contains a secret",
      ).toBe(false);
    for (const job of ["authoring", "broker"] as const) {
      const plist = await mac.plist(job);
      expect(plist).toContain("<key>Disabled</key><true/>");
      expect(plist).toContain(`<string>run-${job}</string>`);
      expect(plist).not.toContain("shared.env");
    }
  });

  const description = "The timeline froze\nI had just added a row.";
  const report = (
    session: Awaited<ReturnType<SyntheticMac["signIn"]>>,
    submissionId: string,
    headers = {},
  ) =>
    session.call(
      "POST",
      "/api/problem-reports",
      {
        projectId: mac.projectId,
        submissionId,
        description,
        context: {
          mode: "authoring",
          page: `/p/${mac.projectId}/authoring`,
          appVersion: "authoring-next",
        },
      },
      headers,
    );

  it("files exactly one issue through the front door even when GitHub loses its reply", async () => {
    const me = await mac.signIn();
    const submissionId = randomUUID();
    expect(
      (await report(me, submissionId, { "x-vera-csrf": "forged" })).status,
    ).toBe(403);
    expect(await report(me, submissionId)).toMatchObject({
      status: 502,
      text: expect.stringContaining("problem_report_not_sent"),
    });
    // The first retry only looks up the report while the create is settling.
    // GitHub's first listing after the lost reply does not show the issue yet.
    expect(await report(me, submissionId)).toMatchObject({
      status: 502,
      text: expect.stringContaining("problem_report_not_sent"),
    });
    expect(await report(me, submissionId)).toMatchObject({
      status: 201,
      text: '{"status":"sent"}',
    });

    const token = (
      await readFile(mac.at("secrets/intake.token"), "utf8")
    ).trim();
    const filed = await readFile(mac.at("reports.jsonl"), "utf8");
    expect(
      filed.includes(token),
      "the fake GitHub recorded the intake token",
    ).toBe(false);
    const issues = filed
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(issues).toEqual([
      {
        url: "https://api.github.com/repos/mbelinkie/vera-intake/issues",
        method: "POST",
        key: createHash("sha256").update(token).digest("hex"),
        issue: {
          title: "The timeline froze",
          labels: ["source:in-app-report", "mode:authoring"],
          body: expect.stringContaining(
            [
              "```text",
              description,
              "```",
              "",
              "---",
              "```text",
              "mode: authoring",
              `page: /p/${mac.projectId}/authoring`,
              "app version: authoring-next",
              "role: producer",
              `project ID: ${mac.projectId}`,
            ].join("\n") + "\n",
          ),
        },
      },
    ]);
  });

  it("reports the running Authoring intake setup before and after restart", async () => {
    const tokenFile = mac.at("secrets/intake.token");
    const token = (await readFile(tokenFile, "utf8")).trim();
    const status = async () => {
      const { output } = await mac.pilot("status");
      expect(output.includes(token), "status prints the intake token").toBe(
        false,
      );
      return output;
    };
    const waitForSetup = (line: string) =>
      vi.waitFor(
        async () => {
          const output = await status();
          expect(output).toContain("answers Research: ok");
          expect(output).toContain(line);
        },
        { timeout: 60_000, interval: 1_000 },
      );
    const restart = async () => {
      expect((await mac.pilot("stop")).code).toBe(0);
      expect((await mac.pilot("start")).code).toBe(0);
    };
    await waitForSetup("Report a problem: set up");
    const parked = tokenFile + ".parked";
    await rename(tokenFile, parked);
    try {
      await restart();
      await waitForSetup("Report a problem: needs setup");
    } finally {
      await rename(parked, tokenFile);
    }
    try {
      expect(await status()).toContain("Report a problem: needs setup");
      const refused = await report(await mac.signIn(), randomUUID());
      expect(refused).toMatchObject({
        status: 503,
        text: expect.stringContaining("problem_reports_unavailable"),
      });
    } finally {
      await restart();
      await waitForSetup("Report a problem: set up");
    }
  });

  it("closes both for a drill while someone types, and loses nothing that was accepted", async () => {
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
    const running = mac.pilot("drill");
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
