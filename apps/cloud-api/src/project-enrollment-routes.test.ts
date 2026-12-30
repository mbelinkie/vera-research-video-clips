import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import Fastify from "fastify";
import { ZodError } from "zod";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import { asCloudDatabase, runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  cognitoEnrollmentAdmission,
  cognitoRegistrationAdmission,
  cognitoRegistrationPassword,
} from "./registration-admission.ts";
import { deliverProjectEnrollmentMail } from "./registration-mail.ts";
import { registerProjectEnrollmentRoutes } from "./project-enrollment-routes.ts";
import type { CloudApiDependencies } from "./app.ts";
import { createBrowserAuth } from "./browser-auth/routes.ts";
import { loginCookieName, SESSION_COOKIE } from "./browser-auth/sessions.ts";
import { ENROLLMENT_STATUS_COOKIE } from "./browser-auth/enrollment-status.ts";
import { registerChromeConnection } from "./chrome-connection.ts";
import { mediaSlots } from "./usage-control.ts";
import { createPdfImporter } from "./pdf-import.ts";
import { digestSecret, secret } from "./browser-auth/flow.ts";
import { MemoryExtensionEnrollmentStore } from "./browser-auth/extension-enrollment.ts";
import type {
  IdentityProvider,
  DiscordVerifiedTokens,
} from "./browser-auth/provider.ts";

const issuer = "https://idp.example/pool",
  site = "https://vera.example";
const identity = () => ({
  userId: randomUUID(),
  externalSubject: `cognito:${issuer}#${randomUUID()}`,
});
const owner = identity(),
  producer = identity(),
  researcher = identity(),
  known = identity(),
  duplicate = identity();
let actor = producer;
const projectId = randomUUID(),
  otherProject = randomUUID();
const db = asCloudDatabase(new PGlite());
let time = Date.parse("2026-12-29T00:00:00Z");
const emailInstallation = new MemoryExtensionEnrollmentStore(() => time);
const catalog = new SharedProjectCatalog(
  db,
  new MemoryTranscriptObjectStore(),
  () => new Date(time),
  undefined,
  undefined,
  undefined,
  { ownerSubject: owner.externalSubject },
);
type PoolAccount = {
  Enabled: boolean;
  UserStatus: string;
  UserAttributes: { Name: string; Value: string }[];
};
const pool = new Map<string, PoolAccount>();
let loseSetResponse = false;
const transport = {
  adminGetUser: async (email: string) => pool.get(email),
  adminCreateUser: vi.fn(
    async (input: {
      Username: string;
      UserAttributes: { Name: string; Value: string }[];
    }) => {
      if (pool.has(input.Username)) throw Error("exists");
      pool.set(input.Username, {
        Enabled: true,
        UserStatus: "FORCE_CHANGE_PASSWORD",
        UserAttributes: [
          ...input.UserAttributes,
          { Name: "sub", Value: randomUUID() },
        ],
      });
    },
  ),
  adminSetUserPassword: vi.fn(
    async (input: { Username: string; Password: string }) => {
      pool.get(input.Username)!.UserStatus = "CONFIRMED";
      if (loseSetResponse) {
        loseSetResponse = false;
        throw Error("lost response");
      }
    },
  ),
};
const admission = cognitoEnrollmentAdmission(issuer, transport);
const mail: { id: string; to: string; subject: string; text: string }[] = [];
const key = new Uint8Array(32).fill(9);
const deps = {
  catalog,
  authenticate: async () => actor,
  browserAuth: { extensionEnrollment: emailInstallation },
  accountCreatorSubject: owner.externalSubject,
  publicApiOrigin: site,
  accountRegistrationEnabled: true,
  projectEnrollmentEnabled: true,
  enrollmentAdmission: admission,
  registrationAdmission: cognitoRegistrationAdmission(issuer, transport),
  registrationPassword: cognitoRegistrationPassword(issuer, transport),
  registrationMail: { send: vi.fn() },
  publicClientKey: (request: { headers: Record<string, string> }) =>
    request.headers["x-fixture-client"] ?? "fixture",
} as unknown as CloudApiDependencies;
const app = Fastify();
app.setErrorHandler((error, _request, reply) => {
  if (error instanceof ZodError)
    return reply.code(400).send({ error: "Invalid request" });
  return reply.send(error);
});
beforeAll(async () => {
  await runCloudMigrations(db);
  for (const [index, user] of [
    owner,
    producer,
    researcher,
    known,
    duplicate,
  ].entries()) {
    await db.query(
      "INSERT INTO users(id,external_subject,handle,normalized_handle,display_name) VALUES($1,$2,$3,$3,$3)",
      [user.userId, user.externalSubject, "person_" + index],
    );
  }
  for (const project of [projectId, otherProject]) {
    await db.query(
      "INSERT INTO projects(id,name,created_by) VALUES($1,'Fixture project',$2)",
      [project, producer.userId],
    );
    await db.query(
      "INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'researcher')",
      [project, producer.userId, researcher.userId],
    );
  }
  await db.query(
    "INSERT INTO verified_member_emails(user_id,email,observed_at) VALUES($1,'known@example.test',$2)",
    [known.userId, new Date(time).toISOString()],
  );
  registerProjectEnrollmentRoutes(app, deps);
});
afterAll(async () => {
  await app.close();
  await db.close();
});

