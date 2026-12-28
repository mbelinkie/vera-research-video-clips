import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const csrfToken = "ab".repeat(32);

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("PROD", false);
  vi.stubEnv("VITE_BROWSER_AUTH", "false");
  vi.stubEnv("VITE_MANAGED_RESEARCH", "true");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("managed browser fetch boundary", () => {
  it("accepts only a managed CSRF session, never a bearer response", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ mode: "managed-local", csrfToken })),
      );
    vi.stubGlobal("fetch", fetchMock);
    const { managedResearchSession } = await import("./browser-api.ts");
    expect(await managedResearchSession()).toBe(csrfToken);
    expect(fetchMock).toHaveBeenCalledWith("/__research/session", {
      credentials: "same-origin",
      cache: "no-store",
    });
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ mode: "managed-local", csrfToken: "Bearer private" }),
      ),
    );
    await expect(managedResearchSession()).rejects.toThrow("invalid");
  });

  it("strips browser-provided bearer and requires CSRF on mutations", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    const { cloudFetch, managedResearch } = await import("./browser-api.ts");
    expect(managedResearch).toBe(true);
    await cloudFetch(
      "/cloud-api/api/projects",
      { method: "POST", headers: { authorization: "Bearer forged" } },
      { authorization: "Bearer should-never-leave-browser", csrfToken },
    );
    const request = fetchMock.mock.calls[0]![1] as RequestInit;
    const headers = new Headers(request.headers);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.get("x-vera-csrf")).toBe(csrfToken);
    expect(request.credentials).toBe("same-origin");
  });

  it("does not let production callers smuggle a bearer via init headers", async () => {
    vi.stubEnv("PROD", true);
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    const { cloudFetch, browserMode } = await import("./browser-api.ts");
    expect(browserMode).toBe(true);
    await cloudFetch(
      "/cloud-api/api/projects",
      { headers: { authorization: "Bearer forged" } },
      { authorization: "", csrfToken },
    );
    const request = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(new Headers(request.headers).has("authorization")).toBe(false);
  });

  it("does not mistake an intentionally aborted request for lost authentication", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new DOMException("aborted", "AbortError")),
    );
    const onUnavailable = vi.fn();
    const { cloudFetch } = await import("./browser-api.ts");
    await expect(
      cloudFetch(
        "/cloud-api/api/projects",
        {},
        {
          authorization: "managed-local",
          csrfToken,
          onUnavailable,
        },
      ),
    ).rejects.toThrow("aborted");
    expect(onUnavailable).not.toHaveBeenCalled();
  });
});

