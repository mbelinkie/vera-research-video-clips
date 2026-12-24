// #1256: a restore after the original database was lost, killed part-way. It must
// leave either everything or nothing, and `shared-recover` must always get there.
import { access, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  fenceOf,
  noOperation,
  opened,
  run,
} from "./testing/shared-mac-suite.ts";
import { startSyntheticMac, type SyntheticMac } from "./testing/shared-mac.ts";

run("a restore of a lost catalog that is cut off", () => {
  let mac: SyntheticMac;
  beforeAll(async () => {
    mac = await startSyntheticMac();
    await opened(mac);
    const installed = await mac.pilot("install", "--load");
    expect(installed.code, installed.output).toBe(0);
  });
  afterAll(async () => {
    await mac?.stop();
  });

  it("after a kill at any step, recovery finishes all of it or takes all of it back", async () => {
    expect((await mac.pilot("backup")).code).toBe(0);
    const [{ operation: backup }] =
      await mac.state<[{ operation: string }]>("shared-backups");
    const lost = (...args: string[]) =>
      mac.pilot(
        "restore-lost",
        mac.at("backups", `vera-shared-${backup}.verabk`),
        ...args,
      );
    const journal = await mac.newJournalFolders();
    await mac.loseServer();
    await mac.query("postgres", "CREATE ROLE old_owner LOGIN");
    await lost("--journal", journal.second);
    await mac.setPasswords();
    const confirm = /^Fingerprint: ([0-9a-f]{16})$/mu.exec(
      (await lost("--journal", journal.second)).output,
    )![1]!;
    const args = [
      "restore-lost",
      mac.at("backups", `vera-shared-${backup}.verabk`),
      "--journal",
      journal.second,
      "--old-host-stopped",
      "--confirm",
      confirm,
      "--owner",
      `${mac.projectId}=${mac.producer.userId}`,
    ];
    const settings = await readFile(join(mac.home, "shared.env"), "utf8");
    const second = /^SHARED_JOURNAL_SECOND=(.+)$/mu.exec(settings)![1]!;
    const exists = (path: string) =>
      access(path).then(
        () => true,
        () => false,
      );
    const aside = async () =>
      (await readdir(join(mac.home, "shared"))).filter((name) =>
        name.startsWith("gate.replaced-"),
      ).length;
    const asideBefore = await aside();
    const steps: [string, () => Promise<boolean>][] = [
      [
        "while the copy is made",
        async () => (await readdir(mac.at("assets"))).length > 0,
      ],
      [
        "after the old gate was set aside",
        async () => (await aside()) > asideBefore,
      ],
      ["after the new journal began", () => exists(join(second, "key"))],
      [
        "after the new gate appeared",
        async () =>
          (await fenceOf(mac).catch(() => ({ epoch: 0 }))).epoch === 1 &&
          (await exists(join(second, "key"))),
      ],
      [
        "after the new gate opened",
        async () =>
          (await fenceOf(mac).catch(() => ({ mode: "" }))).mode === "open" &&
          (await exists(join(second, "key"))),
      ],
    ];
    const outcomes: string[] = [];
    for (const [step, reached] of steps) {
      // The files of earlier databases stay; only this round's are new.
      const files = new Set(await readdir(mac.at("assets")));
      const now =
        step === "while the copy is made"
          ? async () =>
              (await readdir(mac.at("assets"))).some((name) => !files.has(name))
          : reached;
      const child = await mac.pilotProcess(...args);
      const until = Date.now() + 60_000;
      while (!(await now()) && child.exitCode === null && Date.now() < until)
        await sleep(1);
      child.kill("SIGKILL");
      await vi.waitFor(() =>
        expect(child.signalCode ?? child.exitCode, step).not.toBeNull(),
      );
      const { code, output } = await mac.pilot("shared-recover");
      expect(code, `${step}: ${output}`).toBe(0);
      await noOperation(mac);
      const databases = await mac.query(
        "postgres",
        "SELECT 1 FROM pg_database WHERE datname LIKE 'vera%'",
      );
      const logins = await mac.query(
        "postgres",
        "SELECT 1 FROM pg_roles WHERE rolcanlogin AND rolname LIKE 'vera%runtime'",
      );
      if (databases.length) {
        expect(await fenceOf(mac), step).toMatchObject({ mode: "open" });
        expect(logins, step).toHaveLength(2);
        outcomes.push("open");
      } else {
        expect(logins, step).toEqual([]);
        expect(
          (await readdir(second)).filter((n) => !n.startsWith("abandoned-")),
          step,
        ).toEqual([]);
        outcomes.push("taken back");
      }
    }
    // Only a gate that opened is finished; everything before it is undone.
    expect(outcomes).toEqual([
      ...steps.slice(1).map(() => "taken back"),
      "open",
    ]);
    expect((await (await mac.signIn()).document()).revision).toBe(0);
  });

  it("on a Mac that was never set up, says that nothing runs, and install starts it", async () => {
    const backed = await mac.pilot("backup");
    expect(backed.code, backed.output).toBe(0);
    const list =
      await mac.state<{ operation: string; at: string }[]>("shared-backups");
    const { operation } = list.sort((a, b) => b.at.localeCompare(a.at))[0]!;
    const journal = await mac.newJournalFolders();
    expect((await mac.pilot("stop")).code).toBe(0);
    await mac.loseServer();
    await mac.query("postgres", "CREATE ROLE old_owner LOGIN");
    await rm(join(mac.home, "state/access-intent.json"));
    for (const job of ["backup", "drill"] as const)
      await mac.launchctl("bootout", mac.target(job));
    const lost = (...args: string[]) =>
      mac.pilot(
        "restore-lost",
        mac.at("backups", `vera-shared-${operation}.verabk`),
        "--journal",
        journal.second,
        ...args,
      );
    await lost();
    await mac.setPasswords();
    const fingerprint = /^Fingerprint: ([0-9a-f]{16})$/mu.exec(
      (await lost()).output,
    )![1]!;
    const { code, output } = await lost(
      "--old-host-stopped",
      "--confirm",
      fingerprint,
      "--owner",
      `${mac.projectId}=${mac.producer.userId}`,
    );
    expect(output).toContain("Restored as a new installation");
    expect(output).toContain("Nothing was started");
    expect(output).toContain("The backup schedule is not loaded");
    expect(code).not.toBe(0);
    const installed = await mac.pilot("install", "--load");
    expect(installed.code, installed.output).toBe(0);
    await vi.waitFor(
      async () =>
        expect((await mac.pilot("status")).output).toContain(
          "answers Research: ok",
        ),
      { timeout: 60_000, interval: 1_000 },
    );
    expect(await mac.launchctl("print", mac.target("backup"))).not.toContain(
      "Could not find",
    );
  });
});
