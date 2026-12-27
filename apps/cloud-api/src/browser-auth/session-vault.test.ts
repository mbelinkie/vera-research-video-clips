import type * as FileSystem from "node:fs/promises";
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RefreshRefusedError,
  type IdentityProvider,
  type VerifiedTokens,
  type DiscordVerifiedTokens,
} from "./provider.ts";
import { createBrowserAuth, type BrowserAuthOptions } from "./routes.ts";
import { createFileSessionVault } from "./session-vault.ts";
import { MemorySessionStore } from "./sessions.ts";
import { usageLimits } from "../usage-limits.ts";

const disk = vi.hoisted(() => ({ steps: [] as string[], readOnly: false }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof FileSystem>();
  return {
    ...real,
    async open(...args: Parameters<typeof real.open>) {
      if (disk.readOnly && args[1] === "wx")
        throw Object.assign(new Error("read-only directory"), {
          code: "EACCES",
        });
      const file = await real.open(...args);
      const sync = file.sync.bind(file);
      file.sync = async () => {
        const folder = (await file.stat()).isDirectory();
        disk.steps.push(folder ? "sync folder" : "sync file");
        await sync();
      };
      return file;
    },
    async rm(...args: Parameters<typeof real.rm>) {
      if (disk.readOnly)
        throw Object.assign(new Error("read-only directory"), {
          code: "EACCES",
        });
      await real.rm(...args);
    },
    async rename(...args: Parameters<typeof real.rename>) {
      disk.steps.push("rename");
      await real.rename(...args);
    },
  };
});

