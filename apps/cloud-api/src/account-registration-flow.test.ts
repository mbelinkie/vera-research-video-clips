import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import Fastify from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import type { AuthenticatedActor } from "@research-video/contracts";
import { asCloudDatabase, runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  installPublicRegistrationLimits,
  registerAccountRegistrationRoutes,
} from "./account-registration-routes.ts";
import type { CloudApiDependencies } from "./app.ts";
import {
  cognitoRegistrationAdmission,
  cognitoRegistrationPassword,
} from "./registration-admission.ts";
import {
  deliverRegistrationMail,
  RegistrationMailFailure,
  type RegistrationMail,
} from "./registration-mail.ts";

// The real routes, catalog, migrations and Cognito adapters, over a stand-in
// user pool and outbox. No provider or mail service is contacted.
const issuer = "https://idp.example/pool";
const ownerSubject = `cognito:${issuer}#${randomUUID()}`;
const site = "https://vera.example";
const day = 24 * 3_600_000;

type PoolUser = {
  Enabled: boolean;
  UserStatus: string;
  UserAttributes: { Name: string; Value: string }[];
  password?: string;
};
const pool = new Map<string, PoolUser>();
let loseNextAnswer = false;
let afterProvision: (() => Promise<void>) | undefined;
const transport = {
  adminGetUser: async (email: string) => pool.get(email),
  adminCreateUser: async (input: {
    Username: string;
    UserAttributes: { Name: string; Value: string }[];
  }) => {
    pool.set(input.Username, {
      Enabled: true,
      UserStatus: "FORCE_CHANGE_PASSWORD",
      UserAttributes: [
        ...input.UserAttributes,
        { Name: "sub", Value: randomUUID() },
      ],
    });
  },
  adminSetUserPassword: async (input: {
    Username: string;
    Password: string;
  }) => {
    const user = pool.get(input.Username)!;
    user.password = input.Password;
    user.UserStatus = "CONFIRMED";
  },
};

const database = asCloudDatabase(new PGlite());
let now = Date.parse("2026-12-28T12:00:00Z");
const catalog = new SharedProjectCatalog(
  database,
  new MemoryTranscriptObjectStore(),
  () => new Date(now),
  undefined,
  undefined,
  undefined,
  { ownerSubject },
);
const owner = { userId: randomUUID(), externalSubject: ownerSubject };
const project = randomUUID();
const secondProject = randomUUID();
let actor: AuthenticatedActor = owner;
const outbox: { to: string; subject: string; text: string }[] = [];
const app = Fastify();

beforeAll(async () => {
  await runCloudMigrations(database);
  await database.query(
    "INSERT INTO users(id,external_subject,handle,normalized_handle,display_name) VALUES($1,$2,'matthew','matthew','Matthew')",
    [owner.userId, ownerSubject],
  );
  for (const [id, name] of [
    [project, "Harbor Lights"],
    [secondProject, "City of Bridges"],
  ]) {
    await database.query(
      "INSERT INTO projects(id,name,created_by) VALUES($1,$2,$3)",
      [id, name, owner.userId],
    );
    await database.query(
      "INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'owner')",
      [id, owner.userId],
    );
  }
  const admission = cognitoRegistrationAdmission(issuer, transport);
  const deps = {
    catalog,
    authenticate: async () => actor,
    browserAuth: {},
    accountCreatorSubject: ownerSubject,
    publicApiOrigin: site,
    accountRegistrationEnabled: true,
    registrationAdmission: {
      provision: async (input: Parameters<typeof admission.provision>[0]) => {
        const identity = await admission.provision(input);
        if (loseNextAnswer) {
          loseNextAnswer = false;
          throw new Error("The answer was lost.");
        }
        await afterProvision?.();
        return identity;
      },
    },
    registrationPassword: cognitoRegistrationPassword(issuer, transport),
    registrationMail: { send: async () => {} },
  } as unknown as CloudApiDependencies;
  installPublicRegistrationLimits(app, deps);
  registerAccountRegistrationRoutes(app, deps);
});
afterAll(async () => {
  await app.close();
  await database.close();
});

const post = (url: string, payload: object) =>
  app.inject({ method: "POST", url, payload, headers: { origin: site } });
