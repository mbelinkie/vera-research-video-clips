import { publicClientKey } from "./public-client-limit.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";

import { SharedProjectCatalog } from "@research-video/catalog";
import { runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";

import { createPublicAudioReader } from "./audio-import.ts";
import { createPublicPdfReader } from "./pdf-import.ts";
// @ts-expect-error Extension JavaScript runs directly in Chrome.
import { gateway as sendFromChrome } from "../../chrome-extension/connect.js";
// @ts-expect-error Extension JavaScript runs directly in Chrome.
import { pendingSaves } from "../../chrome-extension/src/offline-saves.mjs";
import {
  savedPageRequest,
  stripPicture,
} from "../../../tests/fixtures/saved-page.ts";
import { authenticateDevBearer, createCloudApi } from "./app.ts";
import {
  ACCESS_JWT_HEADER,
  createCloudflareAccessGuard,
} from "./cloudflare-access.ts";

const origin = "chrome-extension://" + "a".repeat(32);
const otherOrigin = "chrome-extension://" + "b".repeat(32);
const gateway = "/extension/v1";
const consent = "/api/extension-connections";
const startAgain = "Start a new connection from the extension.";
const expiredConnection = "This connection has expired or was disconnected.";
const extensionOnly =
  "Only the paired Chrome extension can use this connection.";
const projectDenied = "You do not have access to this project.";

let db: PGlite;
let app: ReturnType<typeof createCloudApi>;
const resolveVideo = vi.fn(async (videoId: string) => ({
  videoId,
  title: "Synthetic video",
}));

beforeAll(async () => {
  db = new PGlite();
  await runCloudMigrations(db);
}, 30_000);

beforeEach(() => {
  resolveVideo.mockClear();
  app = createCloudApi({
    catalog: new SharedProjectCatalog(db, new MemoryTranscriptObjectStore()),
    authenticate: authenticateDevBearer,
    videoMetadataProvider: { resolve: resolveVideo },
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
});

afterAll(async () => {
  await db?.close();
});

type Headers = Record<string, string>;
type Pair = { requestId: string; code: string };
type Response = Awaited<
  ReturnType<ReturnType<typeof createCloudApi>["inject"]>
>;

function post(url: string, headers: Headers, payload: object = {}) {
  return app.inject({ method: "POST", url, headers, payload });
}

function error(
  response: Response,
  status: number,
  message: string,
  code = "chrome_capture_refused",
) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json()).toEqual({
    error: { code, message, retryable: false },
  });
}

function gatewayError(
  response: Response,
  status: number,
  message: string,
  code?: string,
) {
  error(response, status, message, code);
  expect(response.headers["cache-control"]).toBe("no-store");
}

async function user(name: string, subject = "fixture:") {
  const id = randomUUID();
  const headers = { authorization: `Bearer ${id}|${subject}${id}` };
  const response = await post("/api/session/register", headers, {
    displayName: name,
  });
  expect(response.statusCode, response.body).toBe(200);
  return { id, headers };
}

async function project(headers: Headers, name: string) {
  const response = await post("/api/projects", headers, { name });
  expect(response.statusCode, response.body).toBe(201);
  return { id: response.json<{ id: string }>().id, name };
}

async function begin(extensionOrigin = origin) {
  const key = randomBytes(32);
  const digest = createHash("sha256").update(key).digest("hex");
  const client = {
    origin: extensionOrigin,
    "x-vera-capture-key": key.toString("hex"),
  };
  const response = await post(
    gateway + "/pair",
    { origin: extensionOrigin },
    { digest },
  );
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  const pair = response.json<Pair>();
  expect(pair).toEqual({
    requestId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    code: expect.stringMatching(/^\d{8}$/u),
  });
  return { pair, client, digest };
}

async function connect(headers: Headers, extensionOrigin = origin) {
  const connection = await begin(extensionOrigin);
  const approved = await post(consent, headers, connection.pair);
  expect(approved.statusCode, approved.body).toBe(200);
  expect(approved.json()).toEqual({ connected: true });
  return connection;
}

async function projects(
  headers: Headers,
  expected: { id: string; name: string }[],
) {
  const response = await post(gateway + "/projects", headers);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json()).toEqual(expected);
}

async function rowsFor(...ids: string[]) {
  return (
    await db.query(
      "SELECT id, user_id, extension_origin, key_digest FROM chrome_capture_connections WHERE id = ANY($1::uuid[]) ORDER BY id",
      [ids],
    )
  ).rows;
}

it("consumes one pending pairing before competing accounts can approve it", async () => {
  const alice = await user("Race Alice");
  const bob = await user("Race Bob");
  const aliceProject = await project(alice.headers, "Alice race project");
  const bobProject = await project(bob.headers, "Bob race project");
  const { pair, client, digest } = await begin();
  gatewayError(
    await post(gateway + "/projects", client),
    401,
    expiredConnection,
  );

  const responses = await Promise.all([
    post(consent, alice.headers, pair),
    post(consent, bob.headers, pair),
  ]);
  expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 403]);
  const winner = responses[0]!.statusCode === 200 ? 0 : 1;
  expect(responses[winner]!.json()).toEqual({ connected: true });
  error(responses[1 - winner]!, 403, startAgain);
  const owner = winner === 0 ? alice : bob;
  expect(await rowsFor(pair.requestId)).toEqual([
    {
      id: pair.requestId,
      user_id: owner.id,
      extension_origin: origin,
      key_digest: digest,
    },
  ]);
  await projects(client, [winner === 0 ? aliceProject : bobProject]);
  error(await post(consent, owner.headers, pair), 403, startAgain);
});