describe.each(["browser", "managed"])("%s unavailable reasons", (mode) => {
  it("notifies expired exactly once and returns the original 401 response", async () => {
    vi.stubEnv("VITE_BROWSER_AUTH", mode === "browser" ? "true" : "false");
    const response = new Response("session ended", { status: 401 });
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);
    const onUnavailable = vi.fn();
    const { cloudFetch } = await import("./browser-api.ts");
    await expect(
      cloudFetch(
        "/cloud-api/api/projects",
        {},
        { authorization: "", onUnavailable },
      ),
    ).resolves.toBe(response);
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith("expired");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("notifies unavailable exactly once and rethrows the original network error", async () => {
    vi.stubEnv("VITE_BROWSER_AUTH", mode === "browser" ? "true" : "false");
    const error = new TypeError("Failed to fetch");
    const fetchMock = vi.fn().mockRejectedValue(error);
    vi.stubGlobal("fetch", fetchMock);
    const onUnavailable = vi.fn();
    const { cloudFetch } = await import("./browser-api.ts");
    await expect(
      cloudFetch(
        "/cloud-api/api/projects",
        {},
        { authorization: "", onUnavailable },
      ),
    ).rejects.toBe(error);
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith("unavailable");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("host laptop unavailable behind Cloudflare", () => {
  it("treats Cloudflare gateway pages as unavailable but not our own JSON errors", async () => {
    vi.stubEnv("PROD", true);
    const { cloudFetch, hostUnreachable } = await import("./browser-api.ts");
    const html = (status: number) =>
      new Response("<html>Cloudflare tunnel error</html>", {
        status,
        headers: { "content-type": "text/html" },
      });
    const json = (status: number) =>
      new Response(JSON.stringify({ error: { code: "x" } }), {
        status,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    for (const status of [502, 504, 521, 530])
      expect(hostUnreachable(html(status))).toBe(true);
    for (const response of [
      html(500),
      html(503),
      json(502),
      json(503),
      json(200),
    ])
      expect(hostUnreachable(response)).toBe(false);
    const onUnavailable = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(html(530)));
    await cloudFetch(
      "/cloud-api/api/projects",
      {},
      { authorization: "", onUnavailable },
    );
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith("unavailable");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(503)));
    await cloudFetch(
      "/cloud-api/api/projects",
      {},
      { authorization: "", onUnavailable },
    );
    expect(onUnavailable).toHaveBeenCalledTimes(1);
  });
});

it("sends planned downtime changes through the existing cookie and CSRF boundary", async () => {
  vi.stubEnv("PROD", true);
  const projection = { canManage: true, notice: null };
  const fetchMock = vi
    .fn()
    .mockImplementation(async () => new Response(JSON.stringify(projection)));
  vi.stubGlobal("fetch", fetchMock);
  const { savePlannedDowntime } = await import("./browser-api.ts");
  const auth = { authorization: "private", csrfToken };
  await expect(
    savePlannedDowntime(
      { message: "offline", endsAt: "2026-12-10T16:00:00Z" },
      auth,
    ),
  ).resolves.toEqual(projection);
  await expect(savePlannedDowntime(null, auth)).resolves.toEqual(projection);
  for (const [path, init] of fetchMock.mock.calls) {
    expect(path).toBe("/cloud-api/api/planned-downtime");
    expect(init.credentials).toBe("same-origin");
    expect(new Headers(init.headers).get("x-vera-csrf")).toBe(csrfToken);
    expect(new Headers(init.headers).has("authorization")).toBe(false);
  }
  expect(fetchMock.mock.calls.map((call) => call[1].method)).toEqual([
    "PUT",
    "DELETE",
  ]);
});

it("distinguishes expiry from outage, preserves denials, and ignores late aborted responses", async () => {
  vi.stubEnv("PROD", true);
  const { cloudFetch } = await import("./browser-api.ts");
  const onUnavailable = vi.fn();
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const auth = { authorization: "session", csrfToken, onUnavailable };
  for (const status of [401, 403, 503, 502]) {
    fetchMock.mockResolvedValueOnce(
      new Response("{}", {
        status,
        headers: {
          "content-type": status === 502 ? "text/html" : "application/json",
        },
      }),
    );
    await cloudFetch("/cloud-api/api/projects", {}, auth);
  }
  expect(onUnavailable.mock.calls).toEqual([["expired"], ["unavailable"]]);
  const controller = new AbortController();
  controller.abort();
  fetchMock.mockResolvedValueOnce(new Response("", { status: 401 }));
  await cloudFetch(
    "/cloud-api/api/projects",
    { signal: controller.signal },
    auth,
  );
  expect(onUnavailable).toHaveBeenCalledTimes(2);
});

it("ignores a late network failure from an intentionally abandoned request", async () => {
  vi.stubEnv("PROD", true);
  const { cloudFetch } = await import("./browser-api.ts");
  const onUnavailable = vi.fn();
  const controller = new AbortController();
  let fail!: (reason: Error) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>((_resolve, reject) => (fail = reject))),
  );
  const pending = cloudFetch(
    "/cloud-api/api/projects",
    { signal: controller.signal },
    { authorization: "session", csrfToken, onUnavailable },
  );
  controller.abort();
  fail(new TypeError("Network disconnected"));
  await expect(pending).rejects.toThrow("Network disconnected");
  expect(onUnavailable).not.toHaveBeenCalled();
});

it("reads the owner marker only from successful session responses", async () => {
  const signedOut = { authenticated: false, registered: false };
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const { readBrowserSession } = await import("./browser-api.ts");
  for (const marker of ["owner", undefined, "unknown"]) {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(signedOut), {
        headers: marker ? { "x-vera-session-entry": marker } : {},
      }),
    );
    await expect(readBrowserSession()).resolves.toEqual({
      session: signedOut,
      ownerEntry: marker === "owner",
    });
  }
  expect(fetchMock).toHaveBeenCalledWith("/cloud-api/api/session", {
    credentials: "same-origin",
    cache: "no-store",
  });
  fetchMock.mockResolvedValueOnce(
    new Response("unavailable", {
      status: 503,
      headers: { "x-vera-session-entry": "owner" },
    }),
  );
  await expect(readBrowserSession()).rejects.toThrow("unavailable");
});

