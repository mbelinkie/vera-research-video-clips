import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthenticationError } from "@research-video/auth";
import { createBrowserAuth, type BrowserAuthOptions } from "./routes.ts";
import {
  loginCookieName,
  MAX_PENDING_LOGINS,
  SESSION_COOKIE,
} from "./sessions.ts";
import type {
  CognitoVerifiedTokens,
  DiscordVerifiedTokens,
  IdentityProvider,
} from "./provider.ts";

const origin = "https://research.example";
const actor = {
  userId: "f530c136-7fdc-4f8d-9ff4-f73464171b31",
  externalSubject: "cognito:alice",
};
const user = {
  id: actor.userId,
  externalSubject: actor.externalSubject,
  displayName: "Alice",
};
const discordSubject = "discord:9007199254740993" as const;
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function fixture(enabled = true, standalone = false) {
  const canonicalActor = standalone
    ? { ...actor, externalSubject: discordSubject }
    : actor;
  const canonicalUser = {
    ...user,
    externalSubject: canonicalActor.externalSubject,
  };
  let now = 1000;
  let generation = 0;
  let disabled = false;
  let approved = false;
  let username = "alice.discord";
  const revoked = new Set<string>();
  const cognitive = (): CognitoVerifiedTokens => ({
    subject: actor.externalSubject,
    accessToken: "cognito-access",
    refreshToken: "cognito-refresh",
    verifiedEmail: "alice@example.test",
    expiresAtMs: now + 90_000,
  });
  const discordTokens = (): DiscordVerifiedTokens => ({
    provider: "discord",
    subject: discordSubject,
    username,
    accessToken: "discord-access",
    refreshToken: "discord-refresh",
    expiresAtMs: now + 90_000,
  });
  const authorizeUrl: IdentityProvider["authorizeUrl"] = ({
    state,
    challenge,
  }) => "https://idp.example/?" + new URLSearchParams({ state, challenge });
  const provider: IdentityProvider<CognitoVerifiedTokens> = {
    authorizeUrl,
    exchange: vi.fn(async () => cognitive()),
    refresh: vi.fn(async () => cognitive()),
    logoutUrl: () => origin + "/cognito-logout",
    revoke: vi.fn(async () => {}),
  };
  const discord: IdentityProvider<DiscordVerifiedTokens> = {
    authorizeUrl,
    exchange: vi.fn(async () => discordTokens()),
    refresh: vi.fn(async () => discordTokens()),
    logoutUrl: () => origin + "/",
    revoke: vi.fn(async () => {}),
  };
  const catalog = {
    pilotAdmissionClock: async () => generation,
    subjectAdmission: async () => ({ generation, disabled }),
    associateVerifiedMemberEmail: vi.fn(async () => {}),
    findUserByVerifiedSubject: vi.fn(async (subject: string) =>
      subject === canonicalActor.externalSubject ? canonicalUser : undefined,
    ),
    registerVerifiedSubject: vi.fn(async () => canonicalUser),
    readOwnSignInMethods: vi.fn(
      async (candidate: typeof actor, gen: number, key: string) =>
        !disabled &&
        gen === generation &&
        !revoked.has(key) &&
        candidate.userId === canonicalActor.userId &&
        candidate.externalSubject === canonicalActor.externalSubject
          ? {
              emailPassword: !standalone,
              discordUsername: approved ? username : null,
              ...(!standalone ? { verifiedEmail: "alice@example.test" } : {}),
            }
          : undefined,
    ),
    canStartProjects: async () => false,
    revokeBrowserSession: async (key: string) => {
      revoked.add(key);
    },
    isBrowserSessionRevoked: async (key: string) => revoked.has(key),
    resolveDiscordIdentity: vi.fn(
      async (_observation: unknown, clock: number) => {
        if (!approved || disabled || clock < generation)
          throw new AuthenticationError("Not approved");
        return { user: canonicalUser, generation };
      },
    ),
    isDiscordSessionAdmitted: vi.fn(
      async (
        subject: string,
        candidate: typeof actor,
        gen: number,
        key: string,
      ) =>
        approved &&
        !disabled &&
        subject === discordSubject &&
        candidate.userId === actor.userId &&
        candidate.externalSubject === canonicalActor.externalSubject &&
        gen === generation &&
        !revoked.has(key),
    ),
    linkDiscordIdentity: vi.fn(
      async (
        candidate: typeof actor,
        gen: number,
        key: string,
        _obs: unknown,
        held: () => boolean,
      ) => {
        if (
          disabled ||
          gen !== generation ||
          revoked.has(key) ||
          candidate.userId !== actor.userId ||
          !held()
        )
          throw new AuthenticationError("Not approved");
        approved = true;
      },
    ),
  };
  const app = Fastify({
    rewriteUrl: (req) => req.url!.replace(/^\/cloud-api(?=\/)/u, ""),
  });
  apps.push(app);
  const auth = createBrowserAuth({
    publicOrigin: origin,
    trustedProxyPeers: [],
    provider,
    ...(enabled ? { discordProvider: discord } : {}),
    catalog: catalog as unknown as BrowserAuthOptions["catalog"],
    now: () => now,
  });
  auth.routes(app);
  app.get("/api/actor", (request) => auth.authenticate(request));
  app.post("/api/session/register", (request) =>
    auth.register(request, "Cannot create"),
  );
  const request = (
    url: string,
    headers: Record<string, string> = {},
    method: "GET" | "POST" | "HEAD" = "GET",
  ) =>
    app.inject({
      url,
      method,
      headers: { host: "research.example", ...headers },
    });
  const cookie = (
    response: Awaited<ReturnType<typeof request>>,
    name: string,
  ) =>
    response.cookies.find((c) => c.name === name && c.value)
      ? name +
        "=" +
        response.cookies.find((c) => c.name === name && c.value)!.value
      : "";
  async function begin(
    path = "/auth/discord/login",
    headers: Record<string, string> = {},
    method: "GET" | "POST" = "GET",
  ) {
    const response = await request(path, headers, method);
    expect(response.statusCode).toBe(method === "POST" ? 200 : 303);
    const state = new URL(
      method === "POST"
        ? response.json().authorizeUrl
        : response.headers.location!,
    ).searchParams.get("state");
    return { state, binding: cookie(response, loginCookieName(state!)) };
  }
  function callback(
    attempt: Awaited<ReturnType<typeof begin>>,
    params = "code=ok",
    session = "",
    path = "/auth/discord/callback",
  ) {
    return request(path + "?state=" + attempt.state + "&" + params, {
      cookie: [attempt.binding, session].filter(Boolean).join("; "),
    });
  }
  async function login(cognito = false) {
    const begun = await begin(cognito ? "/auth/login" : "/auth/discord/login");
    const response = await callback(
      begun,
      "code=ok",
      "",
      cognito ? "/auth/callback" : "/auth/discord/callback",
    );
    expect(response.statusCode).toBe(303);
    const session = cookie(response, SESSION_COOKIE);
    expect(session).not.toBe("");
    const state = (await request("/api/session", { cookie: session })).json();
    return {
      session,
      state,
      headers: { cookie: session, origin, "x-vera-csrf": state.csrfToken },
    };
  }
  return {
    request,
    cookie,
    begin,
    callback,
    login,
    provider,
    discord,
    catalog,
    approve: () => {
      approved = true;
    },
    advance: (ms: number) => {
      now += ms;
    },
    rename: (name: string) => {
      username = name;
    },
    remove: () => {
      disabled = true;
      generation++;
    },
    regrant: () => {
      disabled = false;
      generation++;
    },
  };
}
describe("1045 server-owned session presentation", () => {
  it("preserves the off response and never reads methods when off", async () => {
    const f = fixture(false);
    const response = await f.request("/api/session");
    expect(response.json()).toEqual({
      authenticated: false,
      registered: false,
    });
    const logged = await f.login(true);
    expect(logged.state).not.toHaveProperty("discordSignInEnabled");
    expect(logged.state).not.toHaveProperty("ownSignInMethods");
    expect(f.catalog.readOwnSignInMethods).not.toHaveBeenCalled();
  });

  it("returns only the current admitted account's methods, not provider credentials", async () => {
    const f = fixture();
    const response = await f.request("/cloud-api/api/session?userId=other");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({
      authenticated: false,
      registered: false,
      discordSignInEnabled: true,
    });
    expect(f.catalog.readOwnSignInMethods).not.toHaveBeenCalled();
    const logged = await f.login(true);
    expect(logged.state).toMatchObject({
      discordSignInEnabled: true,
      ownSignInMethods: {
        emailPassword: true,
        discordUsername: null,
        verifiedEmail: "alice@example.test",
      },
    });
    expect(f.catalog.readOwnSignInMethods).toHaveBeenCalledWith(
      actor,
      0,
      expect.stringMatching(/^[a-f0-9]{64}$/u),
    );
    const spoofed = await f.request(
      "/api/session?userId=other&email=bob%40example.test&subject=cognito%3Abob",
      logged.headers,
    );
    expect(spoofed.headers["cache-control"]).toBe("no-store");
    expect(spoofed.json().ownSignInMethods).toEqual({
      emailPassword: true,
      discordUsername: null,
      verifiedEmail: "alice@example.test",
    });
    expect(JSON.stringify(spoofed.json())).not.toContain("bob@example.test");
    f.approve();
    const linked = await f.login();
    expect(linked.state.ownSignInMethods).toEqual({
      emailPassword: true,
      discordUsername: "alice.discord",
      verifiedEmail: "alice@example.test",
    });
    expect(JSON.stringify(linked.state)).not.toMatch(
      /9007199254740993|discord-access|discord-refresh|cognito:alice/,
    );
    const standalone = fixture(true, true);
    standalone.approve();
    const only = await standalone.login();
    expect(only.state.ownSignInMethods).toEqual({
      emailPassword: false,
      discordUsername: "alice.discord",
    });
    standalone.remove();
    expect(
      (await standalone.request("/api/session", only.headers)).json(),
    ).toEqual({
      authenticated: false,
      registered: false,
      discordSignInEnabled: true,
    });
  });

  it("does not return a projection read across revocation", async () => {
    const f = fixture();
    const logged = await f.login(true);
    f.catalog.readOwnSignInMethods.mockImplementationOnce(async () => {
      f.remove();
      return {
        emailPassword: true,
        discordUsername: "old.name",
        verifiedEmail: "alice@example.test",
      };
    });
    expect((await f.request("/api/session", logged.headers)).json()).toEqual({
      authenticated: false,
      registered: false,
      discordSignInEnabled: true,
    });
  });
});