it("allows a correct code before the attempt limit, but consumes a pairing on the fifth wrong code", async () => {
  const alice = await user("Attempts");
  const wrongCode = (code: string) =>
    code === "00000000" ? "11111111" : "00000000";
  const first = await begin();
  for (let i = 0; i < 4; i++) {
    error(
      await post(consent, alice.headers, {
        ...first.pair,
        code: wrongCode(first.pair.code),
      }),
      403,
      "Check the code or start a new connection.",
    );
  }
  expect(await rowsFor(first.pair.requestId)).toEqual([]);
  const approved = await post(consent, alice.headers, first.pair);
  expect(approved.statusCode).toBe(200);
  expect(approved.json()).toEqual({ connected: true });
  await projects(first.client, []);

  const exhausted = await begin();
  for (let i = 0; i < 5; i++) {
    error(
      await post(consent, alice.headers, {
        ...exhausted.pair,
        code: wrongCode(exhausted.pair.code),
      }),
      403,
      "Check the code or start a new connection.",
    );
  }
  error(await post(consent, alice.headers, exhausted.pair), 403, startAgain);
  expect(await rowsFor(exhausted.pair.requestId)).toEqual([]);
  gatewayError(
    await post(gateway + "/projects", exhausted.client),
    401,
    expiredConnection,
  );
  await projects(first.client, []);
  const fresh = await connect(alice.headers);
  await projects(fresh.client, []);
});

it("expires pending codes at five minutes and persisted keys independently, then permits reconnect", async () => {
  const alice = await user("Expiry");
  const owned = await project(alice.headers, "Expiry project");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const stale = await begin();
  clock.mockReturnValue(now + 5 * 60_000);
  try {
    error(await post(consent, alice.headers, stale.pair), 403, startAgain);
  } finally {
    clock.mockRestore();
  }
  expect(await rowsFor(stale.pair.requestId)).toEqual([]);
  gatewayError(
    await post(gateway + "/projects", stale.client),
    401,
    expiredConnection,
  );

  const original = await connect(alice.headers);
  await projects(original.client, [owned]);
  const { rows } = await db.query<{ expires_at: Date }>(
    "SELECT expires_at FROM chrome_capture_connections WHERE id=$1",
    [original.pair.requestId],
  );
  const expiry = new Date(rows[0]!.expires_at).getTime();
  expect(expiry).toBeGreaterThanOrEqual(now + 30 * 24 * 60 * 60_000);
  expect(expiry).toBeLessThanOrEqual(Date.now() + 30 * 24 * 60 * 60_000);
  await db.query(
    "UPDATE chrome_capture_connections SET expires_at='2000-01-01T00:00:00Z' WHERE id=$1",
    [original.pair.requestId],
  );
  gatewayError(
    await post(gateway + "/projects", original.client),
    401,
    expiredConnection,
  );
  const fresh = await connect(alice.headers);
  await projects(fresh.client, [owned]);
  gatewayError(
    await post(gateway + "/projects", original.client),
    401,
    expiredConnection,
  );
});

it("restricts keys to the originating extension and writable projects, refusing captures before provider work", async () => {
  const alice = await user("Scope Alice");
  const bob = await user("Scope Bob");
  const owned = await project(alice.headers, "Alice project");
  const viewer = await project(bob.headers, "Viewer project");
  const foreign = await project(bob.headers, "Foreign project");
  // Use the same persisted role used by the existing browser-auth regression.
  await db.query(
    "INSERT INTO project_members (project_id,user_id,role,version,created_at,updated_at) VALUES ($1,$2,'viewer',1,now(),now())",
    [viewer.id, alice.id],
  );
  const { client } = await connect(alice.headers);
  const info = await post(gateway + "/connection-info", client);
  expect(info.statusCode, info.body).toBe(200);
  expect(info.json()).toMatchObject({ accountId: alice.id });
  expect(Date.parse(info.json().expiresAt)).toBeGreaterThan(Date.now());
  expect(
    (await post(gateway + "/connection-info", { origin })).statusCode,
  ).toBe(401);
  await projects(client, [owned]);
  gatewayError(
    await post(gateway + "/projects", { origin }),
    401,
    "Connect the extension to VERA.",
  );
  gatewayError(
    await post(gateway + "/projects", {
      ...client,
      "x-vera-capture-key": "invalid",
    }),
    401,
    "Connect the extension to VERA.",
  );
  gatewayError(
    await post(gateway + "/projects", {
      ...client,
      "x-vera-capture-key": randomBytes(32).toString("hex"),
    }),
    401,
    expiredConnection,
  );
  gatewayError(
    await post(gateway + "/projects", { ...client, origin: otherOrigin }),
    401,
    expiredConnection,
  );
  for (const headers of [
    { "x-vera-capture-key": client["x-vera-capture-key"] },
    { ...client, origin: "https://fixture.example" },
    { ...client, cookie: "fixture=not-a-session" },
    { ...client, ...alice.headers },
  ]) {
    gatewayError(
      await post(gateway + "/projects", headers),
      403,
      extensionOnly,
    );
  }

  const url = "https://www.youtube.com/watch?v=M7lc1UVf-VE";
  const lookup = await post(
    gateway + "/projects/" + owned.id + "/youtube-source",
    client,
    { url },
  );
  expect(lookup.statusCode, lookup.body).toBe(200);
  expect(lookup.headers["cache-control"]).toBe("no-store");
  expect(lookup.json()).toEqual({
    sourceId: null,
    reasonVersion: 0,
    reason: null,
  });
  for (const { id } of [viewer, foreign]) {
    gatewayError(
      await post(gateway + "/projects/" + id + "/youtube-source", client, {
        url,
      }),
      403,
      projectDenied,
      "project_access_denied",
    );
    gatewayError(
      await post(gateway + "/projects/" + id + "/captures", client, {
        kind: "youtube",
        requestId: randomUUID(),
        url,
        youtubeDetails: { kind: "author-reason", topics: ["Forbidden"] },
      }),
      403,
      projectDenied,
      "project_access_denied",
    );
  }
  gatewayError(
    await post(
      gateway + "/projects/" + owned.id + "/captures",
      { origin },
      {
        kind: "youtube",
        requestId: randomUUID(),
        url,
      },
    ),
    401,
    "Connect the extension to VERA.",
  );
  expect(resolveVideo).not.toHaveBeenCalled();
  for (const table of [
    "library_sources",
    "transcription_batches",
    "chrome_video_submissions",
  ]) {
    const result = await db.query(
      `SELECT id FROM ${table} WHERE project_id = ANY($1::uuid[])`,
      [[owned.id, viewer.id, foreign.id]],
    );
    expect(result.rows).toEqual([]);
  }
  await projects(client, [owned]);
  const pageAddress = "https://fixture.example/article";
  const pageLookup = (id: string, kind = "page") =>
    post(gateway + "/projects/" + id + "/capture-source", client, {
      kind,
      url: pageAddress,
    });
  expect((await pageLookup(owned.id)).json()).toEqual({
    sourceId: null,
    quoteCount: 0,
  });
  const created = await post(
    gateway + "/projects/" + owned.id + "/captures",
    client,
    {
      kind: "quote",
      requestId: randomUUID(),
      url: pageAddress,
      metadata: {},
      quote: { text: "Synthetic quote" },
      topics: ["News", "Editorial"],
    },
  );
  expect(created.statusCode, created.body).toBe(201);
  expect((await pageLookup(owned.id)).json()).toEqual({
    sourceId: created.json().sourceId,
    quoteCount: 1,
  });
  expect((await pageLookup(owned.id, "pdf")).json()).toEqual({
    sourceId: null,
    quoteCount: 0,
  });
  const second = await project(alice.headers, "Second writable project");
  expect((await pageLookup(second.id)).json()).toEqual({
    sourceId: null,
    quoteCount: 0,
  });
  const topicLookup = (id: string, search = "") =>
    post(gateway + "/projects/" + id + "/capture-topics", client, { search });
  expect((await topicLookup(owned.id)).json()).toEqual(["Editorial", "News"]);
  expect((await topicLookup(owned.id, "NEWS")).json()).toEqual(["News"]);
  expect((await topicLookup(second.id)).json()).toEqual([]);
  expect((await topicLookup(second.id, "NEWS")).json()).toEqual([]);
  for (const { id } of [viewer, foreign]) {
    gatewayError(
      await pageLookup(id),
      403,
      projectDenied,
      "project_access_denied",
    );
    gatewayError(
      await topicLookup(id),
      403,
      projectDenied,
      "project_access_denied",
    );
  }
});