/** An hour later each time, so the repeat limits don't get in the way. */
async function ask(email: string, displayName = "Alex Rivera", note = "") {
  now += 3_600_001;
  const response = await post("/auth/account-request", {
    email,
    displayName,
    note,
  });
  expect(response.statusCode).toBe(202);
  return response.json();
}
async function waiting() {
  const response = await app.inject("/api/account-requests");
  expect(response.statusCode).toBe(200);
  return (response.json() as { requests: { id: string; email: string }[] })
    .requests;
}
const requestFor = async (email: string) =>
  (await waiting()).find((request) => request.email === email)!;
async function deliver(
  mail: RegistrationMail = {
    send: async (message) => void outbox.push(message),
  },
) {
  outbox.length = 0;
  await deliverRegistrationMail(
    catalog.accountRegistrationRequests,
    owner,
    "matthew@example.test",
    "Matthew",
    site,
    mail,
  );
  return outbox;
}
const linkFrom = (mail: { text: string }) =>
  /\?choose-registration-password#([\w-]{43})/u.exec(mail.text)![1]!;
const accounts = async (email: string) => {
  const sub = pool
    .get(email)
    ?.UserAttributes.find((attribute) => attribute.Name === "sub")?.Value;
  return (
    await database.query<{ id: string; can_start_projects: boolean }>(
      "SELECT id, can_start_projects FROM users WHERE external_subject=$1",
      [`cognito:${issuer}#${sub}`],
    )
  ).rows;
};
const choices = {
  projects: [
    { projectId: project, role: "researcher" },
    { projectId: secondProject, role: "administrator" },
  ],
  canStartProjects: true,
};