const day = 86_400_000;
const roots: string[] = [];
afterEach(async () => {
  disk.readOnly = false;
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
const tokens = (
  subject = "cognito:alice",
  expiresAtMs = 90 * day,
): VerifiedTokens => ({
  subject,
  accessToken: "readable-access",
  refreshToken: "readable-refresh",
  expiresAtMs,
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "vera-sign-ins-"));
  roots.push(root);
  const path = join(root, "sign-ins.enc");
  const clock = { now: 0 };
  const lines: string[] = [];
  const refresh = {
    run: async (): Promise<VerifiedTokens> => tokens(),
    calls: 0,
  };
  const provider: IdentityProvider = {
    authorizeUrl: () => "",
    logoutUrl: () => "",
    exchange: async () => tokens(),
    refresh: async () => {
      refresh.calls++;
      return refresh.run();
    },
    revoke: async () => undefined,
  };
  /** A new store over the same file is what a restart looks like. */
  const start = (keyMaterial = "client-secret") =>
    new MemorySessionStore(
      provider,
      () => clock.now,
      30 * day,
      30 * day,
      1000,
      createFileSessionVault({
        path,
        keyMaterial,
        log: (line) => lines.push(line),
      }),
    );
  return { root, path, clock, lines, refresh, provider, start };
}

describe("sign-ins that survive a restart", () => {
  it("keeps the same browser, account and page token for 30 days", async () => {
    const { clock, start } = await fixture();
    const first = start();
    const { id, session } = first.create(tokens(), 0, 4);
    await first.flush();
    clock.now = 30 * day - 1;
    const again = await start().get(id);
    expect(again).toMatchObject({
      subject: "cognito:alice",
      admissionGeneration: 4,
      csrf: session.csrf,
      createdAtMs: 0,
      memberEmail: session.memberEmail,
    });
    clock.now = 30 * day;
    expect(await start().get(id)).toBeUndefined();
  });

  it("keeps sign-out and removal ended after a restart", async () => {
    const { start } = await fixture();
    const first = start();
    const out = first.create(tokens());
    const removed = first.create(tokens("cognito:bob"), 0, 1);
    const kept = first.create(tokens("cognito:cy"), 0, 1);
    await first.flush();
    await first.invalidate(out.id);
    // No flush: an answered sign-out is already saved.
    expect(await start().get(out.id)).toBeUndefined();
    first.invalidateSubject("cognito:bob", 2);
    await first.flush();
    const next = start();
    expect(await next.get(removed.id)).toBeUndefined();
    expect(await next.get(kept.id)).toBeDefined();
  });

  it("tells the front door, and saves typing on a live connection as activity", async () => {
    const f = await fixture();
    const ended: string[] = [];
    const saved = () =>
      createFileSessionVault({
        path: f.path,
        keyMaterial: "client-secret",
      }).load();
    const store = f.start();
    store.onEnd((key) => ended.push(key));
    const { id, session } = store.create(tokens());
    const other = store.create(tokens("cognito:bob"));
    f.clock.now = 2 * day;
    store.touch(session);
    await store.flush();
    expect(saved()[0]?.lastSeenMs).toBe(2 * day);
    expect(store.known(id)?.csrf).toBe(session.csrf);
    store.invalidateSubject("cognito:bob", 1);
    await store.flush();
    expect(ended).toHaveLength(1);
    expect(saved()).toHaveLength(1);
    expect(f.start().known(other.id)).toBeUndefined();
    expect(f.start().known(id)?.key).toBe(store.known(id)?.key);
  });

  it("keeps a replaced oldest browser signed out after a restart", async () => {
    const { clock, start } = await fixture();
    const first = start();
    const ended: string[] = [];
    first.onEnd((key) => ended.push(key));
    const ids: string[] = [];
    for (let i = 0; i <= usageLimits.signIn.sessionsPerAccount; i++) {
      clock.now++;
      ids.push(first.create(tokens()).id);
    }
    await first.flush();
    expect(ended).toHaveLength(1);
    const next = start();
    expect(await next.get(ids[0]!)).toBeUndefined();
    for (const id of ids.slice(1)) expect(await next.get(id)).toBeDefined();
  });

  it("hides every secret in a file only this user can read", async () => {
    const { root, path, start } = await fixture();
    const store = start();
    const { id, session } = store.create(tokens());
    await store.flush();
    const text = (await readFile(path)).toString("latin1");
    for (const value of [
      id,
      session.csrf,
      "readable-access",
      "readable-refresh",
      "cognito:alice",
    ])
      expect(text).not.toContain(value);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(root)).toEqual(["sign-ins.enc"]);
  });

  it("treats a changed, foreign, shared or linked file as signed out", async () => {
    const { path, lines, start } = await fixture();
    const store = start();
    const { id } = store.create(tokens());
    await store.flush();
    const good = await readFile(path);
    expect(await start("another-secret").get(id)).toBeUndefined();
    for (const at of [0, 10, 30, 40, good.length - 1]) {
      const bad = Buffer.from(good);
      bad[at]! ^= 1;
      await writeFile(path, bad);
      expect(await start().get(id)).toBeUndefined();
    }
    await writeFile(path, good.subarray(0, 20));
    expect(await start().get(id)).toBeUndefined();
    await writeFile(path, good);
    await chmod(path, 0o644);
    expect(await start().get(id)).toBeUndefined();
    await rm(path);
    await writeFile(`${path}.real`, good, { mode: 0o600 });
    await symlink(`${path}.real`, path);
    expect(await start().get(id)).toBeUndefined();
    expect(lines).toHaveLength(9);
    expect(lines.join()).not.toContain("readable");
  });

  it("drops the old file when an ended sign-in cannot be saved", async () => {
    const { root, path, start } = await fixture();
    const store = start();
    const { id } = store.create(tokens());
    await store.flush();
    const vault = createFileSessionVault({
      path,
      keyMaterial: "client-secret",
      log: () => undefined,
    });
    // An unserializable value stands in for a full disk.
    await expect(
      vault.save([{ bad: 1n } as never]).catch(() => "threw"),
    ).resolves.toBeUndefined();
    expect(await readdir(root)).toEqual([]);
    expect(await start().get(id)).toBeUndefined();
  });

  it("makes the replaced file durable before a sign-out is answered", async () => {
    const { start } = await fixture();
    const store = start();
    const { id } = store.create(tokens());
    await store.flush();
    disk.steps.length = 0;
    await store.invalidate(id);
    expect(disk.steps).toEqual(["sync file", "rename", "sync folder"]);
  });

  it("saves refreshed tokens", async () => {
    const { clock, refresh, start } = await fixture();
    const store = start();
    const { id } = store.create(tokens("cognito:alice", 1000));
    clock.now = 2000;
    expect(await store.get(id)).toBeDefined();
    await store.flush();
    expect(await start().get(id)).toBeDefined();
    expect(refresh.calls).toBe(1);
  });
});

describe("a failed token refresh", () => {
  it("keeps the sign-in through a dropped connection, without granting access", async () => {
    const { clock, refresh, start } = await fixture();
    const store = start();
    const { id } = store.create(tokens("cognito:alice", 1000));
    clock.now = 2000;
    const ok = refresh.run;
    refresh.run = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(store.get(id)).rejects.toMatchObject({
      statusCode: 503,
      code: "signin_unavailable",
    });
    refresh.run = ok;
    expect(await store.get(id)).toBeDefined();
  });

  it("ends the sign-in when the identity provider refuses it", async () => {
    const { clock, refresh, start } = await fixture();
    const store = start();
    const { id } = store.create(tokens("cognito:alice", 1000));
    clock.now = 2000;
    refresh.run = async () => {
      throw new RefreshRefusedError();
    };
    expect(await store.get(id)).toBeUndefined();
    await store.flush();
    expect(await start().get(id)).toBeUndefined();
  });

  it("stays signed out if they sign out while the connection is down", async () => {
    const { clock, refresh, start } = await fixture();
    const store = start();
    const { id } = store.create(tokens("cognito:alice", 1000));
    clock.now = 2000;
    let fail!: (error: Error) => void;
    refresh.run = () => new Promise((_, reject) => (fail = reject));
    const reading = store.get(id);
    await store.invalidate(id);
    fail(new TypeError("fetch failed"));
    expect(await reading).toBeUndefined();
  });
});

