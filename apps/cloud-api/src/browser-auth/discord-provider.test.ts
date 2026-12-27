import { describe, expect, it, vi } from "vitest";

import { beginLogin } from "./flow.ts";
import {
  createDiscordProvider,
  verifiedDiscordIdentity,
} from "./discord-provider.ts";
import { RefreshRefusedError } from "./provider.ts";

const options = {
  clientId: "synthetic-client",
  clientSecret: "synthetic-secret",
  callbackUrl: "https://research.example/cloud-api/auth/discord/callback",
};
const token = {
  access_token: "fake-access",
  refresh_token: "fake-refresh",
  token_type: "Bearer",
  expires_in: 604800,
  scope: "identify",
};
const user = { id: "18446744073709551615", username: "jo.okafor" };
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status });
const fixture = (...responses: Response[]) => {
  const fetcher = vi.fn<typeof fetch>();
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
  const provider = createDiscordProvider(options, {
    fetcher,
    now: () => 10_000,
  });
  return { provider, fetcher };
};
const subject = "discord:18446744073709551615";

describe("Discord identity-only OAuth", () => {
  it("preserves the exact snowflake and only the username, even if email is returned", () => {
    expect(
      verifiedDiscordIdentity({
        ...user,
        email: "private@example.test",
        global_name: "Not the username",
        verified: true,
      }),
    ).toEqual({ subject, username: "jo.okafor" });
    expect(verifiedDiscordIdentity({ id: "1", username: "ab" })).toEqual({
      subject: "discord:1",
      username: "ab",
    });
  });
  it.each([
    0,
    "0",
    "01",
    "18446744073709551616",
    "not-an-id",
    123,
    "-1",
    "1e2",
    " 1",
    "123456789012345678901",
  ])("refuses malformed ID %s without leaking it", (id) => {
    expect(() => verifiedDiscordIdentity({ id, username: "sample" })).toThrow(
      "Discord sign-in is unavailable",
    );
  });
  it.each(["", " ", " x", "x\n", "x\u0000y", "x".repeat(161), null])(
    "refuses malformed username",
    (username) => {
      expect(() => verifiedDiscordIdentity({ ...user, username })).toThrow(
        "Discord sign-in is unavailable",
      );
    },
  );
  it("requests only identify and the existing S256 state, without network calls or nonce", () => {
    const { provider, fetcher } = fixture();
    const login = beginLogin(0, "/");
    const url = new URL(
      provider.authorizeUrl({
        state: login.state,
        challenge: login.challenge,
        nonce: login.pending.nonce,
      }),
    );
    expect(url.origin + url.pathname).toBe(
      "https://discord.com/oauth2/authorize",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: options.clientId,
      response_type: "code",
      redirect_uri: options.callbackUrl,
      scope: "identify",
      code_challenge: login.challenge,
      code_challenge_method: "S256",
      state: login.state,
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(provider.logoutUrl()).toBe("https://research.example/");
  });
  it.each([
    "http://research.example/cloud-api/auth/discord/callback",
    "https://research.example/cloud-api/auth/callback",
    options.callbackUrl + "?x=1",
    "https://fake:pass@research.example/cloud-api/auth/discord/callback",
  ])("rejects nonexact callback %s", (callbackUrl) => {
    expect(() => createDiscordProvider({ ...options, callbackUrl })).toThrow(
      "Discord sign-in is unavailable",
    );
  });
  it("exchanges server-side with confidential client authentication then verifies /users/@me", async () => {
    const { provider, fetcher } = fixture(
      json(token),
      json({ ...user, email: "ignore@example.test" }),
    );
    const login = beginLogin(0, "/");
    expect(
      await provider.exchange(
        "fake-code",
        login.pending.verifier,
        login.pending.nonce,
      ),
    ).toEqual({
      provider: "discord",
      subject,
      username: user.username,
      accessToken: "fake-access",
      refreshToken: "fake-refresh",
      expiresAtMs: 10_000 + 604800_000,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://discord.com/api/v10/oauth2/token");
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      signal: expect.any(AbortSignal),
      headers: {
        authorization:
          "Basic " +
          Buffer.from("synthetic-client:synthetic-secret").toString("base64"),
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
    });
    expect(Object.fromEntries(init!.body as URLSearchParams)).toEqual({
      grant_type: "authorization_code",
      code: "fake-code",
      code_verifier: login.pending.verifier,
      redirect_uri: options.callbackUrl,
    });
    expect(fetcher.mock.calls[1]).toEqual([
      "https://discord.com/api/v10/users/@me",
      {
        method: "GET",
        redirect: "error",
        signal: expect.any(AbortSignal),
        headers: {
          authorization: "Bearer fake-access",
          accept: "application/json",
        },
      },
    ]);
  });
  it("refreshes the same exact identity, preserving rotated tokens and updated username", async () => {
    const { provider, fetcher } = fixture(
      json({ ...token, token_type: "bearer", refresh_token: "rotated" }),
      json({ ...user, username: "new.name" }),
    );
    expect(await provider.refresh("previous", subject)).toMatchObject({
      provider: "discord",
      subject,
      username: "new.name",
      refreshToken: "rotated",
    });
    expect(
      Object.fromEntries(fetcher.mock.calls[0]![1]!.body as URLSearchParams),
    ).toEqual({ grant_type: "refresh_token", refresh_token: "previous" });
    expect(fetcher.mock.calls[1]![0]).toBe(
      "https://discord.com/api/v10/users/@me",
    );
  });
  it("definitively refuses a changed refreshed subject", async () => {
    const { provider } = fixture(json(token), json({ ...user, id: "1" }));
    await expect(provider.refresh("previous", subject)).rejects.toBeInstanceOf(
      RefreshRefusedError,
    );
  });
  it("definitively refuses invalid_grant and an unauthorized userinfo request", async () => {
    const a = fixture(
      json({ error: "invalid_grant", error_description: "must not leak" }, 400),
    );
    await expect(
      a.provider.refresh("previous", subject),
    ).rejects.toBeInstanceOf(RefreshRefusedError);
    const b = fixture(json(token), json({}, 401));
    await expect(
      b.provider.refresh("previous", subject),
    ).rejects.toBeInstanceOf(RefreshRefusedError);
  });
  it.each([
    { scope: "identify email" },
    { scope: "" },
    { scope: undefined },
    { refresh_token: undefined },
    { access_token: "" },
    { access_token: "x\ny" },
    { token_type: "Basic" },
    { expires_in: 0 },
    { expires_in: 31 * 86400 + 1 },
    { expires_in: 1.5 },
    { expires_in: "604800" },
  ])(
    "rejects malformed or over-scoped token before userinfo",
    async (patch) => {
      const { provider, fetcher } = fixture(json({ ...token, ...patch }));
      await expect(
        provider.exchange("code", "verifier", "nonce"),
      ).rejects.toThrow("Discord sign-in is unavailable");
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );
  it("treats outage, malformed userinfo and transport failure as temporary without reflecting secrets", async () => {
    for (const response of [
      json({ error: "fake-secret" }, 429),
      json({ error: "fake-secret" }, 503),
      new Response("fake-secret"),
      new Response("x".repeat(65_537)),
    ]) {
      const { provider } = fixture(response);
      await expect(provider.refresh("previous", subject)).rejects.toThrow(
        /^Discord sign-in is unavailable$/u,
      );
    }
    const malformed = fixture(
      json(token),
      json({ id: "fake-secret", username: "sample" }),
    );
    await expect(
      malformed.provider.refresh("previous", subject),
    ).rejects.toThrow(/^Discord sign-in is unavailable$/u);
    const network = fixture();
    network.fetcher.mockRejectedValueOnce(new Error("fake-secret"));
    await expect(network.provider.refresh("previous", subject)).rejects.toThrow(
      /^Discord sign-in is unavailable$/u,
    );
  });
  it("does not grant an already-expired token after a slow userinfo response", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ ...token, expires_in: 1 }))
      .mockResolvedValueOnce(json(user));
    const now = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(1000);
    const provider = createDiscordProvider(options, { fetcher, now });
    await expect(
      provider.exchange("code", "verifier", "nonce"),
    ).rejects.toThrow("Discord sign-in is unavailable");
  });
  it("revokes on the fixed provider endpoint, never through a browser URL", async () => {
    const { provider, fetcher } = fixture(new Response(null, { status: 204 }));
    await provider.revoke("fake-refresh");
    expect(fetcher.mock.calls[0]![0]).toBe(
      "https://discord.com/api/v10/oauth2/token/revoke",
    );
    expect(fetcher.mock.calls[0]![1]).toMatchObject({
      method: "POST",
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
    expect(
      Object.fromEntries(fetcher.mock.calls[0]![1]!.body as URLSearchParams),
    ).toEqual({ token: "fake-refresh", token_type_hint: "refresh_token" });
    const failed = fixture(json({ error: "fake-secret" }, 503));
    await expect(failed.provider.revoke("fake-refresh")).rejects.toThrow(
      /^Discord sign-in is unavailable$/u,
    );
  });
});
