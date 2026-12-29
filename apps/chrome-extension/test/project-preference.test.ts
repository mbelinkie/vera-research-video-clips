import { afterEach, expect, it, vi } from "vitest";
import {
  gateway,
  rememberedProject,
  rememberProject,
  captureBinding,
  sameCaptureAccount,
  captureConnection,
  captureProjects,
  verifiedConnection,
  registrationLink,
  // @ts-expect-error Extension modules are plain JavaScript.
} from "../connect.js";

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

it("only permits reconnecting a capture to its original verified account and origin", async () => {
  const paired = {
    origin: "https://vera.example",
    key: "first-key",
    accountId: "account-a",
  };
  vi.stubGlobal("chrome", {
    storage: { local: { get: async () => ({}) } },
  });
  const bound = await captureBinding(paired);
  expect(JSON.stringify(bound)).not.toContain(paired.key);
  expect(
    await sameCaptureAccount(bound, { ...paired, key: "second-key" }),
  ).toBe(true);
  expect(
    await sameCaptureAccount(bound, {
      ...paired,
      key: "second-key",
      accountId: "account-b",
    }),
  ).toBe(false);
  expect(
    await sameCaptureAccount(bound, {
      ...paired,
      origin: "https://other.example",
    }),
  ).toBe(false);
  const old = await captureBinding({ origin: paired.origin, key: paired.key });
  expect(await sameCaptureAccount(old, paired)).toBe(true);
  expect(await sameCaptureAccount(old, { ...paired, key: "second-key" })).toBe(
    false,
  );
});

it("says plainly when VERA can't be reached or the project is closed", async () => {
  const save = () =>
    gateway("https://vera.example", "projects/one/captures", {}, "key");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))),
  );
  await expect(save()).rejects.toThrow(
    "VERA can’t be reached. Check your connection.",
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({ error: { code: "project_archived" } }, { status: 409 }),
    ),
  );
  // Handled as a lost project: the save window asks for another one.
  await expect(save()).rejects.toMatchObject({ status: 403 });
});

it("uses only the last verified project list and identity when the server is unreachable", async () => {
  const paired = { origin: "https://vera.example", key: "original-key" };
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
  const accountId = "11111111-1111-4111-8111-111111111111";
  const list = [{ id: "project", name: "Project" }];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      Response.json(
        url.endsWith("connection-info")
          ? {
              accountId,
              account: "Original",
              expiresAt: "2099-01-01T00:00:00.000Z",
            }
          : list,
      ),
    ),
  );
  const verified = await verifiedConnection(paired);
  expect(await captureProjects(verified)).toEqual(list);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new TypeError("offline");
    }),
  );
  const offline = await captureConnection(paired);
  expect(offline).toMatchObject({ accountId, offline: true, expired: false });
  expect(await captureProjects(offline)).toEqual(list);
  const replacement = { ...paired, key: "other-key" };
  store.connection = replacement;
  await expect(captureConnection(replacement)).rejects.toThrow();
  await expect(captureProjects(replacement)).rejects.toThrow();
});

it("only offers the public registration link when the server explicitly enables it", async () => {
  const origin = "https://vera.example";
  const fetcher = vi.fn(async () => ({
    ok: true,
    json: async () => ({ enabled: true }),
  }));
  expect(await registrationLink(origin, fetcher)).toBe(
    origin + "/?account-request",
  );
  expect(fetcher).toHaveBeenCalledWith(
    origin + "/cloud-api/auth/registration-capability",
    expect.objectContaining({
      credentials: "omit",
      redirect: "error",
      method: "GET",
    }),
  );
  for (const enabled of [false, undefined, "true"]) {
    expect(
      await registrationLink(origin, async () => ({
        ok: true,
        json: async () => ({ enabled }),
      })),
    ).toBeUndefined();
  }
  expect(
    await registrationLink(origin, async () => {
      throw new Error("offline");
    }),
  ).toBeUndefined();
});
