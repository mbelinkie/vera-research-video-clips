import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { journalEntries } from "../shared-lost.ts";
import { linuxJournalFolder } from "./mac-check-device.ts";
import {
  finishCheck,
  prepareRestart,
  restoreCheck,
  stopCheck,
} from "./mac-check.ts";
import {
  copyCheckRelease,
  requireRehearsalResearch,
  writeReleaseReceipt,
} from "./mac-check-release.ts";
import { createScratch, openScratch } from "./mac-check-safety.ts";
import { writeSyntheticLaunchctl } from "./shared-mac.ts";

let base: string;
const at = (...parts: string[]) => join(base, ...parts);
beforeEach(async () => {
  base = await mkdtemp(join(await realpath(tmpdir()), "mac-check-flow-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

it("loads the generated launchctl guard from a scratch working directory", async () => {
  const bin = at("bin");
  await mkdir(bin);
  await writeSyntheticLaunchctl(bin, base, true);

  await expect(
    promisify(execFile)(
      join(bin, "launchctl"),
      ["print", `gui/${process.getuid!()}/com.vera-research.pilot.tunnel`],
      { cwd: base, env: { PATH: "/usr/bin:/bin" } },
    ),
  ).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(
      "Mac check launchctl requires its own scratch",
    ),
  });
});

it("gives Linux activation an empty journal and keeps it for restart", async () => {
  const location = at("second-device");
  const token = "a".repeat(16);
  const journal = await linuxJournalFolder(location, token, false);
  const scratch = openScratch(location);
  expect(await journalEntries(journal)).toEqual([]);

  const record = join(journal, "journal.ndjson");
  await writeFile(record, "interrupted backup");
  await expect(linuxJournalFolder(location, token, true)).resolves.toBe(
    journal,
  );
  expect(await readFile(record, "utf8")).toBe("interrupted backup");

  await scratch.remove();
  await expect(readFile(record)).rejects.toThrow(/ENOENT/u);
});

it("refuses to resume with a second journal symlink to a foreign folder", async () => {
  const location = at("second-device");
  const token = "a".repeat(16);
  const scratch = await createScratch(location, token);
  const foreign = at("foreign");
  await mkdir(foreign);
  await symlink(foreign, join(scratch.root, "journal"));
  await expect(linuxJournalFolder(location, token, true)).rejects.toThrow(
    "foreign journal folder",
  );
});

it("refuses a staged Research release whose launchctl uses the live labels", async () => {
  const source = at("source");
  const staged = at("staged");
  await mkdir(join(source, "scripts/pilot-host"), { recursive: true });
  await mkdir(join(source, ".venv"));
  await symlink(at("external-python"), join(source, ".venv/python"));
  const launchd = "scripts/pilot-host/launchd.ts";
  const legacy =
    "export const labelFor = (job) => `com.vera-research.pilot.${job}`;\n";
  await writeFile(join(source, launchd), legacy);
  await copyCheckRelease(source, staged);
  await expect(readFile(join(staged, ".venv/python"))).rejects.toThrow(
    /ENOENT/u,
  );
  await expect(requireRehearsalResearch(staged)).rejects.toThrow(
    "lacks rehearsal launchctl protocol 2",
  );
  await writeFile(
    join(staged, launchd),
    await readFile(new URL("../launchd.ts", import.meta.url)),
  );
  await expect(requireRehearsalResearch(staged)).resolves.toBeUndefined();
});

it.each([".pilot-release.json", ".pilot-pending"])(
  "refuses an escaping %s and creates receipts without following links",
  async (name) => {
    const source = at("source");
    const outside = at("outside");
    const staged = at("staged");
    await mkdir(source);
    await writeFile(outside, "source data");
    await symlink(outside, join(source, name));
    await expect(copyCheckRelease(source, staged)).rejects.toThrow(
      "link escapes release",
    );
    expect(await readFile(outside, "utf8")).toBe("source data");

    await rm(join(source, name));
    await writeFile(join(source, "original"), "inside data");
    await symlink("original", join(source, name));
    const safe = at("safe");
    await copyCheckRelease(source, safe);
    await writeReleaseReceipt(join(safe, name), "generated");
    expect(await readFile(join(safe, name), "utf8")).toBe("generated");
    expect(await readFile(join(safe, "original"), "utf8")).toBe("inside data");
    expect(await readFile(join(source, name), "utf8")).toBe("inside data");
  },
);

it.each([true, false])(
  "hands off a paused backup correctly with realRestart=%s",
  async (realRestart) => {
    const scratch = await createScratch(at("check"), "a".repeat(16));
    const atScratch = (...parts: string[]) => join(scratch.root, ...parts);
    await mkdir(atScratch("shared/gate"), { recursive: true });
    const fence = { mode: "closed", epoch: 9, operation: "backup-op" };
    await writeFile(atScratch("shared/gate/fence.json"), JSON.stringify(fence));
    const dump = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore" },
    );
    const exited = once(dump, "exit");
    const launchctl = vi.fn(async (verb: string) => {
      if (verb === "kickstart")
        await writeFile(atScratch("dump-paused"), String(dump.pid));
      return "";
    });
    const powerCut = vi.fn(async () => {
      dump.kill("SIGKILL");
      await exited;
    });
    const cleanup = vi.fn(async () => undefined);
    try {
      const mac = {
        at: atScratch,
        home: scratch.root,
        launchctl,
        plistPath: () => atScratch("backup.plist"),
        powerCut,
        target: () => "owned-backup",
      };
      const { disposition } = await prepareRestart(
        mac,
        "/authoring",
        realRestart,
      );
      await finishCheck(scratch, disposition, cleanup);
      expect(
        JSON.parse(await readFile(atScratch("restart.json"), "utf8")),
      ).toMatchObject({
        epoch: fence.epoch,
        operation: fence.operation,
      });
      expect(launchctl.mock.calls.map(([verb]) => verb)).toEqual([
        "bootstrap",
        "kickstart",
      ]);
      if (realRestart) {
        expect(powerCut).not.toHaveBeenCalled();
        expect(cleanup).not.toHaveBeenCalled();
        expect(dump.kill(0)).toBe(true);
      } else {
        expect(powerCut).toHaveBeenCalledOnce();
        expect(cleanup).toHaveBeenCalledWith(scratch, true);
        expect(dump.signalCode).toBe("SIGKILL");
      }
    } finally {
      if (dump.signalCode === null && dump.exitCode === null)
        dump.kill("SIGKILL");
      await exited;
    }
  },
);

it("refuses a slow stop that returns success without the original child's drain completion", async () => {
  const pilot = vi.fn(async () => {
    await sleep(3_200);
    return { code: 0, output: "Stopped" };
  });
  const signIn = vi.fn();
  await expect(
    stopCheck({ at, pilot, signIn, projectId: "test" }, 123),
  ).rejects.toThrow("did not record a fresh drain completion");
  expect(pilot.mock.calls).toEqual([["stop"]]);
});

it.each([false, true])(
  "requires the original Research child to finish the delayed drain (killed: %s)",
  async (killed) => {
    const probe = new URL("./mac-check-drain.ts", import.meta.url);
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
      import { drainProbe } from ${JSON.stringify(probe.href)};
      const probe = drainProbe(${JSON.stringify(base)});
      const finish = Promise.withResolvers();
      process.once("message", finish.resolve);
      process.once("SIGTERM", async () => {
        await probe.delay();
        process.send("delayed");
        await finish.promise;
        probe.complete();
        process.disconnect();
      });
      process.send("ready");
    `,
      ],
      { stdio: ["ignore", "inherit", "inherit", "ipc"] },
    );
    const exited = once(child, "exit");
    const pilot = vi.fn(async (verb: string) => {
      if (verb === "stop") {
        const delayed = once(child, "message");
        child.kill("SIGTERM");
        expect((await delayed)[0]).toBe("delayed");
        if (killed) child.kill("SIGKILL");
        else child.send("finish");
        expect(await exited).toEqual(killed ? [null, "SIGKILL"] : [0, null]);
      }
      return { code: 0, output: verb };
    });
    try {
      expect((await once(child, "message"))[0]).toBe("ready");
      const result = stopCheck(
        {
          at,
          pilot,
          projectId: "test",
          signIn: async () => ({
            call: vi.fn(async () => ({ status: 200, headers: {}, text: "" })),
            history: vi.fn(async () => ["synthetic"]),
            document: vi.fn(),
            edit: vi.fn(),
          }),
        },
        child.pid!,
      );
      if (killed) {
        await expect(result).rejects.toThrow(
          "did not record a fresh drain completion",
        );
        expect(pilot.mock.calls).toEqual([["stop"]]);
      } else {
        await expect(result).resolves.toContain("both apps came back");
        expect(pilot.mock.calls).toEqual([["stop"], ["start"]]);
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await exited;
    }
  },
  10_000,
);

it.each([true, false])(
  "requires restore to remove the saved synthetic edit with restore=%s",
  async (restores) => {
    const backedUp = ["First draft", "Backed up draft"];
    let script = [...backedUp];
    const pilot = vi.fn(async () => {
      expect(script).toHaveLength(3);
      expect(script.at(-1)).toContain("Synthetic edit after backup");
      if (restores) script = [...backedUp];
      return { code: 0, output: "Restored" };
    });
    const signIn = async () => ({
      call: vi.fn(async () => ({ status: 200, headers: {}, text: "" })),
      history: async () => [...script],
      document: vi.fn(),
      edit: async () => ({
        closed: Promise.resolve(1000),
        close: vi.fn(),
        unsynced: () => false,
        type: (text: string) => script.push(script.at(-1) + text),
      }),
    });
    const result = restoreCheck({
      pilot,
      signIn,
      projectId: "test",
      state: async <T>() => [{ operation: "backup" }] as T,
    });
    if (restores)
      await expect(result).resolves.toContain(
        "recovered the backed-up script history",
      );
    else
      await expect(result).rejects.toThrow(
        "did not bring back the backed-up script history",
      );
    expect(pilot.mock.calls).toEqual([["restore", "backup"]]);
  },
);
