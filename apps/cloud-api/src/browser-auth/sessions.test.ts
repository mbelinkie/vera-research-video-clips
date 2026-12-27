import { describe, expect, it } from "vitest";
import {
  cookieHeader,
  readCookie,
  SESSION_COOKIE,
  MemorySessionStore,
} from "./sessions.ts";
import type {
  IdentityProvider,
  CognitoVerifiedTokens,
  DiscordVerifiedTokens,
  VerifiedTokens,
} from "./provider.ts";

const token = (
  subject: string,
  expiresAtMs: number,
): CognitoVerifiedTokens => ({
  subject,
  accessToken: "server-only",
  refreshToken: "server-only-refresh",
  expiresAtMs,
});
const provider = (
  refresher: (refresh: string, subject: string) => Promise<VerifiedTokens>,
  revoked: string[] = [],
): IdentityProvider => ({
  authorizeUrl: () => "https://login.example/auth",
  logoutUrl: () => "https://login.example/logout",
  exchange: async () => token("cognito:alice", 100000),
  refresh: refresher,
  revoke: async (value) => {
    revoked.push(value);
  },
});
describe("opaque browser sessions", () => {
  it("replaces one account's oldest browser instead of filling shared capacity", async () => {
    let now = 0;
    const revoked: string[] = [];
    const store = new MemorySessionStore(
      provider(async () => token("cognito:alice", 1e9), revoked),
      () => now,
      1e8,
      1e9,
      4,
      undefined,
      2,
    );
    const bob = store.create(token("cognito:bob", 1e9));
    const alice = [];
    for (let i = 0; i < 10; i++) {
      now++;
      alice.push(store.create(token("cognito:alice", 1e9)));
    }
    expect(await store.get(bob.id)).toBe(bob.session);
    expect(await store.get(alice[7]!.id)).toBeUndefined();
    expect(alice[7]!.session.revoked).toBe(true);
    expect(await store.get(alice[8]!.id)).toBeDefined();
    expect(await store.get(alice[9]!.id)).toBeDefined();
    expect(revoked).toHaveLength(8);
    store.create(token("cognito:carol", 1e9));
  });
  it("uses host-only Secure HttpOnly cookies and rejects cookie ambiguity", () => {
    expect(cookieHeader(SESSION_COOKIE, "secret")).toContain(
      "Secure; HttpOnly; SameSite=Lax",
    );
    expect(cookieHeader(SESSION_COOKIE, "secret")).not.toContain("Domain=");
    const value = "x".repeat(43);
    expect(readCookie(`${SESSION_COOKIE}=${value}`, SESSION_COOKIE)).toBe(
      value,
    );
    expect(
      readCookie(
        `${SESSION_COOKIE}=${value}; ${SESSION_COOKIE}=${value}`,
        SESSION_COOKIE,
      ),
    ).toBeUndefined();
    expect(
      readCookie(
        `${SESSION_COOKIE}=; ${SESSION_COOKIE}=${value}`,
        SESSION_COOKIE,
      ),
    ).toBeUndefined();
  });
  it("expires at idle and absolute bounds, and logout invalidates instantly", async () => {
    let now = 0;
    const revoked: string[] = [];
    const store = new MemorySessionStore(
      provider(async () => token("cognito:alice", 100000), revoked),
      () => now,
      1_000,
      3_000,
    );
    const first = store.create(token("cognito:alice", 100000));
    expect((await store.get(first.id))?.subject).toBe("cognito:alice");
    now = 999;
    expect(await store.get(first.id)).toBeDefined();
    now = 1999;
    expect(await store.get(first.id)).toBeUndefined();
    now = 2000;
    const next = store.create(token("cognito:alice", 100000));
    await store.invalidate(next.id);
    expect(await store.get(next.id)).toBeUndefined();
    expect(revoked).toEqual(["server-only-refresh"]);
  });
  it("does not keep idle sessions alive through background status polling", async () => {
    let now = 0;
    const store = new MemorySessionStore(
      provider(async () => token("cognito:alice", 100000)),
      () => now,
      1000,
      10000,
    );
    const { id } = store.create(token("cognito:alice", 100000));
    now = 900;
    expect(await store.get(id, false)).toBeDefined();
    now = 1000;
    expect(await store.get(id, false)).toBeUndefined();
  });
  it("supersedes older registration evidence only for the same subject", () => {
    const store = new MemorySessionStore(
      provider(async () => token("cognito:alice", 100000)),
      () => 0,
    );
    const first = store.create(
      { ...token("cognito:alice", 100000), verifiedEmail: "old@example.com" },
      5,
    );
    const other = store.create(
      { ...token("cognito:bob", 100000), verifiedEmail: "bob@example.com" },
      5,
    );
    store.create(token("cognito:alice", 100000), 10);
    expect(first.session.memberEmail).toEqual({
      email: null,
      observedAt: new Date(10),
    });
    expect(other.session.memberEmail.email).toBe("bob@example.com");
    const late = store.create(
      { ...token("cognito:alice", 100000), verifiedEmail: "old@example.com" },
      7,
    );
    expect(late.session.memberEmail).toEqual(first.session.memberEmail);
  });

  it("single-flights refresh and fails closed on changed identity", async () => {
    let now = 0,
      calls = 0;
    const store = new MemorySessionStore(
      provider(async () => {
        calls++;
        return token("cognito:alice", 100000);
      }),
      () => now,
      100000,
      200000,
    );
    const { id, session } = store.create(token("cognito:alice", 1000));
    const [first, second] = await Promise.all([store.get(id), store.get(id)]);
    expect(first).toBe(session);
    expect(second).toBe(session);
    expect(calls).toBe(1);
    expect(store.verifyCsrf(session, session.csrf)).toBe(true);
    expect(store.verifyCsrf(session, "forged")).toBe(false);
    const bad = new MemorySessionStore(
      provider(async () => token("cognito:bob", 100000)),
      () => now,
    );
    const misbound = bad.create(token("cognito:alice", 1000));
    expect(await bad.get(misbound.id)).toBeUndefined();
  });
});