describe("hosted request lifetime", () => {
  it("rejects a retired request before issuing it", async () => {
    vi.stubEnv("PROD", true);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const onUnavailable = vi.fn();
    const { cloudFetch } = await import("./browser-api.ts");
    await expect(
      cloudFetch(
        "/cloud-api/api/projects",
        {},
        {
          authorization: "",
          isCurrent: () => false,
          onUnavailable,
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  it.each([200, 401, 502])(
    "drops late HTTP %i without notifying a new account",
    async (status) => {
      vi.stubEnv("PROD", true);
      let current = true;
      const fetchMock = vi.fn().mockImplementation(async () => {
        current = false;
        return new Response("late", { status });
      });
      vi.stubGlobal("fetch", fetchMock);
      const onUnavailable = vi.fn();
      const { cloudFetch } = await import("./browser-api.ts");
      await expect(
        cloudFetch(
          "/cloud-api/api/projects",
          {},
          {
            authorization: "",
            isCurrent: () => current,
            onUnavailable,
          },
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(onUnavailable).not.toHaveBeenCalled();
    },
  );

  it("rejects a body consumer after account retirement", async () => {
    vi.stubEnv("PROD", true);
    let current = true;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}")));
    const { cloudFetch, requireCurrentResponse } =
      await import("./browser-api.ts");
    const response = await cloudFetch(
      "/cloud-api/api/projects",
      {},
      {
        authorization: "",
        isCurrent: () => current,
      },
    );
    expect(() => requireCurrentResponse(response)).not.toThrow();
    current = false;
    expect(() => requireCurrentResponse(response)).toThrow(
      "Research request scope changed.",
    );
  });
});

describe("an unconfirmed sign-in", () => {
  it("is only the server saying it still holds one it could not renew", async () => {
    const { signInUnconfirmed } = await import("./browser-api.ts");
    const held = { error: { code: "signin_unavailable", message: "Later" } };
    expect(signInUnconfirmed(503, held)).toBe(true);
    for (const [status, payload] of [
      [401, held],
      [200, held],
      [503, { error: { code: "pilot_updating" } }],
      [503, { error: { code: "unavailable" } }],
      [503, "signin_unavailable"],
      [503, undefined],
    ] as const)
      expect(signInUnconfirmed(status, payload)).toBe(false);
  });
});

describe("1045 Discord link navigation", () => {
  const target = "https://discord.com/oauth2/authorize?scope=identify";
  const auth = { authorization: "session", csrfToken, isCurrent: () => true };
  it("uses a scoped same-origin CSRF POST and validates the provider destination", async () => {
    vi.stubEnv("PROD", true);
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ authorizeUrl: target })),
      );
    vi.stubGlobal("fetch", fetchMock);
    const { startDiscordLink } = await import("./browser-api.ts");
    const signal = new AbortController().signal;
    expect(await startDiscordLink(auth, signal)).toBe(target);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [path, init] = fetchMock.mock.calls[0]!;
    expect(path).toBe("/cloud-api/auth/discord/link");
    expect(init).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      signal,
    });
    expect(new Headers(init.headers).get("x-vera-csrf")).toBe(csrfToken);
    expect(new Headers(init.headers).has("authorization")).toBe(false);
    for (const url of [
      "https://discord.com.evil.test/oauth2/authorize",
      "http://discord.com/oauth2/authorize",
      "https://discord.com/other",
      "https://user@discord.com/oauth2/authorize",
    ]) {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ authorizeUrl: url })),
      );
      await expect(startDiscordLink(auth, signal)).rejects.toThrow(
        "unavailable",
      );
    }
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 403 }));
    await expect(startDiscordLink(auth, signal)).rejects.toThrow(
      "could not be connected",
    );
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 429 }));
    await expect(startDiscordLink(auth, signal)).rejects.toThrow("Too many");
  });
  it("rejects a body that resolves after account scope changes", async () => {
    vi.stubEnv("PROD", true);
    let current = true;
    const response = new Response("{}");
    vi.spyOn(response, "json").mockImplementation(async () => {
      current = false;
      return { authorizeUrl: target };
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const { startDiscordLink } = await import("./browser-api.ts");
    await expect(
      startDiscordLink(
        { ...auth, isCurrent: () => current },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