const path = "/api/projects/" + projectId + "/enrollment";
const invite = (email: string, role = "editor", idempotencyKey = email) =>
  app.inject({
    method: "POST",
    url: path,
    payload: { target: { kind: "email", email }, role, idempotencyKey },
  });
const post = (url: string, payload: object, client = "fixture") =>
  app.inject({
    method: "POST",
    url,
    payload,
    headers: { origin: site, "x-fixture-client": client },
  });
const drain = async () =>
  deliverProjectEnrollmentMail(
    catalog,
    owner,
    "owner@example.test",
    site,
    {
      send: async (message) => {
        mail.push(message);
      },
    },
    key,
  );
const tokenFor = (email: string) =>
  /\?enrollment#([\w-]{43})/u.exec(
    mail.find(
      (message) =>
        message.to === email && message.text.includes("?enrollment#"),
    )!.text,
  )![1]!;
const current = async (id: string) =>
  (await app.inject(path))
    .json()
    .invitations.find((item: { id: string }) => item.id === id);
const setup = (token: string, client = "fixture", handoff?: string) =>
  post(
    "/auth/enrollment/email-setup",
    {
      token,
      displayName: "New Person",
      password: "syntheticPassword",
      ...(handoff ? { handoff } : {}),
    },
    client,
  );
const roleFor = async (userId: string) =>
  (
    await db.query(
      "SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2",
      [projectId, userId],
    )
  ).rows[0]?.role;

it("registers no enrollment routes without explicit opt-in and all private ports", async () => {
  for (const configure of [
    (config: CloudApiDependencies) => {
      config.projectEnrollmentEnabled = false;
    },
    (config: CloudApiDependencies) => {
      delete config.enrollmentAdmission;
    },
    (config: CloudApiDependencies) => {
      delete config.registrationMail;
    },
    (config: CloudApiDependencies) => {
      config.ownerSubject = owner.externalSubject;
    },
  ]) {
    const off = Fastify();
    try {
      const config = { ...deps };
      configure(config);
      registerProjectEnrollmentRoutes(off, config);
      expect((await off.inject("/auth/enrollment-capability")).json()).toEqual({
        enabled: false,
      });
      expect(
        (
          await off.inject({
            method: "POST",
            url: "/auth/enrollment/email-setup",
          })
        ).statusCode,
      ).toBe(404);
      expect((await off.inject(path)).statusCode).toBe(404);
    } finally {
      await off.close();
    }
  }
  expect((await app.inject("/auth/enrollment-capability")).json()).toEqual({
    enabled: true,
  });
});