it("takes a person from the form to one account with exactly the chosen access", async () => {
  const email = "alex@example.test";
  await ask(email, "Alex Rivera", "The 1977 blackout");
  expect(pool.size).toBe(0);
  expect((await database.query("SELECT 1 FROM users")).rows).toHaveLength(1);
  const asked = await deliver();
  expect(asked.find(({ to }) => to === "matthew@example.test")).toMatchObject({
    subject: "Alex Rivera is asking for a VERA account",
  });

  const { id } = await requestFor(email);
  const approve = () => post(`/api/account-requests/${id}/approve`, choices);
  loseNextAnswer = true;
  expect((await approve()).statusCode).toBe(500);
  // The outcome was unclear: the same choices finish it, others can't.
  expect(
    (
      await post(`/api/account-requests/${id}/approve`, {
        ...choices,
        canStartProjects: false,
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (await post(`/api/account-requests/${id}/decline`, {})).statusCode,
  ).toBe(409);
  expect((await approve()).statusCode).toBe(200);
  expect((await approve()).statusCode).toBe(200);
  expect(pool.size).toBe(1);
  const [account, ...others] = await accounts(email);
  expect(others).toEqual([]);
  expect(account!.can_start_projects).toBe(true);
  expect(
    (
      await database.query(
        "SELECT project_id, role FROM project_members WHERE user_id=$1 ORDER BY role",
        [account!.id],
      )
    ).rows,
  ).toEqual([
    { project_id: secondProject, role: "administrator" },
    { project_id: project, role: "researcher" },
  ]);

  const [ready] = (await deliver()).filter(({ to }) => to === email);
  expect(ready!.subject).toBe("Your VERA account is ready");
  expect(ready!.text).toContain("Harbor Lights as a Researcher");
  expect(ready!.text).toContain("City of Bridges as a Producer");
  expect(ready!.text).toContain("Matthew added you to");
  const token = linkFrom(ready!);

  // A working link survives someone else asking again with the same address.
  await ask(email);
  expect((await deliver()).map(({ subject }) => subject)).toEqual([
    "Your VERA account request",
  ]);
  now += 7 * day;
  const password = { password: "Synthetic-password-1" };
  const choose = (value: string) =>
    post("/auth/choose-registration-password", { token: value, ...password });
  expect((await choose(token)).statusCode).toBe(410);
  // Once it has run out, asking again sends a new one. Nothing else changes.
  await ask(email);
  const [renewed] = (await deliver()).filter(({ text }) =>
    text.includes("choose-registration-password"),
  );
  expect((await choose(token)).statusCode).toBe(410);
  expect((await choose(linkFrom(renewed!))).statusCode).toBe(204);
  expect((await choose(linkFrom(renewed!))).statusCode).toBe(410);
  expect(await accounts(email)).toHaveLength(1);

  actor = {
    userId: account!.id,
    externalSubject: `cognito:${issuer}#${pool.get(email)!.UserAttributes.at(-1)!.Value}`,
  };
  try {
    expect(
      (await app.inject("/api/account-registration/first-visit")).json(),
    ).toEqual({ registered: true, addedBy: "Matthew" });
    expect((await app.inject("/api/account-requests")).statusCode).toBe(403);
    await post("/api/account-registration/first-visit", {});
    expect(
      (await app.inject("/api/account-registration/first-visit")).json(),
    ).toEqual({ registered: false });
  } finally {
    actor = owner;
  }
});

it("never lets someone who was shut out back in", async () => {
  // Their VERA account and their sign-in are both disabled.
  const email = "removed@example.test";
  await ask(email, "Removed Person");
  const first = await requestFor(email);
  await post(`/api/account-requests/${first.id}/approve`, choices);
  const [mail] = (await deliver()).filter(
    ({ to, subject }) =>
      to === email && subject === "Your VERA account is ready",
  );
  const [account] = await accounts(email);
  await database.query("UPDATE users SET admission_disabled=true WHERE id=$1", [
    account!.id,
  ]);
  pool.get(email)!.Enabled = false;
  const choose = () =>
    post("/auth/choose-registration-password", {
      token: linkFrom(mail!),
      password: "Synthetic-password-1",
    });
  expect((await choose()).statusCode).toBe(410);
  // Asking again gives them neither a new request to approve nor a new link.
  now += 8 * day;
  await ask(email, "Removed Person");
  expect(await requestFor(email)).toBeUndefined();
  expect(
    (await deliver()).some(({ text }) =>
      text.includes("registration-password"),
    ),
  ).toBe(false);
  expect((await choose()).statusCode).toBe(410);
  expect(pool.get(email)!.password).toBeUndefined();

  // An account VERA didn't make for this request is refused, and the request
  // stays open so it can still be declined.
  const old = "older@example.test";
  pool.set(old, {
    Enabled: false,
    UserStatus: "CONFIRMED",
    UserAttributes: [
      { Name: "email", Value: old },
      { Name: "sub", Value: randomUUID() },
    ],
  });
  const before = structuredClone(pool.get(old));
  await ask(old, "Older Account");
  const second = await requestFor(old);
  expect(
    (await post(`/api/account-requests/${second.id}/approve`, choices))
      .statusCode,
  ).toBe(409);
  expect(pool.get(old)).toEqual(before);
  expect(await accounts(old)).toEqual([]);
  await deliver();
  expect(
    (await post(`/api/account-requests/${second.id}/decline`, {})).statusCode,
  ).toBe(200);
  expect(await deliver()).toEqual([]);
});

it("keeps line breaks out of names, which become email subjects", async () => {
  const response = await post("/auth/account-request", {
    email: "header@example.test",
    displayName: "Alex\r\nBcc: everyone@example.test",
  });
  expect(response.statusCode).not.toBe(202);
});

it("keeps approval failures visible, increases the delay, and sends one delivered copy", async () => {
  const email = "retry@example.test";
  await ask(email);
  const { id } = await requestFor(email);
  expect(
    (await post(`/api/account-requests/${id}/approve`, choices)).statusCode,
  ).toBe(200);
  const attemptIds: string[] = [];
  const mail: RegistrationMail = {
    async send(message) {
      if (message.subject !== "Your VERA account is ready") {
        outbox.push(message);
        return;
      }
      attemptIds.push(message.id);
      if (attemptIds.length <= 2) throw new RegistrationMailFailure(true);
      outbox.push(message);
    },
  };
  expect((await deliver(mail)).map(({ subject }) => subject)).toEqual(
    expect.arrayContaining([
      "Your VERA account request",
      "Alex Rivera is asking for a VERA account",
    ]),
  );
  expect(attemptIds).toHaveLength(1);
  expect(await requestFor(email)).toMatchObject({
    approvalMailProblem: "retrying",
  });
  now += 29_999;
  expect(await deliver(mail)).toEqual([]);
  expect(attemptIds).toHaveLength(1);
  now++;
  expect(await deliver(mail)).toEqual([]);
  expect(attemptIds).toHaveLength(2);
  now += 59_999;
  expect(await deliver(mail)).toEqual([]);
  expect(attemptIds).toHaveLength(2);
  now++;
  const [approved] = await deliver(mail);
  expect(approved).toMatchObject({
    to: email,
    subject: "Your VERA account is ready",
  });
  expect(attemptIds).toHaveLength(3);
  expect(new Set(attemptIds).size).toBe(1);
  expect(await requestFor(email)).toBeUndefined();
  expect(await deliver(mail)).toEqual([]);
  expect(attemptIds).toHaveLength(3);
});

it("holds an approval durably before send and preserves its link if the process loses the receipt", async () => {
  const email = "interrupted@example.test";
  await ask(email);
  const { id } = await requestFor(email);
  await deliver();
  expect(
    (await post(`/api/account-requests/${id}/approve`, choices)).statusCode,
  ).toBe(200);
  const requests = catalog.accountRegistrationRequests;
  const pending = (await requests.pendingMail(owner)).find(
    (mail) => mail.request_id === id,
  )!;
  let accept!: (token: string) => void;
  let stop!: (error: Error) => void;
  const accepted = new Promise<string>((resolve) => {
    accept = resolve;
  });
  const interrupted = new Promise<never>((_resolve, reject) => {
    stop = reject;
  });
  const first = expect(
    requests.deliverMail(owner, pending, async (token) => {
      accept(token!);
      return interrupted;
    }),
  ).rejects.toThrow("simulated process loss");
  const token = await accepted;
  // A second worker can even hold the stale due row read by the first worker.
  await requests.deliverMail(owner, pending, async () => {
    throw new Error("The claimed row must never send again.");
  });
  stop(new Error("simulated process loss"));
  await first;
  now += 61_000;
  expect(await requestFor(email)).toMatchObject({
    approvalMailProblem: "unconfirmed",
  });
  expect(await deliver()).toEqual([]);
  expect(
    (
      await post("/auth/choose-registration-password", {
        token,
        password: randomUUID(),
      })
    ).statusCode,
  ).toBe(204);
});

it.each(["revise", "decline"] as const)(
  "lets the owner %s after a project grant is refused",
  async (decision) => {
    const email = `${decision}@example.test`;
    await ask(email);
    const { id } = await requestFor(email);
    const requests = catalog.accountRegistrationRequests;
    const original = await requests.prepareApproval(owner, id, choices);
    afterProvision = async () => {
      await database.query(
        "UPDATE project_members SET role='editor' WHERE project_id=$1 AND user_id=$2",
        [project, owner.userId],
      );
    };
    try {
      expect(
        (await post(`/api/account-requests/${id}/approve`, choices)).statusCode,
      ).toBe(403);
      expect(await accounts(email)).toEqual([]);
      expect(await requestFor(email)).toMatchObject({
        state: "pending",
        approval: null,
      });
    } finally {
      afterProvision = undefined;
      await database.query(
        "UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2",
        [project, owner.userId],
      );
    }
    if (decision === "decline") {
      expect(
        (await post(`/api/account-requests/${id}/decline`, {})).statusCode,
      ).toBe(200);
      expect(await requestFor(email)).toBeUndefined();
      expect(await accounts(email)).toEqual([]);
      return;
    }
    const revised = { projects: [], canStartProjects: true };
    const next = await requests.prepareApproval(owner, id, revised);
    expect(next.revision).not.toBe(original.revision);
    const sub = pool
      .get(email)!
      .UserAttributes.find(({ Name }) => Name === "sub")!.Value;
    await requests.reopen(owner, id, original.revision);
    expect(await requestFor(email)).toMatchObject({
      state: "approving",
      approval: revised,
    });
    await expect(
      catalog.finishAccountRegistration(
        owner,
        id,
        original.revision,
        `cognito:${issuer}#${sub}`,
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await accounts(email)).toEqual([]);
    expect(
      (await post(`/api/account-requests/${id}/approve`, revised)).statusCode,
    ).toBe(200);
    expect(await accounts(email)).toEqual([
      expect.objectContaining({ can_start_projects: true }),
    ]);
  },
);