it("revokes every older session of one subject, including a refresh in flight, not a new generation", async () => {
  let finish!: (tokens: VerifiedTokens) => void;
  const store = new MemorySessionStore(
    provider(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    ),
    () => 0,
  );
  const alice = store.create(token("cognito:alice", 1000), 0, 1);
  const second = store.create(token("cognito:alice", 100000), 0, 1);
  const bob = store.create(token("cognito:bob", 100000), 0, 1);
  const refreshing = store.get(alice.id);
  store.invalidateSubject("cognito:alice", 2);
  const fresh = store.create(token("cognito:alice", 100000), 0, 3);
  finish(token("cognito:alice", 100000));
  expect(await refreshing).toBeUndefined();
  expect(await store.get(second.id)).toBeUndefined();
  expect(await store.get(bob.id)).toBeDefined();
  expect(await store.get(fresh.id)).toBeDefined();
});

it("uses one canonical account quota across providers and refuses a swapped Discord refresh identity", async () => {
  const actor = {
    userId: "f530c136-7fdc-4f8d-9ff4-f73464171b31",
    externalSubject: "cognito:alice",
  };
  let now = 0;
  const revokedCognito: string[] = [],
    revokedDiscord: string[] = [];
  const discordToken = (expiresAtMs: number): DiscordVerifiedTokens => ({
    provider: "discord",
    subject: "discord:123",
    username: "alice.discord",
    accessToken: "private",
    refreshToken: "discord-refresh",
    expiresAtMs,
  });
  const discord = provider(async (_refresh, subject) => {
    expect(subject).toBe("discord:123");
    return { ...discordToken(100000), subject: "discord:456" };
  }, revokedDiscord);
  const store = new MemorySessionStore(
    provider(async () => token("cognito:alice", 100000), revokedCognito),
    () => now,
    100000,
    200000,
    4,
    undefined,
    2,
    discord,
  );
  const first = store.create({
    ...token("cognito:alice", 100000),
    verifiedEmail: "alice@example.test",
  });
  now++;
  const second = store.create(discordToken(100000), now, 0, actor);
  expect(first.session.memberEmail.email).toBe("alice@example.test");
  expect(second.session.memberEmail.email).toBeNull();
  now++;
  const third = store.create(discordToken(1000), now, 0, actor);
  expect(await store.get(first.id)).toBeUndefined();
  expect(revokedCognito).toEqual(["server-only-refresh"]);
  expect(await store.get(second.id)).toBeDefined();
  expect(await store.get(third.id)).toBeUndefined();
  await store.invalidate(second.id);
  expect(revokedDiscord).toEqual(["discord-refresh"]);
});
