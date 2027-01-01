// #1239: the hourly backup of both services while people keep saving. See
// shared-host.postgres.test.ts for how these run. `pg_dump` can be held here, so
// that saves are certain to fall inside the copy.
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { SharedBackupEntry, SharedRecord } from "./shared-state.ts";
import { startSyntheticMac, type SyntheticMac } from "./testing/shared-mac.ts";
import {
  fenceOf,
  noOperation,
  opened,
  run,
} from "./testing/shared-mac-suite.ts";

run("an hourly backup of both services", () => {
  let mac: SyntheticMac;
  const hold = () => mac.at("hold-dump");
  const held = () => mac.at("dump-held");
  beforeAll(async () => {
    mac = await startSyntheticMac();
    const tool = join(mac.bin, "pg_dump");
    const real = await readlink(tool);
    await rm(tool);
    await writeFile(
      tool,
      `#!/bin/sh\nif [ -f ${hold()} ]; then : > ${held()}; while [ -f ${hold()} ]; do sleep 0.05; done; fi\nexec ${real} "$@"\n`,
      { mode: 0o755 },
    );
    await opened(mac);
  });
  afterEach(async () => {
    await rm(hold(), { force: true });
    await rm(held(), { force: true });
  });
  afterAll(() => mac?.stop());

  const services = ["api", "worker", "authoring", "broker"] as const;
  const pids = () => Promise.all(services.map((job) => mac.pid(job)));
  const listed = () =>
    mac.state<SharedBackupEntry[]>("shared-backups").catch(() => []);
  const record = () => mac.state<SharedRecord>("shared-release");
  const files = async () => (await readdir(mac.at("backups"))).sort();
  /** Start a command and wait until its snapshot is taken and its dump waits. */
  const copying = async <T>(start: () => Promise<T>) => {
    await writeFile(hold(), "");
    const result = start();
    await vi.waitFor(() => lstat(held()), { timeout: 30_000, interval: 50 });
    return async () => {
      await rm(hold());
      return result;
    };
  };
  /** One backup as the schedule makes it, without the wait before a second try. */
  const attempt = () =>
    mac.script(
      `import {requireShared, sharedContext} from "./scripts/pilot-host/cli.ts";
       import {sharedLiveBackup} from "./scripts/pilot-host/shared-host.ts";
       await sharedLiveBackup(await sharedContext(await requireShared()));
       process.exit(0);`,
    );
  type Session = Awaited<ReturnType<SyntheticMac["signIn"]>>;
  const keyword = async (me: Session, word: string) => {
    const saved = await me.call(
      "POST",
      `/api/projects/${mac.projectId}/keywords`,
      { label: word, idempotencyKey: randomUUID() },
    );
    expect(saved.status, saved.text).toBe(201);
  };
  const keywords = async (me: Session) =>
    (await me.call("GET", `/api/projects/${mac.projectId}/keywords`)).text;
  const type = async (me: Session, text: string) => {
    const editor = await me.edit();
    editor.type(text);
    await vi.waitFor(
      async () => expect((await me.history()).at(-1)).toContain(text),
      { timeout: 10_000, interval: 200 },
    );
    editor.close();
  };

  it("is scheduled every hour", async () => {
    expect(await mac.plist("backup")).toContain(
      "<key>StartCalendarInterval</key><dict><key>Minute</key><integer>15</integer></dict>",
    );
    expect(await mac.plist("drill")).toContain("<key>Weekday</key>");
  });

  it("lets both apps save during all of it, and restores both from one moment", async () => {
    const me = await mac.signIn();
    await type(me, " Written before.");
    await keyword(me, "before");
    const before = await me.history();
    // Authoring keeps a picture on disk before any script can mention it.
    const picture = join(mac.pictures, mac.projectId, randomUUID());
    const bytes = Buffer.from("synthetic picture of an unsaved edit");
    const name = createHash("sha256").update(bytes).digest("hex");
    await mkdir(picture, { recursive: true, mode: 0o700 });
    await writeFile(join(picture, name), bytes, { mode: 0o600 });
    // What a crash in the middle of saving one leaves is not a picture.
    await writeFile(join(picture, "." + randomUUID()), "half", { mode: 0o600 });

    const running = await pids();
    const fence = await fenceOf(mac);
    const editor = await me.edit();
    let ended = false;
    void editor.closed.then(() => (ended = true));
    const finish = await copying(() => mac.pilot("backup"));
    const refused: number[] = [];
    for (let n = 0; n < 5; n++) {
      editor.type(` during ${n}.`);
      await vi.waitFor(() => expect(editor.unsynced()).toBe(false));
      await keyword(me, `during-${n}`);
      const { status } = await me.call("GET", "/api/session");
      if (status !== 200) refused.push(status);
    }
    // Number sequences do not wait for a snapshot.
    const database = (await record()).identity.database.databaseName;
    await mac.query(
      database,
      "SELECT nextval('public.sync_events_sequence_seq') FROM generate_series(1,7)",
    );
    const { code, output } = await finish();
    expect(code, output).toBe(0);
    expect(output).toContain("of Research and Authoring verified");
    expect(refused).toEqual([]);
    expect(ended).toBe(false);
    editor.type(" after.");
    await vi.waitFor(async () =>
      expect((await me.history()).at(-1)).toContain("during 4. after."),
    );
    editor.close();
    expect(await pids()).toEqual(running);
    expect(await fenceOf(mac)).toEqual(fence);
    await noOperation(mac);

    const [entry] = await listed();
    expect(entry).toMatchObject({ kind: "backup" });
    const restored = await mac.pilot("restore", entry!.operation);
    expect(restored.code, restored.output).toBe(0);
    const again = await mac.signIn();
    expect(await again.history()).toEqual(before);
    const words = await keywords(again);
    expect(words).toContain("before");
    expect(words).not.toContain("during-");
    const { pictures } = await record();
    expect(pictures).not.toBe(mac.pictures);
    expect(
      await readdir(join(pictures, mac.projectId, picture.split("/").at(-1)!)),
    ).toEqual([name]);
    // Both go on from there.
    await type(again, " Carried on.");
    await keyword(again, "carried-on");
  });

  it("keeps an edit that was accepted but not yet in the history", async () => {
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
    try {
      await new Promise((done) => setTimeout(done, 1_500));
      const sure = accepted;
      const finish = await copying(() => mac.pilot("backup"));
      const after = typed;
      await new Promise((done) => setTimeout(done, 500));
      const { code, output } = await finish();
      expect(code, output).toBe(0);
      clearInterval(typing);
      const latest = (await listed()).at(-1)!;
      editor.close();
      const restored = await mac.pilot("restore", latest.operation);
      expect(restored.code, restored.output).toBe(0);
      const again = await mac.signIn();
      await vi.waitFor(
        async () => {
          const text = (await again.history()).at(-1)!;
          const mine = text.slice(text.indexOf(" w0"));
          expect(typed.startsWith(mine)).toBe(true);
          // Everything accepted before it began, and nothing typed after its
          // snapshot.
          expect(sure.length).toBeGreaterThan(20);
          expect(mine.length).toBeGreaterThanOrEqual(sure.length);
          expect(mine.length).toBeLessThanOrEqual(after.length);
        },
        { timeout: 20_000, interval: 500 },
      );
    } finally {
      clearInterval(typing);
    }
  });

  it("fails without closing anything or touching a good backup, when it is killed", async () => {
    expect((await mac.pilot("backup")).code).toBe(0);
    const good = await listed();
    const names = await files();
    const contents = await Promise.all(
      names.map((name) => readFile(mac.at("backups", name))),
    );
    const running = await pids();
    const fence = await fenceOf(mac);
    await writeFile(hold(), "");
    const host = await mac.pilotProcess("backup");
    await vi.waitFor(() => lstat(held()), { timeout: 30_000, interval: 50 });
    const note = await mac.state<{ operation: string }>("shared-operation");
    process.kill(-host.pid!, "SIGKILL");
    await rm(hold());
    // As if it had also been cut off in the middle of publishing.
    const orphan = `vera-shared-${note.operation}.verabk`;
    await writeFile(mac.at("backups", orphan), "half");
    await writeFile(mac.at("backups", orphan + ".partial"), "half");

    expect(await pids()).toEqual(running);
    expect(await fenceOf(mac)).toEqual(fence);
    expect(await listed()).toEqual(good);
    const status = await mac.pilot("status", "--json");
    const { problems, shared } = JSON.parse(status.output) as Record<
      string,
      any
    >;
    expect((problems as string[]).join()).not.toContain("shared-recover");
    expect(shared.operation).toBeNull();
    await keyword(await mac.signIn(), "after-the-kill");

    // Nobody has to recover anything: the next one works and tidies up.
    const { code, output } = await mac.pilot("backup");
    expect(code, output).toBe(0);
    expect(await listed()).toHaveLength(good.length + 1);
    expect(await files()).toEqual(
      [...names, (await listed()).at(-1)!.file].sort(),
    );
    for (const [index, name] of names.entries())
      expect(await readFile(mac.at("backups", name))).toEqual(contents[index]);
    expect(await readdir(join(mac.home, "staging"))).toEqual([]);
    await noOperation(mac);
  });

  it("is thrown away when a project is deleted meanwhile, and the deletion works", async () => {
    const me = await mac.signIn();
    const made = await me.call("POST", "/api/projects", { name: "Doomed" });
    expect(made.status, made.text).toBe(201);
    const { id } = JSON.parse(made.text) as { id: string };
    const names = await files();
    const good = await listed();
    const fence = await fenceOf(mac);
    const finish = await copying(() =>
      attempt().then(
        () => "",
        (error: { stderr: string }) => error.stderr,
      ),
    );
    const database = (await record()).identity.database.databaseName;
    const [{ version }] = (await mac.query<{ version: number }>(
      database,
      "SELECT version FROM projects WHERE id=$1",
      [id],
    )) as [{ version: number }];
    // The deletion goes through the real broker and the journal the backup reads.
    const deleted = await me.call("POST", `/api/projects/${id}/state/delete`, {
      expectedVersion: version,
      idempotencyKey: randomUUID(),
    });
    expect(deleted.status, deleted.text).toBe(200);
    expect(await finish()).toContain("changed while the backup was copied");
    expect(await fenceOf(mac)).toEqual(fence);
    expect(await files()).toEqual(names);
    expect(await listed()).toEqual(good);
    expect((await mac.pilot("backup")).code).toBe(0);
  });

  it("takes its turn with the weekly drill, which starts at the same minute", async () => {
    const { length } = await listed();
    const finish = await copying(() => mac.pilot("backup"));
    const drilling = mac.pilot("drill");
    await new Promise((done) => setTimeout(done, 3_000));
    expect((await fenceOf(mac)).mode).toBe("open");
    const backup = await finish();
    expect(backup.code, backup.output).toBe(0);
    const drill = await drilling;
    expect(drill.code, drill.output).toBe(0);
    expect(drill.output).toContain("compared row by row");
    expect((await listed()).slice(length).map(({ kind }) => kind)).toEqual([
      "backup",
      "drill",
    ]);
  });

  it("makes a restore wait for it, and stop does not", async () => {
    const [entry] = await listed();
    const finish = await copying(() => mac.pilot("backup"));
    const restoring = mac.pilot("restore", entry!.operation);
    await new Promise((done) => setTimeout(done, 3_000));
    expect((await fenceOf(mac)).mode).toBe("open");
    const backup = await finish();
    expect(backup.code, backup.output).toBe(0);
    const restored = await restoring;
    expect(restored.code, restored.output).toBe(0);
    const { length } = await listed();
    const second = await copying(() => mac.pilot("backup"));
    expect((await mac.pilot("stop")).code).toBe(0);
    expect(await pids()).toEqual([0, 0, 0, 0]);
    expect((await second()).code).toBe(0);
    expect(await listed()).toHaveLength(length + 1);
    expect((await mac.pilot("start")).code).toBe(0);
  });
});
