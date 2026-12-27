// #1256: the very first opening of the shared catalog, stopped at every step it
// takes. Recovery finishes it or leaves everything as it was, and until then
// nobody gets in. Starts its own throwaway PostgreSQL with invented people.
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { access, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { SharedAdmissionGate } from "./shared-admission-fence.ts";
import { connectOperator, recoverShared } from "./shared-host.ts";
import { sharedReleaseDigests } from "./shared-backup-inventory.ts";
import { readClosedInventory } from "./shared-promotion.ts";
import { restoreLost } from "./shared-lost.ts";
import { activateShared } from "./shared-opening.ts";
import { canRehearse } from "./shared-rehearsal-fixture.ts";
import { prepareStart } from "./shared-start.ts";
import {
  beginOperation,
  clearOperation,
  readOperation,
  readRecord,
  writeRecord,
  type SharedRecord,
} from "./shared-state.ts";
import {
  hostFor,
  startOpening,
  type Opening,
} from "./testing/opening-fixture.ts";

vi.setConfig({ testTimeout: 600_000, hookTimeout: 150_000 });
const jobs = ["api", "worker", "authoring", "broker"] as const;
/** The steps are shared out, because each needs a process of its own. */
const lanes = 3;

describe.skipIf(!canRehearse)("a first opening that is cut off", () => {
  /** Each test stops its own server; several run at the same time. */
  const start = async (finished: typeof onTestFinished = onTestFinished) => {
    const fixture = await startOpening();
    finished(() => fixture.stop());
    return fixture;
  };

  const recover = (fixture: Opening, seen: string[] = []) =>
    recoverShared(hostFor(fixture.config, seen));
  const gateOf = (fixture: Opening) =>
    new SharedAdmissionGate(fixture.config.shared.gateRoot);
  const activate = (
    fixture: Opening,
    change: Partial<Parameters<typeof activateShared>[1]> = {},
  ) => {
    const { config } = fixture;
    return activateShared(hostFor(config), {
      database: config.database,
      pictures: config.pictures,
      staged: config.staged,
      journalKey: randomBytes(32),
      rehearse: () => Promise.resolve(config.approved),
      ...change,
    });
  };

  async function nobodyGetsIn({ config }: Opening, step: string) {
    expect(await readRecord(config.settings.home), step).toBeUndefined();
    for (const job of jobs)
      await expect(
        prepareStart(config.shared, job, config.staged.research.root),
        `${step}: ${job}`,
      ).rejects.toThrow("never been opened");
  }
  async function isClosed(fixture: Opening, step: string) {
    for (const [role, word] of [
      ["vera_catalog_runtime", fixture.secrets.research],
      ["vera_authoring_runtime", fixture.secrets.authoring],
      ["vera_authority_journal_broker", fixture.secrets.broker],
    ] as const)
      expect(await fixture.reaches(role, word), `${step}: ${role}`).toBe(false);
  }
  async function isOpen(fixture: Opening, step: string) {
    const { shared, settings, staged } = fixture.config;
    const fence = await gateOf(fixture).current();
    expect(fence, step).toMatchObject({ mode: "open", epoch: 1 });
    const record = await readRecord(settings.home);
    expect(record?.identity.deployment, step).toBe(fence!.deployment);
    expect(await readOperation(settings.home), step).toBeUndefined();
    await expect(access(fixture.pending), step).rejects.toThrow();
    // Authoring and the broker may start now; Research waits only for the broker.
    for (const job of ["authoring", "broker"] as const)
      await prepareStart(shared, job, staged.research.root);
    await expect(
      prepareStart(shared, "api", staged.research.root, { waitMs: 0 }),
    ).rejects.toThrow("the journal broker is not running");
  }
  const steps = (trace: string[]) =>
    trace.filter((line) => !line.startsWith("sync "));
  const opensGate = (all: string[]) =>
    all.findLastIndex(
      (line) => line.startsWith("rename ") && line.endsWith("/fence.json"),
    ) + 1;

  describe.concurrent("whichever step it stops at", () => {
    for (let lane = 0; lane < lanes; lane++)
      it(`is finished or taken back completely (${lane + 1} of ${lanes})`, async ({
        expect,
        onTestFinished,
      }) => {
        const fixture = await start(onTestFinished);
        const before = await fixture.everything();
        const all = steps(await fixture.cutOff("open"));
        await isOpen(fixture, "not cut off");
        await fixture.startOver();
        expect(await fixture.everything()).toEqual(before);
        const opened = opensGate(all);
        // It has to have been worth counting, on both sides of the opening.
        expect(opened).toBeGreaterThan(40);
        expect(all.length).toBeGreaterThan(opened + 3);
        for (let at = 1 + lane; at <= all.length; at += lanes) {
          const step = `${at}, before ${all[at - 1]}`;
          await fixture.cutOff("open", at);
          const recorded = await readRecord(fixture.config.settings.home);
          if (!recorded) await nobodyGetsIn(fixture, step);
          await recover(fixture).catch((error: unknown) => {
            throw new Error(`${step}: ${String(error)}`);
          });
          if (at > opened) {
            await isOpen(fixture, step);
            await fixture.startOver();
          } else await isClosed(fixture, step);
          expect(await fixture.everything(), step).toEqual(before);
        }
        // After all of that, the next one simply works.
        await fixture.cutOff("open");
        await isOpen(fixture, "at the end");
      });

    it("also when finishing it is cut off, at each of its own steps", async ({
      expect,
      onTestFinished,
    }) => {
      const fixture = await start(onTestFinished);
      const before = await fixture.everything();
      const opened = opensGate(steps(await fixture.cutOff("open")));
      await fixture.startOver();
      await fixture.cutOff("open", opened + 1);
      const all = steps(await fixture.cutOff("recover"));
      expect(all.length).toBeGreaterThan(8);
      for (let at = 1; at <= all.length; at++) {
        const step = `${at}, before ${all[at - 1]}`;
        await fixture.startOver();
        expect(await fixture.everything(), step).toEqual(before);
        await fixture.cutOff("open", opened + 1);
        await fixture.cutOff("recover", at);
        await recover(fixture).catch((error: unknown) => {
          throw new Error(`${step}: ${String(error)}`);
        });
        await isOpen(fixture, step);
      }
    });

    it("also when taking it back is cut off, at each of its own steps", async ({
      expect,
      onTestFinished,
    }) => {
      const fixture = await start(onTestFinished);
      const before = await fixture.everything();
      // Everything is made and every login is on; only the gate is still shut.
      const worst = opensGate(steps(await fixture.cutOff("open")));
      await fixture.startOver();
      await fixture.cutOff("open", worst);
      expect(
        await fixture.reaches("vera_catalog_runtime", fixture.secrets.research),
      ).toBe(true);
      const all = steps(await fixture.cutOff("recover"));
      expect(await fixture.everything()).toEqual(before);
      expect(all.length).toBeGreaterThan(15);
      for (let at = 1; at <= all.length; at++) {
        const step = `${at}, before ${all[at - 1]}`;
        await fixture.cutOff("open", worst);
        await fixture.cutOff("recover", at);
        await nobodyGetsIn(fixture, step);
        await recover(fixture).catch((error: unknown) => {
          throw new Error(`${step}: ${String(error)}`);
        });
        await isClosed(fixture, step);
        expect(await fixture.everything(), step).toEqual(before);
      }
    });
  });

  it("never lets people outside in by itself, wherever it stopped", async () => {
    const fixture = await start();
    const { config } = fixture;
    const { home } = config.settings;
    const all = steps(await fixture.cutOff("open"));
    const recorded =
      all.findIndex((line) => line.endsWith("shared-release.json")) + 1;
    // Consent for the tunnel is still saved from before the shared catalog.
    const consent = (api: boolean) =>
      writeFile(
        join(home, "state/access-intent.json"),
        JSON.stringify({ version: 1, api, tunnel: api }),
        { mode: 0o600 },
      );
    const asked = async () => {
      const seen: string[] = [];
      await consent(true);
      await recoverShared({ ...hostFor(config, seen), startTimeoutMs: 1 });
      await consent(false);
      return seen;
    };
    for (const at of [recorded, recorded + 1, all.length]) {
      await fixture.startOver();
      await fixture.cutOff("open", at);
      const seen = await asked();
      expect(seen, all[at - 1]).toContain("load api");
      expect(seen.join(), all[at - 1]).not.toContain("tunnel");
    }
    // Also if somebody was already changing a member when it stopped.
    await fixture.startOver();
    await fixture.cutOff("open", all.length);
    await promisify(execFile)(process.execPath, [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { SharedAdmissionGate } from ${JSON.stringify(new URL("./shared-admission-fence.ts", import.meta.url).href)};
       const gate = new SharedAdmissionGate(${JSON.stringify(config.shared.gateRoot)});
       const { deployment, database, epoch } = await gate.current();
       await gate.admit({ deployment, database, epoch }, "broker", "broker");`,
    ]);
    const seen = await asked();
    expect(await gateOf(fixture).current()).toMatchObject({
      mode: "open",
      // One up when it closed for this; opening again keeps the number.
      epoch: 2,
    });
    expect(seen).toContain("load api");
    expect(seen.join()).not.toContain("tunnel");
  });

  it("makes each move durable before the step that relies on it", async () => {
    const fixture = await start();
    const { gateRoot, journalPrimary, journalSecond } = fixture.config.shared;
    const opening = await fixture.cutOff("open");
    // A power cut must not shut the gate again after the record says it is open.
    const recorded = opening.findIndex((l) =>
      l.endsWith("shared-release.json"),
    );
    const opened = opening.findLastIndex((l) => l.endsWith("/fence.json"));
    expect(opening.slice(opened, recorded)).toContain(`sync ${gateRoot}`);
    const worst = opensGate(steps(opening));
    await fixture.startOver();
    await fixture.cutOff("open", worst);
    const undone = await fixture.cutOff("recover");
    const forgotten = undone.findIndex(
      (l) => l.startsWith("rm ") && l.endsWith("shared-operation.json"),
    );
    expect(forgotten).toBeGreaterThan(0);
    for (const folder of [gateRoot, journalPrimary, journalSecond]) {
      const moves = undone.flatMap((line, index) =>
        line.startsWith(`rename ${folder}/`) ? [index] : [],
      );
      expect(moves.length).toBeGreaterThan(0);
      const target = undone[moves[0]!]!.split(" ")[2]!.replace(/\/[^/]+$/u, "");
      const after = undone.slice(moves.at(-1), forgotten);
      for (const synced of [folder, target, join(target, "..")])
        expect(after).toContain(`sync ${synced}`);
    }
    // Without its fence the gate is only files; the other way round, unreadable.
    expect(undone.find((l) => l.startsWith(`rename ${gateRoot}/`))).toContain(
      "/fence.json ",
    );
  });

  it("takes an ordinary failure back at once, and says what failed", async () => {
    const fixture = await start();
    const { home } = fixture.config.settings;
    const before = await fixture.everything();
    await expect(
      activate(fixture, {
        rehearse: () =>
          Promise.resolve({
            ...fixture.config.approved,
            schemaDigest: "0".repeat(64),
          }),
      }),
    ).rejects.toThrow();
    expect(await fixture.everything()).toEqual(before);
    // A database that changes nothing is a failure too, not a silent success.
    await fixture.query(
      `CREATE FUNCTION public.synthetic_skip() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'`,
    );
    await fixture.query(
      "CREATE TRIGGER synthetic_skip BEFORE UPDATE ON authoring_membership_clock FOR EACH ROW EXECUTE FUNCTION synthetic_skip()",
    );
    const changed = await fixture.everything();
    const { sharedReleaseDigests } =
      await import("./shared-backup-inventory.ts");
    const db = await connectOperator(
      fixture.config.shared,
      fixture.config.database,
    );
    const approved = sharedReleaseDigests(await readClosedInventory(db));
    db.release();
    await expect(
      activate(fixture, { rehearse: () => Promise.resolve(approved) }),
    ).rejects.toThrow();
    expect(await readOperation(home)).toBeUndefined();
    expect(await fixture.everything()).toEqual(changed);
  });

  it("says what to run if it opened but could not be finished", async () => {
    const fixture = await start();
    const { config } = fixture;
    await expect(
      activateShared(
        {
          ...hostFor(config),
          writePlists: () => Promise.reject(new Error("disk full")),
        },
        {
          database: config.database,
          pictures: config.pictures,
          staged: config.staged,
          journalKey: randomBytes(32),
          rehearse: () => Promise.resolve(config.approved),
        },
      ),
    ).rejects.toThrow(/disk full.*shared-recover/u);
    await recover(fixture);
    await isOpen(fixture, "afterwards");
  });

  it("never takes back what someone else opened or is still opening", async () => {
    const fixture = await start();
    const { config } = fixture;
    const { home } = config.settings;
    const { gateRoot } = config.shared;
    // Somebody else gets there first, during the minutes of the rehearsal.
    await expect(
      activate(fixture, {
        async rehearse() {
          await writeFile(join(gateRoot, "theirs"), "");
          return config.approved;
        },
      }),
    ).rejects.toThrow("has to be empty");
    expect(await readdir(gateRoot)).toEqual(["theirs"]);
    expect(await readOperation(home)).toBeUndefined();
    await rm(join(gateRoot, "theirs"));

    // Recovery decided too early that the opening had died, and it finishes.
    const worst = opensGate(steps(await fixture.cutOff("open")));
    const record = (await readRecord(home)) as SharedRecord;
    await fixture.startOver();
    await fixture.cutOff("open", worst);
    const alive = await connectOperator(config.shared, config.database);
    await alive.query("SELECT pg_advisory_lock(1256)");
    let settled = false;
    const early = recover(fixture).then(
      () => "recovered",
      (error: Error) => error.message,
    );
    void early.finally(() => (settled = true));
    await sleep(1_500);
    expect(settled).toBe(false);
    await writeRecord(home, record);
    const during = await fixture.everything();
    alive.release();
    expect(await early).toContain("went on in the meantime");
    expect(await fixture.everything()).toEqual(during);
    await rm(join(home, "state/shared-release.json"));

    // Another gate, and another installation in the catalog, are not ours.
    const note = (await readOperation(home))!;
    await fixture.query(
      "UPDATE authority_enforcement_state SET deployment=$1",
      [randomUUID()],
    );
    // Only the lock of the dead process goes; that is always the first thing.
    const everything = async () => {
      const { gate, ...rest } = await fixture.everything();
      return { ...rest, gate: gate.filter((name) => name !== "gate.lock") };
    };
    const theirs = await everything();
    await expect(recover(fixture)).rejects.toThrow("do not belong together");
    expect(await everything()).toEqual(theirs);
    await fixture.query(
      "UPDATE authority_enforcement_state SET deployment=$1",
      [note.opening!.deployment],
    );

    // A restore cannot bury it, and a second operation cannot start over it.
    await expect(
      restoreLost(hostFor(config), {
        file: "/nowhere",
        journal: "lost",
        oldHostStopped: true,
        owners: {},
        keep: [],
        shutOut: [],
        releasesFor: () => Promise.reject(new Error("unused")),
        journalKey: randomBytes(32),
      }),
    ).rejects.toThrow("shared-recover");
    await expect(activate(fixture)).rejects.toThrow("shared-recover");
    expect(await readOperation(home)).toMatchObject({
      operation: note.operation,
      opening: note.opening,
    });

    await recover(fixture);
    await isClosed(fixture, "in the end");
  });

  it.each([
    { opened: false, gate: "shut" },
    { opened: true, gate: "open" },
  ])(
    "lets go of a catalog dropped with its gate $gate, but not of another server",
    async ({ opened }) => {
      const fixture = await start();
      const { config } = fixture;
      const worst = opensGate(steps(await fixture.cutOff("open")));
      await fixture.startOver();
      const before = await fixture.everything();
      await fixture.cutOff("open", worst);
      const other = await start();
      await expect(
        recoverShared(
          hostFor({
            ...config,
            shared: {
              ...config.shared,
              pgPort: other.config.shared.pgPort,
              secretsDir: other.config.shared.secretsDir,
            },
          }),
        ),
      ).rejects.toThrow("not the PostgreSQL server");
      await fixture.query(
        `DROP DATABASE ${config.database} WITH (FORCE)`,
        [],
        "postgres",
      );
      // Also if its gate had just opened: without a record nobody was in, and
      // there is nothing left to finish.
      if (opened) {
        const gate = gateOf(fixture);
        await gate.removeAbandonedMutex();
        const shut = (await gate.current())!;
        await gate.openVerified(shut, () => Promise.resolve("0".repeat(64)));
      }
      const seen: string[] = [];
      await recover(fixture, seen);
      expect(seen.join()).toContain("taken back");
      expect(await readOperation(config.settings.home)).toBeUndefined();
      expect(await readdir(config.shared.gateRoot)).toEqual(before.gate);
      expect(
        await fixture.query(
          "SELECT rolname FROM pg_roles WHERE rolcanlogin AND rolname LIKE 'vera%runtime'",
          [],
          "postgres",
        ),
      ).toEqual([]);
    },
  );

  it("lets only one operation write the note, also at the same moment", async () => {
    const fixture = await start();
    const { home } = fixture.config.settings;
    for (let round = 0; round < 20; round++) {
      const results = await Promise.allSettled(
        [1, 2, 3].map(() =>
          beginOperation(home, { operation: randomUUID(), kind: "recover" }),
        ),
      );
      const [won, ...rest] = results.filter((r) => r.status === "fulfilled");
      expect(rest).toEqual([]);
      expect(await readOperation(home)).toEqual(won!.value);
      await clearOperation(home);
    }
  });
});
