import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error Extension modules are plain JavaScript.
import { rememberedProject, rememberProject } from "../connect.js";

afterEach(() => vi.unstubAllGlobals());

it("remembers only a still-writable project within the same pairing", async () => {
  const paired = { origin: "https://vera.example", key: "fixture-key" };
  const store: Record<string, unknown> = { connection: paired };
  vi.stubGlobal("chrome", {
    storage: {
      local: {
        setAccessLevel: async () => {},
        get: async (key: string) => ({ [key]: store[key] }),
        set: async (values: Record<string, unknown>) =>
          Object.assign(store, values),
      },
    },
  });
  const list = [{ id: "one" }, { id: "two" }];
  await rememberProject(paired, "two");
  expect(await rememberedProject(paired, list)).toBe("two");
  expect(await rememberedProject(paired, [{ id: "one" }])).toBe("");
  expect(await rememberedProject({ ...paired, key: "other" }, list)).toBe("");
  expect(
    await rememberedProject(
      { ...paired, origin: "https://other.example" },
      list,
    ),
  ).toBe("");
  expect(JSON.stringify(store.lastCaptureProject)).not.toContain(paired.key);
  store.connection = { ...paired, key: "other" };
  await rememberProject(paired, "one");
  expect(await rememberedProject(paired, list)).toBe("two");
});
