import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import type { SharedProjectCatalog } from "@research-video/catalog";
import { createBrowserAuth } from "./routes.ts";
import { MAX_PENDING_LOGINS, SESSION_COOKIE } from "./sessions.ts";
import type { IdentityProvider } from "./provider.ts";

const origin = "https://research.example";

async function browser() {
  let time = 1000;
  const now = () => time;
  const exchange = vi.fn(async (code: string) => ({
    subject: `cognito:${code}`,
    accessToken: "access",
    refreshToken: "refresh",
    expiresAtMs: now() + 300000,
  }));
  const provider: IdentityProvider = {
    authorizeUrl: ({ state }) => `https://idp.example/?state=${state}`,
    exchange,
    refresh: async () => exchange("alice"),
    revoke: async () => {},
    logoutUrl: () => "https://idp.example/logout",
  };
  const revoked = new Set<string>();
  const catalog = {
    revokeBrowserSession: async (key: string) => void revoked.add(key),
    isBrowserSessionRevoked: async (key: string) => revoked.has(key),
    pilotAdmissionClock: async () => 0,
    subjectAdmission: async () => ({ disabled: false, generation: 0 }),
    associateVerifiedMemberEmail: async () => {},
    findUserByVerifiedSubject: async () => null,
  } as unknown as SharedProjectCatalog;
  const app = Fastify();
  createBrowserAuth({
    publicOrigin: origin,
    trustedProxyPeers: [],
    provider,
    catalog,
    now,
  }).routes(app);
  const jar = new Map<string, string>();
  async function request(
    url: string,
    cookie = jarHeader(),
    method: "GET" | "POST" = "GET",
    headers: Record<string, string> = {},
  ) {
    const response = await app.inject({
      method,
      url,
      headers: { host: new URL(origin).host, cookie, ...headers },
    });
    for (const entry of response.cookies) {
      if (entry.maxAge === 0) jar.delete(entry.name);
      else jar.set(entry.name, entry.value);
    }
    return response;
  }
  const jarHeader = () =>
    [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
  async function start(returnTo: string) {
    const response = await request(
      `/auth/login?returnTo=${encodeURIComponent(returnTo)}`,
    );
    expect(response.statusCode).toBe(303);
    const state = new URL(String(response.headers.location)).searchParams.get(
      "state",
    );
    const binding = response.cookies[0]!;
    expect(binding).toMatchObject({
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      maxAge: 300,
    });
    expect(binding.domain).toBeUndefined();
    return {
      callback: `/auth/callback?state=${state}&code=alice`,
      state,
      binding,
      returnTo,
    };
  }
  const advance = (ms: number) => void (time += ms);
  return { app, jar, request, start, exchange, revoked, advance };
}

it.each([false, true])(
  "completes two sign-ins in the same browser (reverse=%s)",
  async (reverse) => {
    const { app, jar, request, start, exchange } = await browser();
    try {
      const first = await start("/first");
      const second = await start("/second");
      expect(first.binding.name).not.toBe(second.binding.name);
      expect(jar.get(first.binding.name)).toBe(first.binding.value);
      expect(jar.get(second.binding.name)).toBe(second.binding.value);
      const ordered = reverse ? [second, first] : [first, second];
      for (const flow of ordered) {
        const result = await request(flow.callback);
        expect(result.statusCode).toBe(303);
        expect(result.headers.location).toBe(flow.returnTo);
        expect(
          result.cookies
            .filter((cookie) => cookie.maxAge === 0)
            .map((cookie) => cookie.name),
        ).toEqual([flow.binding.name]);
        expect(
          result.cookies.find((cookie) => cookie.name === SESSION_COOKIE)
            ?.value,
        ).toMatch(/^[\w-]{43}$/u);
      }
      expect(exchange).toHaveBeenCalledTimes(2);
      expect([...jar.keys()]).toEqual([SESSION_COOKIE]);
      expect((await request("/api/session")).json()).toMatchObject({
        authenticated: true,
      });
    } finally {
      await app.close();
    }
  },
);

it.each(["swapped", "duplicate", "missing"])(
  "refuses a %s binding and its replay without clearing another pending flow",
  async (kind) => {
    const { app, jar, request, start, exchange } = await browser();
    try {
      const first = await start("/first");
      const second = await start("/second");
      const a = `${first.binding.name}=${first.binding.value}`;
      const b = `${second.binding.name}=${second.binding.value}`;
      const wrong =
        kind === "swapped"
          ? `${first.binding.name}=${second.binding.value}; ${b}`
          : kind === "duplicate"
            ? `${a}; ${a}; ${b}`
            : b;
      const rejected = await request(first.callback, wrong);
      expect(rejected.statusCode).toBe(400);
      expect(
        rejected.cookies.map((cookie) => [cookie.name, cookie.maxAge]),
      ).toEqual([[first.binding.name, 0]]);
      expect(jar.get(second.binding.name)).toBe(second.binding.value);
      expect((await request(first.callback, `${a}; ${b}`)).statusCode).toBe(
        400,
      );
      expect(exchange).not.toHaveBeenCalled();
      expect((await request(second.callback)).headers.location).toBe("/second");
      expect((await request(second.callback, b)).statusCode).toBe(400);
      expect(exchange).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  },
);

it("leaves other bindings alone on malformed callbacks", async () => {
  const { app, jar, request, start, exchange } = await browser();
  try {
    const first = await start("/first");
    const second = await start("/second");
    for (const url of [
      "/auth/callback?state=bad&code=alice",
      `/auth/callback?state=${first.state}&state=${second.state}&code=alice`,
    ]) {
      const rejected = await request(url);
      expect(rejected.statusCode).toBe(400);
      expect(rejected.cookies).toEqual([]);
      expect(jar.get(first.binding.name)).toBe(first.binding.value);
      expect(jar.get(second.binding.name)).toBe(second.binding.value);
    }
    const rejected = await request(`/auth/callback?state=${first.state}`);
    expect(rejected.statusCode).toBe(400);
    expect(
      rejected.cookies.map((cookie) => [cookie.name, cookie.maxAge]),
    ).toEqual([[first.binding.name, 0]]);
    expect(jar.get(second.binding.name)).toBe(second.binding.value);
    expect(exchange).not.toHaveBeenCalled();
    expect((await request(second.callback)).headers.location).toBe("/second");
  } finally {
    await app.close();
  }
});

it("clears all pending browser bindings on explicit sign-out", async () => {
  const { app, jar, request, start, exchange, revoked } = await browser();
  try {
    const signedIn = await start("/");
    expect((await request(signedIn.callback)).statusCode).toBe(303);
    const { csrfToken } = (await request("/api/session")).json<{
      csrfToken: string;
    }>();
    const first = await start("/first");
    const second = await start("/second");
    jar.set("unrelated", "keep");
    const result = await request("/auth/logout", undefined, "POST", {
      origin,
      "x-vera-csrf": csrfToken,
    });
    expect(result.statusCode).toBe(200);
    expect(revoked.size).toBe(1);
    expect([...jar.keys()]).toEqual(["unrelated"]);
    expect((await request(first.callback)).statusCode).toBe(400);
    expect((await request(second.callback)).statusCode).toBe(400);
    expect(exchange).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});

it("refuses an expired callback and leaves a newer sign-in alone", async () => {
  const { app, jar, request, start, exchange, advance } = await browser();
  try {
    const first = await start("/first");
    advance(299_999);
    const second = await start("/second");
    advance(1);
    const expired = await request(first.callback);
    expect(expired.statusCode).toBe(400);
    expect(
      expired.cookies.map((cookie) => [cookie.name, cookie.maxAge]),
    ).toEqual([[first.binding.name, 0]]);
    expect(exchange).not.toHaveBeenCalled();
    expect([...jar.keys()]).toEqual([second.binding.name]);
    expect((await request(second.callback)).headers.location).toBe("/second");
  } finally {
    await app.close();
  }
});

it("keeps a bounded number of pending sign-ins, dropping only the oldest", async () => {
  const { app, jar, request, start } = await browser();
  try {
    const signedIn = await start("/");
    await request(signedIn.callback);
    const flows = [];
    // Far more than the oversized-header limit would allow unbounded.
    for (let n = 0; n < 80; n++) flows.push(await start(`/${n}`));
    const kept = flows.slice(-MAX_PENDING_LOGINS);
    expect([...jar.keys()]).toEqual([
      SESSION_COOKIE,
      ...kept.map((flow) => flow.binding.name),
    ]);
    // Existing access survives, a dropped sign-in fails, the rest complete.
    expect((await request("/api/session")).json()).toMatchObject({
      authenticated: true,
    });
    expect((await request(flows[0]!.callback)).statusCode).toBe(400);
    for (const flow of kept)
      expect((await request(flow.callback)).headers.location).toBe(
        flow.returnTo,
      );
    expect([...jar.keys()]).toEqual([SESSION_COOKIE]);
  } finally {
    await app.close();
  }
});

it("recovers a browser whose pending sign-ins already fill the header", async () => {
  const { app, request } = await browser();
  try {
    const names = Array.from(
      { length: 70 },
      (_, n) => `__Host-vera_login_${n.toString(16).padStart(64, "0")}`,
    );
    const crowded = names.map((name) => `${name}=${"x".repeat(43)}`).join("; ");
    expect(crowded.length).toBeGreaterThan(8192);
    const response = await request("/auth/login", crowded);
    expect(
      response.cookies
        .filter((cookie) => cookie.maxAge === 0)
        .map((cookie) => cookie.name),
    ).toEqual(names.slice(0, 70 - MAX_PENDING_LOGINS + 1));
  } finally {
    await app.close();
  }
});
