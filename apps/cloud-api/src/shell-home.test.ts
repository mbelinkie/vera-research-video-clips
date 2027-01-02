// The data behind home and the shared header (#306), on the real routes with a
// real catalog and real sign-in sessions.
import { asCloudDatabase } from "@research-video/db-cloud";
import { YouTubeComments } from "./youtube-comments.ts";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import {
  OwnHomeStateSchema,
  OwnHomeOpeningModesSchema,
  type AuthenticatedActor,
  type OwnHomeState,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { createCloudApi } from "./app.ts";
import { createBrowserAuth } from "./browser-auth/routes.ts";
import { MemorySessionStore, SESSION_COOKIE } from "./browser-auth/sessions.ts";
import { ANSWER_HEADER, FRONT_DOOR_HEADER } from "./front-door/handover.ts";
import { registerWebApp } from "./front-door/web-app.ts";
import { PlannedDowntime } from "./planned-downtime.ts";
import { UsageControl } from "./usage-control.ts";
import { usageLimits, type WriteLimits } from "./usage-limits.ts";

const PUBLIC = "https://vera.example";
const secret = randomBytes(32).toString("base64url");
const tunnel = { "cf-connecting-ip": "203.0.113.9" };
const moment = expect.stringMatching(/^2026-12-26T12:.*Z$/u);
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

type Person = {
  actor: AuthenticatedActor;
  headers: { host: string; cookie: string };
  change: Record<string, string>;
};
type Answer = {
  statusCode: number;
  body: string;
  headers: Record<string, unknown>;
  json: <T>() => T;
};

async function setup(
  options: {
    authoring?: "through tunnel" | "Mac only";
    namedPerson?: string;
    origin?: string;
    authoringStatus?: number;
    writesPaused?: boolean;
    /** What Authoring says about last changes; nothing leaves it an older one. */
    report?: (answer: import("node:http").ServerResponse) => unknown;
    limits?: Partial<WriteLimits>;
    /** Whether this VERA has a YouTube key, or not even the service. */
    youtubeComments?: "with key" | "without key";
  } = {},
) {
  // Every change gets its own later moment.
  let now = Date.parse("2026-12-26T12:00:00Z");
  const tick = () => (now += 1_000);
  const database = await createMigratedCloudTestDatabase();
  cleanup.push(() => database.close());
  const catalog = new SharedProjectCatalog(
    database,
    new MemoryTranscriptObjectStore(),
    () => new Date(tick()),
  );
  const root = await realpath(await mkdtemp(join(tmpdir(), "vera-306-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "index.html"),
    "<!doctype html><title>VERA</title>",
  );

  const served: string[] = [];
  const asked: Record<string, unknown>[] = [];
  const authoring: Server = createServer((incoming, outgoing) => {
    served.push(incoming.url!);
    if (incoming.url!.startsWith("/front-door/last-changes")) {
      const statement = String(incoming.headers[FRONT_DOOR_HEADER]);
      asked.push(
        JSON.parse(
          Buffer.from(statement.split(".")[1]!, "base64url").toString(),
        ) as Record<string, unknown>,
      );
      if (!options.report) return outgoing.writeHead(403).end();
      outgoing.setHeader(
        ANSWER_HEADER,
        createHmac("sha256", secret)
          .update("vera-front-door-answer/v1\n")
          .update(statement)
          .digest("base64url"),
      );
      return options.report(outgoing);
    }
    outgoing
      .writeHead(options.authoringStatus ?? 200, {
        "content-type": "text/html",
        [ANSWER_HEADER]: createHmac("sha256", secret)
          .update("vera-front-door-answer/v1\n")
          .update(String(incoming.headers[FRONT_DOOR_HEADER]))
          .digest("base64url"),
      })
      .end("<title>Authoring</title>");
  });
  await new Promise<void>((done) => authoring.listen(0, "127.0.0.1", done));
  cleanup.push(() => {
    authoring.closeAllConnections();
    return new Promise((done) => authoring.close(done));
  });

  const provider = { logoutUrl: () => "https://idp.example/logout" } as never;
  const sessions = new MemorySessionStore(provider, Date.now);
  const origin = options.origin ?? PUBLIC;
  const auth = createBrowserAuth({
    publicOrigin: origin,
    trustedProxyPeers: ["127.0.0.1"],
    provider,
    catalog,
    sessions,
  });
  const administrator = "cognito:issuer#administrator";
  const home = await realpath(await mkdtemp(join(tmpdir(), "vera-306-home-")));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const namedActor = options.namedPerson
    ? {
        userId: randomUUID(),
        externalSubject: `cognito:issuer#${options.namedPerson}`,
      }
    : undefined;
  if (namedActor) await catalog.registerUser(namedActor, options.namedPerson!);
  const app = createCloudApi({
    catalog,
    browserAuth: auth,
    ...(options.limits
      ? {
          usage: new UsageControl({ ...usageLimits.writes, ...options.limits }),
        }
      : {}),
    authenticate: (request) => auth.authenticate(request),
    plannedDowntime: new PlannedDowntime(home, administrator, () => now),
    ...(options.youtubeComments
      ? {
          youtubeComments: new YouTubeComments(
            asCloudDatabase(database),
            options.youtubeComments === "with key"
              ? async () => ({ comments: [] })
              : undefined,
          ),
        }
      : {}),
    ...(options.authoring
      ? {
          authoring: {
            port: (authoring.address() as AddressInfo).port,
            secret,
            throughTunnel: options.authoring === "through tunnel",
            ...(namedActor && { people: [namedActor.userId] }),
            sessions: auth.frontDoor,
          },
        }
      : {}),
    ...(options.writesPaused
      ? {
          localArtifacts: {
            store: {},
            issuer: {},
            objectRoot: home,
            gate: { diskPaused: async () => true },
          } as never,
        }
      : {}),
  });
  await registerWebApp(app, root);
  await app.ready();
  cleanup.push(() => app.close());

  const host = new URL(origin).host;
  const person = async (name: string): Promise<Person> => {
    const externalSubject = `cognito:issuer#${name}`;
    const known = await catalog.findUserByVerifiedSubject(externalSubject);
    const actor = {
      userId: known?.id ?? randomUUID(),
      externalSubject,
    };
    if (!known) await catalog.registerUser(actor, name);
    const { id, session } = sessions.create(
      {
        subject: externalSubject,
        expiresAtMs: Date.now() + 86_400_000,
        refreshToken: "r",
      } as never,
      Date.now(),
      0,
    );
    const headers = { host, cookie: `${SESSION_COOKIE}=${id}` };
    return {
      actor,
      headers,
      change: { ...headers, origin, "x-vera-csrf": session.csrf },
    };
  };
  const get = (who: Person, url: string, extra: object = {}) =>
    app.inject({
      method: "GET",
      url,
      headers: { ...who.headers, ...extra },
    }) as unknown as Promise<Answer>;
  const change = (
    who: Person,
    method: "POST" | "PUT" | "DELETE" | "PATCH",
    url: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url,
      headers: who.change,
      ...(payload ? { payload } : {}),
    }) as unknown as Promise<Answer>;
  const homeOf = async (who: Person, extra: object = {}) => {
    const answer = await get(who, "/api/home", extra);
    expect(answer.statusCode, answer.body).toBe(200);
    expect(answer.headers["cache-control"]).toMatch(/no-store/u);
    return OwnHomeStateSchema.parse(answer.json());
  };
  const row = (state: OwnHomeState, id: string) =>
    state.projects.find((project) => project.projectId === id)!;
  const open = async (who: Person, id: string) => {
    const { admissionEpoch } = await catalog.getOwnMembership(who.actor, id);
    return change(who, "POST", `/api/projects/${id}/opened`, {
      mode: "research",
      admissionEpoch,
    });
  };
  /** Someone adds a source, which is new Research for everyone else. */
  const addSource = async (who: Person, id: string) => {
    await database.query(
      `INSERT INTO library_sources(project_id,id,kind,bibliography,details,create_actor_id,added_by,created_at)
       VALUES ($1,$2,'web_page','{}','{}',NULL,$3,$4)`,
      [id, randomUUID(), who.actor.userId, new Date(tick()).toISOString()],
    );
  };
  return {
    app,
    catalog,
    database,
    served,
    asked,
    authoring,
    person,
    get,
    change,
    homeOf,
    row,
    open,
    addSource,
  };
}

it("306 opens each project in each person's own last mode and keeps both modes' seen markers apart", async () => {
  const f = await setup({ authoring: "through tunnel" });
  const [alex, jonah] = [await f.person("alex"), await f.person("jonah")];
  const shared = await f.catalog.createProject(alex.actor, { name: "Harbor" });
  const second = await f.catalog.createProject(alex.actor, { name: "Second" });
  await inviteAndAcceptFixtureMember(
    f.catalog,
    alex.actor,
    shared.id,
    jonah.actor.userId,
    "editor",
  );
  // A third person's work is new to both of them.
  const mira = await f.person("mira");
  await inviteAndAcceptFixtureMember(
    f.catalog,
    alex.actor,
    shared.id,
    mira.actor.userId,
    "researcher",
  );
  await f.addSource(mira, shared.id);
  for (const who of [alex, jonah])
    expect(f.row(await f.homeOf(who), shared.id)).toEqual({
      projectId: shared.id,
      lastMode: null,
      opensIn: "research",
      researchUpdated: true,
      researchLastChange: { who: "member", name: "mira", at: moment },
      authoringUpdated: null,
    });

  expect((await f.open(jonah, shared.id)).statusCode).toBe(204);
  const page = await f.get(alex, `/p/${shared.id}/authoring`);
  expect([page.statusCode, page.body]).toEqual([
    200,
    "<title>Authoring</title>",
  ]);

  expect(f.row(await f.homeOf(jonah), shared.id)).toMatchObject({
    lastMode: "research",
    opensIn: "research",
    researchUpdated: false,
  });
  // Alex used Authoring, so Research is still new to Alex.
  expect(f.row(await f.homeOf(alex), shared.id)).toMatchObject({
    lastMode: "authoring",
    opensIn: "authoring",
    researchUpdated: true,
  });
  expect(f.row(await f.homeOf(alex), second.id)).toMatchObject({
    lastMode: null,
    opensIn: "research",
    researchUpdated: false,
  });
  expect(
    await f.catalog.getOwnProjectShellState(alex.actor, shared.id),
  ).toEqual({
    lastMode: "authoring",
    researchSeenRevision: null,
    authoringSeenRevision: expect.stringMatching(/^\d{13}$/u),
  });
  expect(
    await f.catalog.getOwnProjectShellState(jonah.actor, shared.id),
  ).toMatchObject({ lastMode: "research", authoringSeenRevision: null });

  // A person's own work is never new to them; it is to the others.
  await f.addSource(jonah, shared.id);
  expect(f.row(await f.homeOf(jonah), shared.id).researchUpdated).toBe(false);
  await f.addSource(mira, shared.id);
  expect(f.row(await f.homeOf(jonah), shared.id).researchUpdated).toBe(true);
  expect(JSON.stringify(await f.homeOf(jonah))).not.toContain(second.id);
});

it("1244 reads saved active member opening modes without consulting optional Authoring activity", async () => {
  // Mac-only Authoring requires a loopback host as well as a local peer.
  const f = await setup({
    authoring: "Mac only",
    origin: "http://127.0.0.1:43999",
  });
  const [alex, jonah, outsider] = [
    await f.person("alex"),
    await f.person("jonah"),
    await f.person("outsider"),
  ];
  const shared = await f.catalog.createProject(alex.actor, {
    name: "Restored",
  });
  const privateProject = await f.catalog.createProject(alex.actor, {
    name: "Private",
  });
  await inviteAndAcceptFixtureMember(
    f.catalog,
    alex.actor,
    shared.id,
    jonah.actor.userId,
    "editor",
  );
  const page = await f.get(alex, `/p/${shared.id}/authoring`);
  expect([page.statusCode, page.body]).toEqual([
    200,
    "<title>Authoring</title>",
  ]);
  expect((await f.open(jonah, shared.id)).statusCode).toBe(204);
  const read = async (who: Person, extra: object = {}) => {
    const answer = await f.get(who, "/api/home/opening-modes", extra);
    expect(answer.statusCode, answer.body).toBe(200);
    expect(answer.headers["cache-control"]).toMatch(/no-store/u);
    return OwnHomeOpeningModesSchema.parse(answer.json());
  };
  const before = f.asked.length;
  const alexModes = await read(alex);
  expect(alexModes).toEqual({
    authoringGated: false,
    projects: expect.arrayContaining([
      { projectId: shared.id, opensIn: "authoring" },
      { projectId: privateProject.id, opensIn: "research" },
    ]),
  });
  expect(alexModes.projects).toHaveLength(2);
  expect((await read(jonah)).projects).toEqual([
    { projectId: shared.id, opensIn: "research" },
  ]);
  expect((await read(outsider)).projects).toEqual([]);
  expect(await read(alex, tunnel)).toMatchObject({
    authoringGated: true,
    projects: expect.arrayContaining([
      { projectId: shared.id, opensIn: "research" },
    ]),
  });
  expect(f.asked).toHaveLength(before);
  await f.catalog.changeProjectState(alex.actor, shared.id, "archive", {
    expectedVersion: (await f.catalog.getProjectSummary(alex.actor, shared.id))
      .version,
    idempotencyKey: randomUUID(),
  });
  expect((await read(alex)).projects).toEqual([
    { projectId: privateProject.id, opensIn: "research" },
  ]);
  expect((await read(jonah)).projects).toEqual([]);
  const archived = (
    await f.catalog.listProjects(alex.actor, false, "archived")
  ).find(({ id }) => id === shared.id)!;
  await f.catalog.changeProjectState(alex.actor, shared.id, "restore", {
    expectedVersion: archived.version,
    idempotencyKey: randomUUID(),
  });
  expect((await read(alex)).projects).toContainEqual({
    projectId: shared.id,
    opensIn: "authoring",
  });
  expect((await read(jonah)).projects).toEqual([
    { projectId: shared.id, opensIn: "research" },
  ]);
  expect((await read(outsider)).projects).toEqual([]);
  expect(f.asked).toHaveLength(before);
});

it("1103 names who last changed Research and when, new until the reader opens it", async () => {
  const f = await setup();
  const [alex, jonah, mira] = [
    await f.person("alex"),
    await f.person("jonah"),
    await f.person("mira"),
  ];
  const { id } = await f.catalog.createProject(alex.actor, { name: "Harbor" });
  for (const who of [jonah, mira])
    await inviteAndAcceptFixtureMember(
      f.catalog,
      alex.actor,
      id,
      who.actor.userId,
      "editor",
    );
  const research = async (who: Person) => {
    const { researchUpdated, researchLastChange } = f.row(
      await f.homeOf(who),
      id,
    );
    return [researchUpdated, researchLastChange];
  };
  const by = (name: string) => ({ who: "member", name, at: moment });
  expect(await research(alex)).toEqual([false, null]);

  await f.addSource(jonah, id);
  expect(await research(alex)).toEqual([true, by("jonah")]);
  expect(await research(jonah)).toEqual([false, { who: "you", at: moment }]);
  // Their own later work, saved without opening Research, hides nothing new.
  await f.addSource(alex, id);
  expect(await research(alex)).toEqual([true, by("jonah")]);
  expect(await research(jonah)).toEqual([true, by("alex")]);
  expect((await f.open(alex, id)).statusCode).toBe(204);
  expect(await research(alex)).toEqual([false, { who: "you", at: moment }]);

  // Someone who left is called what every other screen calls them.
  await f.addSource(mira, id);
  const left = await f.catalog.getOwnMembership(mira.actor, id);
  await f.catalog.removeMember(alex.actor, id, mira.actor.userId, left.version);
  expect(await research(alex)).toEqual([true, { who: "former", at: moment }]);
  expect(JSON.stringify(await f.homeOf(alex))).not.toMatch(
    new RegExp(`mira|${mira.actor.userId}`, "u"),
  );
  // An old source can name nobody, and the time is the stored one.
  await f.database.query(
    `INSERT INTO library_sources(project_id,id,kind,bibliography,details,created_at)
     VALUES ($1,$2,'web_page','{}','{}','2026-12-26T18:30:00.123Z')`,
    [id, randomUUID()],
  );
  expect(await research(alex)).toEqual([
    true,
    { who: "unknown", at: "2026-12-26T18:30:00.123Z" },
  ]);
});

it("1103 names who last changed Authoring from its report, only to people it is open to", async () => {
  let report: { projectId: string; actorId: string; at: string }[] = [];
  const f = await setup({
    authoring: "Mac only",
    origin: "http://127.0.0.1:43999",
    report: (answer) => answer.end(JSON.stringify({ projects: report })),
  });
  const [alex, jonah, eve] = [
    await f.person("alex"),
    await f.person("jonah"),
    await f.person("eve"),
  ];
  const { id } = await f.catalog.createProject(alex.actor, { name: "Harbor" });
  const secretProject = await f.catalog.createProject(eve.actor, {
    name: "Eve's own",
  });
  await inviteAndAcceptFixtureMember(
    f.catalog,
    alex.actor,
    id,
    jonah.actor.userId,
    "editor",
  );
  const authoring = async (who: Person, extra: object = {}) => {
    const { authoringUpdated, authoringLastChange } = f.row(
      await f.homeOf(who, extra),
      id,
    );
    return [authoringUpdated, authoringLastChange];
  };
  // Authoring answered, and nobody has changed this script.
  expect(await authoring(alex)).toEqual([false, null]);
  expect(f.served.at(-1)).toBe(
    `/front-door/last-changes?person=${alex.actor.userId}`,
  );
  expect(f.asked.at(-1)).toMatchObject({
    kind: "control",
    method: "POST",
    path: f.served.at(-1),
  });
  expect(f.asked.at(-1)).not.toHaveProperty("personId");

  const changed = (at: number, who = jonah, projectId = id) => ({
    projectId,
    actorId: who.actor.userId,
    at: new Date(at).toISOString(),
  });
  const first = Date.now() - 60_000;
  // Told twice, and about a project the reader is not in.
  report = [
    changed(first),
    changed(first),
    changed(first, eve, secretProject.id),
  ];
  const by = { who: "member", name: "jonah", at: changed(first).at };
  expect(await authoring(alex)).toEqual([true, by]);
  expect(await authoring(jonah)).toEqual([
    false,
    { who: "you", at: changed(first).at },
  ]);
  expect(JSON.stringify(await f.homeOf(alex))).not.toMatch(
    new RegExp(`eve|${secretProject.id}`, "iu"),
  );

  // New until this person opens Authoring; an older answer is not new again.
  expect((await f.get(alex, `/p/${id}/authoring`)).statusCode).toBe(200);
  expect(await authoring(alex)).toEqual([false, by]);
  report = [changed(first - 1_000)];
  expect((await authoring(alex))[0]).toBe(false);
  const later = Date.now() + 1_000;
  report = [changed(later)];
  expect(await authoring(alex)).toEqual([
    true,
    { ...by, at: changed(later).at },
  ]);

  // Through the tunnel Authoring is closed: it is not even asked.
  const before = f.asked.length;
  expect(await authoring(alex, tunnel)).toEqual([null, undefined]);
  expect((await f.get(alex, "/api/home", tunnel)).body).not.toMatch(
    /jonah|authoringLastChange/u,
  );
  expect(f.asked).toHaveLength(before);

  const left = await f.catalog.getOwnMembership(jonah.actor, id);
  await f.catalog.removeMember(
    alex.actor,
    id,
    jonah.actor.userId,
    left.version,
  );
  expect(await authoring(alex)).toEqual([
    true,
    { who: "former", at: changed(later).at },
  ]);
  expect(JSON.stringify(await f.homeOf(alex))).not.toMatch(
    new RegExp(`jonah|${jonah.actor.userId}`, "u"),
  );
});

it("1103 says nothing about Authoring when it does not answer properly, and does not wait long", async () => {
  const good = JSON.stringify({ projects: [] });
  let answer: ((r: import("node:http").ServerResponse) => unknown) | undefined;
  const f = await setup({
    authoring: "through tunnel",
    report: (response) => answer!(response),
  });
  const alex = await f.person("alex");
  const { id } = await f.catalog.createProject(alex.actor, { name: "P" });
  await f.addSource(alex, id);
  const unknown = async () => {
    const started = performance.now();
    const project = f.row(await f.homeOf(alex), id);
    expect(project).toMatchObject({
      authoringUpdated: null,
      researchLastChange: { who: "you" },
    });
    expect(project).not.toHaveProperty("authoringLastChange");
    return performance.now() - started;
  };
  const bad: (typeof answer)[] = [
    (r) => r.writeHead(503).end(good),
    (r) => r.writeHead(200, { [ANSWER_HEADER]: "another program" }).end(good),
    (r) => r.end("not JSON"),
    (r) =>
      r.end(JSON.stringify({ projects: [{ projectId: id, actorId: "x" }] })),
    (r) => r.end(JSON.stringify({ projects: [], pad: "x".repeat(300_000) })),
    (r) => r.destroy(),
  ];
  for (answer of bad) await unknown();
  // Silent, and answering a little at a time: neither holds home for long.
  answer = () => {};
  expect(await unknown()).toBeLessThan(2_000);
  answer = (r) => {
    const more = setInterval(() => r.write(" "), 50);
    r.once("close", () => clearInterval(more));
  };
  expect(await unknown()).toBeLessThan(2_000);
  answer = (r) => r.end(good);
  expect(f.row(await f.homeOf(alex), id).authoringLastChange).toBeNull();
  // Stopped.
  f.authoring.closeAllConnections();
  await new Promise((done) => f.authoring.close(done));
  await unknown();
});

it("306 accepts an opened project only from its member, for the current membership and for Research", async () => {
  const f = await setup({ authoring: "through tunnel" });
  const [alex, eve] = [await f.person("alex"), await f.person("eve")];
  const project = await f.catalog.createProject(alex.actor, { name: "P" });
  const url = `/api/projects/${project.id}/opened`;
  const answers = [];
  for (const id of [project.id, randomUUID()])
    answers.push(
      await f.change(eve, "POST", `/api/projects/${id}/opened`, {
        mode: "research",
        admissionEpoch: 1,
      }),
    );
  expect(answers.map((a) => [a.statusCode, a.body])).toEqual([
    [403, answers[0]!.body],
    [403, answers[0]!.body],
  ]);
  const { admissionEpoch } = await f.catalog.getOwnMembership(
    alex.actor,
    project.id,
  );
  for (const [body, status] of [
    [{ mode: "research", admissionEpoch: admissionEpoch + 1 }, 403],
    // Only the front door says that Authoring was opened.
    [{ mode: "authoring", admissionEpoch }, 400],
    [{ mode: "research", admissionEpoch, userId: eve.actor.userId }, 400],
    [{ mode: "research", admissionEpoch, revision: "9" }, 400],
  ] as const)
    expect((await f.change(alex, "POST", url, body)).statusCode).toBe(status);
  expect(
    await f.catalog.getOwnProjectShellState(alex.actor, project.id),
  ).toMatchObject({ lastMode: null });
  expect(
    (
      await f.app.inject({
        method: "GET",
        url: "/api/home",
        headers: { host: "vera.example" },
      })
    ).statusCode,
  ).toBe(401);
});

it("306 does not call a mode used when its page did not open", async () => {
  const f = await setup({ authoring: "through tunnel", authoringStatus: 503 });
  const alex = await f.person("alex");
  const project = await f.catalog.createProject(alex.actor, { name: "P" });
  expect((await f.get(alex, `/p/${project.id}/authoring`)).statusCode).toBe(
    503,
  );
  expect(f.row(await f.homeOf(alex), project.id).lastMode).toBeNull();

  // While saving is paused the page still opens, and nothing is written.
  const g = await setup({ authoring: "through tunnel", writesPaused: true });
  const mira = await g.person("mira");
  const { id } = await g.catalog.createProject(mira.actor, { name: "P" });
  expect((await g.get(mira, `/p/${id}/authoring`)).statusCode).toBe(200);
  expect(await g.catalog.getOwnProjectShellState(mira.actor, id)).toMatchObject(
    { lastMode: null, authoringSeenRevision: null },
  );
});

it.each([
  ["with key", true],
  ["without key", undefined],
  [undefined, undefined],
] as const)(
  "981 a session offers YouTube comments only where they are checked (%s)",
  async (youtubeComments, offered) => {
    const f = await setup(youtubeComments ? { youtubeComments } : {});
    const alex = await f.person("alex");
    expect(
      (await f.get(alex, "/api/session")).json<{ youtubeComments?: boolean }>()
        .youtubeComments,
    ).toBe(offered);
  },
);

it("306 tells a gated person that Authoring is closed, and opens their projects in Research", async () => {
  const f = await setup({
    authoring: "Mac only",
    origin: "http://127.0.0.1:43999",
  });
  const [onMac, invited] = [await f.person("alex"), await f.person("jonah")];
  const project = await f.catalog.createProject(onMac.actor, { name: "P" });
  await inviteAndAcceptFixtureMember(
    f.catalog,
    onMac.actor,
    project.id,
    invited.actor.userId,
    "editor",
  );
  // Both last used Authoring; only one of them comes through the tunnel.
  for (const who of [onMac, invited])
    expect((await f.get(who, `/p/${project.id}/authoring`)).statusCode).toBe(
      200,
    );
  const session = async (who: Person, extra: object = {}) =>
    (await f.get(who, "/api/session", extra)).json<{
      authoringGated: boolean;
    }>().authoringGated;

  expect(await session(invited, tunnel)).toBe(true);
  const gated = await f.homeOf(invited, tunnel);
  expect(gated.authoringGated).toBe(true);
  expect(f.row(gated, project.id)).toMatchObject({
    lastMode: "authoring",
    opensIn: "research",
    authoringUpdated: null,
  });
  const direct = await f.get(invited, `/p/${project.id}/authoring`, tunnel);
  expect([direct.statusCode, direct.headers.location]).toEqual([
    303,
    `/p/${project.id}/research`,
  ]);
  // Everything else in Authoring stays refused.
  expect((await f.get(invited, "/authoring/account", tunnel)).statusCode).toBe(
    403,
  );

  expect(await session(onMac)).toBe(false);
  const free = await f.homeOf(onMac);
  expect(free.authoringGated).toBe(false);
  expect(f.row(free, project.id).opensIn).toBe("authoring");
});

it("306 gates everyone while Authoring is not configured, and nobody once the tunnel serves it", async () => {
  const off = await setup();
  const alex = await off.person("alex");
  const project = await off.catalog.createProject(alex.actor, { name: "P" });
  expect((await off.homeOf(alex)).authoringGated).toBe(true);
  expect(
    (await off.get(alex, `/p/${project.id}/authoring`)).headers.location,
  ).toBe(`/p/${project.id}/research`);
  const on = await setup({ authoring: "through tunnel" });
  expect(
    (await on.homeOf(await on.person("alex"), tunnel)).authoringGated,
  ).toBe(false);
});

it.each([
  ["off", undefined, {}],
  ["for the Mac only, asked through the tunnel", "Mac only", tunnel],
  ["through the tunnel", "through tunnel", tunnel],
] as const)(
  "306 answers someone who is not a member exactly as if the project did not exist, with Authoring %s",
  async (_name, authoring, extra) => {
    const f = await setup(authoring ? { authoring } : {});
    const [alex, eve] = [await f.person("alex"), await f.person("eve")];
    const name = "Secret harbor film";
    const real = await f.catalog.createProject(alex.actor, { name });
    const deleted = await f.catalog.createProject(alex.actor, {
      name: name + " two",
    });
    await f.catalog.changeProjectState(alex.actor, deleted.id, "delete", {
      expectedVersion: deleted.version,
      idempotencyKey: "delete",
    });
    const missing = randomUUID();
    const ask = async (id: string) => {
      const answers = [];
      for (const path of [
        `/p/${id}/research`,
        `/p/${id}/authoring`,
        `/api/projects/${id}`,
        `/api/projects/${id}/my-membership`,
        "/api/home",
        "/api/home/opening-modes",
        "/api/projects",
        "/api/projects?state=archived",
      ]) {
        const answer = await f.get(eve, path, extra);
        const { date: _date, ...headers } = answer.headers;
        const text = JSON.stringify([answer.statusCode, headers, answer.body]);
        expect(text, path).not.toMatch(/secret|harbor/iu);
        // The address repeats only the id the person typed.
        answers.push(text.replaceAll(id, "<id>"));
      }
      return answers;
    };
    const answers = await ask(missing);
    expect(await ask(real.id)).toEqual(answers);
    expect(await ask(deleted.id)).toEqual(answers);
    expect(answers[0]).toMatch(/^\[200,.*<title>VERA<\/title>/u);
    expect(answers[1]).toMatch(/^\[303,.*"location":"\/p\/<id>\/research"/u);
    // Authoring is never asked about someone else's project. Home asks only
    // about the reader, and only where Authoring is open to them (#1103).
    expect(new Set(f.served)).toEqual(
      new Set(
        authoring === "through tunnel"
          ? [`/front-door/last-changes?person=${eve.actor.userId}`]
          : [],
      ),
    );
  },
);

it("306 refuses a creator's second project with the same name, and only theirs", async () => {
  const f = await setup();
  const [alex, jonah] = [await f.person("alex"), await f.person("jonah")];
  const create = (who: Person, name: string) =>
    f.change(who, "POST", "/api/projects", { name });
  const first = await create(alex, "Harbor");
  expect(first.statusCode).toBe(201);
  const taken = await create(alex, " harbor ");
  expect(taken.statusCode).toBe(409);
  expect(taken.json()).toMatchObject({
    error: {
      code: "project_name_taken",
      message: "Name already used by one of your projects",
    },
  });
  const theirs = await create(jonah, "Harbor");
  expect(theirs.statusCode).toBe(201);
  const other = await create(jonah, "Other");
  await inviteAndAcceptFixtureMember(
    f.catalog,
    jonah.actor,
    other.json<{ id: string }>().id,
    alex.actor.userId,
    "administrator",
  );
  // Being a member of someone's project does not use up its name.
  expect((await f.homeOf(alex)).ownProjectNames).toEqual(["Harbor"]);
  expect((await create(alex, "Other")).statusCode).toBe(201);
  // Another Producer hears that the name is taken, not whose project has it.
  const renamed = await f.change(
    alex,
    "PATCH",
    `/api/projects/${other.json<{ id: string }>().id}`,
    { name: "Harbor", expectedVersion: 1, idempotencyKey: "rename" },
  );
  expect(renamed.statusCode).toBe(409);
  expect(renamed.json()).toMatchObject({
    error: {
      code: "project_name_taken",
      message: "That name can’t be used for this project",
    },
  });
});

it("306 shows the downtime notice to each member until that member dismisses it", async () => {
  const f = await setup();
  const [admin, jonah, mira] = [
    await f.person("administrator"),
    await f.person("jonah"),
    await f.person("mira"),
  ];
  const url = "/api/planned-downtime";
  const notice = { message: "Back at noon", endsAt: "2027-01-01T12:00:00Z" };
  const seenBy = async (who: Person) =>
    (await f.get(who, "/api/session")).json<{
      plannedDowntime: {
        canManage: boolean;
        notice: { revision: string } | null;
        dismissedRevision?: string;
      };
    }>().plannedDowntime;
  const dismiss = (who: Person, revision: string) =>
    f.change(who, "POST", url + "/dismissal", { revision });

  // A project's owner is not the VERA Administrator.
  await f.catalog.createProject(jonah.actor, { name: "Own" });
  for (const method of ["PUT", "DELETE"] as const)
    expect(
      (
        await f.change(
          jonah,
          method,
          url,
          method === "PUT" ? notice : undefined,
        )
      ).statusCode,
    ).toBe(403);
  expect((await f.change(admin, "PUT", url, notice)).statusCode).toBe(200);
  const { revision } = (await seenBy(jonah)).notice!;
  expect((await seenBy(mira)).notice!.revision).toBe(revision);

  for (let twice = 0; twice < 2; twice++)
    expect((await dismiss(jonah, revision)).json()).toEqual({
      canManage: false,
      notice: expect.objectContaining({ revision }),
      dismissedRevision: revision,
    });
  // It holds on another browser of the same person, and for nobody else.
  expect((await seenBy(await f.person("jonah"))).dismissedRevision).toBe(
    revision,
  );
  for (const who of [mira, admin])
    expect(await seenBy(who)).not.toHaveProperty("dismissedRevision");
  // The Administrator can dismiss the strip and still change the notice.
  expect((await dismiss(admin, revision)).json()).toMatchObject({
    canManage: true,
    notice: { revision },
    dismissedRevision: revision,
  });

  await f.change(admin, "PUT", url, { ...notice, message: "Now at one" });
  const next = (await seenBy(jonah)).notice!.revision;
  expect(next).not.toBe(revision);
  expect(await seenBy(jonah)).not.toHaveProperty("dismissedRevision");
  // A late click on the old strip does not hide the new one.
  expect((await dismiss(mira, revision)).json()).not.toHaveProperty(
    "dismissedRevision",
  );
  expect(
    (await f.change(jonah, "POST", url + "/dismissal", { revision: "x" }))
      .statusCode,
  ).toBe(400);
  expect(
    (
      await f.app.inject({
        method: "POST",
        url: url + "/dismissal",
        headers: jonah.headers,
        payload: { revision: next },
      })
    ).statusCode,
  ).toBe(403);
});

it("306 counts opening a project and dismissing the notice as changes, and a stranger never against the project", async () => {
  const f = await setup({
    limits: { count: { perPerson: 3, perProject: 3, windowMs: 60_000 } },
  });
  const [alex, eve, mira] = [
    await f.person("alex"),
    await f.person("eve"),
    await f.person("mira"),
  ];
  const real = await f.catalog.createProject(alex.actor, { name: "P" });
  const deleted = await f.catalog.createProject(alex.actor, { name: "Q" });
  await f.catalog.changeProjectState(alex.actor, deleted.id, "delete", {
    expectedVersion: deleted.version,
    idempotencyKey: "delete",
  });
  const ask = async (id: string) => {
    const { statusCode, body } = await f.change(
      eve,
      "POST",
      `/api/projects/${id}/opened`,
      { mode: "research", admissionEpoch: 1 },
    );
    return [statusCode, body];
  };
  const missing = await ask(randomUUID());
  expect(missing[0]).toBe(403);
  expect(await ask(real.id)).toEqual(missing);
  expect(await ask(deleted.id)).toEqual(missing);
  const over = [429, expect.stringContaining("person_write_limit")];
  for (const id of [real.id, deleted.id, randomUUID()])
    expect(await ask(id)).toEqual(over);

  // Had Eve's request counted against the project, Alex's third would fail.
  for (let i = 0; i < 3; i++)
    expect((await f.open(alex, real.id)).statusCode).toBe(204);
  const fourth = await f.open(alex, real.id);
  expect([fourth.statusCode, fourth.body]).toEqual(over);

  const dismiss = () =>
    f.change(mira, "POST", "/api/planned-downtime/dismissal", {
      revision: randomUUID(),
    });
  for (let i = 0; i < 3; i++) expect((await dismiss()).statusCode).toBe(200);
  const late = await dismiss();
  expect([late.statusCode, late.body]).toEqual(over);
});

it("306 holds a running place while Authoring's page opens, and gives it back after the mode is kept", async () => {
  const f = await setup({
    authoring: "through tunnel",
    limits: {
      inFlight: { perPerson: 1, perProject: 1 },
      waiting: { perPerson: 0 },
    },
  });
  const [alex, eve] = [await f.person("alex"), await f.person("eve")];
  const { id } = await f.catalog.createProject(alex.actor, { name: "P" });
  const page = (who: Person, project = id) =>
    f.get(who, `/p/${project}/authoring`);
  const statuses = (await Promise.all([page(alex), page(alex)])).map(
    (answer) => answer.statusCode,
  );
  expect(statuses.sort()).toEqual([200, 429]);
  // The answer can arrive a moment before its place is given back.
  const open = () =>
    expect.poll(async () => (await page(alex)).statusCode).toBe(200);
  await open();
  expect(f.row(await f.homeOf(alex), id).lastMode).toBe("authoring");
  // A busy project must not answer a stranger differently from a missing one.
  const [, real] = await Promise.all([open(), page(eve)]);
  expect([real.statusCode, real.headers.location]).toEqual([
    303,
    `/p/${id}/research`,
  ]);
  const missing = randomUUID();
  expect((await page(eve, missing)).headers.location).toBe(
    `/p/${missing}/research`,
  );
});

it("1191 projects the same named-only gate in home, session and the direct page", async () => {
  const f = await setup({
    authoring: "Mac only",
    namedPerson: "alex",
    report: (answer) => answer.end(JSON.stringify({ projects: [] })),
  });
  const [alex, eve] = [await f.person("alex"), await f.person("eve")];
  const project = await f.catalog.createProject(alex.actor, { name: "Shared" });
  await inviteAndAcceptFixtureMember(
    f.catalog,
    alex.actor,
    project.id,
    eve.actor.userId,
    "editor",
  );
  const privateProject = await f.catalog.createProject(eve.actor, {
    name: "Private",
  });
  const page = `/p/${project.id}/authoring`;
  expect((await f.get(alex, page)).statusCode).toBe(200);
  expect((await f.get(alex, "/api/session")).json()).toMatchObject({
    authoringGated: false,
  });
  const allowed = await f.homeOf(alex);
  expect(allowed.authoringGated).toBe(false);
  expect(f.row(allowed, project.id).opensIn).toBe("authoring");
  expect(f.asked).toHaveLength(1);
  const before = f.served.length;
  const denied = await f.get(eve, "/api/session");
  expect(denied.json()).toMatchObject({ authoringGated: true });
  expect(denied.body).not.toContain(alex.actor.userId);
  expect((await f.homeOf(eve)).authoringGated).toBe(true);
  for (const id of [project.id, randomUUID()]) {
    const target = `/p/${id}/authoring`;
    const reply = await f.get(eve, target, { "x-user-id": alex.actor.userId });
    expect([reply.statusCode, reply.headers.location]).toEqual([
      303,
      `/p/${id}/research`,
    ]);
    const anonymous = await f.app.inject({
      url: target,
      headers: { host: eve.headers.host },
    });
    expect([anonymous.statusCode, anonymous.headers.location]).toEqual([
      303,
      `/p/${id}/research`,
    ]);
  }
  expect(
    (await f.get(alex, `/p/${privateProject.id}/authoring`)).headers.location,
  ).toBe(`/p/${privateProject.id}/research`);
  expect(f.served).toHaveLength(before);
});
