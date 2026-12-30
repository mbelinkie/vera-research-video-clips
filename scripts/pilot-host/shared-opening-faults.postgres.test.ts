// #1256: the very first opening of the shared catalog, stopped at every step it
// takes. Recovery finishes it or leaves everything as it was, and until then
// nobody gets in. Starts its own throwaway PostgreSQL with invented people.
import { randomBytes, randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  readdir,
  readFile,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi, type TestContext } from "vitest";
import { createKeyFile } from "./backup-crypto.ts";
import * as snapshots from "./journal-snapshot.ts";
import { SharedAdmissionGate } from "./shared-admission-fence.ts";
import { connectOperator, recoverShared } from "./shared-host.ts";
import { sharedReleaseDigests } from "./shared-backup-inventory.ts";
import { readClosedInventory } from "./shared-promotion.ts";
import { restoreLost } from "./shared-lost.ts";
import { activateShared } from "./shared-opening.ts";
import { canRehearse, sha } from "./shared-rehearsal-fixture.ts";
import { journalOf, prepareStart } from "./shared-start.ts";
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

vi.setConfig({
  testTimeout: 600_000,
  hookTimeout: 150_000,
  maxConcurrency: 8,
});
const jobs = ["api", "worker", "authoring", "broker"] as const;
/** The steps are shared out, because each needs a process of its own. */
const lanes = 4;

