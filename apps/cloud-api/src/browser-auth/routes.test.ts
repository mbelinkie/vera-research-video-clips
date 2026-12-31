import { publicClientKey } from "../public-client-limit.ts";
import { UsageControl } from "../usage-control.ts";
import { usageLimits } from "../usage-limits.ts";
import { inviteAndAcceptFixtureMember } from "../../../../tests/fixtures/project-membership.ts";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlannedDowntime } from "../planned-downtime.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  ClipCandidateSchema,
  CreateHostedClipCandidateRequestSchema,
  LibraryItemSchema,
  ProjectMemberRosterEntrySchema,
  PublishedClipEvidenceTracksSchema,
  type TranscriptManifest,
  type YouTubeCaptureDetails,
} from "@research-video/contracts";
import {
  buildClipLanguageEvidence,
  deriveTranscriptSelection,
  normalizeTranscriptFixture,
} from "@research-video/transcript";
import wordFixture from "../../../../tests/fixtures/transcripts/english-word.json" with { type: "json" };
import { runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createCloudApi } from "../app.ts";
import { createOwnerEntry } from "./owner.ts";
import { createBrowserAuth } from "./routes.ts";
import { loginCookieName, SESSION_COOKIE } from "./sessions.ts";
import type {
  IdentityProvider,
  CognitoVerifiedTokens,
  DiscordVerifiedTokens,
} from "./provider.ts";

const apps: ReturnType<typeof createCloudApi>[] = [];
const dbs: PGlite[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});
const origin = "https://research.example";
const codes = ["alice", "bob", "carol", "dana"] as const;
type TestIdentity = (typeof codes)[number];
const names = codes.map(() => randomUUID());
const identitySubject = (code: TestIdentity) =>
  `cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#${names[codes.indexOf(code)]}`;
