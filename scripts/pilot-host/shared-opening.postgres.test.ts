// #1256: the first opening cut off with the real commands and both services. Every
// single step is covered by shared-opening-faults; this proves the whole path.
import { access, readdir } from "node:fs/promises";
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

run("a first opening cut off on a Mac with both services", () => {
  let mac: SyntheticMac;
  beforeAll(async () => {
    mac = await startSyntheticMac();
  });
  afterAll(() => mac?.stop());

  it("starts nothing until it is recovered, then opens with the script intact", async () => {
    const exists = (path: string) =>
      access(path).then(
        () => true,
        () => false,
      );
    const fence = () => fenceOf(mac).catch(() => undefined);
    const members = () =>
      mac.query(
        mac.live,
        "SELECT project_id,user_id,role,version FROM project_members ORDER BY 1,2",
      );
    const before = await members();
    const steps: [string, () => Promise<boolean>, "taken back" | "open"][] = [
      [
        "the journal began",
        () => exists(join(mac.second, "key")),
        "taken back",
      ],
      [
        "the gate appeared",
        async () => (await fence()) !== undefined,
        "taken back",
      ],
      ["the gate opened", async () => (await fence())?.mode === "open", "open"],
    ];
    for (const [step, reached, outcome] of steps) {
      const child = await mac.pilotProcess(
        "shared-activate",
        mac.live,
        mac.at("pictures"),
      );
      const until = Date.now() + 90_000;
      while (
        !(await reached()) &&
        child.exitCode === null &&
        Date.now() < until
      )
        await sleep(1);
      child.kill("SIGKILL");
      await vi.waitFor(() =>
        expect(child.signalCode ?? child.exitCode, step).toBe("SIGKILL"),
      );
      if (!(await exists(join(mac.home, "state/shared-release.json"))))
        for (const job of ["api", "worker", "authoring", "broker"]) {
          const { code, output } = await mac.pilot(`run-${job}`);
          expect(code, `${step}: ${job} ${output}`).not.toBe(0);
        }
      const { code, output } = await mac.pilot("shared-recover");
      expect(code, `${step}: ${output}`).toBe(0);
      await noOperation(mac);
      expect(await members(), step).toEqual(before);
      if (outcome === "open") {
        expect(await fenceOf(mac), step).toMatchObject({ mode: "open" });
        break;
      }
      expect(output).toContain("taken back");
      expect(await readdir(join(mac.home, "shared/gate")), step).toEqual([]);
      const { output: status } = await mac.pilot("status");
      expect(status, step).toContain("never been opened");
    }
    expect((await (await mac.signIn()).document()).revision).toBe(0);
    expect((await mac.pilot("backup")).code).toBe(0);
    await expect(opened(mac)).rejects.toThrow();
  });
});