describe
  .skipIf(!canRehearse)
  .concurrent("a first opening that is cut off", () => {
    /** Each test stops its own server; several run at the same time. */
    const start = async (finished: TestContext["onTestFinished"]) => {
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
        expect(await fixture.reaches(role, word), `${step}: ${role}`).toBe(
          false,
        );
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

    it("queues the first journal once with all services stopped", async ({
      onTestFinished,
    }) => {
      const fixture = await start(onTestFinished);
      const { settings, shared } = fixture.config;
      const { destination: folder, keyFile } = settings;
      await createKeyFile(keyFile);
      const journalSecond = join(shared.journalPrimary, "..", "journal-second");
      await mkdir(journalSecond, { mode: 0o700 });
      const config = {
        ...fixture.config,
        shared: {
          ...shared,
          journalSecond,
          journalSnapshot: { folder, keyFile },
        },
      };
      // The cloud folder in this test is an ordinary scratch directory.
      const ready = vi
        .spyOn(snapshots, "assertSnapshotReady")
        .mockResolvedValue();
      onTestFinished(() => ready.mockRestore());

      const seen: string[] = [];
      await activateShared(hostFor(config, seen), {
        database: config.database,
        pictures: config.pictures,
        staged: config.staged,
        journalKey: randomBytes(32),
        rehearse: () => Promise.resolve(config.approved),
      });
      expect(seen).toContain(
        "Research is saved as stopped, so nothing was started.",
      );
      expect(await readdir(folder)).toEqual([]);
      const { deployment } = (await readRecord(config.settings.home))!.identity;
      const outbox = join(config.shared.journalSecond, "outbox");
      const files = await readdir(outbox).catch(() => []);
      expect(files).toEqual([
        expect.stringMatching(`^vera-journal-${deployment}-00000001-`),
      ]);
      const copy = join(outbox, files[0]!);
      const original = await readFile(copy);

      await recoverShared(hostFor(config));
      const journal = journalOf(config.shared, deployment);
      (
        await journal.startSnapshots(() => ({
          wake: () => undefined,
          retry: () => undefined,
          stop: () => undefined,
        }))
      )();
      expect(await readdir(outbox)).toEqual(files);
      expect(await readFile(copy)).toEqual(original);
      expect(await readdir(folder)).toEqual([]);
    });

    describe("whichever step it stops at", () => {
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

      for (let lane = 0; lane < 2; lane++)
        it(`also when taking it back is cut off, at each of its own steps (${lane + 1} of 2)`, async ({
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
            await fixture.reaches(
              "vera_catalog_runtime",
              fixture.secrets.research,
            ),
          ).toBe(true);
          const all = steps(await fixture.cutOff("recover"));
          expect(await fixture.everything()).toEqual(before);
          expect(all.length).toBeGreaterThan(15);
          for (let at = 1 + lane; at <= all.length; at += 2) {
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

    it("refuses a wrong pictures folder while closed and opens with the verified pictures", async ({
      onTestFinished,
    }) => {
      const fixture = await start(onTestFinished);
      const { config } = fixture;
      const bytes = Buffer.from("a retained picture");
      const project = randomUUID();
      const revision = randomUUID();
      const picture = {
        researchProjectId: project,
        revisionId: revision,
        original: { sha256: sha(bytes), byteCount: bytes.length },
      };
      await fixture.query(
        "ALTER TABLE stt_authoring.scripts ADD COLUMN document_json text",
      );
      await fixture.query(
        "UPDATE stt_authoring.scripts SET document_json=$1 WHERE id=1",
        [JSON.stringify({ researchQuotePicture: picture })],
      );
      const db = await connectOperator(config.shared, config.database);
      try {
        config.approved = sharedReleaseDigests(await readClosedInventory(db));
      } finally {
        db.release();
      }
      const dir = join(config.pictures, project, revision);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, picture.original.sha256);
      await writeFile(file, Buffer.alloc(bytes.length), { mode: 0o600 });
      const before = await fixture.everything();
      for (const pictures of [config.shared.assetsRoot, config.pictures]) {
        await expect(activate(fixture, { pictures })).rejects.toThrow(
          /Nothing was opened.*pictures folder/u,
        );
        await isClosed(fixture, "wrong pictures");
        expect(await fixture.everything()).toEqual(before);
      }
      await writeFile(file, bytes);
      await activate(fixture);
      await isOpen(fixture, "right pictures");
    });

    it("refuses another private folder before Authoring saves its first picture", async ({
      onTestFinished,
    }) => {
      const fixture = await start(onTestFinished);
      const { config } = fixture;
      const before = await fixture.everything();
      await expect(
        activate(fixture, { pictures: config.shared.assetsRoot }),
      ).rejects.toThrow(/Nothing was opened.*pictures folder/u);
      await isClosed(fixture, "empty wrong folder");
      expect(await fixture.everything()).toEqual(before);

      // Even the right pictures folder is unsafe if backups go there too.
      const { destination } = config.settings;
      config.settings.destination = config.pictures;
      await expect(activate(fixture)).rejects.toThrow(
        /Nothing was opened.*pictures folder.*backup destination/u,
      );
      await isClosed(fixture, "pictures and backups together");
      expect(await fixture.everything()).toEqual(before);
      config.settings.destination = destination;
      await activate(fixture);
      await isOpen(fixture, "Authoring's pictures folder");
      expect((await readRecord(config.settings.home))?.pictures).toBe(
        config.pictures,
      );
    });

    it("refuses a missing pictures folder even before a script uses one", async ({
      onTestFinished,
    }) => {
      const fixture = await start(onTestFinished);
      await rmdir(fixture.config.pictures);
      await expect(activate(fixture)).rejects.toThrow(
        /Nothing was opened.*pictures folder/u,
      );
      await isClosed(fixture, "missing folder");
    });

    it("does not begin while people outside could come in with it", async ({
      onTestFinished,
    }) => {
      const fixture = await start(onTestFinished);
      const { config } = fixture;
      const { home } = config.settings;
      const before = await fixture.everything();
      const refused = "outside access has to be off";
      const begin = (host = hostFor(config), rehearse?: () => Promise<void>) =>
        activateShared(host, {
          database: config.database,
          pictures: config.pictures,
          staged: config.staged,
          journalKey: randomBytes(32),
          rehearse: async () => {
            await rehearse?.();
            return config.approved;
          },
        });
      const consent = (tunnel: boolean) =>
        writeFile(
          join(home, "state/access-intent.json"),
          JSON.stringify({ version: 1, api: tunnel, tunnel }),
          { mode: 0o600 },
        );
      // Launchd would start it at the next login, or as soon as Research answers.
      await consent(true);
      await expect(begin()).rejects.toThrow(refused);
      await consent(false);
      const host = hostFor(config);
      await expect(
        begin({
          ...host,
          launchd: {
            ...host.launchd,
            loaded: (job) => Promise.resolve(job === "tunnel"),
          },
        }),
      ).rejects.toThrow(refused);
      // Or if it was switched on during the minutes of the rehearsal.
      await expect(begin(host, () => consent(true))).rejects.toThrow(refused);
      await consent(false);
      expect(await readOperation(home)).toBeUndefined();
      expect(await fixture.everything()).toEqual(before);
    });

    it("makes each move durable before the step that relies on it", async ({
      onTestFinished,
    }) => {
      const fixture = await start(onTestFinished);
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
        const target = undone[moves[0]!]!.split(" ")[2]!.replace(
          /\/[^/]+$/u,
          "",
        );
        const after = undone.slice(moves.at(-1), forgotten);
        for (const synced of [folder, target, join(target, "..")])
          expect(after).toContain(`sync ${synced}`);
      }
      // Without its fence the gate is only files; the other way round, unreadable.
      expect(undone.find((l) => l.startsWith(`rename ${gateRoot}/`))).toContain(
        "/fence.json ",
      );
    });

    it("takes an ordinary failure back at once, and says what failed", async ({
      onTestFinished,
    }) => {
      const fixture = await start(onTestFinished);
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

    it("finishes at once if it opened but writing that down failed", async ({
      onTestFinished,
    }) => {
      const fixture = await start(onTestFinished);
      const { config } = fixture;
      const before = await fixture.everything();
      const input = {
        database: config.database,
        pictures: config.pictures,
        staged: config.staged,
        journalKey: randomBytes(32),
        rehearse: () => Promise.resolve(config.approved),
      };
      const seen: string[] = [];
      let full = 1;
      const host = {
        ...hostFor(config, seen),
        writePlists: () =>
          full-- > 0
            ? Promise.reject(new Error("disk full"))
            : Promise.resolve(),
      };
      expect(await activateShared(host, input)).toEqual([]);
      expect(seen.join()).toContain("disk full");
      await isOpen(fixture, "finished at once");
      await fixture.startOver();
      expect(await fixture.everything()).toEqual(before);

      // If the disk stays full, it stays open and says what to run.
      full = Infinity;
      await expect(activateShared(host, input)).rejects.toThrow(
        /disk full.*shared-recover/su,
      );
      expect(await gateOf(fixture).current()).toMatchObject({ mode: "open" });
      full = 0;
      await recover(fixture);
      await isOpen(fixture, "afterwards");
    });

    it("never takes back what someone else opened or is still opening", async ({
      onTestFinished,
    }) => {
      const fixture = await start(onTestFinished);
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

    it.for([
      { opened: false, gate: "shut" },
      { opened: true, gate: "open" },
    ])(
      "lets go of a catalog dropped with its gate $gate, but not of another server",
      async ({ opened }, { onTestFinished }) => {
        const fixture = await start(onTestFinished);
        const { config } = fixture;
        const worst = opensGate(steps(await fixture.cutOff("open")));
        await fixture.startOver();
        const before = await fixture.everything();
        await fixture.cutOff("open", worst);
        const other = await start(onTestFinished);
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

    it("lets only one operation write the note, also at the same moment", async ({
      onTestFinished,
    }) => {
      const fixture = await start(onTestFinished);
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