it("stores source and moment topics independently, merges repeat saves and filters sources", async () => {
  const alice = await user("Topic Alice");
  const owned = await project(alice.headers, "Topic project");
  const other = await project(alice.headers, "Other topic project");
  const { client } = await connect(alice.headers);
  const base = gateway + "/projects/" + owned.id;
  const url = "https://www.youtube.com/watch?v=M7lc1UVf-VE";
  const save = (payload: object) => post(base + "/captures", client, payload);
  const whole = {
    kind: "youtube",
    requestId: randomUUID(),
    url,
    youtubeDetails: { kind: "author-reason", topics: ["Video topic"] },
  };
  const first = await save(whole);
  expect(first.statusCode, first.body).toBe(201);
  const sourceId = first.json().sourceId;
  const lookup = () =>
    post(base + "/youtube-source", client, { url, reasonScope: "author" });
  expect((await lookup()).json()).toMatchObject({
    sourceId,
    topics: ["Video topic"],
  });
  const bob = await user("Topic Bob");
  await db.query(
    "INSERT INTO project_members (project_id,user_id,role,version,created_at,updated_at) VALUES ($1,$2,'researcher',1,now(),now())",
    [owned.id, bob.id],
  );
  const bobConnection = await connect(bob.headers);
  const [second, third] = await Promise.all([
    save({
      ...whole,
      requestId: randomUUID(),
      youtubeDetails: { kind: "author-reason", topics: ["Added topic"] },
    }),
    post(base + "/captures", bobConnection.client, {
      ...whole,
      requestId: randomUUID(),
      youtubeDetails: { kind: "author-reason", topics: ["Bob topic"] },
    }),
  ]);
  expect(second.statusCode, second.body).toBe(201);
  expect(third.statusCode, third.body).toBe(201);
  expect((await lookup()).json().topics).toEqual([
    "Added topic",
    "Bob topic",
    "Video topic",
  ]);
  const moment = {
    ...whole,
    requestId: randomUUID(),
    youtubeDetails: {
      kind: "moment",
      timecodeMs: 1200,
      note: "A point",
      topics: ["Moment topic"],
    },
  };
  const saved = await save(moment);
  expect(saved.statusCode, saved.body).toBe(201);
  expect((await save(moment)).statusCode).toBe(201);
  expect(
    (
      await save({
        ...moment,
        youtubeDetails: { ...moment.youtubeDetails, topics: ["Changed"] },
      })
    ).statusCode,
  ).toBe(409);
  const details = await app.inject({
    url:
      "/api/projects/" + owned.id + "/sources/" + sourceId + "/youtube-details",
    headers: alice.headers,
  });
  expect(details.statusCode, details.body).toBe(200);
  expect(details.json().moments).toEqual([
    expect.objectContaining({ timecodeMs: 1200, topics: ["Moment topic"] }),
  ]);
  expect((await lookup()).json().topics).toEqual([
    "Added topic",
    "Bob topic",
    "Video topic",
  ]);
  const page = {
    kind: "page",
    requestId: randomUUID(),
    url: "https://fixture.example/topics",
    metadata: {},
    topics: ["Page topic"],
  };
  const savedPage = await save(page);
  expect(savedPage.statusCode, savedPage.body).toBe(201);
  const pageId = savedPage.json().sourceId;
  expect(
    (
      await post(base + "/capture-source", client, {
        kind: "page",
        url: page.url,
      })
    ).json(),
  ).toMatchObject({ sourceId: pageId, topics: ["Page topic"] });
  const repeatPage = await save({
    ...page,
    requestId: randomUUID(),
    topics: ["Added page"],
  });
  expect(repeatPage.statusCode, repeatPage.body).toBe(201);
  expect(
    (
      await post(base + "/capture-source", client, {
        kind: "page",
        url: page.url,
      })
    ).json().topics,
  ).toEqual(["Added page", "Page topic"]);
  const overflow = await save({
    ...page,
    requestId: randomUUID(),
    topics: Array.from({ length: 49 }, (_, index) => `Extra ${index}`),
  });
  expect(overflow.statusCode, overflow.body).toBe(409);
  expect(
    (
      await post(base + "/capture-source", client, {
        kind: "page",
        url: page.url,
      })
    ).json().topics,
  ).toEqual(["Added page", "Page topic"]);
  const viewer = await user("Topic Viewer");
  await db.query(
    "INSERT INTO project_members (project_id,user_id,role,version,created_at,updated_at) VALUES ($1,$2,'viewer',1,now(),now())",
    [owned.id, viewer.id],
  );
  const viewerConnection = await connect(viewer.headers);
  for (const payload of [
    {
      ...whole,
      youtubeDetails: { kind: "author-reason", topics: ["Forbidden"] },
    },
    {
      ...moment,
      youtubeDetails: { ...moment.youtubeDetails, topics: ["Forbidden"] },
    },
    { ...page, topics: ["Forbidden"] },
  ]) {
    const denied = await post(base + "/captures", viewerConnection.client, {
      ...payload,
      requestId: randomUUID(),
    });
    expect(denied.statusCode, denied.body).toBe(403);
  }
  expect(
    (
      await db.query(
        "SELECT id FROM clip_tags WHERE project_id=$1 AND normalized_name='forbidden'",
        [owned.id],
      )
    ).rows,
  ).toEqual([]);
  const quote = await save({
    kind: "quote",
    requestId: randomUUID(),
    url: page.url,
    metadata: {},
    quote: { text: "Separate quote" },
  });
  expect(quote.statusCode, quote.body).toBe(201);
  const associations = await db.query(
    "SELECT * FROM library_item_topics WHERE project_id=$1",
    [owned.id],
  );
  expect(associations.rows).toEqual([]);
  for (const [topic, id] of [
    ["Video topic", sourceId],
    ["Moment topic", sourceId],
    ["Page topic", pageId],
  ]) {
    const filtered = await app.inject({
      url:
        "/api/projects/" +
        owned.id +
        "/sources?topic=" +
        encodeURIComponent(topic!),
      headers: alice.headers,
    });
    expect(filtered.statusCode, filtered.body).toBe(200);
    expect(filtered.json()).toEqual([expect.objectContaining({ id })]);
  }
  expect(
    (
      await post(
        gateway + "/projects/" + other.id + "/capture-topics",
        client,
        { search: "topic" },
      )
    ).json(),
  ).toEqual([]);
});