it("directly grants a fresh known member once, rejects stale and ambiguous or disabled associations and unauthorized producers", async () => {
  actor = researcher;
  expect((await invite("known@example.test")).statusCode).toBe(403);
  actor = producer;
  const response = await invite("known@example.test");
  expect(response.statusCode).toBe(201);
  expect(response.json()).toEqual({
    kind: "member_granted",
    role: "editor",
    userId: known.userId,
  });
  expect(await roleFor(known.userId)).toBe("editor");
  expect((await invite("known@example.test")).json()).toEqual(response.json());
  expect((await invite("known@example.test", "viewer")).statusCode).toBe(409);
  await drain();
  expect(mail.filter((item) => item.to === "known@example.test")).toHaveLength(
    1,
  );
  await db.query(
    "UPDATE verified_member_emails SET email='stale@example.test',observed_at=$2 WHERE user_id=$1",
    [known.userId, new Date(time - 25 * 3_600_000).toISOString()],
  );
  expect((await invite("stale@example.test")).statusCode).toBe(404);
  await db.query(
    "UPDATE verified_member_emails SET email='ambiguous@example.test',observed_at=$2 WHERE user_id=$1",
    [known.userId, new Date(time).toISOString()],
  );
  await db.query(
    "INSERT INTO verified_member_emails(user_id,email,observed_at) VALUES($1,'ambiguous@example.test',$2)",
    [duplicate.userId, new Date(time).toISOString()],
  );
  expect((await invite("ambiguous@example.test")).statusCode).toBe(404);
  await db.query(
    "UPDATE verified_member_emails SET email='disabled@example.test' WHERE user_id=$1",
    [duplicate.userId],
  );
  await db.query("UPDATE users SET admission_disabled=true WHERE id=$1", [
    duplicate.userId,
  ]);
  expect((await invite("disabled@example.test")).statusCode).toBe(404);
  expect((await app.inject(path)).json().invitations).toEqual([]);
});

it("freezes owner approval and exact role, sends mail once, keeps pending unadmitted, and reconciles one concurrent claim", async () => {
  actor = producer;
  const email = "pending@example.test";
  const created = await invite(email, "viewer");
  expect(created.statusCode).toBe(201);
  const invitation = created.json().invitation;
  expect(invitation).toMatchObject({
    state: "awaiting_approval",
    role: "viewer",
    projectId,
  });
  expect((await app.inject("/api/enrollment/review")).statusCode).toBe(403);
  expect((await app.inject("/api/enrollment/policy")).statusCode).toBe(403);
  await drain();
  await drain();
  expect(mail.filter((item) => item.to === email)).toHaveLength(1);
  expect(mail.filter((item) => item.to === "owner@example.test")).toHaveLength(
    1,
  );
  const token = tokenFor(email);
  expect((await post("/auth/enrollment/inspect", { token })).json()).toEqual({
    state: "setup",
    target: { kind: "email", email },
  });
  const extensionOrigin = "chrome-extension://" + "a".repeat(32);
  const installationDigest = digestSecret(secret());
  const handoff = emailInstallation.start(extensionOrigin, installationDigest)!;
  expect((await setup(token, "fixture", handoff)).json()).toEqual({
    state: "waiting",
  });
  const source = emailInstallation.lookup(extensionOrigin, installationDigest);
  expect(source).toEqual({
    kind: "email_invitation",
    id: invitation.id,
    email,
  });
  if (!source || source === "pending")
    throw new Error("Missing bound email receipt");
  expect(await catalog.enrollmentReceipt(source)).toEqual({ state: "waiting" });
  expect(pool.has(email)).toBe(false);
  const review = "/api/enrollment/review/" + invitation.id + "/approve";
  const version = (await current(invitation.id)).version;
  expect((await post(review, { expectedVersion: version })).statusCode).toBe(
    403,
  );
  actor = owner;
  expect((await app.inject("/api/enrollment/review")).json().requests).toEqual([
    expect.objectContaining({
      kind: "invitation",
      request: expect.objectContaining({ id: invitation.id, role: "viewer" }),
    }),
  ]);
  expect(
    (await post(review, { expectedVersion: version, role: "administrator" }))
      .statusCode,
  ).toBe(400);
  const approved = await post(review, { expectedVersion: version });
  expect(approved.statusCode).toBe(200);
  expect(approved.json()).toMatchObject({
    state: "approved",
    role: "viewer",
    projectId,
  });
  expect((await app.inject("/api/enrollment/review")).json().requests).toEqual(
    [],
  );
  await drain();
  expect(mail.filter((item) => item.to === email)).toHaveLength(2);
  expect(
    mail
      .filter((item) => item.to === email)
      .every((item) => item.text.includes(token)),
  ).toBe(true);
  loseSetResponse = true;
  const claims = await Promise.all([
    setup(token, "first"),
    setup(token, "second"),
  ]);
  expect(claims.map((value) => value.statusCode).sort()).toEqual([200, 410]);
  expect(claims.find((value) => value.statusCode === 200)!.json()).toEqual({
    state: "joined",
  });
  const accounts = (
    await db.query(
      "SELECT user_id FROM verified_member_emails WHERE email=$1",
      [email],
    )
  ).rows;
  expect(accounts).toHaveLength(1);
  expect(await catalog.enrollmentReceipt(source)).toEqual({
    state: "ready",
    accountId: accounts[0]!.user_id,
  });
  expect(await roleFor(String(accounts[0]!.user_id))).toBe("viewer");
  expect(
    (
      await db.query(
        "SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2",
        [otherProject, accounts[0]!.user_id],
      )
    ).rows,
  ).toEqual([]);
  expect(transport.adminCreateUser).toHaveBeenCalledTimes(1);
  expect(transport.adminSetUserPassword).toHaveBeenCalledTimes(1);
  expect((await post("/auth/enrollment/inspect", { token })).json()).toEqual({
    state: "unavailable",
  });
});

