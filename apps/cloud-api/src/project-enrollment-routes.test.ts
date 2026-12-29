import { randomUUID } from "node:crypto";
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
  browserAuth: {},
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
const setup = (token: string, client = "fixture") =>
  post(
    "/auth/enrollment/email-setup",
    { token, displayName: "New Person", password: "syntheticPassword" },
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
  expect((await setup(token)).json()).toEqual({ state: "waiting" });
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
