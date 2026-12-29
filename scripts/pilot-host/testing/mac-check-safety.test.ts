import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  checkPorts,
  createScratch,
  openScratch,
  scopedLaunchctl,
} from "./mac-check-safety.ts";

let base: string;
let scratch: Awaited<ReturnType<typeof createScratch>>;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "mac-check-test-"));
  scratch = await createScratch(join(base, "check"), "a".repeat(16));
});
afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await rm(base, { recursive: true, force: true });
});

it("refuses a live folder, including a symlink to it, and leaves its files alone", async () => {
  const live = join(base, "Library/Application Support/VERA Research Pilot");
  await mkdir(live, { recursive: true });
  const pilot = join(live, "pilot.env");
  await writeFile(pilot, "live");
  const alias = join(base, "alias");
  await symlink(live, alias);
  for (const path of [live, alias]) {
    await expect(createScratch(path, scratch.token)).rejects.toThrow();
    expect(() => openScratch(path)).toThrow();
    await expect(scratch.remove(path)).rejects.toThrow();
  }
  await symlink(live, join(scratch.root, "linked"));
  await scratch.remove();
  expect(await readFile(pilot, "utf8")).toBe("live");
});

it("refuses an occupied pilot port without stopping its listener", async () => {
  const live = createServer();
  await new Promise<void>((done) => live.listen(0, "127.0.0.1", done));
  try {
    const address = live.address();
    if (!address || typeof address === "string") throw new Error("No port");
    await expect(checkPorts([address.port])).rejects.toThrow(/port.*in use/iu);
    expect(live.listening).toBe(true);
  } finally {
    live.close();
  }
});

it("never forwards live labels, foreign domains, paths or process targets", async () => {
  const run = vi.fn(async () => ({ stdout: "" }));
  const launch = scopedLaunchctl(scratch, 501, run);
  for (const args of [
    ["bootout", "gui/501/com.vera-research.pilot.api"],
    ["enable", "gui/501/com.vera-research.pilot.api"],
    ["print", "gui/501/com.vera-research.pilot.api"],
    ["kill", "SIGKILL", "123"],
    ["print-disabled", "gui/502"],
    ["bootstrap", "gui/501", join(base, "com.vera-research.pilot.api.plist")],
    ["bootout", "gui/501"],
  ])
    await expect(launch(args)).rejects.toThrow(/refus/iu);
  expect(run).not.toHaveBeenCalled();
});

it("refuses to stop a reserved label loaded from somebody else's plist", async () => {
  const label = scratch.label("api");
  const target = "gui/501/" + label;
  const run = vi.fn(async () => ({
    stdout: `${target} = {\n\tpath = ${base}/foreign.plist\n\tpid = 123\n}\n`,
  }));
  const launch = scopedLaunchctl(scratch, 501, run);
  await expect(launch(["kill", "SIGKILL", target])).rejects.toThrow(/refus/iu);
  await expect(launch(["bootout", target])).rejects.toThrow(/refus/iu);
  expect(run.mock.calls).toEqual([[["print", target]], [["print", target]]]);
});

it("refuses a live plist placed at the reserved bootstrap path", async () => {
  const path = scratch.plist("api");
  await mkdir(join(scratch.root, "Library/LaunchAgents"), { recursive: true });
  await writeFile(
    path,
    "<key>Label</key><string>com.vera-research.pilot.api</string>",
  );
  const run = vi.fn(async () => ({ stdout: "" }));
  await expect(
    scopedLaunchctl(scratch, 501, run)(["bootstrap", "gui/501", path]),
  ).rejects.toThrow(/refus/iu);
  expect(run).not.toHaveBeenCalled();
});