describe("disabled-by-default Discord browser routes", () => {
  it("does not register any Discord route or call its provider when off", async () => {
    const f = fixture(false);
    for (const prefix of ["", "/cloud-api"]) {
      for (const [path, method] of [
        ["login", "GET"],
        ["link", "POST"],
        ["callback", "GET"],
        ["login", "HEAD"],
      ] as const)
        expect(
          (await f.request(prefix + "/auth/discord/" + path, {}, method))
            .statusCode,
        ).toBe(404);
    }
    expect(f.discord.exchange).not.toHaveBeenCalled();
    expect((await f.login(true)).state.registered).toBe(true);
  });
  it("isolates Discord and Cognito pending bindings and bounds their shared cookie budget", async () => {
    const f = fixture();
    f.approve();
    const cognito = await f.begin("/auth/login");
    const discord = await f.begin("/auth/discord/login", {
      cookie: cognito.binding,
    });
    expect(discord.binding).not.toBe(cognito.binding);
    const both = `${cognito.binding}; ${discord.binding}`;
    const cancelled = await f.callback(
      discord,
      "error=access_denied",
      cognito.binding,
    );
    expect(cancelled.json().error.code).toBe("discord_cancelled");
    expect(
      cancelled.cookies.filter((c) => c.maxAge === 0).map((c) => c.name),
    ).toEqual([loginCookieName(discord.state!)]);
    expect(
      (await f.callback(cognito, "code=ok", discord.binding, "/auth/callback"))
        .statusCode,
    ).toBe(303);
    const fresh = await f.begin();
    const completed = await f.callback(fresh, "code=ok", both);
    expect(completed.statusCode).toBe(303);
    expect(
      completed.cookies.filter((c) => c.maxAge === 0).map((c) => c.name),
    ).toEqual([loginCookieName(fresh.state!)]);
    expect(f.cookie(completed, SESSION_COOKIE)).not.toBe("");
    const names = Array.from({ length: MAX_PENDING_LOGINS }, (_, i) =>
      loginCookieName(`older-${i}`),
    );
    const crowded = names.map((name) => `${name}=${"x".repeat(43)}`).join("; ");
    const next = await f.request("/auth/discord/login", { cookie: crowded });
    expect(next.statusCode).toBe(303);
    expect(
      next.cookies.filter((c) => c.maxAge === 0).map((c) => c.name),
    ).toEqual([names[0]]);
  });
  it("consumes attempts once, binds browser/provider, checks issuer and separates cancellation, outage and expiry", async () => {
    const f = fixture();
    const cancelled = await f.begin();
    expect(
      (await f.callback(cancelled, "error=access_denied")).json().error.code,
    ).toBe("discord_cancelled");
    expect((await f.callback(cancelled)).json().error.code).toBe(
      "discord_invalid",
    );
    const mixed = await f.begin();
    expect(
      (await f.callback(mixed, "code=ok", "", "/auth/callback")).statusCode,
    ).toBe(400);
    expect(f.provider.exchange).not.toHaveBeenCalled();
    const otherProvider = await f.begin("/auth/login");
    expect((await f.callback(otherProvider)).json().error.code).toBe(
      "discord_invalid",
    );
    const malformed = await f.begin();
    expect(
      (await f.callback(malformed, "code=a&code=b")).json().error.code,
    ).toBe("discord_invalid");
    expect((await f.callback(malformed)).json().error.code).toBe(
      "discord_invalid",
    );
    const outage = await f.begin();
    expect(
      (await f.callback(outage, "error=temporarily_unavailable")).json().error
        .code,
    ).toBe("discord_unavailable");

    const wrongIssuer = await f.begin();
    expect(
      (await f.callback(wrongIssuer, "code=ok&iss=https://evil.example")).json()
        .error.code,
    ).toBe("discord_invalid");
    const wrongBinding = await f.begin();
    expect(
      (
        await f.callback({
          ...wrongBinding,
          binding: loginCookieName(wrongBinding.state!) + "=" + "x".repeat(43),
        })
      ).json().error.code,
    ).toBe("discord_invalid");
    const expired = await f.begin();
    f.advance(300_000);
    expect((await f.callback(expired)).json().error.code).toBe(
      "discord_expired",
    );
    expect(f.discord.exchange).not.toHaveBeenCalled();
    vi.mocked(f.discord.exchange).mockRejectedValueOnce(
      new Error("secret token"),
    );
    const unavailable = await f.callback(await f.begin());
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json().error.code).toBe("discord_unavailable");
    expect(unavailable.body).not.toContain("secret token");
  });
  it("denies unknown proof without a session; approved linked proof uses canonical actor and never writes email", async () => {
    const f = fixture();
    const rejected = await f.callback(await f.begin());
    expect(rejected.statusCode).toBe(403);
    expect(rejected.json().error.code).toBe("discord_not_approved");
    expect(f.cookie(rejected, SESSION_COOKIE)).toBe("");
    expect((await f.request("/api/actor")).statusCode).toBe(401);
    expect(
      (await f.request("/api/session/register", { origin }, "POST")).statusCode,
    ).toBe(401);
    expect(f.catalog.registerVerifiedSubject).not.toHaveBeenCalled();
    f.approve();
    const logged = await f.login();
    expect(logged.state.user).toEqual({
      id: actor.userId,
      displayName: "Alice",
    });
    expect(JSON.stringify(logged.state)).not.toContain(discordSubject);
    expect((await f.request("/api/actor", logged.headers)).json()).toEqual(
      actor,
    );
    expect(
      (await f.request("/api/session/register", logged.headers, "POST"))
        .statusCode,
    ).toBe(403);
    expect(f.catalog.associateVerifiedMemberEmail).not.toHaveBeenCalled();
    f.advance(65_000);
    f.rename("new.name");
    expect((await f.request("/api/actor", logged.headers)).statusCode).toBe(
      200,
    );
    expect(f.discord.refresh).toHaveBeenCalledWith(
      "discord-refresh",
      discordSubject,
    );
    expect(f.provider.refresh).not.toHaveBeenCalled();
    expect(f.catalog.resolveDiscordIdentity).toHaveBeenLastCalledWith(
      expect.objectContaining({ username: "new.name" }),
      0,
    );
    f.remove();
    expect((await f.request("/api/actor", logged.headers)).statusCode).toBe(
      401,
    );
    f.regrant();
    expect((await f.request("/api/actor", logged.headers)).statusCode).toBe(
      401,
    );
    const next = await f.login();
    vi.mocked(f.discord.revoke).mockRejectedValueOnce(new Error("outage"));
    expect(
      (await f.request("/auth/logout", next.headers, "POST")).json(),
    ).toEqual({ logoutUrl: origin + "/" });
    expect((await f.request("/api/actor", next.headers)).statusCode).toBe(401);
  });
  it("requires exact origin, CSRF and the same current session to link; consumes the callback", async () => {
    const f = fixture();
    const original = await f.login(true);
    expect(
      (
        await f.request(
          "/auth/discord/link",
          { ...original.headers, origin: "https://evil.example" },
          "POST",
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await f.request(
          "/auth/discord/link",
          { ...original.headers, "x-vera-csrf": "wrong" },
          "POST",
        )
      ).statusCode,
    ).toBe(403);
    const other = await f.login(true);
    const wrong = await f.begin("/auth/discord/link", original.headers, "POST");
    expect((await f.callback(wrong, "code=ok", other.session)).statusCode).toBe(
      403,
    );
    expect(f.discord.exchange).not.toHaveBeenCalled();
    const attempt = await f.begin(
      "/auth/discord/link",
      original.headers,
      "POST",
    );
    const linked = await f.callback(attempt, "code=ok", original.session);
    expect(linked.headers.location).toBe("/?signin=discord_linked");
    expect(f.cookie(linked, SESSION_COOKIE)).toBe("");
    expect(f.catalog.linkDiscordIdentity).toHaveBeenCalledTimes(1);
    expect(
      (await f.callback(attempt, "code=ok", original.session)).statusCode,
    ).toBe(400);
    expect((await f.request("/api/actor", original.headers)).json()).toEqual(
      actor,
    );
    expect((await f.login()).state.user.id).toBe(actor.userId);
    const removed = await f.begin(
      "/auth/discord/link",
      original.headers,
      "POST",
    );
    vi.mocked(f.discord.exchange).mockImplementationOnce(async () => {
      f.remove();
      f.regrant();
      return {
        provider: "discord",
        subject: discordSubject,
        username: "alice.discord",
        accessToken: "a",
        refreshToken: "r",
        expiresAtMs: 999999,
      };
    });
    expect(
      (await f.callback(removed, "code=ok", original.session)).statusCode,
    ).toBe(403);
    expect(f.catalog.linkDiscordIdentity).toHaveBeenCalledTimes(1);
  });
});