it("revokes only the current key on extension disconnect, then all of one account on browser revoke", async () => {
  const alice = await user("Revoke Alice");
  const bob = await user("Revoke Bob");
  const aliceProject = await project(alice.headers, "Alice revoke project");
  const bobProject = await project(bob.headers, "Bob revoke project");
  const first = await connect(alice.headers);
  const second = await connect(alice.headers);
  const other = await connect(bob.headers);
  await projects(first.client, [aliceProject]);
  await projects(second.client, [aliceProject]);
  await projects(other.client, [bobProject]);

  const disconnected = await post(gateway + "/disconnect", first.client);
  expect(disconnected.statusCode, disconnected.body).toBe(200);
  expect(disconnected.json()).toEqual({ disconnected: true });
  expect(disconnected.headers["cache-control"]).toBe("no-store");
  gatewayError(
    await post(gateway + "/disconnect", first.client),
    401,
    expiredConnection,
  );
  gatewayError(
    await post(gateway + "/projects", first.client),
    401,
    expiredConnection,
  );
  expect(await rowsFor(first.pair.requestId)).toEqual([]);
  await projects(second.client, [aliceProject]);
  await projects(other.client, [bobProject]);

  const third = await connect(alice.headers, otherOrigin);
  const revoke = await app.inject({
    method: "DELETE",
    url: consent,
    headers: alice.headers,
  });
  expect(revoke.statusCode, revoke.body).toBe(200);
  expect(revoke.json()).toEqual({ disconnected: true });
  for (const connection of [second, third]) {
    gatewayError(
      await post(gateway + "/projects", connection.client),
      401,
      expiredConnection,
    );
  }
  expect(
    await rowsFor(
      first.pair.requestId,
      second.pair.requestId,
      third.pair.requestId,
      other.pair.requestId,
    ),
  ).toEqual([
    {
      id: other.pair.requestId,
      user_id: bob.id,
      extension_origin: origin,
      key_digest: other.digest,
    },
  ]);
  await projects(other.client, [bobProject]);
  const reconnected = await connect(alice.headers);
  await projects(reconnected.client, [aliceProject]);
  gatewayError(
    await post(gateway + "/projects", second.client),
    401,
    expiredConnection,
  );
});

it("keeps a removed member's old pairing refused after re-admission", async () => {
  const catalog = new SharedProjectCatalog(
    db,
    new MemoryTranscriptObjectStore(),
  );
  const prefix = "cognito:https://issuer.example/pool#";
  const producer = await user("Readmit Producer", prefix);
  const alice = await user("Readmit Alice", prefix);
  const bob = await user("Readmit Bob", prefix);
  const shared = await project(producer.headers, "Readmit project");
  const change = async (
    member: { id: string },
    action: "grant" | "remove",
  ): Promise<void> => {
    const producerSubject = prefix + producer.id;
    const subject = prefix + member.id;
    const { revision } = await catalog.pilotPeopleState(
      producerSubject,
      shared.id,
      subject,
    );
    await catalog.changePilotPerson({
      producerSubject,
      projectId: shared.id,
      subject,
      action,
      role: "researcher",
      expectedRevision: revision,
    });
  };
  await change(alice, "grant");
  await change(bob, "grant");
  const old = await connect(alice.headers);
  const other = await connect(bob.headers);
  await projects(old.client, [shared]);

  const refused = async () => {
    for (const url of ["/projects", `/projects/${shared.id}/captures`])
      gatewayError(
        await post(gateway + url, old.client),
        401,
        expiredConnection,
      );
  };
  await change(alice, "remove");
  await refused();
  await projects(other.client, [shared]);
  await change(alice, "grant");
  await refused();

  // The other member never noticed, and a new pairing works normally.
  await projects(other.client, [shared]);
  await projects((await connect(alice.headers)).client, [shared]);
  await refused();
});

