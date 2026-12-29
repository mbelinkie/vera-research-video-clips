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
  enrollmentTab,
  beginInvitation,
  beginInstalledInvitation,
  installationInvitation,
  enrollmentStatus,
  clearEnrollment,
  // @ts-expect-error Extension modules are plain JavaScript.
} from "../connect.js";

afterEach(() => vi.unstubAllGlobals());

it("retains the ordinary welcome when no verified installation continuation exists", async () => {
  vi.resetModules();
  const welcome = { hidden: false };
  const enrollment = { hidden: true };
  const ask = { hidden: true, removeAttribute: vi.fn() };
  const ready = { hidden: true };
  const elements: Record<string, unknown> = {
    "#welcome": welcome,
    "#enrollment": enrollment,
    "#ask-account": ask,
    "#ready": ready,
  };
  vi.stubGlobal("location", { search: "" });
  vi.stubGlobal("document", {
    querySelector: (selector: string) => elements[selector],
  });
  vi.stubGlobal("chrome", {
    storage: {
      local: { setAccessLevel: async () => {}, get: async () => ({}) },
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ enabled: false })),
  );
  // @ts-expect-error Extension entry points are plain JavaScript.
  await import("../welcome.js");
  expect(welcome.hidden).toBe(false);
  expect(enrollment.hidden).toBe(true);
  expect(ready.hidden).toBe(true);
  expect(ask.hidden).toBe(true);
});

it("starts only an explicit invitation tab and never hands its status key to the page", async () => {
  const tab = { id: 17, active: true, url: "https://vera.example/?enrollment" };
  const handoff = "H".repeat(43);
  const store: Record<string, unknown> = {};
  const inject = vi.fn(async () => [{ result: true }]);
  const request = vi.fn(async () => true);
  vi.stubGlobal("chrome", {
    permissions: { request },
    tabs: { get: async () => tab },
    scripting: { executeScript: inject },
    storage: {
      local: {
        setAccessLevel: async () => {},
        get: async (key: string) => ({ [key]: store[key] }),
        set: async (values: Record<string, unknown>) =>
          Object.assign(store, values),
        remove: async (key: string) => {
          delete store[key];
        },
      },
    },
  });
  const fetcher = vi.fn(async (url: string) =>
    Response.json(
      url.endsWith("capability")
        ? { enabled: true }
        : url.endsWith("enrollment-start")
          ? { handoff }
          : { state: "ready" },
    ),
  );
  vi.stubGlobal("fetch", fetcher);
  expect(
    enrollmentTab("https://vera.example/other?enrollment"),
  ).toBeUndefined();
  expect(enrollmentTab("http://vera.example/?enrollment")).toBeUndefined();
  const scope = await beginInvitation(tab);
  expect(request).toHaveBeenCalledWith({ origins: ["https://vera.example/*"] });
  expect(inject).toHaveBeenCalledWith(
    expect.objectContaining({
      target: { tabId: 17 },
      args: ["https://vera.example", "?enrollment", handoff],
    }),
  );
  expect(JSON.stringify(inject.mock.calls)).not.toContain(scope.key);
  expect(await enrollmentStatus(scope)).toBe("ready");
  store.enrollment = { ...scope, key: "Z".repeat(43) };
  expect(await enrollmentStatus(scope)).toBe("unavailable");
  await clearEnrollment(scope);
  expect(store.enrollment).toEqual({ ...scope, key: "Z".repeat(43) });
});

it("continues a fresh installation without any preexisting invitation tab, only after consent", async () => {
  const link = "https://vera.example/?enrollment#" + "T".repeat(43);
  const handoff = "H".repeat(43);
  const store: Record<string, unknown> = {};
  const create = vi.fn(async () => ({ id: 42 }));
  const get = vi.fn(async () => ({
    id: 42,
    active: true,
    status: "complete",
    url: "https://vera.example/?enrollment",
  }));
  const inject = vi.fn(async () => [{ result: true }]);
  const request = vi.fn(async () => false);
  vi.stubGlobal("chrome", {
    permissions: { request },
    tabs: { create, get },
    scripting: { executeScript: inject },
    storage: {
      local: {
        setAccessLevel: async () => {},
        get: async (key: string) => ({ [key]: store[key] }),
        set: async (values: Record<string, unknown>) =>
          Object.assign(store, values),
        remove: async (key: string) => {
          delete store[key];
        },
      },
    },
  });
  const fetcher = vi.fn(async (url: string) =>
    Response.json(url.endsWith("capability") ? { enabled: true } : { handoff }),
  );
  vi.stubGlobal("fetch", fetcher);
  expect(
    installationInvitation("https://vera.example/?enrollment#bad"),
  ).toBeUndefined();
  expect(
    installationInvitation(
      "https://user@vera.example/?enrollment#" + "T".repeat(43),
    ),
  ).toBeUndefined();
  await expect(beginInstalledInvitation(link)).rejects.toThrow("Permission");
  expect(create).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  request.mockResolvedValue(true);
  const scope = await beginInstalledInvitation(link);
  expect(request).toHaveBeenLastCalledWith({
    origins: ["https://vera.example/*"],
  });
  expect(create).toHaveBeenCalledWith({ url: link, active: true });
  expect(get).toHaveBeenCalledWith(42);
  expect(inject).toHaveBeenCalledWith(
    expect.objectContaining({
      target: { tabId: 42 },
      args: ["https://vera.example", "?enrollment", handoff],
    }),
  );
  expect(JSON.stringify(store)).not.toContain("T".repeat(43));
  expect(JSON.stringify(inject.mock.calls)).not.toContain(scope.key);
});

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