it("keeps owner policy prospective and cancellation, expiration and inviter downgrade authoritative", async () => {
  actor = owner;
  expect((await app.inject("/api/enrollment/policy")).json()).toEqual({
    policy: "owner",
    version: 1,
  });
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/enrollment/policy",
        payload: { policy: "producer", expectedVersion: 1 },
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/enrollment/policy",
        payload: { policy: "owner", expectedVersion: 1 },
      })
    ).statusCode,
  ).toBe(409);
  actor = producer;
  const cancel = (await invite("cancel@example.test")).json().invitation;
  const expire = (await invite("expire@example.test")).json().invitation;
  const revoked = (await invite("revoked@example.test")).json().invitation;
  expect(cancel.state).toBe("approved");
  await drain();
  const token = tokenFor("cancel@example.test");
  expect(
    (
      await post(path + "/" + cancel.id + "/cancel", {
        expectedVersion: (await current(cancel.id)).version,
      })
    ).statusCode,
  ).toBe(200);
  expect((await setup(token, "cancel")).statusCode).toBe(410);
  expect(pool.has("cancel@example.test")).toBe(false);
  await db.query(
    "UPDATE project_members SET role='researcher' WHERE project_id=$1 AND user_id=$2",
    [projectId, producer.userId],
  );
  expect(
    (await setup(tokenFor("revoked@example.test"), "downgraded")).statusCode,
  ).toBe(410);
  expect(pool.has("revoked@example.test")).toBe(false);
  await db.query(
    "UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2",
    [projectId, producer.userId],
  );
  expect(
    (
      await post(path + "/" + revoked.id + "/cancel", {
        expectedVersion: (await current(revoked.id)).version,
      })
    ).statusCode,
  ).toBe(200);
  time += 8 * 24 * 3_600_000;
  expect(
    (await setup(tokenFor("expire@example.test"), "expire")).statusCode,
  ).toBe(410);
  expect(pool.has("expire@example.test")).toBe(false);
  expect((await app.inject(path)).json().invitations).toEqual([]);
  expect(expire.state).toBe("approved");
});