/** The real routes over one saved file. Booting again is a restart. */
async function httpFixture() {
  const { path, provider } = await fixture();
  const host = "vera.example";
  const clock = { now: Date.now() };
  const idp = { down: false, refreshes: 0 };
  const answer = async <T>(value: T) => {
    if (idp.down) throw new TypeError("fetch failed");
    return value;
  };
  const revoked = new Set<string>();
  const persistence = { unavailable: false };
  const catalog = {
    async revokeBrowserSession(key: string) {
      if (persistence.unavailable) throw new Error("catalog unavailable");
      revoked.add(key);
    },
    async isBrowserSessionRevoked(key: string) {
      if (persistence.unavailable) throw new Error("catalog unavailable");
      return revoked.has(key);
    },
    pilotAdmissionClock: async () => 0,
    subjectAdmission: async () => ({ disabled: false, generation: 0 }),
    associateVerifiedMemberEmail: async () => undefined,
    findUserByVerifiedSubject: async () => ({ id: "u1", displayName: "Al" }),
    canStartProjects: async () => false,
  } as unknown as BrowserAuthOptions["catalog"];
  const boot = () => {
    const app = Fastify();
    createBrowserAuth({
      publicOrigin: `https://${host}`,
      trustedProxyPeers: [],
      provider: {
        ...provider,
        authorizeUrl: ({ state }) => `https://login.example/?state=${state}`,
        exchange: async () => tokens("cognito:alice", clock.now + day),
        refresh: () => {
          idp.refreshes++;
          return answer(tokens("cognito:alice", clock.now + day));
        },
        revoke: () => answer(undefined),
      },
      now: () => clock.now,
      catalog,
      sessionVault: createFileSessionVault({ path, keyMaterial: "secret" }),
    }).routes(app);
    return app;
  };
  type App = ReturnType<typeof boot>;
  const cookies = (response: { headers: Record<string, unknown> }) =>
    [response.headers["set-cookie"]].flat().map(String);
  const signIn = async (app: App) => {
    const login = await app.inject({ url: "/auth/login", headers: { host } });
    const state = new URL(String(login.headers.location)).searchParams.get(
      "state",
    );
    const back = await app.inject({
      url: `/auth/callback?code=abc&state=${state}`,
      headers: { host, cookie: cookies(login)[0]!.split(";")[0]! },
    });
    const session = cookies(back).find((value) =>
      value.startsWith("__Host-vera_session="),
    )!;
    expect(session).toContain("Max-Age=2592000");
    return session.split(";")[0]!;
  };
  const read = (app: App, cookie: string) =>
    app.inject({ url: "/api/session", headers: { host, cookie } });
  const signOut = (app: App, cookie: string, csrf?: string, from = host) =>
    app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: {
        host,
        cookie,
        origin: `https://${from}`,
        ...(csrf === undefined ? {} : { "x-vera-csrf": csrf }),
      },
    });
  return {
    boot,
    clock,
    idp,
    cookies,
    signIn,
    read,
    signOut,
    path,
    persistence,
  };
}
const signedOut = { authenticated: false, registered: false };

it("keeps a real browser signed in when the API restarts", async () => {
  const { boot, signIn, read, signOut } = await httpFixture();
  const first = boot();
  const cookie = await signIn(first);
  const before = (await read(first, cookie)).json();
  expect(before).toMatchObject({ authenticated: true, registered: true });
  await first.close();
  const second = boot();
  expect((await read(second, cookie)).json()).toEqual(before);
  const out = await signOut(second, cookie, before.csrfToken);
  expect(out.statusCode).toBe(200);
  await second.close();
  const third = boot();
  expect((await read(third, cookie)).json()).toEqual(signedOut);
  await third.close();
});

