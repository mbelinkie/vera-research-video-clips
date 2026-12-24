// Tests only (#287): what the three end-to-end files share.
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";
import { canRunStack } from "../../front-door/stack.ts";
import { hostNodeIsNewEnough, type SyntheticMac } from "./shared-mac.ts";

vi.setConfig({ testTimeout: 150_000, hookTimeout: 150_000 });
export const jobs = [
  "api",
  "worker",
  "authoring",
  "broker",
  "tunnel",
  "backup",
  "drill",
] as const;
type Fence = { mode: string; epoch: number; operation: string };
export const fenceOf = async (mac: SyntheticMac) =>
  JSON.parse(
    await readFile(join(mac.home, "shared/gate/fence.json"), "utf8"),
  ) as Fence;
export const noOperation = (mac: SyntheticMac) =>
  expect(
    lstat(join(mac.home, "state/shared-operation.json")),
  ).rejects.toThrow();
export const opened = async (mac: SyntheticMac) => {
  const { code, output } = await mac.pilot(
    "shared-activate",
    mac.live,
    mac.at("pictures"),
  );
  expect(output).toContain("The shared catalog is open.");
  expect(code, output).toBe(0);
};
export const run = describe.skipIf(!canRunStack || !hostNodeIsNewEnough);