it("binds a pairing that races a removal to the ended admission", async () => {
  const alice = await user("Race Alice");
  const actor = { userId: alice.id, externalSubject: `fixture:${alice.id}` };
  const catalog = new SharedProjectCatalog(
    db,
    new MemoryTranscriptObjectStore(),
  );
  // Removal commits between the registration check and the insert.
  vi.spyOn(
    catalog as unknown as { requireRegistered(): Promise<void> },
    "requireRegistered",
  ).mockImplementation(async () => {
    await db.query(
      "UPDATE users SET admission_disabled=true, admission_generation=admission_generation+1 WHERE id=$1",
      [alice.id],
    );
  });
  const id = randomUUID();
  await expect(
    catalog.connectChrome(actor, {
      id,
      digest: "a".repeat(64),
      origin,
      expiresAt: new Date(Date.now() + 60_000),
    }),
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(await rowsFor(id)).toEqual([]);
});

/** Everyone behind the tunnel arrives from the same loopback address. */
function tunnelled() {
  const listener = createCloudApi({
    catalog: new SharedProjectCatalog(db, new MemoryTranscriptObjectStore()),
    authenticate: authenticateDevBearer,
    browserAuth: { routes() {}, register: (() => undefined) as never },
    // The signature check itself is covered in pilot-operations.test.ts.
    ingressGuard: createCloudflareAccessGuard(async (token) => {
      if (!token.startsWith("signed:")) throw new Error("Bad signature");
      return JSON.parse(token.slice("signed:".length));
    }),
  });
  const pair = (claims: object | undefined, headers: Headers = {}) =>
    listener.inject({
      method: "POST",
      url: gateway + "/pair",
      remoteAddress: "127.0.0.1",
      headers: {
        origin,
        ...(claims && {
          [ACCESS_JWT_HEADER]: "signed:" + JSON.stringify(claims),
        }),
        ...headers,
      },
      payload: { digest: randomBytes(32).toString("hex") },
    });
  return { listener, pair };
}
const tooMany = "Too many connections are pending. Try again in five minutes.";

it("limits pending pairings per verified person, not per tunnel address", async () => {
  const { listener, pair } = tunnelled();
  try {
    const alice = { email: "alice@example.test" };
    const bob = { email: "bob@example.test" };
    for (let i = 0; i < 12; i++)
      expect((await pair(alice)).statusCode).toBe(200);
    gatewayError(await pair(alice), 429, tooMany);
    // Bob is not blocked, and has the same limit of his own.
    for (let i = 0; i < 12; i++) expect((await pair(bob)).statusCode).toBe(200);
    gatewayError(await pair(bob), 429, tooMany);
    gatewayError(await pair(alice), 429, tooMany);
  } finally {
    await listener.close();
  }
});

it("gives nobody a second allowance for choosing headers, or for a new token", async () => {
  const { listener, pair } = tunnelled();
  try {
    const alice = { email: "alice@example.test", sub: "one" };
    for (let i = 0; i < 12; i++)
      expect((await pair(alice)).statusCode).toBe(200);
    for (const [claims, headers] of [
      [{ email: " Alice@Example.TEST ", sub: "two" }, {}],
      [alice, { origin: otherOrigin }],
      [alice, { "x-forwarded-for": "203.0.113.9" }],
      [alice, { "cf-connecting-ip": "203.0.113.9" }],
      [alice, { "cf-access-authenticated-user-email": "new@example.test" }],
    ] as const)
      gatewayError(await pair(claims, headers), 429, tooMany);
    // An unsigned or missing identity is refused outright.
    const denied = "Request not permitted.";
    error(await pair(undefined), 403, denied, "access_denied");
    error(
      await pair(undefined, {
        [ACCESS_JWT_HEADER]: JSON.stringify({ email: "new@example.test" }),
        "cf-access-authenticated-user-email": "new@example.test",
      }),
      403,
      denied,
      "access_denied",
    );
  } finally {
    await listener.close();
  }
});

it("shares one allowance between verified callers with no name, and frees it when pairings end", async () => {
  const { listener, pair } = tunnelled();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    for (let i = 0; i < 12; i++)
      expect((await pair({ iat: i })).statusCode).toBe(200);
    gatewayError(await pair({ iat: 99, email: " " }), 429, tooMany);
    expect((await pair({ email: "bob@example.test" })).statusCode).toBe(200);
    clock.mockReturnValue(now + 5 * 60_000);
    expect((await pair({ iat: 100 })).statusCode).toBe(200);
  } finally {
    clock.mockRestore();
    await listener.close();
  }
});

it("still limits pairings where no Access guard runs", async () => {
  // The local listener: nobody has a verified identity there.
  for (let i = 0; i < 12; i++) await begin();
  for (const headers of [
    { origin },
    { origin: otherOrigin },
    { origin, "x-forwarded-for": "203.0.113.9" },
  ])
    gatewayError(
      await post(gateway + "/pair", headers, { digest: "a".repeat(64) }),
      429,
      tooMany,
    );
});

it("bounds public pair creation even after consumption, with a global cap and shared fallback", async () => {
  const person = await user("Public pairing");
  const listener = createCloudApi({
    catalog: new SharedProjectCatalog(db, new MemoryTranscriptObjectStore()),
    authenticate: authenticateDevBearer,
    browserAuth: { routes() {}, register: (() => undefined) as never },
    publicClientKey: publicClientKey(["127.0.0.1"]),
  });
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const pair = (ip?: string, peer = "127.0.0.1") =>
    listener.inject({
      method: "POST",
      url: gateway + "/pair",
      remoteAddress: peer,
      headers: { origin, ...(ip ? { "cf-connecting-ip": ip } : {}) },
      payload: { digest: randomBytes(32).toString("hex") },
    });
  try {
    for (let i = 0; i < 12; i++) {
      const result = await pair("203.0.113.9");
      expect(result.statusCode, result.body).toBe(200);
      const approved = await listener.inject({
        method: "POST",
        url: consent,
        headers: person.headers,
        payload: result.json(),
      });
      expect(approved.statusCode, approved.body).toBe(200);
    }
    const churn = await pair("::ffff:203.0.113.9");
    gatewayError(churn, 429, tooMany);
    expect(churn.headers["retry-after"]).toBe("300");
    for (let i = 0; i < 12; i++)
      expect((await pair("203.0.113." + i, "192.0.2.1")).statusCode).toBe(200);
    gatewayError(await pair(), 429, tooMany);
    for (let i = 0; i < 104; i++)
      expect((await pair("198.51.100." + i)).statusCode).toBe(200);
    gatewayError(await pair("192.0.2.200"), 429, tooMany);
    clock.mockReturnValue(now + 300_000);
    expect((await pair("203.0.113.9")).statusCode).toBe(200);
  } finally {
    clock.mockRestore();
    await listener.close();
  }
});