function identityProvider(
  now: () => number,
  emails: Record<TestIdentity, string | null>,
): IdentityProvider {
  const tokens = (code: TestIdentity): CognitoVerifiedTokens => ({
    ...(emails[code] ? { verifiedEmail: emails[code] } : {}),
    subject: `cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#${names[codes.indexOf(code)]}`,
    accessToken: "hidden",
    refreshToken: "hidden-refresh",
    expiresAtMs: now() + 300000,
  });
  return {
    authorizeUrl({ state, nonce, challenge }) {
      return `https://idp.example/oauth2/authorize?${new URLSearchParams({ state, nonce, code_challenge: challenge, code_challenge_method: "S256", response_type: "code", redirect_uri: `${origin}/cloud-api/auth/callback` })}`;
    },
    logoutUrl() {
      return "https://idp.example/logout";
    },
    async exchange(code) {
      const known = codes.find((candidate) => candidate === code);
      if (!known) throw Error("invalid code");
      return tokens(known);
    },
    async refresh(_refresh, subject) {
      return { ...tokens("alice"), subject };
    },
    async revoke() {},
  };
}
async function setup(
  noticeHome?: string,
  pilotQuota = false,
  sourceLanguage?: string,
  accountCreator = false,
  publicPilot = false,
  smallWriteLimit = false,
  discordEnabled = false,
) {
  let now = 1000;
  const emails: Record<TestIdentity, string | null> = {
    alice: "alice@example.com",
    bob: "bob@example.com",
    carol: "carol@example.com",
    dana: "dana@example.com",
  };
  const db = new PGlite();
  dbs.push(db);
  await runCloudMigrations(db);
  const store = new MemoryTranscriptObjectStore();
  const catalog = new SharedProjectCatalog(
    db,
    store,
    () => new Date(now),
    undefined,
    pilotQuota
      ? {
          producerSubject: `cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#${names[0]}`,
          limits: {
            personOutstanding: 1,
            projectOutstanding: 10,
            personDaily: 10,
            projectDaily: 10,
          },
        }
      : undefined,
  );
  const publicNetwork = publicPilot
    ? publicClientKey(["127.0.0.1"])
    : undefined;
  const auth = createBrowserAuth({
    publicClientKey: publicNetwork,
    ...(accountCreator ? { producerSubject: identitySubject("alice") } : {}),
    publicOrigin: origin,
    trustedProxyPeers: ["127.0.0.1"],
    catalog,
    provider: identityProvider(() => now, emails),
    ...(discordEnabled
      ? {
          discordProvider: {
            authorizeUrl: ({ state }) =>
              "https://discord.example/?state=" + state,
            logoutUrl: () => origin + "/",
            exchange: async (code): Promise<DiscordVerifiedTokens> => ({
              provider: "discord",
              subject: `discord:${code}`,
              username: "test.discord",
              accessToken: "synthetic",
              refreshToken: "synthetic",
              expiresAtMs: now + 300_000,
            }),
            refresh: async (
              _token,
              subject,
            ): Promise<DiscordVerifiedTokens> => ({
              provider: "discord",
              subject: subject as `discord:${string}`,
              username: "test.discord",
              accessToken: "synthetic",
              refreshToken: "synthetic",
              expiresAtMs: now + 300_000,
            }),
            revoke: async () => {},
          },
        }
      : {}),
    now: () => now,
    sessionIdleMs: 1_800_000,
    sessionAbsoluteMs: 28_800_000,
  });
  function makeGateway(people?: readonly string[]) {
    const app = createCloudApi({
      catalog,
      authenticate: (request) => auth.authenticate(request),
      browserAuth: auth,
      ...(people && {
        authoring: {
          port: 1,
          secret: randomBytes(32).toString("base64url"),
          throughTunnel: false,
          sessions: auth.frontDoor,
          people,
        },
      }),
      publicClientKey: publicNetwork,
      ...(smallWriteLimit
        ? {
            usage: new UsageControl(
              {
                ...usageLimits.writes,
                count: { ...usageLimits.writes.count, perPerson: 2 },
              },
              () => now,
            ),
          }
        : {}),
      ...(accountCreator
        ? { accountCreatorSubject: identitySubject("alice") }
        : {}),
      ...(noticeHome
        ? {
            plannedDowntime: new PlannedDowntime(
              noticeHome,
              `cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#${names[0]}`,
              () => now,
            ),
          }
        : {}),
      videoMetadataProvider: {
        resolve: async (videoId) => ({
          videoId,
          title: "Synthetic video",
          ...(sourceLanguage ? { sourceLanguage } : {}),
          ...(pilotQuota && videoId === "QuotaChrome"
            ? { sourceLanguage: "en" }
            : {}),
        }),
      },
    });
    apps.push(app);
    const inject = (options: {
      method: "GET" | "HEAD" | "POST" | "PATCH" | "PUT" | "DELETE";
      url: string;
      headers?: Record<string, string>;
      payload?: object;
    }) =>
      app.inject({
        ...options,
        headers: { host: new URL(origin).host, ...options.headers },
      });
    return { app, inject };
  }
  const { app, inject } = makeGateway();
  async function login(code: TestIdentity) {
    const begun = await inject({
      method: "GET",
      url: "/cloud-api/auth/login?returnTo=%2F",
    });
    expect(begun.statusCode).toBe(303);
    const url = new URL(begun.headers.location as string);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const stateParam = url.searchParams.get("state")!;
    const bindingName = loginCookieName(stateParam);
    const binding = begun.cookies.find(
      (cookie) => cookie.name === bindingName,
    )!.value;
    const callback = `/cloud-api/auth/callback?state=${stateParam}&code=${code}`;
    const completed = await inject({
      method: "GET",
      url: callback,
      headers: { cookie: `${bindingName}=${binding}` },
    });
    expect(completed.statusCode).toBe(303);
    expect(completed.headers.location).toBe("/");
    const session = completed.cookies.find(
      (cookie) => cookie.name === SESSION_COOKIE,
    )!;
    expect(session).toMatchObject({
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
    });
    expect(session.domain).toBeUndefined();
    const cookie = `${SESSION_COOKIE}=${session.value}`;
    const state = (
      await inject({
        method: "GET",
        url: "/cloud-api/api/session",
        headers: { cookie },
      })
    ).json<{
      csrfToken: string;
      registered: boolean;
      user: { id: string } | null;
    }>();
    return { cookie, csrf: state.csrfToken, callback, state };
  }
  return {
    app,
    db,
    catalog,
    store,
    emails,
    login,
    inject,
    makeGateway,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

it("1191 projects the registered account rather than a subject or claimed identity, and retains API mutation checks", async () => {
  const { login, inject, makeGateway } = await setup();
  const alice = await login("alice");
  const bob = await login("bob");
  const headers = (who: typeof alice) => ({
    cookie: who.cookie,
    origin,
    "x-vera-csrf": who.csrf,
  });
  const register = async (who: typeof alice, displayName: string) => {
    const result = await inject({
      method: "POST",
      url: "/cloud-api/api/session/register",
      headers: headers(who),
      payload: { displayName },
    });
    expect(result.statusCode).toBe(200);
    return result.json<{ id: string }>().id;
  };
  const aliceId = await register(alice, "Alice");
  await register(bob, "Bob");
  const named = makeGateway([aliceId]).inject;
  const session = (who: typeof alice) =>
    named({
      method: "GET",
      url: "/cloud-api/api/session",
      headers: { ...headers(who), "x-user-id": aliceId },
    });
  expect((await session(alice)).json()).toMatchObject({
    authoringGated: false,
    namedAuthoringAccess: true,
    user: { id: aliceId },
  });
  const other = await session(bob);
  expect(other.json()).toMatchObject({ authoringGated: true });
  expect(other.json()).not.toHaveProperty("namedAuthoringAccess");
  expect(
    (
      await inject({
        method: "GET",
        url: "/cloud-api/api/session",
        headers: headers(alice),
      })
    ).json(),
  ).not.toHaveProperty("namedAuthoringAccess");
  expect(other.body).not.toContain(aliceId);
  const report = (h: Record<string, string>) =>
    named({
      method: "POST",
      url: "/cloud-api/api/problem-reports",
      headers: h,
      payload: {},
    });
  for (const h of [
    { origin, "x-vera-csrf": "x" },
    { ...headers(bob), "x-user-id": aliceId },
  ]) {
    const refused = await report(h);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe("authoring_not_available");
  }
  for (const h of [
    { ...headers(alice), "x-vera-csrf": "x" },
    { ...headers(alice), origin: "https://other.example" },
    { ...headers(alice), host: "other.example" },
  ]) {
    const refused = await report(h);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).not.toBe("authoring_not_available");
  }
  const logout = await named({
    method: "POST",
    url: "/cloud-api/auth/logout",
    headers: headers(alice),
  });
  expect(logout.statusCode).toBe(200);
  expect((await session(alice)).json()).toMatchObject({
    authenticated: false,
    registered: false,
  });
  expect((await report(headers(alice))).json().error.code).toBe(
    "authoring_not_available",
  );
});

it("disables by-reference registration and Relink in the pilot while rejecting bearer credentials", async () => {
  const { login, inject } = await setup();
  const alice = await login("alice");
  const headers = { cookie: alice.cookie, origin, "x-vera-csrf": alice.csrf };
  expect(
    (
      await inject({
        method: "POST",
        url: "/cloud-api/api/session/register",
        headers,
        payload: { displayName: "Alice" },
      })
    ).statusCode,
  ).toBe(200);
  const project = await inject({
    method: "POST",
    url: "/cloud-api/api/projects",
    headers,
    payload: { name: "Local files pilot" },
  });
  expect(project.statusCode).toBe(201);
  const path = `/api/projects/${project.json<{ id: string }>().id}`;
  const preflightUrl = "/cloud-api" + path + "/source-write-access";
  const errorCode = "local_files_unavailable_in_pilot";
  const preflight = await inject({
    method: "HEAD",
    url: preflightUrl,
    headers,
  });
  expect(preflight.statusCode).toBe(403);
  expect(preflight.headers["x-vera-error-code"]).toBe(errorCode);
  expect(preflight.body).toBe("");

  const sha256 = "a".repeat(64);
  const requests = [
    { url: "/cloud-api" + path + "/local-files", payload: {} },
    {
      url:
        "/cloud-api" + path + `/local-files/${randomUUID()}/display-dimensions`,
      payload: {},
    },
    {
      url: "/cloud-api/local-agent" + path + "/local-files/native-selection",
      payload: { path: "/synthetic/original.png" },
    },
    {
      url: "/cloud-api/local-agent" + path + "/local-files/native-selection",
      payload: { path: "/synthetic/original.png", sourceId: randomUUID() },
    },
    {
      url: "/cloud-api" + path + "/audio/from-file",
      payload: {
        title: "Audio original",
        durationMs: 1000,
        peaks: Array.from({ length: 256 }, () => 0),
        originalSha256: sha256,
        localFile: { sha256, format: "wav", byteSize: 4096 },
        idempotencyKey: randomUUID(),
        previewBase64: "AAAA",
      },
    },
  ];
  for (const { url, payload } of requests) {
    const result = await inject({ method: "POST", url, headers, payload });
    expect(result.statusCode, result.body).toBe(403);
    expect(result.json()).toMatchObject({
      error: {
        code: errorCode,
        message: expect.stringContaining("unavailable in the pilot"),
      },
    });
  }
  const bearerHeaders = { ...headers, authorization: "Bearer ignored" };
  expect(
    (
      await inject({
        method: "HEAD",
        url: preflightUrl,
        headers: bearerHeaders,
      })
    ).statusCode,
  ).toBe(401);
  expect(
    (
      await inject({
        method: "POST",
        ...requests[0]!,
        headers: bearerHeaders,
      })
    ).statusCode,
  ).toBe(401);
});

it("applies every route rule to the route that answers, not to how it was written", async () => {
  const { login, inject } = await setup();
  const { cookie, csrf } = await login("alice");
  for (const prefix of [
    "/api",
    "/%61pi",
    "/cloud-api/api",
    "/cloud-api/%61pi",
  ]) {
    const post = (path: string, headers: Record<string, string>) =>
      inject({
        method: "POST",
        url: prefix + path,
        headers: { cookie, ...headers },
        payload: { displayName: "Alice" },
      });
    const good = { origin, "x-vera-csrf": csrf };
    expect((await post("/session/register", {})).statusCode, prefix).toBe(403);
    expect(
      (
        await post("/session/register", {
          ...good,
          origin: "https://evil.example",
        })
      ).statusCode,
    ).toBe(403);
    expect((await post("/session/register", { origin })).statusCode).toBe(403);
    expect((await post("/session/register", good)).statusCode).toBe(200);
    // A browser login is never worker authority.
    expect((await post("/transcription-jobs/claim", good)).statusCode).toBe(
      404,
    );
  }
});

describe("browser BFF and catalog authorization", () => {
  it("#307 stale email verification gives truthful retry guidance without sending an invitation", async () => {
    const { login, inject, db } = await setup(
      undefined,
      false,
      undefined,
      true,
    );
    const alice = await login("alice");
    const bob = await login("bob");
    const post = (actor: typeof alice, path: string, payload: object) =>
      inject({
        method: "POST",
        url: `/cloud-api/api${path}`,
        headers: { cookie: actor.cookie, origin, "x-vera-csrf": actor.csrf },
        payload,
      });
    expect(
      (await post(alice, "/session/register", { displayName: "Alice" }))
        .statusCode,
    ).toBe(200);
    expect(
      (await post(bob, "/session/register", { displayName: "Bob" })).statusCode,
    ).toBe(200);
    const project = (
      await post(alice, "/projects", {
        name: "Stale verification",
        kind: "personal",
      })
    ).json<{ id: string }>();
    await db.query(
      "UPDATE verified_member_emails SET observed_at = $1 WHERE email = $2",
      ["1969-12-30T00:00:00.000Z", "bob@example.com"],
    );
    const request = {
      email: "bob@example.com",
      role: "editor",
      idempotencyKey: randomUUID(),
    };
    const stale = await post(
      alice,
      `/projects/${project.id}/members/by-email`,
      request,
    );
    expect(stale.statusCode).toBe(404);
    expect(stale.json()).toEqual({
      error: {
        code: "member_account_unavailable",
        retryable: false,
        message:
          "The email address needs to be verified again before an invitation can be sent. Ask the recipient to sign in to VERA, then invite again.",
      },
    });
    expect(
      (
        await inject({
          method: "GET",
          url: `/cloud-api/api/projects/${project.id}/invitations`,
          headers: { cookie: alice.cookie },
        })
      ).json(),
    ).toEqual([]);
    await login("bob");
    expect(
      (await post(alice, `/projects/${project.id}/members/by-email`, request))
        .statusCode,
    ).toBe(201);
  });

  it("lets the configured Producer save their first profile in public mode", async () => {
    const { db, login, inject } = await setup(
      undefined,
      false,
      undefined,
      true,
      true,
    );
    expect((await db.query("SELECT id FROM users")).rows).toEqual([]);
    const producer = await login("alice");
    expect(producer.state).toMatchObject({ registered: false, user: null });
    expect((await db.query("SELECT id FROM users")).rows).toEqual([]);
    const saved = await inject({
      method: "POST",
      url: "/cloud-api/api/session/register",
      headers: {
        cookie: producer.cookie,
        origin,
        "x-vera-csrf": producer.csrf,
      },
      payload: { displayName: "Producer" },
    });
    expect(saved.statusCode).toBe(200);
    const { id } = saved.json<{ id: string }>();
    expect((await login("alice")).state).toMatchObject({
      registered: true,
      user: { id },
    });
  });

  it("#307 a public People-panel invitee completes their recorded profile", async () => {
    const { catalog, login, inject } = await setup(
      undefined,
      false,
      undefined,
      false,
      true,
    );
    const producerSubject = identitySubject("alice");
    const subject = identitySubject("bob");
    const producer = await catalog.registerVerifiedSubject(
      producerSubject,
      "Producer",
      { email: null, observedAt: new Date() },
    );
    const project = await catalog.createProject(
      { userId: producer.id, externalSubject: producerSubject },
      { name: "Pilot" },
    );
    const initial = await catalog.pilotPeopleState(
      producerSubject,
      project.id,
      subject,
    );
    const grant = await catalog.changePilotPerson({
      producerSubject,
      projectId: project.id,
      subject,
      expectedRevision: initial.revision,
      action: "grant",
      role: "researcher",
    });
    const guest = await login("bob");
    expect(guest.state).toMatchObject({ registered: false, user: null });
    const headers = { cookie: guest.cookie, origin, "x-vera-csrf": guest.csrf };
    const register = (displayName: string) =>
      inject({
        method: "POST",
        url: "/cloud-api/api/session/register",
        headers,
        payload: { displayName },
      });
    expect((await register("   ")).statusCode).toBe(400);
    await expect(
      catalog.registerVerifiedSubject(
        identitySubject("carol"),
        "Awaiting Approval",
        { email: null, observedAt: new Date() },
        0,
        { requireAdmission: true },
      ),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(
      await catalog.findUserByVerifiedSubject(identitySubject("carol")),
    ).toBeUndefined();
    const saveProfile = vi.spyOn(catalog, "registerVerifiedSubject");
    const saved = await register("  Guest Name  ");
    expect(saveProfile).toHaveBeenCalledWith(
      subject,
      "Guest Name",
      expect.anything(),
      expect.any(Number),
      { requireAdmission: true },
    );
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      id: grant.userId,
      displayName: "Guest Name",
    });
    const returning = await login("bob");
    expect(returning.state).toMatchObject({
      registered: true,
      user: { id: grant.userId, displayName: "Guest Name" },
    });
    expect(
      (
        await inject({
          method: "GET",
          url: "/cloud-api/api/projects",
          headers: { cookie: returning.cookie },
        })
      ).json(),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: project.id })]),
    );
  });

  it("limits pending email invitations to Producers and available registered verified addresses", async () => {
    const { login, emails, inject, advance } = await setup(
      undefined,
      false,
      undefined,
      true,
    );
    const alice = await login("alice");
    const bob = await login("bob");
    const post = (session: typeof alice, path: string, payload: object) =>
      inject({
        method: "POST",
        url: "/cloud-api/api" + path,
        headers: {
          cookie: session.cookie,
          origin,
          "x-vera-csrf": session.csrf,
        },
        payload,
      });
    const register = (session: typeof alice, displayName: string) =>
      post(session, "/session/register", { displayName });
    expect((await register(alice, "Alice")).statusCode).toBe(200);
    const project = (
      await post(alice, "/projects", { name: "Email proof", kind: "personal" })
    ).json<{ id: string }>();
    const base = `/projects/${project.id}`;
    const grant = (session: typeof alice, email: string, role = "editor") =>
      post(session, base + "/members/by-email", {
        email,
        role,
        idempotencyKey: randomUUID(),
      });
    const read = (session: typeof alice, path: string) =>
      inject({
        method: "GET",
        url: "/cloud-api/api" + base + path,
        headers: { cookie: session.cookie },
      });
    const missing = await grant(alice, "missing@example.com");
    const unregistered = await grant(alice, "bob@example.com");
    expect(missing.statusCode).toBe(404);
    const refusal = (email: string) => ({
      error: {
        code: "member_account_unavailable",
        retryable: false,
        message: `There’s no VERA account for ${email}, so no invitation was sent. Create the account in Amazon Cognito, then invite again.`,
      },
    });
    expect(missing.json()).toEqual(refusal("missing@example.com"));
    expect(unregistered.json()).toEqual(refusal("bob@example.com"));
    expect((await read(alice, "/invitations")).json()).toEqual([]);
    expect(
      (
        await inject({
          method: "GET",
          url: "/cloud-api/api/projects",
          headers: { cookie: alice.cookie },
        })
      ).json(),
    ).toEqual([expect.objectContaining({ id: project.id, kind: "personal" })]);
    expect((await grant(alice, "bob@example.com", "owner")).statusCode).toBe(
      400,
    );
    expect((await register(bob, "Bob")).statusCode).toBe(200);
    expect((await grant(bob, "alice@example.com")).statusCode).toBe(403);
    expect((await read(bob, "/my-membership")).statusCode).toBe(403);
    // Project ownership must not be treated as platform account creation authority.
    const other = (
      await post(bob, "/projects", { name: "Other Producer", kind: "personal" })
    ).json<{ id: string }>();
    const otherRefusal = await post(
      bob,
      `/projects/${other.id}/members/by-email`,
      {
        email: " MISSING@EXAMPLE.COM ",
        role: "editor",
        idempotencyKey: randomUUID(),
      },
    );
    expect(otherRefusal.statusCode).toBe(404);
    expect(otherRefusal.json()).toEqual({
      error: {
        code: "member_account_unavailable",
        retryable: false,
        message:
          "There’s no VERA account for missing@example.com, so no invitation was sent. Only Alice can create VERA accounts. Ask Alice, then invite again.",
      },
    });
    const invited = await grant(alice, "BOB@EXAMPLE.COM");
    expect(invited.statusCode, invited.body).toBe(201);
    const pending = invited.json<{
      id: string;
      version: number;
      state: string;
    }>();
    expect(pending.state).toBe("pending");
    expect((await read(bob, "/my-membership")).statusCode).toBe(403);
    expect(
      (
        await inject({
          method: "PATCH",
          url: "/cloud-api/api/project-invitations/" + pending.id,
          headers: { cookie: bob.cookie, origin, "x-vera-csrf": bob.csrf },
          payload: {
            decision: "accept",
            expectedVersion: pending.version,
            idempotencyKey: randomUUID(),
          },
        })
      ).statusCode,
    ).toBe(200);
    expect((await read(bob, "/my-membership")).json()).toMatchObject({
      membership: { role: "editor" },
    });
    // The roster lets any reader list members, but only Producers
    // receive verified addresses.
    const bobRoster = await read(bob, "/members");
    expect(bobRoster.statusCode).toBe(200);
    expect(bobRoster.body).not.toContain("example.com");
    expect(bobRoster.body).not.toContain("verifiedEmail");
    expect((await grant(bob, "missing@example.com")).statusCode).toBe(403);
    const roster = await read(alice, "/members");
    expect(roster.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          displayName: "Bob",
          verifiedEmail: "bob@example.com",
          role: "editor",
        }),
      ]),
    );
    expect(roster.body).not.toContain("externalSubject");

    // A second subject verified the same address. It cannot implicitly take
    // over the first account's address or receive access for a new project.
    advance(100);
    emails.bob = "alice@example.com";
    const duplicate = await login("bob");
    expect(JSON.stringify(duplicate.state)).not.toContain("alice@example.com");
    expect((await grant(alice, "alice@example.com")).json()).toEqual(
      refusal("alice@example.com"),
    );
    advance(100);
    emails.bob = null;
    await login("bob");
    expect((await grant(alice, "bob@example.com")).json()).toEqual(
      refusal("bob@example.com"),
    );
    // A still-valid older session cannot restore the old association.
    expect((await register(bob, "Bob")).statusCode).toBe(200);
    expect((await grant(alice, "bob@example.com")).json()).toEqual(
      refusal("bob@example.com"),
    );

    for (let i = 0; i < 4; i++) {
      expect((await grant(alice, "missing@example.com")).statusCode).toBe(404);
    }
    expect((await grant(alice, "missing@example.com")).statusCode).toBe(429);
  });

  it("#836 names a pending invitation only to Producers and to the person invited", async () => {
    const { login, emails, inject, db, advance } = await setup(
      undefined,
      false,
      undefined,
      true,
    );
    type Session = Awaited<ReturnType<typeof login>>;
    const call = (
      session: Session,
      method: "GET" | "POST" | "PATCH",
      path: string,
      payload?: object,
    ) =>
      inject({
        method,
        url: "/cloud-api/api" + path,
        headers: {
          cookie: session.cookie,
          origin,
          "x-vera-csrf": session.csrf,
        },
        ...(payload ? { payload } : {}),
      });
    const people = {} as Record<"alice" | "bob" | "carol" | "dana", Session>;
    for (const [code, displayName] of [
      ["alice", "Alice Rivera"],
      ["bob", "Bob Chen"],
      ["carol", "Carol Diaz"],
      ["dana", "Dana Evans"],
    ] as const) {
      people[code] = await login(code);
      const saved = await call(people[code], "POST", "/session/register", {
        displayName,
      });
      expect(saved.statusCode, saved.body).toBe(200);
    }
    const { alice, bob, carol, dana } = people;
    const project = (
      await call(alice, "POST", "/projects", { name: "Named invitations" })
    ).json<{ id: string }>();
    const base = `/projects/${project.id}`;
    const invite = async (email: string, role: string) => {
      const sent = await call(alice, "POST", base + "/members/by-email", {
        email,
        role,
        idempotencyKey: randomUUID(),
      });
      expect(sent.statusCode, sent.body).toBe(201);
      // The receipt is stored for replay, so it never carries an address.
      expect(sent.body).not.toContain("example.com");
      return sent.json<{ id: string; version: number }>();
    };
    const join = async (session: Session, email: string, role: string) => {
      const { id, version } = await invite(email, role);
      const accepted = await call(
        session,
        "PATCH",
        `/project-invitations/${id}`,
        {
          decision: "accept",
          expectedVersion: version,
          idempotencyKey: randomUUID(),
        },
      );
      expect(accepted.statusCode).toBe(200);
      expect(accepted.body).not.toContain("example.com");
    };
    await join(bob, "bob@example.com", "administrator");
    await join(carol, "carol@example.com", "editor");
    const list = base + "/invitations?names=1";
    const pendingEmails = async (session: Session, path = list) =>
      (await call(session, "GET", path))
        .json<{ state: string; invitedEmail?: string }[]>()
        .filter((row) => row.state === "pending")
        .map((row) => row.invitedEmail);
    const { id } = await invite(" DANA@example.com ", "viewer");

    // Every Producer reads the address, and only for what is still pending.
    expect(await pendingEmails(alice)).toEqual(["dana@example.com"]);
    expect(await pendingEmails(bob)).toEqual(["dana@example.com"]);
    const producerList = await call(alice, "GET", list);
    expect(producerList.body).not.toContain("bob@example.com");
    expect(producerList.body).not.toContain("carol@example.com");

    // Existing names=1 clients parse a strict nested invitee shape.
    expect(producerList.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id,
          invitee: expect.not.objectContaining({
            displayName: expect.anything(),
          }),
        }),
      ]),
    );
    const expanded = list + "&inviteeNames=1";
    const named = await call(alice, "GET", expanded);
    expect(named.statusCode).toBe(200);
    expect(named.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id,
          invitee: expect.objectContaining({ displayName: "Dana Evans" }),
          invitedEmail: "dana@example.com",
        }),
      ]),
    );
    expect((await call(carol, "GET", expanded)).statusCode).toBe(403);
    expect((await call(dana, "GET", expanded)).statusCode).toBe(403);
    expect(
      (await call(alice, "GET", base + "/invitations?inviteeNames=1")).body,
    ).not.toContain("displayName");

    // The person invited reads the inviter's name, and nobody's address.
    const mine = await call(dana, "GET", "/project-invitations?names=1");
    expect(mine.json()).toEqual([
      expect.objectContaining({
        id,
        inviter: expect.objectContaining({ displayName: "Alice Rivera" }),
      }),
    ]);
    expect(mine.body).not.toContain("example.com");

    // An Editor, and someone outside the project, read neither.
    for (const other of [carol, dana]) {
      const refused = await call(other, "GET", list);
      expect(refused.statusCode).toBe(403);
      expect(refused.body).not.toContain("example.com");
    }
    expect((await call(carol, "GET", base + "/members")).body).not.toContain(
      "example.com",
    );

    // An app that does not ask gets the answer it already understands.
    for (const [session, path] of [
      [alice, base + "/invitations"],
      [dana, "/project-invitations"],
    ] as const) {
      const old = await call(session, "GET", path);
      expect(old.statusCode).toBe(200);
      expect(old.body).not.toMatch(/invitedEmail|displayName|example\.com/u);
    }

    // A Producer made Editor stops reading it at once.
    await db.query(
      "UPDATE project_members SET role = 'editor' WHERE project_id = $1 AND user_id = (SELECT user_id FROM verified_member_emails WHERE email = $2)",
      [project.id, "bob@example.com"],
    );
    expect((await call(bob, "GET", list)).statusCode).toBe(403);

    // The typed address, not whichever one the account has now.
    advance(100);
    emails.dana = "private@example.com";
    await login("dana");
    expect(await pendingEmails(alice)).toEqual([undefined]);

    // Inviting by handle must not turn a handle into an address.
    const other = (
      await call(alice, "POST", "/projects", { name: "By handle" })
    ).json<{ id: string }>();
    const { handle } = (await call(dana, "GET", "/session/profile")).json<{
      handle: string;
    }>();
    const byHandle = await call(
      alice,
      "POST",
      `/projects/${other.id}/invitations`,
      { handle, role: "viewer", idempotencyKey: randomUUID() },
    );
    expect(byHandle.statusCode).toBe(201);
    expect(
      await pendingEmails(alice, `/projects/${other.id}/invitations?names=1`),
    ).toEqual([undefined]);
  });

  it("enforces live Producer authority and protected Owner versions through browser sessions", async () => {
    const { login, inject } = await setup();
    const alice = await login("alice");
    const bob = await login("bob");
    const request = (
      session: typeof alice,
      method: "GET" | "POST" | "PATCH" | "DELETE",
      path: string,
      payload?: object,
    ) =>
      inject({
        method,
        url: "/cloud-api/api" + path,
        headers: {
          cookie: session.cookie,
          origin,
          "x-vera-csrf": session.csrf,
        },
        ...(payload ? { payload } : {}),
      });
    for (const [session, name] of [
      [alice, "Alice"],
      [bob, "Bob"],
    ] as const) {
      expect(
        (
          await request(session, "POST", "/session/register", {
            displayName: name,
          })
        ).statusCode,
      ).toBe(200);
    }
    const created = await request(alice, "POST", "/projects", {
      name: "Protected ownership",
    });
    expect(created.statusCode).toBe(201);
    const base = "/projects/" + created.json<{ id: string }>().id;
    const invited = await request(alice, "POST", base + "/members/by-email", {
      email: "bob@example.com",
      role: "administrator",
      idempotencyKey: randomUUID(),
    });
    expect(invited.statusCode, invited.body).toBe(201);
    const pending = invited.json<{ id: string; version: number }>();
    expect(
      (
        await request(bob, "PATCH", "/project-invitations/" + pending.id, {
          decision: "accept",
          expectedVersion: pending.version,
          idempotencyKey: randomUUID(),
        })
      ).statusCode,
    ).toBe(200);
    const roster = async (session: typeof alice) => {
      const response = await request(session, "GET", base + "/members");
      expect(response.statusCode, response.body).toBe(200);
      return ProjectMemberRosterEntrySchema.array().parse(response.json());
    };
    const initial = await roster(bob);
    const owner = initial.find((row) => row.role === "owner")!;
    const producer = initial.find((row) => row.role === "administrator")!;
    expect(owner.verifiedEmail).toBe("alice@example.com");
    expect(producer.verifiedEmail).toBe("bob@example.com");
    const memberPath = (userId: string) => base + "/members/" + userId;
    const transfer = (
      session: typeof alice,
      targetUserId: string,
      expectedOwnerVersion: number,
      expectedTargetVersion: number,
    ) =>
      request(session, "POST", base + "/members/transfer", {
        targetUserId,
        expectedOwnerVersion,
        expectedTargetVersion,
      });
    expect(
      (
        await request(bob, "PATCH", memberPath(owner.userId), {
          role: "viewer",
          expectedVersion: owner.version,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await request(bob, "DELETE", memberPath(owner.userId), {
          expectedVersion: owner.version,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await transfer(bob, owner.userId, producer.version, owner.version))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await request(alice, "PATCH", memberPath(producer.userId), {
          role: "owner",
          expectedVersion: producer.version,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await request(alice, "PATCH", memberPath(producer.userId), {
          expectedVersion: producer.version,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await request(alice, "POST", base + "/members", {
          userId: producer.userId,
          role: "owner",
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await request(alice, "POST", base + "/members", {
          userId: producer.userId,
          role: "viewer",
        })
      ).statusCode,
    ).toBe(410);
    expect(
      (
        await transfer(
          alice,
          producer.userId,
          owner.version + 1,
          producer.version,
        )
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await transfer(
          alice,
          producer.userId,
          owner.version,
          producer.version + 1,
        )
      ).statusCode,
    ).toBe(409);
    expect(await roster(bob)).toEqual(initial);
    expect(
      (await transfer(alice, producer.userId, owner.version, producer.version))
        .statusCode,
    ).toBe(204);
    const transferred = await roster(alice);
    expect(transferred).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId: producer.userId,
          role: "owner",
        }),
        expect.objectContaining({
          userId: owner.userId,
          role: "administrator",
        }),
      ]),
    );
    // Each change takes the next number from one shared, never-reused counter.
    const versionIn = (
      rows: { userId: string; version: number }[],
      userId: string,
    ) => rows.find((row) => row.userId === userId)!.version;
    const highest = Math.max(owner.version, producer.version);
    const newOwnerVersion = versionIn(transferred, producer.userId);
    expect(newOwnerVersion).toBeGreaterThan(highest);
    expect(versionIn(transferred, owner.userId)).toBeGreaterThan(highest);
    // The same authenticated browser loses management and contact visibility
    // as soon as its stored membership changes; no session refresh is needed.
    let version = versionIn(transferred, owner.userId);
    for (const role of ["editor", "researcher", "viewer"]) {
      expect(
        (
          await request(bob, "PATCH", memberPath(owner.userId), {
            role,
            expectedVersion: version,
          })
        ).statusCode,
      ).toBe(204);
      const reader = await roster(alice);
      const changed = versionIn(reader, owner.userId);
      expect(changed).toBeGreaterThan(version);
      version = changed;
      expect(reader.find((row) => row.userId === owner.userId)).toMatchObject({
        role,
        version,
      });
      expect(reader.every((row) => !Object.hasOwn(row, "verifiedEmail"))).toBe(
        true,
      );
      expect(
        (
          await request(alice, "PATCH", memberPath(owner.userId), {
            role: "administrator",
            expectedVersion: version,
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (await transfer(bob, owner.userId, newOwnerVersion, version))
          .statusCode,
      ).toBe(403);
    }
    expect(
      (
        await request(bob, "DELETE", memberPath(owner.userId), {
          expectedVersion: version - 1,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await request(bob, "DELETE", memberPath(owner.userId), {
          expectedVersion: version,
        })
      ).statusCode,
    ).toBe(204);
    expect((await request(alice, "GET", base + "/members")).statusCode).toBe(
      403,
    );
    expect(await roster(bob)).toEqual([
      expect.objectContaining({
        userId: producer.userId,
        role: "owner",
        version: newOwnerVersion,
      }),
    ]);
  });

  it("binds two invited identities to distinct stable actors and live membership checks", async () => {
    const { db, catalog, login, inject } = await setup();
    const alice = await login("alice");
    expect(alice.state.registered).toBe(false);
    expect(JSON.stringify(alice.state)).not.toContain("cognito:");
    expect(
      (
        await inject({
          method: "POST",
          url: "/cloud-api/api/transcription-jobs/claim",
          headers: { cookie: alice.cookie, origin, "x-vera-csrf": alice.csrf },
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await inject({
          method: "POST",
          url: "/cloud-api/api/transcripts/finalize",
          headers: { cookie: alice.cookie, origin, "x-vera-csrf": alice.csrf },
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await inject({
          method: "POST",
          url: "/cloud-api/local-agent/api/exports",
          headers: { cookie: alice.cookie, origin, "x-vera-csrf": alice.csrf },
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await inject({
          method: "GET",
          url: "/cloud-api/api/projects",
          headers: { cookie: alice.cookie },
        })
      ).statusCode,
    ).toBe(401);
    const post = (
      cookie: string,
      csrf: string,
      url: string,
      payload: object,
      originValue = origin,
    ) =>
      inject({
        method: "POST",
        url,
        headers: { cookie, origin: originValue, "x-vera-csrf": csrf },
        payload,
      });
    expect(
      (
        await post(
          alice.cookie,
          alice.csrf,
          "/cloud-api/api/session/register",
          { displayName: "Alice" },
          "https://evil.example",
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await post(alice.cookie, "forged", "/cloud-api/api/session/register", {
          displayName: "Alice",
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await post(
          alice.cookie,
          alice.csrf,
          "/cloud-api/api/session/register",
          { displayName: "Alice", userId: randomUUID() },
        )
      ).statusCode,
    ).toBe(400);
    const blank = await post(
      alice.cookie,
      alice.csrf,
      "/cloud-api/api/session/register",
      { displayName: "   " },
    );
    expect(blank.statusCode).toBe(400);
    expect(
      (
        await inject({
          method: "GET",
          url: "/cloud-api/api/session",
          headers: { cookie: alice.cookie },
        })
      ).json(),
    ).toMatchObject({ registered: false });
    const registeredA = await post(
      alice.cookie,
      alice.csrf,
      "/cloud-api/api/session/register",
      { displayName: "  Alice  " },
    );
    expect(registeredA.statusCode).toBe(200);
    expect(registeredA.json()).toMatchObject({ displayName: "Alice" });
    const aId = registeredA.json<{ id: string }>().id;
    expect(
      (
        await post(
          alice.cookie,
          alice.csrf,
          "/cloud-api/api/session/register",
          { displayName: "Alice again" },
        )
      ).json<{ id: string }>().id,
    ).toBe(aId);
    const firstProject = await post(
      alice.cookie,
      alice.csrf,
      "/cloud-api/api/projects",
      { name: "Alice project" },
    );
    expect(firstProject.statusCode).toBe(201);
    const projectId = firstProject.json<{ id: string }>().id;
    const bob = await login("bob");
    const [registeredB, concurrentRegistration] = await Promise.all([
      post(bob.cookie, bob.csrf, "/cloud-api/api/session/register", {
        displayName: "Bob",
      }),
      post(bob.cookie, bob.csrf, "/cloud-api/api/session/register", {
        displayName: "Bob concurrent",
      }),
    ]);
    expect(concurrentRegistration.statusCode).toBe(200);
    const bId = registeredB.json<{ id: string }>().id;
    expect(concurrentRegistration.json<{ id: string }>().id).toBe(bId);
    expect(bId).not.toBe(aId);
    expect(
      (
        await inject({
          method: "GET",
          url: "/cloud-api/api/projects",
          headers: { cookie: bob.cookie },
        })
      ).json(),
    ).toEqual([]);
    expect(
      (
        await inject({
          method: "GET",
          url: `/cloud-api/api/projects/${projectId}/clips`,
          headers: { cookie: bob.cookie },
        })
      ).statusCode,
    ).toBe(403);
    await inviteAndAcceptFixtureMember(
      catalog,
      {
        userId: aId,
        externalSubject: (await catalog.findUserByVerifiedSubject(
          `cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#${names[0]}`,
        ))!.externalSubject,
      },
      projectId,
      bId,
      "viewer",
    );
    expect(
      (
        await inject({
          method: "GET",
          url: `/cloud-api/api/projects/${projectId}/clips`,
          headers: { cookie: bob.cookie },
        })
      ).statusCode,
    ).toBe(200);
    await db.query(
      "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
      [projectId, bId],
    );
    expect(
      (
        await inject({
          method: "GET",
          url: `/cloud-api/api/projects/${projectId}/clips`,
          headers: { cookie: bob.cookie },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await inject({
          method: "GET",
          url: "/cloud-api/api/projects",
          headers: {
            authorization: `Bearer ${bId}|anything`,
            cookie: bob.cookie,
          },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await inject({
          method: "GET",
          url: alice.callback,
          headers: { cookie: alice.cookie },
        })
      ).statusCode,
    ).toBe(400);
    const logout = await inject({
      method: "POST",
      url: "/cloud-api/auth/logout",
      headers: { cookie: alice.cookie, origin, "x-vera-csrf": alice.csrf },
    });
    expect(logout.statusCode).toBe(200);
    expect(
      logout.cookies.find((cookie) => cookie.name === SESSION_COOKIE)?.value,
    ).toBe("");
    expect(
      (
        await inject({
          method: "GET",
          url: "/cloud-api/api/session",
          headers: { cookie: alice.cookie },
        })
      ).json(),
    ).toMatchObject({ authenticated: false });
  }, 60_000);
  it.each(["", "?probe=1"])(
    "enforces Origin and CSRF on logout with suffix %j",
    async (suffix) => {
      const { login, inject } = await setup();
      const { cookie, csrf } = await login("alice");
      const url = `/cloud-api/auth/logout${suffix}`;
      const session = () =>
        inject({
          method: "GET",
          url: "/cloud-api/api/session",
          headers: { cookie },
        });
      expect((await session()).json()).toMatchObject({
        authenticated: true,
        csrfToken: csrf,
      });
      const rejectedHeaders: Record<string, string>[] = [
        { origin: "https://evil.example" },
        { origin: "https://evil.example", "x-vera-csrf": csrf },
        { origin },
        { origin, "x-vera-csrf": "wrong" },
      ];
      for (const headers of rejectedHeaders) {
        const rejected = await inject({
          method: "POST",
          url,
          headers: { cookie, ...headers },
        });
        expect(rejected.statusCode).toBe(403);
        expect(rejected.cookies).toEqual([]);
        expect((await session()).json()).toMatchObject({
          authenticated: true,
          csrfToken: csrf,
        });
      }
      const logout = await inject({
        method: "POST",
        url,
        headers: { cookie, origin, "x-vera-csrf": csrf },
      });
      expect(logout.statusCode).toBe(200);
      expect(logout.json()).toEqual({
        logoutUrl: "https://idp.example/logout",
      });
      expect(
        logout.cookies.find((entry) => entry.name === SESSION_COOKIE)?.value,
      ).toBe("");
      expect((await session()).json()).toMatchObject({ authenticated: false });
    },
    60_000,
  );
  it("completes two tabs' sign-ins and signs out against the real catalog", async () => {
    const { inject } = await setup();
    const begin = async (returnTo: string) => {
      const begun = await inject({
        method: "GET",
        url: `/cloud-api/auth/login?returnTo=${encodeURIComponent(returnTo)}`,
      });
      const state = new URL(String(begun.headers.location)).searchParams.get(
        "state",
      );
      return {
        returnTo,
        callback: `/cloud-api/auth/callback?state=${state}&code=alice`,
        cookie: `${begun.cookies[0]!.name}=${begun.cookies[0]!.value}`,
      };
    };
    const first = await begin("/first");
    const second = await begin("/second");
    let cookie = `${first.cookie}; ${second.cookie}`;
    for (const flow of [first, second]) {
      const done = await inject({
        method: "GET",
        url: flow.callback,
        headers: { cookie },
      });
      expect(done.statusCode).toBe(303);
      expect(done.headers.location).toBe(flow.returnTo);
      const session = done.cookies.find((c) => c.name === SESSION_COOKIE)!;
      cookie = `${SESSION_COOKIE}=${session.value}; ${second.cookie}`;
    }
    const session = () =>
      inject({
        method: "GET",
        url: "/cloud-api/api/session",
        headers: { cookie },
      });
    const { authenticated, csrfToken } = (await session()).json<{
      authenticated: boolean;
      csrfToken: string;
    }>();
    expect(authenticated).toBe(true);
    const logout = await inject({
      method: "POST",
      url: "/cloud-api/auth/logout",
      headers: { cookie, origin, "x-vera-csrf": csrfToken },
    });
    expect(logout.statusCode).toBe(200);
    expect((await session()).json()).toMatchObject({ authenticated: false });
  }, 60_000);
  it("rejects wrong callback binding and an expired state even after a login attempt exists", async () => {
    const { login, advance, inject } = await setup();
    const refused = await inject({
      method: "GET",
      url: "/cloud-api/auth/callback?code=private-code&state=bad&returnTo=https://evil.example",
      headers: { accept: "text/html,application/xhtml+xml" },
    });
    expect(refused.statusCode).toBe(303);
    expect(refused.headers.location).toBe("/?signin=failed");
    // An invalid state cannot identify a transaction to clear.
    expect(refused.cookies).toEqual([]);
    expect(refused.body).not.toContain("private-code");
    const jsonRefusal = await inject({
      method: "GET",
      url: "/cloud-api/auth/callback?code=private-code&state=bad",
      headers: { accept: "application/json" },
    });
    expect(jsonRefusal.statusCode).toBe(400);
    expect(jsonRefusal.headers.location).toBeUndefined();
    expect(jsonRefusal.body).not.toContain("private-code");
    const hostileHost = await inject({
      method: "GET",
      url: "/cloud-api/auth/login",
      headers: {
        host: "evil.example",
        "x-forwarded-host": "research.example",
        "x-forwarded-proto": "https",
      },
    });
    expect(hostileHost.statusCode).toBe(403);
    const first = await inject({
      method: "GET",
      url: "/cloud-api/auth/login?returnTo=https://evil.example",
    });
    const uri = new URL(first.headers.location as string);
    const callback = `/cloud-api/auth/callback?code=alice&state=${uri.searchParams.get("state")}`;
    expect(
      (
        await inject({
          method: "GET",
          url: callback,
          headers: { cookie: `${first.cookies[0]!.name}=${"x".repeat(43)}` },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await inject({
          method: "GET",
          url: callback,
          headers: {
            cookie: `${first.cookies[0]!.name}=${first.cookies[0]!.value}`,
          },
        })
      ).statusCode,
    ).toBe(400);
    const fresh = await inject({
      method: "GET",
      url: "/cloud-api/auth/login",
    });
    advance(300000);
    expect(
      (
        await inject({
          method: "GET",
          url: `/cloud-api/auth/callback?code=alice&state=${new URL(fresh.headers.location as string).searchParams.get("state")}`,
          headers: {
            cookie: `${fresh.cookies[0]!.name}=${fresh.cookies[0]!.value}`,
          },
        })
      ).statusCode,
    ).toBe(400);
    expect((await login("alice")).state.registered).toBe(false);
  }, 60_000);
});

it("pairs once with same-origin consent, then queues an attributed video from Chrome with no VERA cookie", async () => {
  const { db, login, inject } = await setup(
    undefined,
    true,
    undefined,
    false,
    true,
  );
  await db.query(
    "INSERT INTO users (id,external_subject,handle,normalized_handle,display_name,profile_pending) VALUES ($1,$2,'alice','alice','Invited member',true)",
    [randomUUID(), identitySubject("alice")],
  );
  const alice = await login("alice");
  const web = { origin, cookie: alice.cookie, "x-vera-csrf": alice.csrf };
  const post = (
    url: string,
    headers: Record<string, string>,
    payload: object = {},
  ) => inject({ method: "POST", url, headers, payload });
  expect(
    (await post("/api/session/register", web, { displayName: "Researcher" }))
      .statusCode,
  ).toBe(200);
  const project = (
    await post("/api/projects", web, { name: "Documentary" })
  ).json<{ id: string }>();
  const captionsOff = await inject({
    method: "PATCH",
    url: "/api/projects/" + project.id + "/settings/source-captions",
    headers: web,
    payload: {
      preferred: false,
      expectedVersion: 1,
      idempotencyKey: "chrome-captions-off",
    },
  });
  expect(captionsOff.statusCode, captionsOff.body).toBe(200);
  const key = randomBytes(32);
  const extOrigin = "chrome-extension://" + "a".repeat(32);
  const client = {
    origin: extOrigin,
    "x-vera-capture-key": key.toString("hex"),
  };
  const projects = "/extension/v1/projects";
  const pair = (
    await post(
      "/extension/v1/pair",
      { origin: extOrigin },
      { digest: createHash("sha256").update(key).digest("hex") },
    )
  ).json();
  expect((await post(projects, client)).statusCode).toBe(401);
  for (const headers of [
    { ...web, origin: extOrigin },
    { ...web, "x-vera-csrf": "wrong" },
  ]) {
    expect(
      (await post("/api/extension-connections", headers, pair)).statusCode,
    ).toBe(403);
  }
  expect(
    (
      await post("/api/extension-connections", web, {
        ...pair,
        code: "invalid",
      })
    ).statusCode,
  ).toBe(400);
  expect((await post("/api/extension-connections", web, pair)).statusCode).toBe(
    200,
  );
  expect((await post("/api/extension-connections", web, pair)).statusCode).toBe(
    403,
  );
  expect((await post(projects, client)).json()).toEqual([
    { id: project.id, name: "Documentary" },
  ]);
  expect(
    (
      await post(projects, {
        ...client,
        origin: "chrome-extension://" + "b".repeat(32),
      })
    ).statusCode,
  ).toBe(401);
  expect(
    (await post(projects, { ...client, cookie: alice.cookie })).statusCode,
  ).toBe(403);
  expect(
    (await post("/api/projects", client, { name: "Not allowed" })).statusCode,
  ).toBe(403);
  const path = projects + "/" + project.id + "/captures";
  const video = {
    kind: "youtube",
    requestId: randomUUID(),
    url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    comment: "01:42 — the camera shows the original sign.",
  };
  const [queued, simultaneous] = await Promise.all([
    post(path, client, video),
    post(path, client, video),
  ]);
  expect(simultaneous.json()).toEqual(queued.json());
  expect(queued.statusCode, queued.body).toBe(201);
  // The pilot's language gate holds the Chrome-queued video until a member
  // confirms its language; the queue is reached through that confirmation.
  expect(queued.json().status).toBe("needs_language_confirmation");
  expect((await post(path, client, video)).json()).toEqual(queued.json());
  expect(
    (await post(path, client, { ...video, comment: "changed" })).statusCode,
  ).toBe(409);
  const read = async (url: string) =>
    (
      await inject({ method: "GET", url, headers: { cookie: alice.cookie } })
    ).json();
  const base = "/api/projects/" + project.id;
  const { items, ...queuedBatch } = await read(
    base + "/transcription-batches/" + queued.json().batchId,
  );
  // The Producer turned source captions off, so the Chrome-queued batch that
  // names no policy must generate rather than prefer existing captions.
  expect(JSON.stringify(queuedBatch)).toContain(
    '"sourcePolicy":"force-generate"',
  );
  expect(items[0].videoComments).toMatchObject([
    { text: video.comment, timecodeMs: null, authorName: "Researcher" },
  ]);
  const commentsPath =
    base + "/sources/" + items[0].catalogVideoId + "/comments";
  const second = {
    ...video,
    requestId: randomUUID(),
    comment: "Interview starts here.",
    timecodeMs: 490012,
  };
  const secondSave = await post(path, client, second);
  // A distinct request that lands on the existing source reports it as reused.
  const reused = { ...queued.json(), sourceDisposition: "reused" };
  expect(secondSave.json()).toEqual(reused);
  expect((await post(path, client, second)).json()).toEqual(reused);
  const timestampOnly = await post(path, client, {
    kind: video.kind,
    url: video.url,
    requestId: randomUUID(),
    timecodeMs: 0,
  });
  expect(timestampOnly.json()).toEqual(reused);
  expect(
    (
      await post(path, client, {
        kind: video.kind,
        url: video.url,
        requestId: randomUUID(),
      })
    ).json(),
  ).toEqual(reused);
  const comments = await read(commentsPath);
  expect(comments).toMatchObject([
    { text: video.comment, timecodeMs: null },
    { text: second.comment, timecodeMs: 490012 },
    { text: null, timecodeMs: 0 },
  ]);
  expect(
    comments.every(
      (comment: { sourceId: string }) =>
        comment.sourceId === items[0].catalogVideoId,
    ),
  ).toBe(true);
  // The catalog fixture clock is fixed at 1970-01-01T00:00:01Z.
  // Ordinary (non-offline) submissions retain the database clock.
  expect(
    comments.every(
      (comment: { createdAt: string }) => Date.parse(comment.createdAt) > 1000,
    ),
  ).toBe(true);
  expect(await read(commentsPath + "?offset=2")).toEqual(comments.slice(2));
  const videoPath = base + "/videos/" + items[0].catalogVideoId;
  const gate = await read(videoPath + "/language-gate");
  const confirmation = await post(videoPath + "/language-decisions", web, {
    idempotencyKey: "chrome-queue:confirm-en",
    expectedDecisionVersion: gate.decision?.decisionVersion ?? 0,
    resolvedLanguage: "en",
    basis: "user_confirmation",
    ...(gate.providerEvidence?.id
      ? { evidenceId: gate.providerEvidence.id }
      : {}),
    batchItemId: items[0].id,
    expectedBatchItemVersion: items[0].version,
  });
  expect(confirmation.statusCode, confirmation.body).toBe(200);
  expect(
    (await read(base + "/transcription-batches/" + queued.json().batchId))
      .items[0].state,
  ).toBe("queued");
  expect(
    (await db.query("SELECT id FROM transcription_batches")).rows,
  ).toHaveLength(1);
  expect(
    (await db.query("SELECT id FROM library_sources WHERE kind='youtube'"))
      .rows,
  ).toHaveLength(1);
  expect((await db.query("SELECT id FROM jobs")).rows).toHaveLength(1);
  expect(
    (await db.query("SELECT * FROM pilot_transcription_admission_events")).rows,
  ).toHaveLength(1);
  const refused = await post(path, client, {
    kind: "youtube",
    url: "https://www.youtube.com/watch?v=QuotaChrome",
    requestId: randomUUID(),
  });
  expect(refused.statusCode, refused.body).toBe(429);
  expect(refused.json().error).toMatchObject({
    code: "transcription_queue_limit",
    message: expect.stringMatching(/per-person outstanding.*1/i),
  });
  expect(
    (await db.query("SELECT * FROM pilot_transcription_admission_events")).rows,
  ).toHaveLength(1);
  expect((await db.query("SELECT id FROM jobs")).rows).toHaveLength(1);
  expect(
    (await db.query("SELECT id FROM transcription_batches")).rows,
  ).toHaveLength(1);
  expect((await post(path, client, video)).statusCode).toBe(201);
  await db.query(
    "UPDATE transcription_batch_items SET state='ready_for_review' WHERE batch_id=$1",
    [queued.json().batchId],
  );
  const entry = (await read(base + "/review-inbox")).items[0];
  expect(entry.videoCommentCount).toBe(3);
  expect(entry.videoComments).toMatchObject(
    comments.map(
      (comment: { sourceId: string; timecodeMs: number | null }) => ({
        sourceId: comment.sourceId,
        timecodeMs: comment.timecodeMs,
      }),
    ),
  );
  expect(
    entry.videoComments.map((comment: { id: string }) => comment.id),
  ).toEqual(comments.map((comment: { id: string }) => comment.id));
  const quote = {
    kind: "quote",
    requestId: randomUUID(),
    url: "https://fixture.example/story",
    metadata: { title: "Synthetic story" },
    quote: { text: "A synthetic quote from the paired extension." },
  };
  const savedQuote = await post(path, client, quote);
  expect(savedQuote.statusCode, savedQuote.body).toBe(201);
  expect(savedQuote.json()).toMatchObject({
    captureId: quote.requestId,
    kind: "quote",
  });
  expect(await read(base + "/items/" + savedQuote.json().itemId)).toMatchObject(
    {
      content: { text: quote.quote.text },
    },
  );
  await db.query(
    "UPDATE project_members SET role='viewer' WHERE project_id=$1",
    [project.id],
  );
  expect((await post(projects, client)).json()).toEqual([]);
  expect((await post(path, client, video)).statusCode).toBe(403);
  expect(
    (await post(path, client, { ...quote, requestId: randomUUID() }))
      .statusCode,
  ).toBe(403);
  expect((await post("/extension/v1/disconnect", client)).statusCode).toBe(200);
  expect((await post(projects, client)).statusCode).toBe(401);
}, 60_000);

it("mixed policy Chrome and named web intake share active transcription work (#479)", async () => {
  const { db, login, inject } = await setup(undefined, false, "en");
  const post = (
    url: string,
    headers: Record<string, string>,
    payload: object,
  ) => inject({ method: "POST", url, headers, payload });
  async function register(identity: TestIdentity) {
    const session = await login(identity);
    const web = {
      origin,
      cookie: session.cookie,
      "x-vera-csrf": session.csrf,
    };
    const registered = await post("/api/session/register", web, {
      displayName: identity,
    });
    expect(registered.statusCode, registered.body).toBe(200);
    return web;
  }
  const alice = await register("alice");
  const bob = await register("bob");
  const extOrigin = "chrome-extension://" + "a".repeat(32);
  const key = randomBytes(32);
  const client = {
    origin: extOrigin,
    "x-vera-capture-key": key.toString("hex"),
  };
  const pair = await post(
    "/extension/v1/pair",
    { origin: extOrigin },
    {
      digest: createHash("sha256").update(key).digest("hex"),
    },
  );
  expect(pair.statusCode, pair.body).toBe(200);
  const approved = await post("/api/extension-connections", alice, pair.json());
  expect(approved.statusCode, approved.body).toBe(200);
  const project = await post("/api/projects", alice, { name: "Mixed intake" });
  expect(project.statusCode, project.body).toBe(201);
  const projectId = project.json<{ id: string }>().id;
  const base = "/api/projects/" + projectId;
  const capturePath = "/extension/v1/projects/" + projectId + "/captures";
  const setting = await inject({
    method: "PATCH",
    url: base + "/settings/source-captions",
    headers: alice,
    payload: {
      preferred: false,
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    },
  });
  expect(setting.statusCode, setting.body).toBe(200);
  expect(setting.json()).toMatchObject({ preferred: false });
  const named = (video: string, options: object = {}) =>
    post(base + "/transcription-batches", bob, {
      name: "Named web batch",
      inputs: ["https://youtu.be/" + video + "?t=20"],
      sourcePolicy: "prefer-existing",
      executionLocation: "local",
      ...options,
    });
  expect((await named("M7lc1UVf-VE")).statusCode).toBe(403);
  const grant = await post(base + "/members/by-email", alice, {
    email: "bob@example.com",
    role: "editor",
    idempotencyKey: randomUUID(),
  });
  expect(grant.statusCode, grant.body).toBe(201);
  const pending = grant.json<{ id: string; version: number }>();
  const accepted = await inject({
    method: "PATCH",
    url: "/api/project-invitations/" + pending.id,
    headers: bob,
    payload: {
      decision: "accept",
      expectedVersion: pending.version,
      idempotencyKey: randomUUID(),
    },
  });
  expect(accepted.statusCode, accepted.body).toBe(200);
  const capturePayload = (video: string) => ({
    kind: "youtube",
    requestId: randomUUID(),
    url: "https://www.youtube.com/watch?v=" + video,
    youtubeDetails: {
      kind: "author-reason",
      reason: "Chrome contributor note",
      expectedReasonVersion: 0,
    },
  });
  const jobs = async () =>
    (
      await db.query<{
        id: string;
        idempotency_key: string;
        payload: Record<string, unknown>;
      }>(
        "SELECT id, idempotency_key, payload FROM jobs WHERE project_id=$1 AND kind='transcription' ORDER BY id",
        [projectId],
      )
    ).rows;
  for (const [order, video] of [
    ["chrome-first", "M7lc1UVf-VE"],
    ["web-first", "dQw4w9WgXcQ"],
    ["concurrent", "abcdefghijk"],
  ] as const) {
    const before = await jobs();
    const payload = capturePayload(video);
    const capture = () => post(capturePath, client, payload);
    let replies;
    if (order === "chrome-first")
      replies = [await capture(), await named(video)];
    else if (order === "web-first") {
      const web = await named(video);
      replies = [await capture(), web];
    } else replies = await Promise.all([capture(), named(video)]);
    const [chrome, web] = replies;
    expect(chrome!.statusCode, chrome!.body).toBe(201);
    expect(web!.statusCode, web!.body).toBe(201);
    const detail = await inject({
      method: "GET",
      url: base + "/transcription-batches/" + chrome!.json().batchId,
      headers: { cookie: alice.cookie },
    });
    expect(detail.statusCode, detail.body).toBe(200);
    const a = detail.json();
    const b = web!.json();
    expect(a.batch.sourcePolicy).toBe("force-generate");
    expect(b.batch.sourcePolicy).toBe("prefer-existing");
    expect(a.batch.id).not.toBe(b.batch.id);
    expect(a.items[0].jobId).toBeTruthy();
    const after = await jobs();
    expect(after, order).toHaveLength(before.length + 1);
    expect(b.items[0]).toMatchObject({
      catalogVideoId: a.items[0].catalogVideoId,
      jobId: a.items[0].jobId,
      idempotencyKey: a.items[0].idempotencyKey,
    });
    const job = after.find((row) => row.id === a.items[0].jobId)!;
    expect(job.idempotency_key).toBe(a.items[0].idempotencyKey);
    if (order === "concurrent") {
      expect([a.batch.id, b.batch.id]).toContain(job.payload.batchId);
    } else {
      expect(job.payload.batchId).toBe(
        order === "chrome-first" ? a.batch.id : b.batch.id,
      );
    }
    expect(job.payload.sourcePolicy).toBe(
      job.payload.batchId === a.batch.id ? "force-generate" : "prefer-existing",
    );
    expect(
      [a.items[0].sourceDisposition, b.items[0].sourceDisposition].sort(),
    ).toEqual(["created", "reused"]);
    const sourceId = chrome!.json().sourceId;
    expect(sourceId).toBe(a.items[0].catalogVideoId);
    expect(
      (
        await db.query(
          "SELECT id FROM library_sources WHERE project_id=$1 AND kind='youtube'",
          [projectId],
        )
      ).rows,
    ).toHaveLength(before.length + 1);
    expect(
      (
        await db.query(
          "SELECT job_id FROM pilot_transcription_admission_events WHERE project_id=$1 AND job_id=$2",
          [projectId, job.id],
        )
      ).rows,
    ).toHaveLength(1);
    expect((await capture()).json()).toEqual(chrome!.json());
    expect(await jobs()).toEqual(after);
    expect(
      (
        await db.query(
          "SELECT id FROM chrome_video_submissions WHERE project_id=$1 AND source_id=$2",
          [projectId, sourceId],
        )
      ).rows,
    ).toHaveLength(1);
  }
  // An intentional web regeneration must not silently attach to a
  // caption-preferring job, even for the same source.
  const explicitVideo = "ZYXwvutsrqp";
  const preferred = await named(explicitVideo);
  expect(preferred.statusCode, preferred.body).toBe(201);
  const forced = await named(explicitVideo, { sourcePolicy: "force-generate" });
  expect(forced.statusCode, forced.body).toBe(201);
  expect(forced.json().items[0].catalogVideoId).toBe(
    preferred.json().items[0].catalogVideoId,
  );
  expect(forced.json().items[0].jobId).not.toBe(
    preferred.json().items[0].jobId,
  );
  const mismatch = await named(explicitVideo, {
    transcriptionProfile: "balanced",
  });
  expect(mismatch.statusCode, mismatch.body).toBe(201);
  expect(mismatch.json().items[0].jobId).not.toBe(forced.json().items[0].jobId);
  expect(mismatch.json().items[0].jobId).not.toBe(
    preferred.json().items[0].jobId,
  );
  expect(await jobs()).toHaveLength(6);

  // A canceled caption-preferring job is not compatible active work.
  const terminalVideo = "jihgfedcbaZ";
  const terminal = await named(terminalVideo);
  expect(terminal.statusCode, terminal.body).toBe(201);
  const item = terminal.json().items[0];
  expect(item.state).toBe("queued");
  const canceled = await post(
    base +
      "/transcription-batches/" +
      terminal.json().batch.id +
      "/items/" +
      item.id +
      "/cancel",
    bob,
    { idempotencyKey: randomUUID(), expectedVersion: item.version },
  );
  expect(canceled.statusCode, canceled.body).toBe(200);
  expect(canceled.json().item.state).toBe("canceled");
  const fresh = await post(capturePath, client, capturePayload(terminalVideo));
  expect(fresh.statusCode, fresh.body).toBe(201);
  expect(fresh.json().sourceId).toBe(item.catalogVideoId);
  expect(fresh.json().status).toBe("queued");
  expect(await jobs()).toHaveLength(8);

  // Even matching canonical video and settings in another project must
  // not attach to any job belonging to the first project.
  const other = await post("/api/projects", bob, { name: "Other project" });
  expect(other.statusCode, other.body).toBe(201);
  const otherBatch = await post(
    "/api/projects/" + other.json().id + "/transcription-batches",
    bob,
    {
      name: "Other project batch",
      inputs: ["https://youtu.be/M7lc1UVf-VE"],
      sourcePolicy: "prefer-existing",
    },
  );
  expect(otherBatch.statusCode, otherBatch.body).toBe(201);
  expect(otherBatch.json().items[0].jobId).toBeTruthy();
  expect(
    (await jobs()).map((job) => job.id),
    "cross-project job reuse",
  ).not.toContain(otherBatch.json().items[0].jobId);

  // A normal cross-project source has a distinct catalogVideoId, so that
  // alone would mask removal of the explicit project predicate. Inject a
  // stale foreign job payload in this isolated synthetic database to exercise
  // the tenant guard independently of the catalog ID guard.
  const firstJob = (await jobs()).find(
    (job) => job.payload.youtubeVideoId === "M7lc1UVf-VE",
  )!;
  expect(firstJob).toBeDefined();
  await db.query(
    "UPDATE jobs SET payload=$1::jsonb, created_at='1969-01-01' WHERE id=$2",
    [JSON.stringify(firstJob.payload), otherBatch.json().items[0].jobId],
  );
  const scoped = await named("M7lc1UVf-VE");
  expect(scoped.statusCode, scoped.body).toBe(201);
  expect(scoped.json().items[0].jobId, "cross-project job reuse").toBe(
    firstJob.id,
  );
}, 60_000);

// Phase 2: switch these submissions to the new independent contributor protocol, then remove this gate.
// On main the two legacy general submissions share one job but the second gets a 409.
it("concurrent first adds share one video and job while retaining both authored Why notes (#275)", async () => {
  const { db, login, inject } = await setup(undefined, false, "en");
  const extOrigin = "chrome-extension://" + "a".repeat(32);
  const post = (
    url: string,
    headers: Record<string, string>,
    payload: object,
  ) => inject({ method: "POST", url, headers, payload });
  async function member(identity: TestIdentity) {
    const session = await login(identity);
    const web = {
      origin,
      cookie: session.cookie,
      "x-vera-csrf": session.csrf,
    };
    const registered = await post("/api/session/register", web, {
      displayName: identity,
    });
    expect(registered.statusCode, registered.body).toBe(200);
    const key = randomBytes(32);
    const pair = await post(
      "/extension/v1/pair",
      { origin: extOrigin },
      {
        digest: createHash("sha256").update(key).digest("hex"),
      },
    );
    expect(pair.statusCode, pair.body).toBe(200);
    const approved = await post("/api/extension-connections", web, pair.json());
    expect(approved.statusCode, approved.body).toBe(200);
    return {
      web,
      cookie: session.cookie,
      userId: registered.json<{ id: string }>().id,
      client: {
        origin: extOrigin,
        "x-vera-capture-key": key.toString("hex"),
      },
    };
  }
  const alice = await member("alice");
  const bob = await member("bob");
  const created = await post("/api/projects", alice.web, {
    name: "Concurrent additions",
  });
  expect(created.statusCode, created.body).toBe(201);
  const projectId = created.json<{ id: string }>().id;
  const base = "/api/projects/" + projectId;
  const path = "/extension/v1/projects/" + projectId + "/captures";
  const payload = (url: string, reason: string) => ({
    kind: "youtube",
    requestId: randomUUID(),
    url,
    youtubeDetails: { kind: "author-reason", reason, expectedReasonVersion: 0 },
  });
  const first = payload(
    "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    "Alice's Why",
  );
  // The same client-generated key belongs to each authenticated author,
  // not to the project globally.
  const second = {
    ...payload("https://youtu.be/M7lc1UVf-VE?t=20", "Bob's Why"),
    requestId: first.requestId,
  };
  expect((await post(path, bob.client, second)).statusCode).toBe(403);
  expect(
    (
      await post(
        "/extension/v1/projects/" + projectId + "/youtube-source",
        bob.client,
        { url: second.url, reasonScope: "author" },
      )
    ).statusCode,
  ).toBe(403);
  const grant = await post(base + "/members/by-email", alice.web, {
    email: "bob@example.com",
    role: "editor",
    idempotencyKey: randomUUID(),
  });
  expect(grant.statusCode, grant.body).toBe(201);
  const pending = grant.json<{ id: string; version: number }>();
  const accepted = await inject({
    method: "PATCH",
    url: "/api/project-invitations/" + pending.id,
    headers: bob.web,
    payload: {
      decision: "accept",
      expectedVersion: pending.version,
      idempotencyKey: randomUUID(),
    },
  });
  expect(accepted.statusCode, accepted.body).toBe(200);
  const replies = await Promise.all([
    post(path, alice.client, first),
    post(path, bob.client, second),
  ]);
  const sources = (
    await db.query<{ id: string }>(
      "SELECT id FROM library_sources WHERE project_id=$1 AND kind='youtube'",
      [projectId],
    )
  ).rows;
  expect(sources).toHaveLength(1);
  expect(
    (
      await db.query(
        "SELECT id FROM jobs WHERE project_id=$1 AND kind='transcription'",
        [projectId],
      )
    ).rows,
  ).toHaveLength(1);
  for (const reply of replies) {
    expect(reply.statusCode, reply.body).toBe(201);
    expect(reply.json().sourceId).toBe(sources[0]!.id);
  }
  expect(replies.map((r) => r.json().sourceDisposition).sort()).toEqual([
    "created",
    "reused",
  ]);
  expect((await post(path, alice.client, first)).json()).toEqual(
    replies[0]!.json(),
  );
  expect((await post(path, bob.client, second)).json()).toEqual(
    replies[1]!.json(),
  );
  const countReceipts = async () =>
    (
      await db.query(
        "SELECT id FROM chrome_video_submissions WHERE project_id=$1 ORDER BY id",
        [projectId],
      )
    ).rows;
  const before = await countReceipts();
  expect(
    (
      await post(path, alice.client, {
        ...first,
        youtubeDetails: { ...first.youtubeDetails, reason: "Changed payload" },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (await post(path, alice.client, payload(first.url, "Stale edit")))
      .statusCode,
  ).toBe(409);
  expect(await countReceipts()).toEqual(before);
  const own = (
    await post(
      "/extension/v1/projects/" + projectId + "/youtube-source",
      alice.client,
      { url: first.url, reasonScope: "author" },
    )
  ).json();
  expect(own).toMatchObject({
    reasonVersion: 1,
    reason: { text: "Alice's Why", updatedBy: alice.userId },
  });
  const moment = (timecodeMs: number) => ({
    kind: "youtube",
    requestId: randomUUID(),
    url: first.url,
    youtubeDetails: { kind: "moment", timecodeMs, note: "Independent moment" },
  });
  const momentReplies = await Promise.all([
    post(path, alice.client, moment(100)),
    post(path, bob.client, moment(200)),
  ]);
  for (const reply of momentReplies)
    expect(reply.statusCode, reply.body).toBe(201);
  const response = await inject({
    method: "GET",
    url: base + "/sources/" + sources[0]!.id + "/youtube-details",
    headers: { cookie: alice.cookie },
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().contributorReasons).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        text: "Alice's Why",
        authorId: alice.userId,
      }),
      expect.objectContaining({ text: "Bob's Why", authorId: bob.userId }),
    ]),
  );
  expect(response.json().contributorReasons).toHaveLength(2);
  expect(response.json().moments).toMatchObject([
    { timecodeMs: 100, authorId: alice.userId },
    { timecodeMs: 200, authorId: bob.userId },
  ]);
  const clear = {
    ...payload(first.url, ""),
    youtubeDetails: {
      kind: "author-reason",
      reason: "",
      expectedReasonVersion: 1,
    },
  };
  expect((await post(path, alice.client, clear)).statusCode).toBe(201);
  expect((await post(path, alice.client, first)).json()).toEqual(
    replies[0]!.json(),
  );
  expect(
    (
      await post(
        "/extension/v1/projects/" + projectId + "/youtube-source",
        alice.client,
        { url: first.url, reasonScope: "author" },
      )
    ).json(),
  ).toMatchObject({ reasonVersion: 2, reason: null });
  expect(
    (await post(path, alice.client, payload(first.url, "ABA"))).statusCode,
  ).toBe(409);
  const afterClear = await countReceipts();
  expect(
    (
      await post(path, alice.client, {
        ...payload(first.url, "Stale nonzero version"),
        youtubeDetails: {
          kind: "author-reason",
          reason: "Stale nonzero version",
          expectedReasonVersion: 1,
        },
      })
    ).statusCode,
  ).toBe(409);
  expect(await countReceipts()).toEqual(afterClear);
  const bobOwn = (
    await post(
      "/extension/v1/projects/" + projectId + "/youtube-source",
      bob.client,
      { url: first.url, reasonScope: "author" },
    )
  ).json();
  expect(bobOwn).toMatchObject({
    reasonVersion: 1,
    reason: { text: "Bob's Why", updatedBy: bob.userId },
  });
  const other = await post("/api/projects", alice.web, {
    name: "Other author-note project",
  });
  expect(other.statusCode, other.body).toBe(201);
  const otherId = other.json().id;
  const otherLookup = "/extension/v1/projects/" + otherId + "/youtube-source";
  expect(
    (
      await post(otherLookup, alice.client, {
        url: first.url,
        reasonScope: "author",
      })
    ).json(),
  ).toEqual({ sourceId: null, reasonVersion: 0, reason: null });
  const otherAdd = await post(
    "/extension/v1/projects/" + otherId + "/captures",
    alice.client,
    first,
  );
  expect(otherAdd.statusCode, otherAdd.body).toBe(201);
  expect(otherAdd.json().sourceDisposition).toBe("created");
  // The global registry ID may match; the project-scoped source and notes must not.
  expect(
    (
      await db.query(
        "SELECT project_id FROM youtube_source_author_reasons WHERE source_id=$1 AND author_id=$2 AND note IS NOT NULL",
        [sources[0]!.id, alice.userId],
      )
    ).rows,
  ).toEqual([{ project_id: otherId }]);
}, 60_000);

it("keeps one project reason and independent YouTube moments across replays", async () => {
  const { db, login, inject, makeGateway } = await setup();
  const extOrigin = "chrome-extension://" + "a".repeat(32);
  const projectsPath = "/extension/v1/projects";
  const post = (
    url: string,
    headers: Record<string, string>,
    payload: object,
  ) => inject({ method: "POST", url, headers, payload });
  async function member(identity: TestIdentity, displayName: string) {
    const session = await login(identity);
    const web = { origin, cookie: session.cookie, "x-vera-csrf": session.csrf };
    const registered = await post("/api/session/register", web, {
      displayName,
    });
    expect(registered.statusCode, registered.body).toBe(200);
    const key = randomBytes(32);
    const pair = await post(
      "/extension/v1/pair",
      { origin: extOrigin },
      { digest: createHash("sha256").update(key).digest("hex") },
    );
    expect(pair.statusCode, pair.body).toBe(200);
    const approved = await post("/api/extension-connections", web, pair.json());
    expect(approved.statusCode, approved.body).toBe(200);
    return {
      web,
      client: { origin: extOrigin, "x-vera-capture-key": key.toString("hex") },
      cookie: session.cookie,
      userId: registered.json<{ id: string }>().id,
    };
  }
  const alice = await member("alice", "Researcher Alice");
  const bob = await member("bob", "Researcher Bob");
  async function project(name: string) {
    const response = await post("/api/projects", alice.web, { name });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ id: string }>().id;
  }
  const projectId = await project("Project with moments");
  const otherId = await project("Other project");
  const itemPath = projectsPath + "/" + projectId;
  const path = itemPath + "/captures";
  const lookup = itemPath + "/youtube-source";
  const url = "https://www.youtube.com/watch?v=M7lc1UVf-VE";
  const alias = "https://youtu.be/M7lc1UVf-VE?t=20";
  const capture = (youtubeDetails: YouTubeCaptureDetails) => ({
    kind: "youtube",
    requestId: randomUUID(),
    url,
    youtubeDetails,
  });

  expect((await post(lookup, alice.client, { url })).json()).toEqual({
    reason: null,
    sourceId: null,
    reasonVersion: 0,
  });
  expect((await post(lookup, bob.client, { url })).statusCode).toBe(403);
  const blank = await post(
    path,
    alice.client,
    capture({ kind: "general", reason: "", expectedReasonVersion: 0 }),
  );
  expect(blank.statusCode, blank.body).toBe(201);
  expect(blank.json().sourceDisposition).toBe("created");
  const receipt = blank.json<{ sourceId: string; batchId: string }>();
  const base = "/api/projects/" + projectId;
  const sourcePath = base + "/sources/" + receipt.sourceId;
  expect(blank.json().sourcePath).toBe(
    `/?projectId=${projectId}&sourceId=${receipt.sourceId}`,
  );
  const detailsPath = sourcePath + "/youtube-details";
  const read = async (url: string, cookie = alice.cookie) => {
    const result = await inject({ method: "GET", url, headers: { cookie } });
    expect(result.statusCode, result.body).toBe(200);
    return result.json();
  };
  expect(await read(detailsPath)).toMatchObject({
    sourceId: receipt.sourceId,
    url,
    reason: null,
    moments: [],
  });
  const first = capture({
    kind: "general",
    reason: "Look at the opening",
    expectedReasonVersion: 0,
  });
  expect((await post(path, alice.client, first)).json()).toEqual({
    ...blank.json(),
    sourceDisposition: "reused",
  });
  expect(
    (await post(lookup, alice.client, { url: alias })).json(),
  ).toMatchObject({
    sourceId: receipt.sourceId,
    reason: { text: "Look at the opening", updatedBy: alice.userId },
  });
  const grant = await post(base + "/members/by-email", alice.web, {
    email: "bob@example.com",
    role: "editor",
    idempotencyKey: randomUUID(),
  });
  expect(grant.statusCode, grant.body).toBe(201);
  const pending = grant.json<{ id: string; version: number }>();
  const accepted = await inject({
    method: "PATCH",
    url: "/api/project-invitations/" + pending.id,
    headers: bob.web,
    payload: {
      decision: "accept",
      expectedVersion: pending.version,
      idempotencyKey: randomUUID(),
    },
  });
  expect(accepted.statusCode, accepted.body).toBe(200);
  const unchanged = capture({
    kind: "general",
    reason: "Look at the opening",
    expectedReasonVersion: 1,
  });
  expect((await post(path, bob.client, unchanged)).statusCode).toBe(201);
  expect((await read(detailsPath)).reason.updatedBy).toBe(alice.userId);
  const edit = capture({
    kind: "general",
    reason: "Use the interview",
    expectedReasonVersion: 1,
  });
  expect(
    (await post(path, bob.client, { ...edit, url: alias })).json(),
  ).toEqual({ ...blank.json(), sourceDisposition: "reused" });
  expect(
    (await post(path, alice.client, { ...first, url: alias })).json(),
  ).toEqual({ ...blank.json(), sourceDisposition: "reused" });
  const receiptsBefore = await db.query(
    "SELECT id FROM chrome_video_submissions ORDER BY id",
  );
  const stale = await post(
    path,
    alice.client,
    capture({
      kind: "general",
      reason: "Losing draft",
      expectedReasonVersion: 1,
    }),
  );
  expect(stale.statusCode, stale.body).toBe(409);
  expect(stale.body).toContain("Researcher Bob");
  expect(
    await db.query("SELECT id FROM chrome_video_submissions ORDER BY id"),
  ).toEqual(receiptsBefore);
  expect(
    (
      await post(
        path,
        alice.client,
        capture({
          kind: "general",
          reason: "Old client without revision",
        }),
      )
    ).statusCode,
  ).toBe(409);
  expect((await post(lookup, alice.client, { url })).json()).toMatchObject({
    reasonVersion: 2,
    reason: { text: "Use the interview" },
  });
  const untouched = await post(
    path,
    alice.client,
    capture({ kind: "general" }),
  );
  expect(untouched.statusCode, untouched.body).toBe(201);
  const reason = (await read(detailsPath, bob.cookie)).reason;
  expect(reason).toMatchObject({
    text: "Use the interview",
    updatedBy: bob.userId,
    updatedByName: "Researcher Bob",
  });
  const moment = capture({
    kind: "moment",
    timecodeMs: 252345,
    note: "Interview",
  });
  const timeOnly = capture({ kind: "moment", timecodeMs: 0, note: "" });
  // Each real gateway admits at most two concurrent captures. Keep the mixed
  // pair on one gateway and replay the alias on another sharing the catalog.
  const aliasGateway = makeGateway();
  const replies = await Promise.all([
    post(path, alice.client, moment),
    post(path, bob.client, timeOnly),
    aliasGateway.inject({
      method: "POST",
      url: path,
      headers: alice.client,
      payload: { ...moment, url: alias },
    }),
  ]);
  for (const reply of replies) {
    expect(reply.statusCode, reply.body).toBe(201);
    expect(reply.json()).toEqual({
      ...blank.json(),
      sourceDisposition: "reused",
    });
  }
  expect(
    (
      await post(path, alice.client, {
        ...moment,
        youtubeDetails: {
          kind: "moment",
          timecodeMs: 252346,
          note: "Interview",
        },
      })
    ).statusCode,
  ).toBe(409);
  const savedDetails = await read(detailsPath);
  expect(savedDetails).toMatchObject({
    reason,
    moments: [
      {
        timecodeMs: 0,
        note: null,
        authorId: bob.userId,
        authorName: "Researcher Bob",
      },
      {
        timecodeMs: 252345,
        note: "Interview",
        authorId: alice.userId,
        authorName: "Researcher Alice",
      },
    ],
  });
  expect(savedDetails.moments).toHaveLength(2);
  expect(
    new Set(savedDetails.moments.map((entry: { id: string }) => entry.id)).size,
  ).toBe(2);
  expect(await read(sourcePath + "/comments")).toEqual([]);
  expect((await db.query("SELECT id FROM library_items")).rows).toHaveLength(0);
  expect(
    (await db.query("SELECT id FROM transcription_batches")).rows,
  ).toHaveLength(1);

  expect(
    (
      await post(
        projectsPath + "/" + otherId + "/youtube-source",
        alice.client,
        { url },
      )
    ).json(),
  ).toEqual({
    reason: null,
    sourceId: null,
    reasonVersion: 0,
  });
  expect(
    (
      await inject({
        method: "GET",
        url: detailsPath.replace(projectId, otherId),
        headers: { cookie: alice.cookie },
      })
    ).statusCode,
  ).toBe(404);
  const otherCapture = await post(
    projectsPath + "/" + otherId + "/captures",
    alice.client,
    timeOnly,
  );
  expect(otherCapture.statusCode, otherCapture.body).toBe(201);
  expect(otherCapture.json().sourceId).toBe(receipt.sourceId);
  expect(await read(detailsPath.replace(projectId, otherId))).toMatchObject({
    reason: null,
    moments: [{ timecodeMs: 0, note: null, authorId: alice.userId }],
  });
  expect((await read(detailsPath)).moments).toHaveLength(2);
  await db.query(
    "UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",
    [projectId, bob.userId],
  );
  expect((await read(detailsPath, bob.cookie)).reason).toEqual(reason);
  expect((await post(lookup, bob.client, { url })).statusCode).toBe(403);
  const denied = await post(path, bob.client, edit);
  expect(denied.statusCode).toBe(403);
  expect(denied.body).not.toContain("Researcher Alice");
  const cleared = await post(
    path,
    alice.client,
    capture({ kind: "general", reason: "", expectedReasonVersion: 2 }),
  );
  expect(cleared.statusCode, cleared.body).toBe(201);
  expect((await read(detailsPath)).reason).toBeNull();
  const reasonPath = sourcePath + "/reason";
  expect(await read(reasonPath)).toEqual({
    projectId,
    sourceId: receipt.sourceId,
    reasonVersion: 3,
    reason: null,
  });
  const noCsrf = await inject({
    method: "PATCH",
    url: reasonPath,
    headers: { origin, cookie: alice.cookie },
    payload: { reason: "Rejected without CSRF", expectedReasonVersion: 3 },
  });
  expect(noCsrf.statusCode).toBe(403);
  const webEdit = await inject({
    method: "PATCH",
    url: reasonPath,
    headers: alice.web,
    payload: { reason: "Edited on the web", expectedReasonVersion: 3 },
  });
  expect(webEdit.statusCode, webEdit.body).toBe(200);
  expect(webEdit.json()).toMatchObject({
    reasonVersion: 4,
    reason: { text: "Edited on the web", updatedBy: alice.userId },
  });
  expect((await post(lookup, alice.client, { url })).json()).toMatchObject({
    reasonVersion: 4,
    reason: { text: "Edited on the web" },
  });
  expect(
    (
      await post(
        path,
        alice.client,
        capture({
          kind: "general",
          reason: "Stale extension draft",
          expectedReasonVersion: 3,
        }),
      )
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await post(
        path,
        alice.client,
        capture({
          kind: "general",
          reason: "Fresh extension edit",
          expectedReasonVersion: 4,
        }),
      )
    ).statusCode,
  ).toBe(201);
  const staleWeb = await inject({
    method: "PATCH",
    url: reasonPath,
    headers: alice.web,
    payload: { reason: "Stale web draft", expectedReasonVersion: 4 },
  });
  expect(staleWeb.statusCode, staleWeb.body).toBe(409);
  expect(await read(reasonPath.replace(projectId, otherId))).toEqual({
    projectId: otherId,
    sourceId: receipt.sourceId,
    reasonVersion: 0,
    reason: null,
  });
  expect(await read(reasonPath)).toMatchObject({
    reasonVersion: 5,
    reason: { text: "Fresh extension edit" },
  });
}, 60_000);

it("durably refuses old cookies and pre-removal login attempts after regrant", async () => {
  const { catalog, login, inject } = await setup();
  const prefix =
    "cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#";
  const producerSubject = prefix + names[0];
  const subject = prefix + names[1];
  const producer = await catalog.registerVerifiedSubject(
    producerSubject,
    "Producer",
    { email: null, observedAt: new Date() },
  );
  const project = await catalog.createProject(
    { userId: producer.id, externalSubject: producerSubject },
    { name: "Pilot" },
  );
  const inspect = () =>
    catalog.pilotPeopleState(producerSubject, project.id, subject);
  const change = async (action: "grant" | "remove") =>
    catalog.changePilotPerson({
      producerSubject,
      subject,
      projectId: project.id,
      role: "researcher",
      action,
      expectedRevision: (await inspect()).revision,
    });
  await change("grant");
  const bob = await login("bob");
  expect(
    (
      await inject({
        method: "POST",
        url: "/cloud-api/api/session/register",
        headers: { cookie: bob.cookie, origin, "x-vera-csrf": bob.csrf },
        payload: { displayName: "Bob" },
      })
    ).statusCode,
  ).toBe(200);
  const bob2 = await login("bob");
  const alice = await login("alice");
  const pending = await inject({ method: "GET", url: "/cloud-api/auth/login" });
  const state = new URL(String(pending.headers.location)).searchParams.get(
    "state",
  );
  const bindingName = loginCookieName(state!);
  const binding = pending.cookies.find((c) => c.name === bindingName)!.value;
  const status = (cookie: string) =>
    inject({
      method: "GET",
      url: "/cloud-api/api/session",
      headers: { cookie },
    });
  const projects = (cookie: string) =>
    inject({
      method: "GET",
      url: "/cloud-api/api/projects",
      headers: { cookie },
    });
  expect((await status(bob.cookie)).json().authenticated).toBe(true);
  expect((await projects(bob.cookie)).statusCode).toBe(200);
  await change("remove");
  expect((await status(bob.cookie)).json()).toEqual({
    authenticated: false,
    registered: false,
  });
  expect((await projects(bob2.cookie)).statusCode).toBe(401);
  expect((await status(alice.cookie)).json().authenticated).toBe(true);
  await change("grant");
  expect((await projects(bob2.cookie)).statusCode).toBe(401);
  expect(
    (
      await inject({
        method: "GET",
        url: `/cloud-api/auth/callback?state=${state}&code=bob`,
        headers: { cookie: `${bindingName}=${binding}` },
      })
    ).statusCode,
  ).toBe(400);
  const fresh = await login("bob");
  expect((await projects(fresh.cookie)).statusCode).toBe(200);
  expect(
    (
      await inject({
        method: "POST",
        url: "/cloud-api/__operator/people",
        headers: { cookie: alice.cookie, origin, "x-vera-csrf": alice.csrf },
        payload: { action: "projects" },
      })
    ).statusCode,
  ).toBe(404);
});

it("rejects an untouched stale cookie after catalog revoke and regrant", async () => {
  const { catalog, login, inject } = await setup();
  const prefix =
    "cognito:https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test#";
  const producerSubject = prefix + names[0];
  const subject = prefix + names[1];
  const producer = await catalog.registerVerifiedSubject(
    producerSubject,
    "Producer",
    {
      email: null,
      observedAt: new Date(),
    },
  );
  const project = await catalog.createProject(
    { userId: producer.id, externalSubject: producerSubject },
    { name: "Pilot" },
  );
  const initial = await catalog.pilotPeopleState(
    producerSubject,
    project.id,
    subject,
  );
  const change = (action: "grant" | "remove", expectedRevision: string) =>
    catalog.changePilotPerson({
      producerSubject,
      projectId: project.id,
      subject,
      action,
      role: "viewer",
      expectedRevision,
    });
  const granted = await change("grant", initial.revision);
  const guest = await login("bob");
  expect(
    (
      await inject({
        method: "POST",
        url: "/cloud-api/api/session/register",
        headers: { cookie: guest.cookie, origin, "x-vera-csrf": guest.csrf },
        payload: { displayName: "Bob" },
      })
    ).statusCode,
  ).toBe(200);
  // Report an explicit assertion failure if the stale write succeeds, rather
  // than a rejected-promise matcher diagnostic that varies by test runner.
  const staleOutcome = await change("remove", initial.revision).then(
    () => ({ statusCode: 200 }),
    (error: unknown) => error,
  );
  expect(staleOutcome).toMatchObject({ statusCode: 409 });
  const removed = await change("remove", granted.revision);
  await change("grant", removed.revision);
  // No request or explicit session-store invalidation occurred during the
  // disabled interval. Only the durable generation protects this cookie.
  expect(
    (
      await inject({
        method: "GET",
        url: "/cloud-api/api/projects",
        headers: { cookie: guest.cookie },
      })
    ).statusCode,
  ).toBe(401);
  expect(
    (
      await inject({
        method: "GET",
        url: "/cloud-api/api/projects",
        headers: { cookie: (await login("bob")).cookie },
      })
    ).statusCode,
  ).toBe(200);
}, 60_000);

it("projects host-wide downtime only to registered sessions, and restricts mutations to the verified admin", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "vera-notice-route-")),
  );
  try {
    const { login, inject, advance } = await setup(root);
    const alice = await login("alice");
    const bob = await login("bob");
    const headers = (actor: typeof alice) => ({
      cookie: actor.cookie,
      origin,
      "x-vera-csrf": actor.csrf,
    });
    const put = (actor: typeof alice, payload: object, overrides = {}) =>
      inject({
        method: "PUT",
        url: "/cloud-api/api/planned-downtime",
        headers: { ...headers(actor), ...overrides },
        payload,
      });
    const read = (actor?: typeof alice) =>
      inject({
        method: "GET",
        url: "/cloud-api/api/session",
        ...(actor ? { headers: { cookie: actor.cookie } } : {}),
      });
    const payload = {
      message: "Research offline",
      endsAt: "1970-01-01T00:05:00Z",
    };
    expect((await put(alice, payload)).statusCode).toBe(401);
    expect((await read(alice)).json()).not.toHaveProperty("plannedDowntime");
    for (const actor of [alice, bob])
      expect(
        (
          await inject({
            method: "POST",
            url: "/cloud-api/api/session/register",
            headers: headers(actor),
            payload: { displayName: "Member" },
          })
        ).statusCode,
      ).toBe(200);
    expect((await put(bob, payload)).statusCode).toBe(403);
    expect(
      (await put(alice, payload, { origin: "https://evil.example" }))
        .statusCode,
    ).toBe(403);
    expect(
      (await put(alice, payload, { "x-vera-csrf": "wrong" })).statusCode,
    ).toBe(403);
    expect(
      (await put(alice, { ...payload, endsAt: "tomorrow" })).statusCode,
    ).toBe(400);
    const response = await put(alice, payload);
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const saved = response.json().notice;
    expect((await read()).json()).toEqual({
      authenticated: false,
      registered: false,
    });
    expect((await read(bob)).json().plannedDowntime).toEqual({
      canManage: false,
      notice: saved,
    });
    expect((await read(alice)).json().plannedDowntime).toEqual({
      canManage: true,
      notice: saved,
    });
    const remove = (actor: typeof alice) =>
      inject({
        method: "DELETE",
        url: "/cloud-api/api/planned-downtime",
        headers: headers(actor),
      });
    expect((await remove(bob)).statusCode).toBe(403);
    expect((await put(alice, payload)).json().notice.revision).not.toBe(
      saved.revision,
    );
    advance(300000);
    expect((await read(bob)).json().plannedDowntime.notice).toBeNull();
    expect((await remove(alice)).statusCode).toBe(200);
    // Session polling (including the notice projection) must not extend idle life.
    advance(1499999);
    expect((await read(bob)).json().authenticated).toBe(true);
    advance(1);
    expect((await read(bob)).json()).toEqual({
      authenticated: false,
      registered: false,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

it("isolates the Mac launcher, hosted identity and paired Chrome access from tunnel traffic", async () => {
  const { catalog, login, inject } = await setup();
  const issuer = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test";
  const subject = `cognito:${issuer}#${names[0]}`;
  const options = {
    catalog,
    issuer,
    subject,
    port: 43212,
    publicPort: 43211,
    operatorPort: 43114,
    sessionAbsoluteMs: 3600000,
    sessionIdleMs: 1800000,
  };
  for (const port of [options.publicPort, options.operatorPort, 0])
    expect(() => createOwnerEntry({ ...options, port })).toThrow();
  expect(() =>
    createOwnerEntry({ ...options, issuer: "https://wrong.example" }),
  ).toThrow();
  const entry = createOwnerEntry(options);
  const app = createCloudApi({ catalog, ...entry.auth });
  apps.push(app);
  const host = "127.0.0.1:43212";
  const localOrigin = "http://" + host;
  const home = await mkdtemp(join(tmpdir(), "owner-"));
  const path = join(home, "VERA Research.html");
  let payload: string;
  try {
    await entry.writeLauncher(home);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const html = await readFile(path, "utf8");
    expect(html).toContain('action="' + localOrigin + '/auth/owner"');
    payload =
      "launch=" + html.match(/name="launch" value="([\w-]{43})"/u)![1] + "\r\n";
  } finally {
    await rm(home, { recursive: true, force: true });
  }
  const launch = (headers: Record<string, string> = {}, body = payload) =>
    app.inject({
      method: "POST",
      url: "/auth/owner",
      headers: {
        host,
        origin: "null",
        "content-type": "text/plain",
        ...headers,
      },
      payload: body,
    });
  // A configured subject cannot self-register.
  expect((await launch()).statusCode).toBe(403);
  const alice = await login("alice");
  const registered = await inject({
    method: "POST",
    url: "/cloud-api/api/session/register",
    headers: { cookie: alice.cookie, origin, "x-vera-csrf": alice.csrf },
    payload: { displayName: "Alice" },
  });
  expect(registered.statusCode).toBe(200);
  const get = (
    headers: Record<string, string>,
    url = "/cloud-api/api/session",
    remoteAddress = "127.0.0.1",
  ) =>
    app.inject({
      method: "GET",
      url,
      headers: { host, ...headers },
      remoteAddress,
    });
  const foreign = await get({ cookie: alice.cookie });
  expect(foreign.statusCode).toBe(200);
  expect(foreign.json()).toEqual({ authenticated: false, registered: false });
  expect(
    (await get({ cookie: alice.cookie }, "/cloud-api/api/projects")).statusCode,
  ).toBe(401);
  expect((await launch({}, "launch=wrong")).statusCode).toBe(403);
  expect((await launch({ host: "research.example" })).statusCode).toBe(403);
  const opened = await launch();
  expect(opened.statusCode, opened.body).toBe(303);
  const cookie = opened.headers["set-cookie"]!.toString().split(";")[0]!;
  const state = (await get({ cookie })).json();
  expect(state).not.toHaveProperty("authoringAvailable");
  expect(state.authoringGated).toBe(true);
  expect(state).toMatchObject({
    authenticated: true,
    registered: true,
    user: { id: registered.json().id, displayName: "Alice" },
  });
  expect(
    (
      await inject({
        method: "GET",
        url: "/cloud-api/api/session",
        headers: { cookie },
      })
    ).json(),
  ).toMatchObject({ authenticated: false });
  const web = {
    host,
    cookie,
    origin: localOrigin,
    "x-vera-csrf": state.csrfToken,
  };
  const create = (headers: Record<string, string>) =>
    app.inject({
      method: "POST",
      url: "/cloud-api/api/projects",
      headers,
      payload: { name: "Local test" },
    });
  for (const header of [
    "Forwarded",
    "X-Forwarded-For",
    "X-Forwarded-Host",
    "X-Forwarded-Proto",
    "X-Forwarded-Port",
    "X-Real-IP",
    "Via",
    "CF-Ray",
    "CF-Connecting-IP",
    "CF-Access-Jwt-Assertion",
    "Cf-Other",
    "Cloudflare-Other",
  ]) {
    const proxy = { [header]: "" };
    expect((await launch(proxy)).statusCode, header).toBe(403);
    expect((await get({ cookie, ...proxy })).statusCode, header).toBe(403);
    expect((await create({ ...web, ...proxy })).statusCode, header).toBe(403);
  }
  expect((await get({ cookie }, "/health", "192.0.2.5")).statusCode).toBe(403);
  expect(
    (await get({ cookie, authorization: "Bearer spoof" })).statusCode,
  ).toBe(403);
  expect(
    (await get({ cookie }, "/api/transcription-jobs/claim")).statusCode,
  ).toBe(404);
  expect((await create({ ...web, origin })).statusCode).toBe(403);
  expect((await create({ ...web, "x-vera-csrf": "wrong" })).statusCode).toBe(
    403,
  );
  const project = await create(web);
  expect(project.statusCode, project.body).toBe(201);
  expect(
    (
      await inject({
        method: "GET",
        url: "/cloud-api/api/projects",
        headers: { cookie: alice.cookie },
      })
    ).json(),
  ).toMatchObject([{ id: project.json().id }]);

  const key = randomBytes(32);
  const extension = { host, origin: "chrome-extension://" + "a".repeat(32) };
  const pair = await app.inject({
    method: "POST",
    url: "/extension/v1/pair",
    headers: extension,
    payload: { digest: createHash("sha256").update(key).digest("hex") },
  });
  expect(pair.statusCode, pair.body).toBe(200);
  const approve = await app.inject({
    method: "POST",
    url: "/cloud-api/api/extension-connections",
    headers: web,
    payload: pair.json(),
  });
  expect(approve.statusCode, approve.body).toBe(200);
  const projects = (headers: Record<string, string>) =>
    app.inject({
      method: "POST",
      url: "/extension/v1/projects",
      headers: { ...extension, ...headers },
      payload: {},
    });
  expect((await projects({})).statusCode).toBe(401);
  const paired = { "x-vera-capture-key": key.toString("hex") };
  expect((await projects({ ...paired, "cf-ray": "proxied" })).statusCode).toBe(
    403,
  );
  expect((await projects(paired)).json()).toMatchObject([
    { id: project.json().id },
  ]);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/cloud-api/auth/logout",
        headers: web,
      })
    ).statusCode,
  ).toBe(200);
  const loggedOut = await get({ cookie });
  expect(loggedOut.statusCode).toBe(200);
  expect(loggedOut.json()).toEqual({ authenticated: false, registered: false });
  expect((await get({ cookie }, "/cloud-api/api/projects")).statusCode).toBe(
    401,
  );
  expect((await create(web)).statusCode).toBe(401);
}, 45000);

// Use real launcher authentication with a synthetic registered owner.
async function setupOwnerSession() {
  const { catalog, db, store, login, inject } = await setup();
  const issuer = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test";
  const subject = `cognito:${issuer}#${names[0]}`;
  const host = "127.0.0.1:43212";
  const localOrigin = "http://" + host;
  const sessionIdleMs = 1800000;
  const sessionAbsoluteMs = 3600000;
  const alice = await login("alice");
  const registered = await inject({
    method: "POST",
    url: "/cloud-api/api/session/register",
    headers: { cookie: alice.cookie, origin, "x-vera-csrf": alice.csrf },
    payload: { displayName: "Alice" },
  });
  expect(registered.statusCode).toBe(200);
  const entry = createOwnerEntry({
    catalog,
    issuer,
    subject,
    port: 43212,
    publicPort: 43211,
    operatorPort: 43114,
    sessionIdleMs,
    sessionAbsoluteMs,
  });
  const app = createCloudApi({ catalog, ...entry.auth });
  apps.push(app);
  const home = await mkdtemp(join(tmpdir(), "owner-session-"));
  let payload: string;
  try {
    await entry.writeLauncher(home);
    const html = await readFile(join(home, "VERA Research.html"), "utf8");
    payload =
      "launch=" + html.match(/name="launch" value="([\w-]{43})"/u)![1] + "\r\n";
  } finally {
    await rm(home, { recursive: true, force: true });
  }
  const get = (cookie?: string, url = "/cloud-api/api/session") =>
    app.inject({
      method: "GET",
      url,
      headers: { host, ...(cookie ? { cookie } : {}) },
    });
  const launch = async () => {
    const opened = await app.inject({
      method: "POST",
      url: "/auth/owner",
      headers: { host, origin: "null", "content-type": "text/plain" },
      payload,
    });
    expect(opened.statusCode).toBe(303);
    const cookie = opened.headers["set-cookie"]!.toString().split(";")[0]!;
    const state = await get(cookie);
    expect(state.statusCode).toBe(200);
    expect(state.headers["x-vera-session-entry"]).toBe("owner");
    expect(state.json()).toMatchObject({
      authenticated: true,
      registered: true,
    });
    return { cookie, csrf: state.json().csrfToken as string };
  };
  const create = (actor: Awaited<ReturnType<typeof launch>>) =>
    app.inject({
      method: "POST",
      url: "/cloud-api/api/projects",
      headers: {
        host,
        cookie: actor.cookie,
        origin: localOrigin,
        "x-vera-csrf": actor.csrf,
      },
      payload: { name: "Local session regression" },
    });
  const assertSignedOut = async (cookie?: string) => {
    const expired = await get(cookie);
    expect(expired.statusCode, expired.body).toBe(200);
    expect(expired.json()).toEqual({ authenticated: false, registered: false });
    expect(expired.headers["x-vera-session-entry"]).toBe("owner");
    expect(expired.headers["cache-control"]).toBe("no-store");
    expect(expired.headers["set-cookie"]).toBeUndefined();
    expect((await get(cookie, "/cloud-api/api/projects")).statusCode).toBe(401);
  };
  return {
    catalog,
    db,
    store,
    app,
    host,
    localOrigin,
    inject,
    alice,
    subject,
    get,
    launch,
    create,
    assertSignedOut,
    sessionIdleMs,
    sessionAbsoluteMs,
  };
}

it("owner session status becomes signed out at the idle deadline without touching the session", async () => {
  const { get, launch, create, assertSignedOut, sessionIdleMs } =
    await setupOwnerSession();
  let clock = Date.now();
  const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
  try {
    const actor = await launch();
    clock += sessionIdleMs - 1;
    expect((await get(actor.cookie)).json().authenticated).toBe(true);
    clock += 1;
    await assertSignedOut(actor.cookie);
    expect((await create(actor)).statusCode).toBe(401);
    const replacement = await launch();
    expect(
      (await get(replacement.cookie, "/cloud-api/api/projects")).statusCode,
    ).toBe(200);
  } finally {
    now.mockRestore();
  }
}, 45_000);

it("owner session status preserves absolute expiry even with protected activity", async () => {
  const {
    get,
    launch,
    create,
    assertSignedOut,
    sessionIdleMs,
    sessionAbsoluteMs,
  } = await setupOwnerSession();
  let clock = Date.now();
  const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
  try {
    const actor = await launch();
    clock += sessionIdleMs - 1;
    expect(
      (await get(actor.cookie, "/cloud-api/api/projects")).statusCode,
    ).toBe(200);
    clock += sessionIdleMs - 1;
    expect(
      (await get(actor.cookie, "/cloud-api/api/projects")).statusCode,
    ).toBe(200);
    clock += sessionAbsoluteMs - 2 * (sessionIdleMs - 1) - 1;
    expect((await get(actor.cookie)).json().authenticated).toBe(true);
    clock += 1;
    await assertSignedOut(actor.cookie);
    expect((await create(actor)).statusCode).toBe(401);
  } finally {
    now.mockRestore();
  }
}, 45_000);

it("owner session status signs out replaced cookies without relaxing protected routes or public auth", async () => {
  const { get, launch, create, assertSignedOut, inject, alice } =
    await setupOwnerSession();
  await assertSignedOut();
  await assertSignedOut(alice.cookie);
  const old = await launch();
  const replacement = await launch();
  await assertSignedOut(old.cookie);
  expect((await create(old)).statusCode).toBe(401);
  expect((await get(replacement.cookie)).json().authenticated).toBe(true);
  expect((await create(replacement)).statusCode).toBe(201);
  for (const cookie of [undefined, replacement.cookie, alice.cookie]) {
    const publicStatus = await inject({
      method: "GET",
      url: "/cloud-api/api/session",
      ...(cookie ? { headers: { cookie } } : {}),
    });
    expect(publicStatus.statusCode).toBe(200);
    expect(publicStatus.headers["x-vera-session-entry"]).toBeUndefined();
    if (cookie !== alice.cookie)
      expect(publicStatus.json()).toEqual({
        authenticated: false,
        registered: false,
      });
    else expect(publicStatus.json().authenticated).toBe(true);
  }
}, 45_000);

it("owner session status retains admission denial and unexpected faults", async () => {
  const { catalog, subject, get, launch, create, assertSignedOut } =
    await setupOwnerSession();
  const actor = await launch();
  const admission = await catalog.subjectAdmission(subject);
  const spy = vi.spyOn(catalog, "subjectAdmission");
  try {
    spy.mockResolvedValueOnce({ ...admission, disabled: true });
    const denied = await get(actor.cookie);
    expect(denied.statusCode).toBe(403);
    expect(denied.headers["x-vera-session-entry"]).toBeUndefined();
    expect(denied.json().error.code).toBe("local_entry_refused");
    spy.mockRejectedValueOnce(new Error("Synthetic catalog failure"));
    const failed = await get(actor.cookie);
    expect(failed.statusCode).toBe(500);
    expect(failed.headers["x-vera-session-entry"]).toBeUndefined();
    expect(failed.json().error.code).toBe("internal_error");
    spy.mockResolvedValue({
      ...admission,
      generation: admission.generation + 1,
    });
    await assertSignedOut(actor.cookie);
    expect((await create(actor)).statusCode).toBe(401);
  } finally {
    spy.mockRestore();
  }
}, 45_000);

it("owner session status rejects a relaunch during admission lookup", async () => {
  const { catalog, subject, get, launch } = await setupOwnerSession();
  const old = await launch();
  const admission = await catalog.subjectAdmission(subject);
  let entered!: () => void;
  let release!: () => void;
  const lookupEntered = new Promise<void>((resolve) => (entered = resolve));
  const lookupReleased = new Promise<void>((resolve) => (release = resolve));
  const spy = vi
    .spyOn(catalog, "subjectAdmission")
    .mockImplementationOnce(async () => {
      entered();
      await lookupReleased;
      return admission;
    });
  const pending = Promise.resolve(get(old.cookie));
  try {
    await lookupEntered;
    const replacement = await launch();
    release();
    const expired = await pending;
    expect(expired.statusCode).toBe(200);
    expect(expired.json()).toEqual({ authenticated: false, registered: false });
    expect((await get(replacement.cookie)).json().authenticated).toBe(true);
  } finally {
    release();
    await pending;
    spy.mockRestore();
  }
}, 45_000);

it("owner session logs a published English clip and reads the same Library item without export", async () => {
  const {
    catalog,
    db,
    store,
    app,
    host,
    localOrigin,
    subject,
    launch,
    create,
    get,
  } = await setupOwnerSession();
  const local = await launch();
  const state = (await get(local.cookie)).json<{ user: { id: string } }>();
  const actor = { userId: state.user.id, externalSubject: subject };
  const created = await create(local);
  expect(created.statusCode, created.body).toBe(201);
  const projectId = created.json<{ id: string }>().id;
  const transcript = normalizeTranscriptFixture(wordFixture);
  const video = {
    youtubeVideoId: transcript.track.videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${transcript.track.videoId}`,
    title: "Synthetic owner transcript",
    sourceLanguage: "en",
    durationMs: 6000,
  };
  const linked = await catalog.addVideo(actor, projectId, video, {
    automaticLocalProcessing: false,
  });
  const grant = await catalog.createTranscriptUpload(actor, {
    projectId,
    catalogVideoId: linked.id,
    lineageId: randomUUID(),
    version: transcript.track.version,
    artifactTypes: ["english-normalized"],
  });
  async function storeJson<T extends "english-normalized" | "manifest">(
    type: T,
    value: unknown,
  ) {
    const objectKey = grant.targets.find(
      (target) => target.type === type,
    )!.objectKey;
    const bytes = Buffer.from(JSON.stringify(value));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const stored = await store.put({
      key: objectKey,
      bytes,
      sha256,
      contentType: "application/json",
    });
    return {
      type,
      objectKey,
      objectVersionId: stored.versionId,
      byteSize: bytes.length,
      sha256,
    };
  }
  const manifest: TranscriptManifest = {
    schemaVersion: 1,
    id: randomUUID(),
    projectId,
    catalogVideoId: linked.id,
    videoId: transcript.track.videoId,
    lineageId: grant.lineageId,
    version: transcript.track.version,
    sourceLanguage: "en",
    targetLanguage: "en",
    timingPrecision: transcript.track.timingPrecision,
    normalizationSchemaVersion: transcript.track.schemaVersion,
    provider: "fixture",
    jobId: grant.jobId,
    createdBy: actor.userId,
    createdAt: new Date().toISOString(),
    artifacts: [await storeJson("english-normalized", transcript)],
  };
  await catalog.finalizeTranscript(actor, {
    uploadId: grant.uploadId,
    idempotencyKey: manifest.id,
    manifest: await storeJson("manifest", manifest),
  });
  const base = `/cloud-api/api/projects/${projectId}`;
  const evidenceResponse = await get(
    local.cookie,
    `${base}/transcripts/clip-evidence/${video.youtubeVideoId}`,
  );
  expect(evidenceResponse.statusCode, evidenceResponse.body).toBe(200);
  const published = PublishedClipEvidenceTracksSchema.parse(
    evidenceResponse.json(),
  );
  expect(published.transcriptVersionId).toBe(manifest.id);
  expect(published.english).toEqual(transcript);
  expect(published.original).toEqual(transcript);
  const segment = published.english.segments[0]!;
  const tokens = published.english.tokens.filter(
    (token) => token.segmentId === segment.id,
  );
  const selection = deriveTranscriptSelection({
    transcript: published.english,
    anchor: { segmentId: segment.id, tokenId: tokens[0]!.id },
    focus: { segmentId: segment.id, tokenId: tokens.at(-1)!.id },
    sourceDurationMs: video.durationMs,
  });
  const languageEvidence = buildClipLanguageEvidence({
    original: published.original!,
    english: published.english,
    startMs: selection.transcriptStartMs,
    endMs: selection.transcriptEndMs,
  });
  const command = CreateHostedClipCandidateRequestSchema.parse({
    transcriptVersionId: published.transcriptVersionId,
    clip: {
      idempotencyKey: "owner-queue:" + randomUUID(),
      video,
      selection,
      languageEvidence,
      notes: "Owner queue regression",
      tags: ["Fixture"],
    },
  });
  const saved = await app.inject({
    method: "POST",
    url: base + "/clips/hosted",
    headers: {
      host,
      cookie: local.cookie,
      origin: localOrigin,
      "x-vera-csrf": local.csrf,
    },
    payload: command,
  });
  expect(saved.statusCode, saved.body).toBe(201);
  const clip = ClipCandidateSchema.parse(saved.json());
  expect(clip).toMatchObject({
    projectId,
    catalogVideoId: linked.id,
    createdBy: actor.userId,
    selection,
    languageEvidence,
    englishText: segment.text,
    notes: "Owner queue regression",
    tags: ["Fixture"],
    researchStatus: "candidate",
    exportStatus: "not_requested",
  });
  const readback = await get(local.cookie, base + "/items");
  expect(readback.statusCode, readback.body).toBe(200);
  const items = LibraryItemSchema.array().parse(readback.json());
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    id: clip.id,
    projectId,
    sourceId: linked.id,
    createdBy: actor.userId,
    kind: "clip",
    notes: "Owner queue regression",
    topics: ["Fixture"],
    content: {
      startMs: selection.exportStartMs,
      endMs: selection.exportEndMs,
      text: segment.text,
    },
  });
  const item = await get(local.cookie, base + "/items/" + clip.id);
  expect(item.statusCode, item.body).toBe(200);
  expect(LibraryItemSchema.parse(item.json())).toEqual(items[0]);
  expect(
    (
      await db.query("SELECT id FROM export_requests WHERE project_id = $1", [
        projectId,
      ])
    ).rows,
  ).toEqual([]);
}, 45_000);

it("charges pre-profile writes to the verified account across browser sessions, not visitor headers", async () => {
  const { db, login, inject } = await setup(
    undefined,
    false,
    undefined,
    false,
    true,
    true,
  );
  for (const name of ["alice", "bob"] as const)
    await db.query(
      "INSERT INTO users (id,external_subject,handle,normalized_handle,display_name,profile_pending) VALUES ($1,$2,$3,$3,'Invited member',true)",
      [randomUUID(), identitySubject(name), name],
    );
  const first = await login("alice");
  const second = await login("alice");
  const other = await login("bob");
  const register = (session: typeof first, ip: string, displayName: string) =>
    inject({
      method: "POST",
      url: "/cloud-api/api/session/register",
      headers: {
        origin,
        cookie: session.cookie,
        "x-vera-csrf": session.csrf,
        "cf-connecting-ip": ip,
      },
      payload: { displayName },
    });
  expect(first.state.registered).toBe(false);
  expect((await register(first, "203.0.113.1", " ")).statusCode).toBe(400);
  expect((await register(second, "203.0.113.2", " ")).statusCode).toBe(400);
  const refused = await register(first, "203.0.113.3", "Alice");
  expect(refused.statusCode).toBe(429);
  expect(refused.json().error.code).toBe("person_write_limit");
  expect((await register(other, "203.0.113.1", "Bob")).statusCode).toBe(200);
});

it("denies an unknown Discord identity at real catalog endpoints and fences approved sessions across removal and regrant", async () => {
  const { db, catalog, inject } = await setup(
    undefined,
    false,
    undefined,
    false,
    false,
    false,
    true,
  );
  const id = "9007199254740993";
  const owner = {
    userId: randomUUID(),
    externalSubject: "cognito:discord-route-owner",
  };
  await catalog.registerUser(owner, "Owner");
  const ownProject = await catalog.createProject(owner, { name: "Private" });
  async function discordLogin() {
    const begin = await inject({
      method: "GET",
      url: "/cloud-api/auth/discord/login",
    });
    expect(begin.statusCode).toBe(303);
    const state = new URL(String(begin.headers.location)).searchParams.get(
      "state",
    );
    const bindingName = loginCookieName(state!);
    const binding = begin.cookies.find((c) => c.name === bindingName)!.value;
    return inject({
      method: "GET",
      url: `/cloud-api/auth/discord/callback?state=${state}&code=${id}`,
      headers: { cookie: bindingName + "=" + binding },
    });
  }
  const denied = await discordLogin();
  expect(denied.statusCode).toBe(403);
  expect(denied.cookies.some((c) => c.name === SESSION_COOKIE && c.value)).toBe(
    false,
  );
  const headers = { origin, cookie: SESSION_COOKIE + "=" + "x".repeat(43) };
  for (const path of [
    "/api/projects",
    "/api/projects/discover",
    "/api/project-invitations",
    `/api/projects/${ownProject.id}/members`,
    `/api/projects/${ownProject.id}/sources`,
  ]) {
    expect(
      (await inject({ method: "GET", url: path, headers })).statusCode,
    ).toBe(401);
  }
  expect(
    (
      await inject({
        method: "POST",
        url: "/api/session/register",
        headers,
        payload: { displayName: "Unapproved" },
      })
    ).statusCode,
  ).toBe(401);
  expect(
    (
      await inject({
        method: "POST",
        url: "/api/projects",
        headers,
        payload: { name: "Unauthorized" },
      })
    ).statusCode,
  ).toBe(401);
  expect(
    (
      await db.query(
        "SELECT (SELECT count(*)::int FROM users) AS users,(SELECT count(*)::int FROM projects) AS projects,(SELECT count(*)::int FROM discord_account_identities) AS mappings",
      )
    ).rows,
  ).toEqual([{ users: 1, projects: 1, mappings: 0 }]);
  const account = { userId: randomUUID(), externalSubject: "discord:" + id };
  const handle = "user_" + account.userId.replaceAll("-", "").slice(0, 20);
  await db.query(
    "INSERT INTO users(id,external_subject,display_name,handle,normalized_handle,profile_pending) VALUES($1,$2,'Invited',$3,$3,true)",
    [account.userId, account.externalSubject, handle],
  );
  await db.query(
    "INSERT INTO discord_account_identities(discord_id,user_id,username,observed_at) VALUES($1,$2,'test.discord','1970-01-01T00:00:00Z')",
    [id, account.userId],
  );
  const granted = await discordLogin();
  expect(granted.statusCode).toBe(303);
  const cookie =
    SESSION_COOKIE +
    "=" +
    granted.cookies.find((c) => c.name === SESSION_COOKIE)!.value;
  const session = (
    await inject({ method: "GET", url: "/api/session", headers: { cookie } })
  ).json();
  expect(session.user).toEqual({
    id: account.userId,
    displayName: "test.discord",
  });
  const profile = await inject({
    method: "GET",
    url: "/api/session/profile",
    headers: { cookie },
  });
  expect(profile.statusCode).toBe(200);
  expect(profile.json()).toMatchObject({
    id: account.userId,
    externalSubject: "account:" + account.userId,
    handle: "test.discord",
  });
  expect(profile.body).not.toContain(id);

  expect(
    (
      await inject({ method: "GET", url: "/api/projects", headers: { cookie } })
    ).json(),
  ).toEqual([]);
  expect(
    (
      await inject({
        method: "GET",
        url: `/api/projects/${ownProject.id}/members`,
        headers: { cookie },
      })
    ).statusCode,
  ).toBe(403);
  await inviteAndAcceptFixtureMember(
    catalog,
    owner,
    ownProject.id,
    account.userId,
    "researcher",
  );
  expect(
    (
      await inject({ method: "GET", url: "/api/projects", headers: { cookie } })
    ).json(),
  ).toEqual([expect.objectContaining({ id: ownProject.id })]);
  expect((await db.query("SELECT * FROM verified_member_emails")).rows).toEqual(
    [],
  );
  await db.query(
    "UPDATE users SET admission_generation=1,admission_disabled=true WHERE id=$1",
    [account.userId],
  );
  expect(
    (await inject({ method: "GET", url: "/api/projects", headers: { cookie } }))
      .statusCode,
  ).toBe(401);
  await db.query(
    "UPDATE users SET admission_generation=2,admission_disabled=false WHERE id=$1",
    [account.userId],
  );
  expect(
    (await inject({ method: "GET", url: "/api/projects", headers: { cookie } }))
      .statusCode,
  ).toBe(401);
});