it("signs out for good while the identity provider is unreachable", async () => {
  const { boot, clock, idp, cookies, signIn, read, signOut } =
    await httpFixture();
  const first = boot();
  const cookie = await signIn(first);
  const { csrfToken } = (await read(first, cookie)).json();
  clock.now += day;
  idp.down = true;
  // The renewal is due and failing, as the browser would see it.
  expect((await read(first, cookie)).statusCode).toBe(503);

  // A forged sign-out is still refused, and ends nothing.
  for (const forged of [
    await signOut(first, cookie),
    await signOut(first, cookie, "a".repeat(43)),
    await signOut(first, cookie, csrfToken, "evil.example"),
  ])
    expect(forged.statusCode).toBe(403);
  expect((await read(first, cookie)).statusCode).toBe(503);

  const asked = idp.refreshes;
  const out = await signOut(first, cookie, csrfToken);
  expect(out.statusCode).toBe(200);
  expect(idp.refreshes).toBe(asked);
  expect(cookies(out)).toContainEqual(
    expect.stringMatching(/^__Host-vera_session=;.*Max-Age=0$/u),
  );

  idp.down = false;
  expect((await read(first, cookie)).json()).toEqual(signedOut);
  // Saved before it was answered: no flush, and the next start agrees.
  const second = boot();
  expect((await read(second, cookie)).json()).toEqual(signedOut);
  expect((await signOut(second, cookie, csrfToken)).statusCode).toBe(401);
  await first.close();
  await second.close();
});

it("refuses a signed-out cookie after restart even when the old vault cannot be changed", async () => {
  const { boot, signIn, read, signOut, path } = await httpFixture();
  const first = boot();
  const cookie = await signIn(first);
  const other = await signIn(first);
  const { csrfToken } = (await read(first, cookie)).json();
  const old = await readFile(path);
  disk.readOnly = true;
  expect((await signOut(first, cookie, csrfToken)).statusCode).toBe(200);
  expect(await readFile(path)).toEqual(old);
  await first.close();
  const restarted = boot();
  expect((await read(restarted, cookie)).json()).toEqual(signedOut);
  expect((await read(restarted, other)).json()).toMatchObject({
    authenticated: true,
  });
  await restarted.close();
});

it("does not report success or clear cookies when durable revocation is unavailable", async () => {
  const { boot, signIn, read, signOut, cookies, persistence } =
    await httpFixture();
  const app = boot();
  const cookie = await signIn(app);
  const { csrfToken } = (await read(app, cookie)).json();
  disk.readOnly = true;
  persistence.unavailable = true;
  const refused = await signOut(app, cookie, csrfToken);
  expect(refused.statusCode).toBe(503);
  expect(cookies(refused)).not.toContainEqual(
    expect.stringMatching(/^__Host-vera_session=/u),
  );
  expect((await read(app, cookie)).statusCode).toBe(503);
  persistence.unavailable = false;
  expect((await signOut(app, cookie, csrfToken)).statusCode).toBe(200);
  await app.close();
  const restarted = boot();
  expect((await read(restarted, cookie)).json()).toEqual(signedOut);
  await restarted.close();
});

it("restores mixed provider sessions without merging email and discards Discord authority when switched off", async () => {
  const { path, provider, clock } = await fixture();
  const actor = {
    userId: "f530c136-7fdc-4f8d-9ff4-f73464171b31",
    externalSubject: "cognito:alice",
  };
  const discordToken: DiscordVerifiedTokens = {
    provider: "discord",
    subject: "discord:9007199254740993",
    username: "alice.discord",
    accessToken: "discord-private-access",
    refreshToken: "discord-private-refresh",
    expiresAtMs: 90 * day,
  };
  const discordProvider: IdentityProvider<DiscordVerifiedTokens> = {
    authorizeUrl: () => "",
    logoutUrl: () => "/",
    exchange: async () => discordToken,
    refresh: async () => discordToken,
    revoke: vi.fn(async () => {}),
  };
  const boot = (enabled: boolean) =>
    new MemorySessionStore(
      provider,
      () => clock.now,
      30 * day,
      30 * day,
      1000,
      createFileSessionVault({ path, keyMaterial: "mixed-fixture" }),
      undefined,
      enabled ? discordProvider : undefined,
    );
  const initial = boot(true);
  const cognito = initial.create(
    {
      subject: actor.externalSubject,
      accessToken: "cognito-private",
      refreshToken: "cognito-refresh",
      expiresAtMs: 90 * day,
      verifiedEmail: "alice@example.test",
    },
    1,
    4,
  );
  const discord = initial.create(discordToken, 2, 4, actor);
  await initial.flush();
  const restarted = boot(true);
  expect(await restarted.get(discord.id)).toMatchObject({
    subject: actor.externalSubject,
    canonicalUserId: actor.userId,
    tokens: { subject: discordToken.subject, provider: "discord" },
    memberEmail: { email: null },
  });
  expect((await restarted.get(cognito.id))?.memberEmail.email).toBe(
    "alice@example.test",
  );
  const disabled = boot(false);
  expect(await disabled.get(discord.id)).toBeUndefined();
  expect(await disabled.get(cognito.id)).toBeDefined();
  await disabled.flush();
  expect(await boot(true).get(discord.id)).toBeUndefined();
});
