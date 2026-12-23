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
import { afterEach, describe, expect, it } from "vitest";
import {
  RefreshRefusedError,
  type IdentityProvider,
  type VerifiedTokens,
} from "./provider.ts";
import { createBrowserAuth, type BrowserAuthOptions } from "./routes.ts";
import { createFileSessionVault } from "./session-vault.ts";
import { MemorySessionStore } from "./sessions.ts";

const day = 86_400_000;
const roots: string[] = [];
afterEach(async () => {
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

it("keeps a real browser signed in when the API restarts", async () => {
  const { path, provider } = await fixture();
  const host = "vera.example";
  const catalog = {
    pilotAdmissionClock: async () => 0,
    subjectAdmission: async () => ({ disabled: false, generation: 0 }),
    associateVerifiedMemberEmail: async () => undefined,
    findUserByVerifiedSubject: async () => ({ id: "u1", displayName: "Al" }),
  } as unknown as BrowserAuthOptions["catalog"];
  const boot = () => {
    const app = Fastify();
    createBrowserAuth({
      publicOrigin: `https://${host}`,
      trustedProxyPeers: [],
      provider: {
        ...provider,
        authorizeUrl: ({ state }) => `https://login.example/?state=${state}`,
        exchange: async () => tokens("cognito:alice", Date.now() + day),
      },
      catalog,
      sessionVault: createFileSessionVault({ path, keyMaterial: "secret" }),
    }).routes(app);
    return app;
  };
  const cookies = (response: { headers: Record<string, unknown> }) =>
    [response.headers["set-cookie"]].flat().map(String);
  const first = boot();
  const login = await first.inject({ url: "/auth/login", headers: { host } });
  const state = new URL(String(login.headers.location)).searchParams.get(
    "state",
  );
  const back = await first.inject({
    url: `/auth/callback?code=abc&state=${state}`,
    headers: { host, cookie: cookies(login)[0]!.split(";")[0]! },
  });
  const session = cookies(back).find((value) =>
    value.startsWith("__Host-vera_session="),
  )!;
  expect(session).toContain("Max-Age=2592000");
  const cookie = session.split(";")[0]!;
  const read = async (app: ReturnType<typeof boot>) =>
    (
      await app.inject({ url: "/api/session", headers: { host, cookie } })
    ).json();
  const before = await read(first);
  expect(before).toMatchObject({ authenticated: true, registered: true });
  await first.close();
  const second = boot();
  expect(await read(second)).toEqual(before);
  const out = await second.inject({
    method: "POST",
    url: "/auth/logout",
    headers: {
      host,
      cookie,
      origin: `https://${host}`,
      "x-vera-csrf": before.csrfToken,
    },
  });
  expect(out.statusCode).toBe(200);
  await second.close();
  const third = boot();
  expect(await read(third)).toEqual({
    authenticated: false,
    registered: false,
  });
  await third.close();
});