it("tells the extension whether this account can start projects, as the account stands now", async () => {
  await app.close();
  app = createCloudApi({
    catalog: new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
      undefined,
      undefined,
      undefined,
      undefined,
      {},
    ),
    authenticate: authenticateDevBearer,
  });
  const alice = await user("Permission");
  const { client } = await connect(alice.headers);
  const allowed = async () =>
    (await post(gateway + "/connection-info", client)).json().canStartProjects;
  expect(await allowed()).toBe(false);
  await db.query("UPDATE users SET can_start_projects=true WHERE id=$1", [
    alice.id,
  ]);
  expect(await allowed()).toBe(true);
});

it("keeps page notes on exact captures and safely annotates only the original author's save", async () => {
  const alice = await user("Page note Alice");
  const bob = await user("Page note Bob");
  const owned = await project(alice.headers, "Page notes");
  const other = await project(alice.headers, "Other page notes");
  const { client } = await connect(alice.headers);
  const bobConnection = await connect(bob.headers);
  await db.query(
    "INSERT INTO project_members (project_id,user_id,role,version,created_at,updated_at) VALUES ($1,$2,'researcher',1,now(),now())",
    [owned.id, bob.id],
  );
  const base = gateway + "/projects/" + owned.id;
  const input = {
    kind: "page",
    requestId: randomUUID(),
    url: "https://fixture.example/page-note",
    metadata: {},
    notes: "Original note",
    topics: ["One"],
  };
  const saved = await post(base + "/captures", client, input);
  expect(saved.statusCode, saved.body).toBe(201);
  expect(saved.json()).toMatchObject({
    captureId: input.requestId,
    notes: "Original note",
  });
  const repeat = await post(base + "/captures", client, {
    ...input,
    requestId: randomUUID(),
    notes: "Separate note",
  });
  expect(repeat.statusCode, repeat.body).toBe(201);
  expect(repeat.json()).toMatchObject({
    sourceId: saved.json().sourceId,
    notes: "Separate note",
  });
  const annotation = base + "/captures/" + input.requestId + "/annotation";
  const change = {
    note: { expected: "Original note", value: "Changed" },
    topics: ["Two"],
  };
  expect(
    (await post(annotation, bobConnection.client, change)).statusCode,
  ).toBe(404);
  expect(
    (
      await post(
        gateway +
          "/projects/" +
          other.id +
          "/captures/" +
          input.requestId +
          "/annotation",
        client,
        change,
      )
    ).statusCode,
  ).toBe(404);
  expect((await post(annotation, client, change)).json()).toEqual({
    notes: "Changed",
  });
  expect((await post(annotation, client, change)).json()).toEqual({
    notes: "Changed",
  });
  expect(
    (
      await post(annotation, client, {
        note: { expected: "Original note", value: "Stale" },
      })
    ).statusCode,
  ).toBe(409);
  expect((await post(base + "/captures", client, input)).json()).toMatchObject({
    notes: "Changed",
  });
  expect(
    (
      await post(base + "/capture-source", client, {
        kind: "page",
        url: input.url,
      })
    ).json().topics,
  ).toEqual(["One", "Two"]);
  expect(
    (
      await post(base + "/capture-topics", client, {
        search: "",
        expanded: true,
      })
    ).json(),
  ).toEqual(expect.arrayContaining(["One", "Two"]));
});