it("admits email-free Discord identities through real invite, OAuth, request and approval routes", async () => {
  const enrollment = Fastify();
  const browser = Fastify();
  enrollment.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError)
      return reply.code(400).send({ error: "Invalid request" });
    return reply.send(error);
  });
  let subject: `discord:${string}` = "discord:9007199254740994";
  let username = "person_0";
  const tokens = (): DiscordVerifiedTokens => ({
    provider: "discord",
    subject,
    username,
    accessToken: "synthetic-access",
    refreshToken: "synthetic-refresh",
    expiresAtMs: time + 90_000,
  });
  const discord: IdentityProvider<DiscordVerifiedTokens> = {
    authorizeUrl: ({ state }) => "https://idp.example/?state=" + state,
    exchange: async () => tokens(),
    refresh: async () => tokens(),
    revoke: vi.fn(async () => {}),
    logoutUrl: () => site,
  };
  const auth = createBrowserAuth({
    publicOrigin: site,
    trustedProxyPeers: [],
    catalog,
    provider: discord,
    discordProvider: discord,
    now: () => time,
  });
  auth.routes(browser, undefined, undefined, undefined, true);
  const enrollmentDeps = { ...deps, browserAuth: auth };
  registerProjectEnrollmentRoutes(enrollment, enrollmentDeps);
  registerChromeConnection(
    enrollment,
    enrollmentDeps,
    { picture: mediaSlots(), savedPage: mediaSlots() },
    createPdfImporter(enrollmentDeps),
  );
  const extensionOrigin = "chrome-extension://" + "a".repeat(32);
  const otherExtension = "chrome-extension://" + "b".repeat(32);
  const extensionPost = (
    route: string,
    payload: object,
    origin = extensionOrigin,
  ) =>
    enrollment.inject({
      method: "POST",
      url: "/extension/v1/" + route,
      payload,
      headers: { origin },
    });
  const send = (url: string, payload: object) =>
    enrollment.inject({
      method: "POST",
      url,
      payload,
      headers: { origin: site },
    });
  const start = async (token?: string, handoff?: string) => {
    const response = await browser.inject(
      token
        ? {
            method: "POST",
            url: "/auth/discord/enrollment",
            payload: { token, ...(handoff ? { handoff } : {}) },
            headers: { host: "vera.example", origin: site },
          }
        : { url: "/auth/discord/login", headers: { host: "vera.example" } },
    );
    expect(response.statusCode).toBe(token ? 200 : 303);
    const state = new URL(
      token ? response.json().authorizeUrl : response.headers.location!,
    ).searchParams.get("state")!;
    const binding = response.cookies.find(
      (c) => c.name === loginCookieName(state),
    )!.value;
    return { state, cookie: loginCookieName(state) + "=" + binding };
  };
  const callback = (attempt: Awaited<ReturnType<typeof start>>) =>
    browser.inject({
      url: "/auth/discord/callback?code=fixture&state=" + attempt.state,
      headers: { host: "vera.example", cookie: attempt.cookie },
    });
  const request = (state: string, cookie: string) =>
    browser.inject({
      method: "POST",
      url: "/auth/discord/request",
      payload: { state },
      headers: { host: "vera.example", origin: site, cookie },
    });
  const statusCookie = (response: Awaited<ReturnType<typeof callback>>) =>
    ENROLLMENT_STATUS_COOKIE +
    "=" +
    response.cookies.find((c) => c.name === ENROLLMENT_STATUS_COOKIE)!.value;
  const selectorFrom = (response: Awaited<ReturnType<typeof callback>>) =>
    new URL(response.headers.location!, site).searchParams.get("status")!;
  const statusPoll = (selector: string, cookie = "", origin = site) =>
    browser.inject({
      method: "POST",
      url: "/auth/discord/enrollment-status",
      payload: { selector },
      headers: { host: "vera.example", origin, cookie },
    });
  const find = async () =>
    (
      await db.query("SELECT id,handle FROM users WHERE external_subject=$1", [
        subject,
      ])
    ).rows[0];
  const create = async (name: string) => {
    actor = producer;
    const response = await send(path, {
      target: { kind: "discord", username: name },
      role: "viewer",
      idempotencyKey: randomUUID(),
    });
    expect(response.statusCode).toBe(201);
    return response.json();
  };
  const approve = async (id: string) => {
    actor = owner;
    const version = (
      await db.query(
        "SELECT version FROM project_enrollment_invitations WHERE id=$1",
        [id],
      )
    ).rows[0]!.version;
    return send("/api/enrollment/review/" + id + "/approve", {
      expectedVersion: version,
    });
  };
  try {
    actor = owner;
    const policy = (await enrollment.inject("/api/enrollment/policy")).json();
    if (policy.policy !== "owner")
      expect(
        (
          await enrollment.inject({
            method: "PUT",
            url: "/api/enrollment/policy",
            payload: { policy: "owner", expectedVersion: policy.version },
          })
        ).statusCode,
      ).toBe(200);
    const pending = await create("person_0");
    expect(pending.invitation.state).toBe("awaiting_approval");
    const statusKey = secret();
    const installation = await extensionPost("enrollment-start", {
      digest: digestSecret(statusKey),
    });
    expect(installation.statusCode).toBe(200);
    const handoff = installation.json().handoff;
    expect(
      (await extensionPost("enrollment-status", { key: statusKey })).json(),
    ).toEqual({ state: "pending" });
    expect(
      (
        await extensionPost(
          "enrollment-status",
          { key: statusKey },
          otherExtension,
        )
      ).json(),
    ).toEqual({ state: "unavailable" });
    expect(
      (
        await extensionPost("pair", {
          digest: digestSecret(secret()),
          enrollmentKey: statusKey,
        })
      ).statusCode,
    ).toBe(403);
    username = "wrong.account";
    expect(
      (await callback(await start(pending.token, handoff))).json().error.code,
    ).toBe("discord_wrong_account");
    // In a browser, the same link comes back in the fragment so the person can
    // switch Discord accounts. The server has not used it up.
    const wrong = await start(pending.token);
    const wrongPage = await browser.inject({
      url: "/auth/discord/callback?code=fixture&state=" + wrong.state,
      headers: {
        host: "vera.example",
        cookie: wrong.cookie,
        accept: "text/html",
      },
    });
    expect(wrongPage.headers.location).toBe(
      "/?signin=discord_wrong_account#invitation=" + pending.token,
    );
    expect(wrongPage.headers["cache-control"]).toBe("no-store");
    expect(
      (await extensionPost("enrollment-status", { key: statusKey })).json(),
    ).toEqual({ state: "pending" });
    expect(await find()).toBeUndefined();
    username = "person_0";
    const first = await start(pending.token, handoff);
    const waiting = await callback(first);
    expect(
      new URL(waiting.headers.location!, site).searchParams.get("signin"),
    ).toBe("discord_enrollment_waiting");
    const waitingSelector = selectorFrom(waiting);
    const waitingCookie = statusCookie(waiting);
    expect(waiting.cookies.some((c) => c.name === SESSION_COOKIE)).toBe(false);
    expect(waiting.headers.location).not.toContain(waitingCookie.split("=")[1]);
    expect((await statusPoll(waitingSelector)).json()).toEqual({
      state: "unavailable",
    });
    expect((await statusPoll(randomUUID(), waitingCookie)).json()).toEqual({
      state: "unavailable",
    });
    expect(
      (
        await statusPoll(
          waitingSelector,
          waitingCookie,
          "https://other.example",
        )
      ).statusCode,
    ).toBe(403);
    expect((await statusPoll(waitingSelector, waitingCookie)).json()).toEqual({
      state: "waiting",
    });
    expect(
      (await extensionPost("enrollment-status", { key: statusKey })).json(),
    ).toEqual({ state: "waiting" });
    expect((await callback(first)).statusCode).toBe(400);
    expect(await find()).toBeUndefined();
    const wrongSubject = subject;
    subject = "discord:9007199254740995";
    expect((await callback(await start(pending.token))).json().error.code).toBe(
      "discord_wrong_account",
    );
    subject = wrongSubject;
    const stale = await start();
    expect((await approve(pending.invitation.id)).json().state).toBe(
      "consumed",
    );
    expect((await statusPoll(waitingSelector, waitingCookie)).json()).toEqual({
      state: "ready",
    });
    const admitted = await find();
    expect(admitted).toBeDefined();
    expect(
      (await extensionPost("enrollment-status", { key: statusKey })).json(),
    ).toEqual({ state: "ready" });
    const captureKey = randomBytes(32);
    const captureDigest = createHash("sha256").update(captureKey).digest("hex");
    const pair = async () => {
      const response = await extensionPost("pair", {
        digest: captureDigest,
        enrollmentKey: statusKey,
      });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    actor = owner;
    expect(
      (await send("/api/extension-connections", await pair())).statusCode,
    ).toBe(403);
    expect(
      (await extensionPost("enrollment-status", { key: statusKey })).json(),
    ).toEqual({ state: "ready" });
    actor = {
      userId: String(admitted!.id) as typeof actor.userId,
      externalSubject: subject,
    };
    expect(
      (await send("/api/extension-connections", await pair())).statusCode,
    ).toBe(200);
    expect(
      (await extensionPost("enrollment-status", { key: statusKey })).json(),
    ).toEqual({ state: "unavailable" });
    expect(await catalog.chromeActor(extensionOrigin, captureDigest)).toEqual(
      actor,
    );
    expect(admitted!.handle).not.toBe("person_0");
    expect(await roleFor(String(admitted!.id))).toBe("viewer");
    expect((await callback(stale)).json().error.code).toBe(
      "discord_not_approved",
    );
    expect(
      (await callback(await start())).cookies.some(
        (c) => c.name === SESSION_COOKIE && c.value,
      ),
    ).toBe(true);
    expect(
      (
        await db.query(
          "SELECT 1 FROM verified_member_emails WHERE user_id=$1",
          [admitted!.id],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (await db.query("SELECT handle FROM users WHERE id=$1", [owner.userId]))
        .rows[0]!.handle,
    ).toBe("person_0");
    await db.query("UPDATE users SET admission_disabled=true WHERE id=$1", [
      admitted!.id,
    ]);
    expect((await callback(await start())).json().error.code).toBe(
      "discord_not_approved",
    );
    expect((await statusPoll(waitingSelector, waitingCookie)).json()).toEqual({
      state: "unavailable",
    });

    subject = "discord:9007199254740996";
    username = "approved.first";
    const early = await create(username);
    expect((await approve(early.invitation.id)).json().state).toBe("approved");
    expect(await find()).toBeUndefined();
    const ready = await callback(await start(early.token));
    expect(
      new URL(ready.headers.location!, site).searchParams.get("signin"),
    ).toBe("discord_enrollment_ready");
    expect(
      (await statusPoll(selectorFrom(ready), statusCookie(ready))).json(),
    ).toEqual({ state: "ready" });
    expect(
      (await statusPoll(waitingSelector, statusCookie(ready))).json(),
    ).toEqual({ state: "unavailable" });
    expect(ready.cookies.some((c) => c.name === SESSION_COOKIE)).toBe(false);
    expect(await roleFor(String((await find())!.id))).toBe("viewer");

    subject = "discord:9007199254740997";
    username = "standalone";
    const continuation = async () => {
      const response = await callback(await start());
      expect(response.headers.location).toContain("signin=discord_request");
      const state = new URLSearchParams(
        new URL(response.headers.location!, site).hash.slice(1),
      ).get("proof")!;
      const cookie =
        loginCookieName(state) +
        "=" +
        response.cookies.find((c) => c.name === loginCookieName(state))!.value;
      return { state, cookie };
    };
    let proof = await continuation();
    expect((await request(proof.state, "")).statusCode).toBe(400);
    proof = await continuation();
    time += 301_000;
    expect((await request(proof.state, proof.cookie)).statusCode).toBe(400);
    proof = await continuation();
    const submitted = await request(proof.state, proof.cookie);
    expect(submitted.statusCode).toBe(202);
    const requestSelector = submitted.json().selector;
    const requestCookie = statusCookie(submitted);
    expect((await statusPoll(requestSelector, requestCookie)).json()).toEqual({
      state: "waiting",
    });
    expect(
      (await statusPoll(requestSelector, statusCookie(ready))).json(),
    ).toEqual({ state: "unavailable" });
    expect(submitted.cookies.some((c) => c.name === SESSION_COOKIE)).toBe(
      false,
    );
    expect((await request(proof.state, proof.cookie)).statusCode).toBe(400);
    expect(await find()).toBeUndefined();
    actor = owner;
    const review = (await enrollment.inject("/api/enrollment/review"))
      .json()
      .requests.find((r: { kind: string }) => r.kind === "discord_request");
    expect(review.request.username).toBe(username);
    const approvePath =
      "/api/enrollment/discord-requests/" + review.request.id + "/approve";
    actor = producer;
    expect(
      (await send(approvePath, { projects: [], canStartProjects: true }))
        .statusCode,
    ).toBe(403);
    actor = owner;
    expect(
      (await send(approvePath, { projects: [], canStartProjects: true })).json()
        .state,
    ).toBe("approved");
    expect(await find()).toBeDefined();
    expect((await statusPoll(requestSelector, requestCookie)).json()).toEqual({
      state: "ready",
    });
    expect(
      (await callback(await start())).cookies.some(
        (c) => c.name === SESSION_COOKIE && c.value,
      ),
    ).toBe(true);
    expect(
      (
        await db.query(
          "SELECT 1 FROM verified_member_emails WHERE user_id=$1",
          [(await find())!.id],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await browser.close();
    await enrollment.close();
  }
});

it("cancels at once even when the invitation email went out after the Producer opened Members", async () => {
  actor = producer;
  const shown = (await invite("late-cancel@example.test")).json().invitation;
  await drain();
  const token = tokenFor("late-cancel@example.test");
  expect((await current(shown.id)).version).toBeGreaterThan(shown.version);
  const cancelled = await post(path + "/" + shown.id + "/cancel", {});
  expect(cancelled.statusCode).toBe(200);
  expect(cancelled.json().state).toBe("cancelled");
  expect((await setup(token, "late-cancel")).statusCode).toBe(410);
  expect((await post("/auth/enrollment/inspect", { token })).json()).toEqual({
    state: "unavailable",
  });
});

it("tells a Producer when a member's email needs verifying again, and nothing about ambiguous ones", async () => {
  actor = producer;
  await db.query("DELETE FROM verified_member_emails WHERE user_id=$1", [
    researcher.userId,
  ]);
  await db.query(
    "INSERT INTO verified_member_emails(user_id,email,observed_at) VALUES($1,'away@example.test',$2)",
    [researcher.userId, new Date(time - 25 * 3_600_000).toISOString()],
  );
  const response = await invite("away@example.test");
  expect(response.statusCode).toBe(404);
  expect(response.json().message).toBe(
    "The email address needs to be verified again before an invitation can be sent. Ask the recipient to sign in to VERA, then invite again.",
  );
});

it("clears a Discord request once that person is in, and never strands a failed approval", async () => {
  const proof = {
    subject: "discord:9007199254740998" as const,
    username: "asked.first",
    observedAt: new Date(time).toISOString(),
  };
  const requested = await catalog.accountRegistrationRequests.submitDiscord(
    proof,
    "asked-first",
  );
  if (requested.kind !== "new") throw new Error("Expected a new request");
  const listed = async () =>
    (await catalog.accountRegistrationRequests.listEnrollmentReview(owner))
      .map((item) => item.request.id)
      .includes(requested.id);
  expect(await listed()).toBe(true);
  // The same person is let in through an invitation from the owner's project.
  const invited = await catalog.inviteEnrollmentByDiscord(
    producer,
    projectId,
    {
      target: { kind: "discord", username: proof.username },
      role: "viewer",
      idempotencyKey: randomUUID(),
    },
    () => {},
  );
  if (invited.kind !== "discord_invitation" || !invited.token)
    throw new Error("Expected a Discord link");
  await catalog.decideProjectEnrollment(
    owner,
    invited.invitation.id,
    { expectedVersion: invited.invitation.version },
    true,
  );
  expect(
    (await catalog.claimDiscordEnrollment(invited.token, proof)).state,
  ).toBe("joined");
  expect(await listed()).toBe(false);
  await expect(
    catalog.approveDiscordRegistration(owner, requested.id, {
      projects: [],
      canStartProjects: true,
    }),
  ).rejects.toMatchObject({ statusCode: 410 });
  expect(
    (
      await db.query(
        "SELECT state FROM discord_registration_requests WHERE id=$1",
        [requested.id],
      )
    ).rows[0]!.state,
  ).toBe("pending");
  expect(
    (
      await catalog.accountRegistrationRequests.declineDiscord(
        owner,
        requested.id,
      )
    ).state,
  ).toBe("declined");
  expect(
    (
      await db.query("SELECT id FROM users WHERE external_subject=$1", [
        proof.subject,
      ])
    ).rows,
  ).toHaveLength(1);
});

it("lets nobody in through an invitation while its project is archived", async () => {
  const email = "archived@example.test";
  const created = await catalog.inviteEnrollmentByEmail(
    producer,
    projectId,
    {
      target: { kind: "email", email },
      role: "viewer",
      idempotencyKey: randomUUID(),
    },
    () => {},
  );
  if (created.kind !== "email_invitation") throw new Error("Expected new");
  await drain();
  actor = producer;
  const { id, version } = await current(created.invitation.id);
  await catalog.decideProjectEnrollment(
    owner,
    id,
    { expectedVersion: version },
    true,
  );
  await catalog.changeProjectState(producer, projectId, "archive", {
    expectedVersion: Number(
      (await db.query("SELECT version FROM projects WHERE id=$1", [projectId]))
        .rows[0]!.version,
    ),
    idempotencyKey: randomUUID(),
  });
  expect((await setup(tokenFor(email), "archived")).statusCode).toBe(410);
  expect(pool.has(email)).toBe(false);
});
