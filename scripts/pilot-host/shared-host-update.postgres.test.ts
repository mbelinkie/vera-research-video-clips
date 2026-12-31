// #287: updating both services together, and going back. See shared-host.postgres.test.ts.
import {
  chmod,
  lstat,
  readFile,
  rename,
  rm,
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
import type { SharedOperation, SharedRecord } from "./shared-state.ts";

run("an update of both services", () => {
  let mac: SyntheticMac;
  beforeAll(async () => {
    mac = await startSyntheticMac();
    await opened(mac);
  });
  afterAll(() => mac?.stop());
  /** What `update` does, with releases that are already built. */
  const update = (pair: unknown, interrupt = "") =>
    mac.script(
      `import {requireShared, sharedContext, rehearsal} from "./scripts/pilot-host/cli.ts";
       import {sharedUpdate} from "./scripts/pilot-host/shared-host.ts";
       const loaded = await requireShared();
       const live = loaded.record.identity.database.databaseName;
       const context = {...await sharedContext(loaded), startTimeoutMs: 20_000};
       ${interrupt}
       await sharedUpdate(context, async () => (${JSON.stringify(pair)}), (from, to) => rehearsal(loaded, live)(from.roots, to));
       process.exit(0);`,
    );
  const migration = async (root: string) =>
    writeFile(
      join(root, "packages/db-cloud/migrations/9000_synthetic_update.sql"),
      "CREATE TABLE synthetic_update(id uuid PRIMARY KEY);\n",
    );
  const type = async (text: string) => {
    const me = await mac.signIn();
    const editor = await me.edit();
    editor.type(text);
    await vi.waitFor(
      async () => expect((await me.history()).at(-1)).toContain(text),
      {
        timeout: 10_000,
        interval: 300,
      },
    );
    editor.close();
    return me.history();
  };
  let history: string[];

  it("refuses releases that do not belong together before anything stops", async () => {
    const pid = await mac.pid("api");
    const authoring = await mac.release(
      "authoring",
      "a".repeat(40),
      async (root) => {
        const path = join(
          root,
          "packages/project-service-host/shared-host.json",
        );
        await rm(path);
        await writeFile(path, '{ "contract": 2 }');
      },
    );
    await expect(
      update({ research: mac.first.research, authoring }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("Authoring has 2"),
    });
    expect(await mac.pid("api")).toBe(pid);
    await noOperation(mac);
  });

  it("puts the old pair and every save back when the new one cannot open", async () => {
    history = await type(" Before the update.");
    const research = await mac.release("research", "3".repeat(40), migration);
    // Its rehearsal passes; on the real copy a leftover makes the migration fail.
    await mac.query(
      mac.live,
      "CREATE TABLE public.synthetic_update(id uuid); ALTER TABLE public.synthetic_update OWNER TO vera_catalog_owner",
    );
    await expect(
      update({ research, authoring: mac.first.authoring }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("The previous release is running"),
    });
    await noOperation(mac);
    expect(await (await mac.signIn()).history()).toEqual(history);
    expect(await mac.plist("api")).toContain(mac.first.research.root);
    const { name } = await mac
      .state<{ identity: { database: { databaseName: string } } }>(
        "shared-release",
      )
      .then((r) => ({ name: r.identity.database.databaseName }));
    await mac.query(name, "DROP TABLE public.synthetic_update");
  });

  it("keeps saving closed when the new pair opens but does not start, and undo brings the old one back", async () => {
    const research = await mac.release("research", "4".repeat(40), migration);
    const authoring = await mac.release(
      "authoring",
      "5".repeat(40),
      async (root) => {
        const path = join(root, "packages/project-service-host/src/serve.ts");
        const source = await readFile(path, "utf8");
        await rm(path);
        // It loads and answers --check; only a real start fails.
        await writeFile(
          path,
          source.replace(
            "infrastructure: SharedCatalogHostInfrastructure): Promise<QaRunningServer> {",
            "infrastructure: SharedCatalogHostInfrastructure): Promise<QaRunningServer> {\n  if (Date.now()) throw new QaStartupRefusal();",
          ),
        );
      },
    );
    await expect(update({ research, authoring })).rejects.toMatchObject({
      stderr: expect.stringMatching(
        /saving is still closed.*Authoring is not answering/su,
      ),
    });
    const me = await mac.ask(mac.ports.owner, "GET", "/api/session");
    expect(me.status).toBe(503);
    expect((await mac.pilot("backup")).output).toContain("update --undo");
    expect((await mac.pilot("status")).output).toContain(
      "An update is open but not finished",
    );
    const undone = await mac.pilot("update", "--undo");
    expect(undone.code, undone.output).toBe(0);
    await noOperation(mac);
    expect(await (await mac.signIn()).history()).toEqual(history);
    const record = await mac.state<{ releases: unknown }>("shared-release");
    expect(record.releases).toEqual({
      research: "1".repeat(40),
      authoring: "2".repeat(40),
    });
    expect((await mac.pilot("update", "--undo")).output).toContain(
      "no unfinished update",
    );
  });

  it("keeps the update undoable if recovery stops just after reopening the newer pair", async () => {
    const before = await (await mac.signIn()).history();
    const research = await mac.release("research", "8".repeat(40));
    await expect(
      update(
        { research, authoring: mac.first.authoring },
        "context.writePlists = async () => process.exit(42);",
      ),
    ).rejects.toMatchObject({ code: 42 });
    const updateNote = await mac.state<SharedOperation>("shared-operation");
    // An unreadable backup fails the undo after it closes the gate. Interrupt
    // its automatic recovery after it records the reopening, before it starts.
    const backup = mac.at(
      "backups",
      `vera-shared-${updateNote.operation}.verabk`,
    );
    await rename(backup, backup + ".saved");
    await writeFile(backup, "incomplete", { mode: 0o600 });
    await expect(
      mac.script(
        `import {requireShared, sharedContext} from "./scripts/pilot-host/cli.ts";
         import {undoSharedUpdate} from "./scripts/pilot-host/shared-host.ts";
         const context = await sharedContext(await requireShared());
         context.writePlists = async () => process.exit(43);
         await undoSharedUpdate(context);`,
      ),
    ).rejects.toMatchObject({ code: 43 });
    await rename(backup + ".saved", backup);
    const undo = await mac.state<SharedOperation>("shared-operation");
    expect(undo.kind).toBe("undo");
    expect(await fenceOf(mac)).toMatchObject({
      mode: "open",
      operation: undo.operation,
    });
    expect(await mac.state<SharedRecord>("shared-release")).toMatchObject({
      operation: undo.operation,
      roots: { research: research.root },
    });

    const recovered = await mac.pilot("update", "--recover");
    expect(recovered.code, recovered.output).toBe(1);
    expect(await mac.state<SharedOperation>("shared-operation")).toMatchObject({
      kind: "update",
      operation: undo.operation,
      sourceOperation: updateNote.operation,
    });
    expect((await mac.ask(mac.ports.owner, "GET", "/api/session")).status).toBe(
      503,
    );
    const retried = await mac.pilot("update", "--undo");
    expect(retried.code, retried.output).toBe(0);
    await noOperation(mac);
    expect(await (await mac.signIn()).history()).toEqual(before);
  });

  it("installs both, runs both migrations on a copy, and opens for saving only then", async () => {
    history = await type(" On the old pair.");
    const pair = {
      research: await mac.release("research", "6".repeat(40), migration),
      authoring: await mac.release("authoring", "7".repeat(40)),
    };
    const { stdout } = await update(pair);
    expect(stdout).toContain(`Research ${"6".repeat(40)} and Authoring`);
    await noOperation(mac);
    await expect(
      lstat(join(pair.research.root, ".pilot-pending")),
    ).rejects.toThrow();
    for (const job of jobs)
      expect(await mac.plist(job)).toContain(pair.research.root);
    const record = await mac.state<{
      releases: unknown;
      identity: { database: { databaseName: string } };
    }>("shared-release");
    expect(record.releases).toEqual({
      research: "6".repeat(40),
      authoring: "7".repeat(40),
    });
    const [table] = await mac.query(
      record.identity.database.databaseName,
      "SELECT to_regclass('public.synthetic_update') IS NOT NULL AS present",
    );
    expect(table).toEqual({ present: true });
    expect(await (await mac.signIn()).history()).toEqual(history);
    expect((await type(" On the new pair.")).at(-1)).toContain("On the new");
    // And the next night works from the new releases.
    const { code, output } = await mac.pilot("backup");
    expect(code, output).toBe(0);
    expect((await mac.pilot("update", "--undo")).output).toContain(
      "no unfinished update",
    );
  });

  it("checks both services after a committed update stops and never offers undo", async () => {
    const research = await mac.release("research", "9".repeat(40), migration);
    const authoring = await mac.release("authoring", "b".repeat(40));
    // followRecord refreshes the backup schedule after commitment and before
    // the update note is cleared.
    await expect(
      update(
        { research, authoring },
        `const loadedJob = context.launchd.loaded;
         context.launchd.loaded = job => job === "backup" ? process.exit(44) : loadedJob(job);`,
      ),
    ).rejects.toMatchObject({ code: 44 });
    const committed = await mac.state<SharedOperation>("shared-operation");
    expect(committed.committed).toBe(true);
    const saved = await type(" Saved after commitment.");
    await mac.powerCut();
    expect((await mac.pilot("update", "--undo")).output).toContain(
      "no unfinished update",
    );

    const password = mac.at("secrets", "authoring.password");
    await chmod(password, 0o640);
    await mac.writeStartTimeout(8_000);
    const failed = await mac.pilot("update", "--recover");
    expect(failed.code, failed.output).toBe(1);
    expect(failed.output).toContain("Authoring is not answering Research");
    expect(failed.output).not.toContain("are running");
    expect(failed.output).not.toContain("--undo");
    expect((await mac.pilot("update", "--undo")).output).toContain(
      "no unfinished update",
    );
    await chmod(password, 0o600);
    await mac.writeStartTimeout(20_000);
    const recovered = await mac.pilot("update", "--recover");
    expect(recovered.code, recovered.output).toBe(0);
    expect(recovered.output).toContain("are running");
    await noOperation(mac);
    expect(await (await mac.signIn()).history()).toEqual(saved);
  });
});