it("annotates the exact quote without overwriting its newer note or exceeding its topic cap", async () => {
  const alice = await user("Quote annotation Alice");
  const owned = await project(alice.headers, "Quote annotations");
  const { client } = await connect(alice.headers);
  const base = gateway + "/projects/" + owned.id;
  const capture = {
    kind: "quote",
    requestId: randomUUID(),
    url: "https://fixture.example/quote-annotation",
    metadata: {},
    quote: { text: "Exact quote" },
    notes: "Original note",
    topics: ["One"],
  };
  const saved = await post(base + "/captures", client, capture);
  expect(saved.statusCode, saved.body).toBe(201);
  const other = await post(base + "/captures", client, {
    ...capture,
    requestId: randomUUID(),
    quote: { text: "Separate quote" },
    notes: "Separate note",
  });
  expect(other.statusCode, other.body).toBe(201);
  const annotation = base + "/captures/" + capture.requestId + "/annotation";
  const updated = await post(annotation, client, {
    note: { expected: "Original note", value: "Changed" },
    topics: ["Two"],
  });
  expect(updated.statusCode, updated.body).toBe(200);
  expect(updated.json()).toEqual({ notes: "Changed" });
  expect(
    (
      await post(annotation, client, {
        note: { expected: "Original note", value: "Stale" },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await post(annotation, client, {
        note: { expected: "Changed", value: "Overflow" },
        topics: Array.from({ length: 49 }, (_, index) => `Extra ${index}`),
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await db.query(
        "SELECT notes FROM library_items WHERE project_id=$1 AND id=$2",
        [owned.id, saved.json().itemId],
      )
    ).rows,
  ).toEqual([{ notes: "Changed" }]);
  expect(
    (
      await db.query(
        "SELECT notes FROM library_items WHERE project_id=$1 AND id=$2",
        [owned.id, other.json().itemId],
      )
    ).rows,
  ).toEqual([{ notes: "Separate note" }]);
  expect(
    (
      await db.query(
        "SELECT t.name FROM library_item_topics it JOIN clip_tags t ON t.id=it.tag_id WHERE it.project_id=$1 AND it.item_id=$2 ORDER BY t.name",
        [owned.id, saved.json().itemId],
      )
    ).rows,
  ).toEqual([{ name: "One" }, { name: "Two" }]);
});

it("replays offline captures once with their original author and time, refusing a different paired writer", async () => {
  const alice = await user("Offline Alice");
  const bob = await user("Offline Bob");
  const owned = await project(alice.headers, "Offline project");
  await db.query(
    "INSERT INTO project_members (project_id,user_id,role,version,created_at,updated_at) VALUES ($1,$2,'researcher',1,now(),now())",
    [owned.id, bob.id],
  );
  const firstPair = await connect(alice.headers);
  const otherPair = await connect(bob.headers);
  const path = gateway + "/projects/" + owned.id + "/captures";
  const savedAt = "2026-01-01T12:00:00.000Z";
  const offlineSave = { accountId: alice.id, savedAt };
  const quote = {
    kind: "quote",
    requestId: randomUUID(),
    url: "https://fixture.example/offline-quote",
    metadata: {},
    quote: { text: "Original words" },
    notes: "Original note",
    topics: ["Offline"],
    offlineSave,
  };
  gatewayError(
    await post(path, otherPair.client, quote),
    401,
    "Connect to the account that started this save.",
  );
  expect(
    (
      await db.query("SELECT id FROM library_items WHERE project_id=$1", [
        owned.id,
      ])
    ).rows,
  ).toEqual([]);
  gatewayError(
    await post(path, firstPair.client, {
      ...quote,
      offlineSave: {
        ...offlineSave,
        savedAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      },
    }),
    400,
    "The capture time is in the future.",
  );
  const initial = await post(path, firstPair.client, quote);
  expect(initial.statusCode, initial.body).toBe(201);
  const renewed = await connect(alice.headers);
  const again = await post(path, renewed.client, quote);
  expect(again.statusCode, again.body).toBe(201);
  expect(again.json()).toEqual(initial.json());
  expect(
    (
      await db.query(
        "SELECT created_by,created_at,notes FROM library_items WHERE project_id=$1",
        [owned.id],
      )
    ).rows,
  ).toEqual([
    {
      created_by: alice.id,
      created_at: new Date(savedAt),
      notes: "Original note",
    },
  ]);

  const url = "https://www.youtube.com/watch?v=M7lc1UVf-VE";
  const moment = {
    kind: "youtube",
    requestId: randomUUID(),
    url,
    youtubeDetails: {
      kind: "moment",
      timecodeMs: 1200,
      note: "Original moment",
    },
    offlineSave,
  };
  const savedMoment = await post(path, renewed.client, moment);
  expect(savedMoment.statusCode, savedMoment.body).toBe(201);
  const replayedMoment = await post(path, renewed.client, moment);
  expect(replayedMoment.statusCode, replayedMoment.body).toBe(201);
  expect(
    (
      await db.query(
        "SELECT created_by,created_at,note FROM youtube_source_moments WHERE project_id=$1",
        [owned.id],
      )
    ).rows,
  ).toEqual([
    {
      created_by: alice.id,
      created_at: new Date(savedAt),
      note: "Original moment",
    },
  ]);
  expect(
    (
      await db.query(
        "SELECT created_by,created_at FROM chrome_video_submissions WHERE project_id=$1",
        [owned.id],
      )
    ).rows,
  ).toEqual([{ created_by: alice.id, created_at: new Date(savedAt) }]);

  for (const capture of [
    { kind: "page", url: "https://fixture.example/another-page", metadata: {} },
    {
      kind: "audio",
      url: "https://fixture.example/audio.mp3",
      pageUrl: "https://fixture.example/audio-page",
    },
    {
      kind: "still",
      url: "https://fixture.example/still.png",
      pageUrl: "https://fixture.example/still-page",
      title: "Still title",
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGMQ0bABIgYIBQAMjgHhvJ622QAAAABJRU5ErkJggg==",
    },
    {
      kind: "youtube",
      url: "https://www.youtube.com/watch?v=abcdefghijk",
      youtubeDetails: {
        kind: "author-reason",
        reason: "Original Why",
        expectedReasonVersion: 0,
      },
    },
  ]) {
    const intent = { ...capture, requestId: randomUUID(), offlineSave };
    const first = await post(path, renewed.client, intent);
    expect(first.statusCode, first.body).toBe(201);
    const second = await post(path, renewed.client, intent);
    expect(second.statusCode, second.body).toBe(201);
    expect(second.json()).toEqual(first.json());
    expect(
      (
        await db.query(
          "SELECT added_by,created_at FROM library_sources WHERE project_id=$1 AND id=$2",
          [owned.id, first.json().sourceId],
        )
      ).rows,
    ).toEqual([{ added_by: alice.id, created_at: new Date(savedAt) }]);
    if (capture.kind === "still")
      expect(
        (
          await db.query(
            "SELECT created_by,created_at FROM library_items WHERE project_id=$1 AND id=$2",
            [owned.id, first.json().itemId],
          )
        ).rows,
      ).toEqual([{ created_by: alice.id, created_at: new Date(savedAt) }]);
    if (capture.kind === "youtube")
      expect(
        (
          await db.query(
            "SELECT author_id,updated_at,note FROM youtube_source_author_reasons WHERE project_id=$1 AND source_id=$2",
            [owned.id, first.json().sourceId],
          )
        ).rows,
      ).toEqual([
        {
          author_id: alice.id,
          updated_at: new Date(savedAt),
          note: "Original Why",
        },
      ]);
  }
});

// The extension's own queue and request code against the real server, so the
// refusal it reacts to is the one the server really gives.
it.each(["archived", "access lost"])(
  "moves a whole page to another project after its quick save arrived: %s",
  async (closed) => {
    const owner = await user("Project Owner");
    const alice = await user("Page Alice");
    const bob = await user("Page Bob");
    const [first, second] = [
      await project(owner.headers, "Original"),
      await project(owner.headers, "Alternative"),
    ];
    for (const { id } of [first, second])
      for (const member of [alice, bob])
        await db.query(
          "INSERT INTO project_members (project_id,user_id,role,version,created_at,updated_at) VALUES ($1,$2,'researcher',1,now(),now())",
          [id, member.id],
        );
    const paired = async (person: typeof alice) => ({
      origin: "https://vera.test",
      key: (await connect(person.headers)).client["x-vera-capture-key"],
      accountId: person.id,
    });
    const original = await paired(alice);
    const other = await paired(bob);
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const answer = await app.inject({
        method: "POST",
        url: new URL(url).pathname,
        headers: { ...(init.headers as Headers), origin },
        payload: init.body as string,
      });
      return new Response(answer.body, { status: answer.statusCode });
    });
    try {
      const kept = new Map<string, { id: string; problem?: string }>();
      let current = original;
      let time = "2026-01-01T12:00:00.000Z";
      const queue = pendingSaves({
        store: {
          all: async () => structuredClone([...kept.values()]),
          put: async (entry: { id: string }) =>
            void kept.set(entry.id, structuredClone(entry)),
          putMany: async (entries: { id: string }[]) => {
            for (const entry of entries)
              kept.set(entry.id, structuredClone(entry));
          },
          remove: async (id: string) => void kept.delete(id),
        },
        lock: (run: () => unknown) => run(),
        current: async () => current,
        verify: async () => current,
        send: sendFromChrome,
        now: () => time,
      });
      const quick = {
        kind: "quote",
        requestId: randomUUID(),
        url: "https://fixture.example/whole-page",
        metadata: { title: "Story" },
        quote: { text: "Original words" },
        notes: "Original note",
        topics: ["Harbor"],
        top: { data: await stripPicture(4, 2), width: 4, height: 2 },
      };
      const receipt = await queue.submit(
        original,
        first.id,
        first.name,
        quick,
        "quote",
        true,
      );
      expect(receipt.captureId).toBe(quick.requestId);
      expect(kept.size).toBe(0);

      if (closed === "archived") {
        const answer = await post(
          `/api/projects/${first.id}/state/archive`,
          owner.headers,
          { idempotencyKey: randomUUID(), expectedVersion: 1 },
        );
        expect(answer.statusCode, answer.body).toBe(200);
      } else
        await db.query(
          "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
          [first.id, alice.id],
        );
      time = "2026-01-01T12:01:00.000Z";
      expect(
        await queue.submitWholePage(
          { ...original, parentIntent: receipt.parentIntent },
          first.id,
          receipt.captureId,
          await savedPageRequest(),
          false,
        ),
      ).toMatchObject({ queued: true, problem: "project" });
      const [waiting] = await queue.list();

      current = other;
      await expect(
        queue.move(waiting.id, second.id, second.name),
      ).rejects.toThrow("original account");
      await queue.replay();
      expect(await queue.list()).toEqual([waiting]);

      current = original;
      await queue.move(waiting.id, second.id, second.name);
      await queue.replay();
      await queue.replay();
      expect(await queue.list()).toEqual([]);

      const quotes = (id: string) =>
        db.query(
          "SELECT created_by,created_at,notes FROM library_items WHERE project_id=$1",
          [id],
        );
      const saved = {
        created_by: alice.id,
        created_at: new Date("2026-01-01T12:00:00.000Z"),
        notes: "Original note",
      };
      expect((await quotes(first.id)).rows).toEqual([saved]);
      expect((await quotes(second.id)).rows).toEqual([saved]);
      const pages = await db.query(
        "SELECT project_id,capture_id FROM library_saved_pages WHERE project_id=ANY($1)",
        [[first.id, second.id]],
      );
      expect(pages.rows).toEqual([
        { project_id: second.id, capture_id: quick.requestId },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

// The real download timeout, through the real server, to the extension's own
// request code and queue (#948).
it.each([
  [
    "pdf",
    createPublicPdfReader,
    "VERA couldn't open this PDF. Download it, then add the file in Research.",
  ],
  [
    "audio",
    createPublicAudioReader,
    "VERA could not save this request. Check the server and try again.",
  ],
] as const)(
  "shows a slow website's %s as an error at once, and stops one already waiting",
  async (kind, createReader, message) => {
    vi.useFakeTimers();
    let slow: unknown;
    try {
      const reading = createReader({ fetch: () => new Promise(() => {}) })(
        "https://files.example.org/slow",
      ).catch((reason: unknown) => reason);
      await vi.advanceTimersByTimeAsync(20_000);
      slow = await reading;
    } finally {
      vi.useRealTimers();
    }
    const read = vi.fn(async () => Promise.reject(slow));
    await app.close();
    app = createCloudApi({
      catalog: new SharedProjectCatalog(db, new MemoryTranscriptObjectStore()),
      authenticate: authenticateDevBearer,
      publicPdfReader: read,
      publicAudioReader: read,
    });
    const alice = await user(`Slow ${kind}`);
    const { id } = await project(alice.headers, `Slow ${kind}`);
    const paired = {
      origin: "https://vera.test",
      key: (await connect(alice.headers)).client["x-vera-capture-key"],
      accountId: alice.id,
    };
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const answer = await app.inject({
        method: "POST",
        url: new URL(url).pathname,
        headers: { ...(init.headers as Headers), origin },
        payload: init.body as string,
      });
      return new Response(answer.body, { status: answer.statusCode });
    });
    try {
      const kept = new Map<string, { id: string }>();
      const queue = pendingSaves({
        store: {
          all: async () => structuredClone([...kept.values()]),
          put: async (entry: { id: string }) =>
            void kept.set(entry.id, structuredClone(entry)),
          remove: async (key: string) => void kept.delete(key),
        },
        lock: (run: () => unknown) => run(),
        current: async () => paired,
        verify: async () => paired,
        send: sendFromChrome,
      });
      const save = (offline: boolean) =>
        queue.submit(
          { ...paired, offline },
          id,
          "Slow",
          {
            requestId: randomUUID(),
            url: `https://files.example.org/slow.${kind}`,
            topics: ["Harbor"],
            ...(kind === "audio" && {
              kind,
              pageUrl: "https://files.example.org/page",
            }),
          },
          kind,
        );
      await expect(save(false)).rejects.toMatchObject({ message, status: 504 });
      expect(kept.size).toBe(0);
      expect(read).toHaveBeenCalledTimes(1);

      expect(await save(true)).toMatchObject({ queued: true });
      for (let minute = 0; minute < 3; minute++) await queue.replay();
      expect(read).toHaveBeenCalledTimes(2);
      expect(await queue.list()).toEqual([
        expect.objectContaining({ problem: "site" }),
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
