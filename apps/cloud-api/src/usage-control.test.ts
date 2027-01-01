import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import fastifyStatic from "@fastify/static";
import type { FastifyRequest } from "fastify";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import type { AuthenticatedActor } from "@research-video/contracts";
import { runCloudMigrations } from "@research-video/db-cloud";
import { normalizeWebVttCaption } from "@research-video/transcript";
import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import {
  authenticateDevBearer,
  createCloudApi,
  type CloudApiDependencies,
} from "./app.ts";
import { MeteredLocalObjectStore, UsageControl } from "./usage-control.ts";
import { usageLimits, type WriteLimits } from "./usage-limits.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGMQ0bABIgYIBQAMjgHhvJ622QAAAABJRU5ErkJggg==",
  "base64",
);
const minute = 60_000;
const small: WriteLimits = {
  ...usageLimits.writes,
  count: { perPerson: 100, perProject: 200, windowMs: minute },
  bytes: { perPerson: 1e6, perProject: 2e6, windowMs: 60 * minute },
  inFlight: { perPerson: 50, perProject: 100 },
};

type Person = AuthenticatedActor & { headers: { authorization: string } };
let db: PGlite;
let root: string;
let catalog: SharedProjectCatalog;
let alice: Person, bob: Person, viewer: Person, outsider: Person;
let shared: string, other: string;
const closers: (() => Promise<unknown>)[] = [];

beforeAll(async () => {
  db = new PGlite();
  await runCloudMigrations(db);
  root = await mkdtemp(join(tmpdir(), "vera-usage-"));
  catalog = new SharedProjectCatalog(db, new MeteredLocalObjectStore(root));
  const person = async (name: string): Promise<Person> => {
    const userId = randomUUID();
    const actor = { userId, externalSubject: `fixture:${userId}` };
    await catalog.registerUser(actor, name);
    return {
      ...actor,
      headers: { authorization: `Bearer ${userId}|${actor.externalSubject}` },
    };
  };
  [alice, bob, viewer, outsider] = [
    await person("Alice"),
    await person("Bob"),
    await person("Viewer"),
    await person("Outsider"),
  ];
  shared = (await catalog.createProject(alice, { name: "Shared" })).id;
  other = (await catalog.createProject(bob, { name: "Other" })).id;
  await inviteAndAcceptFixtureMember(
    catalog,
    alice,
    shared,
    bob.userId,
    "editor",
  );
  await inviteAndAcceptFixtureMember(
    catalog,
    alice,
    shared,
    viewer.userId,
    "viewer",
  );
}, 60_000);
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});
afterAll(async () => {
  await db.close();
  await rm(root, { recursive: true, force: true });
});

/** The browser listener's wiring, with a bearer stand-in for its sign-in. */
function setup(
  limits: Partial<WriteLimits> = {},
  extra: Partial<CloudApiDependencies> = {},
) {
  let now = 0;
  const app = createCloudApi({
    catalog,
    authenticate: authenticateDevBearer,
    browserAuth: {
      routes() {},
      register: (request: FastifyRequest) =>
        authenticateDevBearer(request) as never,
    },
    usage: new UsageControl({ ...small, ...limits }, () => now),
    ...extra,
  });
  closers.push(() => app.close());
  const post = (person: Person, url: string, payload: object) =>
    app.inject({ method: "POST", url, headers: person.headers, payload });
  return {
    app,
    post,
    advance: (ms: number) => (now += ms),
    note: (person: Person, project: string) =>
      post(person, `/api/projects/${project}/sources`, {
        kind: "web_page",
        bibliography: {
          title: { value: `Note ${randomUUID()}`, state: "confirmed" },
          url: {
            value: `https://example.org/${randomUUID()}`,
            state: "confirmed",
          },
        },
        details: {},
        idempotencyKey: randomUUID(),
      }),
    still: (person: Person, project: string, idempotencyKey = randomUUID()) =>
      post(person, `/api/projects/${project}/stills/from-url`, {
        url: "https://images.example.org/a.png",
        title: "Kept image",
        idempotencyKey,
      }),
  };
}
const sources = async () =>
  Number(
    (await db.query<{ n: string }>("SELECT count(*) AS n FROM library_sources"))
      .rows[0]!.n,
  );
const objects = async () =>
  (await readdir(root, { recursive: true, withFileTypes: true })).filter(
    (entry) => entry.isFile() && entry.name.endsWith(".blob"),
  ).length;
const refusal = (response: { statusCode: number; json(): unknown }) => ({
  status: response.statusCode,
  code: (response.json() as { error: { code: string } }).error.code,
});

it("limits one person's changes, creates nothing when refused, and leaves others free", async () => {
  const f = setup({
    count: { perPerson: 2, perProject: 10, windowMs: minute },
  });
  expect((await f.note(alice, shared)).statusCode).toBe(201);
  expect((await f.note(alice, shared)).statusCode).toBe(201);
  const before = await sources();
  const refused = await f.note(alice, shared);
  expect(refusal(refused)).toEqual({ status: 429, code: "person_write_limit" });
  expect(refused.headers["retry-after"]).toBe("60");
  expect(refused.json().error.message).toBe(
    "You have made too many changes in a short time. This one was not saved. Try again in a minute.",
  );
  // The limit follows the person into any project, and stops new projects.
  expect((await f.post(alice, "/api/projects", { name: "x" })).statusCode).toBe(
    429,
  );
  expect(await sources()).toBe(before);
  // Reading still works, and another member of the same project still saves.
  expect(
    (
      await f.app.inject({
        url: `/api/projects/${shared}/sources`,
        headers: alice.headers,
      })
    ).statusCode,
  ).toBe(200);
  expect((await f.note(bob, shared)).statusCode).toBe(201);
  f.advance(minute);
  expect((await f.note(alice, shared)).statusCode).toBe(201);
});

it("limits one project without touching another, and never charges it for people who cannot write", async () => {
  const f = setup({ count: { perPerson: 9, perProject: 3, windowMs: minute } });
  for (const person of [viewer, outsider])
    for (let i = 0; i < 5; i++)
      expect((await f.note(person, shared)).statusCode).toBe(403);
  expect((await f.note(alice, shared)).statusCode).toBe(201);
  expect((await f.note(alice, shared.toUpperCase())).statusCode).toBe(201);
  expect((await f.note(bob, shared)).statusCode).toBe(201);
  const before = await sources();
  expect(refusal(await f.note(bob, shared))).toEqual({
    status: 429,
    code: "project_write_limit",
  });
  expect(await sources()).toBe(before);
  expect((await f.note(bob, other)).statusCode).toBe(201);
});

it("charges stored bytes, refuses before the disk is touched, and leaves others free", async () => {
  // The request is tiny. What it makes the server keep is not.
  const noise = await sharp(randomBytes(100 * 100 * 3), {
    raw: { width: 100, height: 100, channels: 3 },
  })
    .png()
    .toBuffer();
  expect(noise.length).toBeGreaterThan(20_000);
  const f = setup(
    {
      bytes: {
        perPerson: noise.length * 4,
        perProject: noise.length * 20,
        windowMs: 60 * minute,
      },
    },
    {
      publicStillReader: async (url) => ({ bytes: noise, finalUrl: url }),
    },
  );
  let saved = 0;
  let last = await f.still(alice, shared);
  for (; last.statusCode === 201 && saved < 20; saved++)
    last = await f.still(alice, shared);
  expect(saved).toBeGreaterThan(0);
  expect(saved).toBeLessThan(20);
  expect(refusal(last)).toEqual({ status: 429, code: "person_storage_limit" });
  const [rows, files] = [await sources(), await objects()];
  expect((await f.still(alice, shared)).statusCode).toBe(429);
  expect(await sources()).toBe(rows);
  expect(await objects()).toBe(files);
  expect((await f.still(bob, shared)).statusCode).toBe(201);
  f.advance(60 * minute);
  expect((await f.still(alice, shared)).statusCode).toBe(201);
});

it("leaves no file behind when a still is refused partway", async () => {
  const noise = await sharp(randomBytes(100 * 100 * 3), {
    raw: { width: 100, height: 100, channels: 3 },
  })
    .png()
    .toBuffer();
  // Room for the original picture, but not for the copies made from it.
  const bytes = noise.length + 1_000;
  const f = setup(
    { bytes: { perPerson: bytes, perProject: 1e9, windowMs: 60 * minute } },
    { publicStillReader: async (url) => ({ bytes: noise, finalUrl: url }) },
  );
  const [rows, files] = [await sources(), await objects()];
  const put = vi.spyOn(MeteredLocalObjectStore.prototype, "put");
  try {
    expect(refusal(await f.still(alice, shared))).toEqual({
      status: 429,
      code: "person_storage_limit",
    });
    // One picture reached the disk before the refusal.
    expect(put.mock.settledResults.map(({ type }) => type)).toEqual([
      "fulfilled",
      "rejected",
    ]);
  } finally {
    put.mockRestore();
  }
  expect(await sources()).toBe(rows);
  expect(await objects()).toBe(files);
});

it("limits stored English subtitles, and leaves the kept original and no files when refused", async () => {
  const videoId = "M7lc1UVf-VE";
  const batch = await catalog.createTranscriptionBatch(alice, {
    projectId: shared,
    name: "Foreign",
    options: {
      targetLanguage: "en",
      transcriptionProfile: "default",
      sourcePolicy: "prefer-existing",
      executionLocation: "local",
      priority: "normal",
    },
    items: [
      {
        inputIndex: 0,
        input: `https://youtu.be/${videoId}`,
        status: "ready",
        processingNeed: "transcription",
        youtubeVideoId: videoId,
        canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
        title: "Seoul market",
        sourceLanguage: "ko",
      },
    ],
  });
  expect(batch.items).toHaveLength(1);
  const claimed = (await catalog.claimTranscriptionJob(alice, "local", 120))!;
  await catalog.keepOriginalTranscript(alice, claimed.job.id, {
    attempt: claimed.lease.attempt,
    translatable: false,
    transcript: await normalizeWebVttCaption({
      contents: new TextEncoder().encode(
        "WEBVTT\n\n00:00.000 --> 00:02.000\n안녕하세요 여러분\n",
      ),
      videoId,
      language: "ko",
      source: "youtube-manual",
      provider: "fixture",
    }),
  });
  const base = `/api/projects/${shared}/transcripts/translation/${videoId}`;
  const add = (f: ReturnType<typeof setup>) =>
    f.post(alice, `${base}/english-subtitles`, {
      format: "srt",
      text: "1\n00:00:00,000 --> 00:00:01,500\nHello everyone\n",
    });
  const files = await objects();
  const put = vi.spyOn(MeteredLocalObjectStore.prototype, "put");
  const limited = setup({
    bytes: { perPerson: 1_000, perProject: 1e6, windowMs: 60 * minute },
  });
  try {
    expect(refusal(await add(limited))).toEqual({
      status: 429,
      code: "person_storage_limit",
    });
    const outcomes = put.mock.settledResults.map(({ type }) => type);
    expect(outcomes.length).toBeGreaterThan(1);
    expect(outcomes.pop()).toBe("rejected");
    expect(new Set(outcomes)).toEqual(new Set(["fulfilled"]));
  } finally {
    put.mockRestore();
  }
  expect(await objects()).toBe(files);
  const status = async () =>
    (await catalog.getVideoTranslationStatus(alice, shared, videoId)).state;
  expect(await status()).toBe("unsupported");
  // Nothing about the refusal stops the same subtitles later.
  expect((await add(setup())).statusCode).toBe(204);
  expect(await status()).toBe("ready");
  expect(await objects()).toBe(files + 5);
});

it("charges a body by its declared length, or by its real length when none is declared", async () => {
  const f = setup({
    bytes: { perPerson: 1_000, perProject: 5_000, windowMs: 60 * minute },
  });
  const url = await f.app.listen({ host: "127.0.0.1", port: 0 });
  const send = async (person: Person, bytes: number, declare: boolean) => {
    const body = JSON.stringify({
      name: "Big",
      description: "x".repeat(bytes),
    });
    const client = httpRequest(`${url}/api/projects/${shared}/sources`, {
      method: "POST",
      headers: {
        ...person.headers,
        "content-type": "application/json",
        ...(declare ? { "content-length": Buffer.byteLength(body) } : {}),
      },
    });
    client.write(body.slice(0, 10));
    client.end(body.slice(10));
    const [response] = await once(client, "response");
    response.resume();
    return response.statusCode as number;
  };
  // An admitted body then fails validation, which still used the allowance.
  for (const [person, declare] of [
    [alice, true],
    [bob, false],
  ] as const) {
    expect(await send(person, 2_000, declare)).toBe(429);
    expect(await send(person, 600, declare)).toBe(400);
    expect(await send(person, 600, declare)).toBe(429);
  }
});

it("bounds one person's running work, even after they disconnect, and leaves others free", async () => {
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  let started = 0;
  const f = setup(
    {},
    {
      publicStillReader: async (url) => {
        started++;
        await held;
        return { bytes: png, finalUrl: url };
      },
    },
  );
  const { port } = (await f.app
    .listen({ host: "127.0.0.1", port: 0 })
    .then(() => f.app.server.address())) as AddressInfo;
  const startAndLeave = async () => {
    const client = httpRequest({
      port,
      host: "127.0.0.1",
      method: "POST",
      path: `/api/projects/${shared}/stills/from-url`,
      headers: { ...alice.headers, "content-type": "application/json" },
    });
    client.on("error", () => undefined);
    client.end(
      JSON.stringify({
        url: "https://images.example.org/a.png",
        title: "Kept image",
        idempotencyKey: randomUUID(),
      }),
    );
    const target = started + 1;
    await expect.poll(() => started).toBe(target);
    client.destroy();
  };
  try {
    await startAndLeave();
    await startAndLeave();
    await new Promise((done) => setTimeout(done, 50));
    expect((await f.still(alice, shared)).statusCode).toBe(429);
    // Bob still has room in the same project and in his own.
    const pending = [f.still(bob, shared), f.still(bob, other)];
    await expect.poll(() => started).toBe(4);
    release();
    for (const response of await Promise.all(pending))
      expect(response.statusCode, response.body).toBe(201);
    await expect
      .poll(async () => (await f.still(alice, shared)).statusCode)
      .toBe(201);
  } finally {
    release();
  }
});

it("bounds ordinary changes in flight and frees the place when each ends", async () => {
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  let started = 0;
  const f = setup(
    { inFlight: { perPerson: 1, perProject: 5 } },
    {
      publicStillReader: async (url) => {
        started++;
        await held;
        return { bytes: png, finalUrl: url };
      },
    },
  );
  const first = f.still(alice, shared);
  await expect.poll(() => started).toBe(1);
  expect(refusal(await f.note(alice, shared))).toEqual({
    status: 429,
    code: "person_busy",
  });
  expect((await f.note(bob, shared)).statusCode).toBe(201);
  release();
  expect((await first).statusCode).toBe(201);
  // Refused, invalid and finished requests must all give their place back.
  for (let i = 0; i < 3; i++) {
    expect(
      (await f.post(alice, `/api/projects/${shared}/sources`, {})).statusCode,
    ).toBe(400);
    expect((await f.note(alice, shared)).statusCode).toBe(201);
  }
});

it.each([
  ["with a declared length, half sent", { "content-length": 100 }],
  ["with a declared length, fully sent", { "content-length": 12 }],
  ["without a declared length", {}],
])(
  "frees the place of an upload cancelled during sign-in, %s",
  async (_name, length) => {
    let signedIn!: () => void;
    let signingIn!: () => void;
    const waiting = new Promise<void>((done) => (signingIn = done));
    const answer = new Promise<void>((done) => (signedIn = done));
    let first = true;
    const f = setup(
      { inFlight: { perPerson: 1, perProject: 1 } },
      {
        authenticate: async (request) => {
          if (first) {
            first = false;
            signingIn();
            await answer;
          }
          return authenticateDevBearer(request);
        },
      },
    );
    const closed = new Promise<void>((done) =>
      f.app.server.once("connection", (socket) => socket.once("close", done)),
    );
    const url = await f.app.listen({ host: "127.0.0.1", port: 0 });
    const client = httpRequest(`${url}/api/projects/${shared}/sources`, {
      method: "POST",
      headers: {
        ...alice.headers,
        "content-type": "application/json",
        ...length,
      },
    });
    client.on("error", () => undefined);
    client.write('{"half":123}');
    await waiting;
    client.destroy();
    await closed;
    signedIn();
    await expect
      .poll(async () => (await f.note(alice, shared)).statusCode)
      .toBe(201);
  },
);

it.each([
  ["declared", { "content-length": 100 }],
  ["undeclared", {}],
])(
  "frees the place of an upload cancelled halfway, %s length",
  async (_name, length) => {
    const f = setup({ inFlight: { perPerson: 1, perProject: 1 } });
    const url = await f.app.listen({ host: "127.0.0.1", port: 0 });
    const client = httpRequest(`${url}/api/projects/${shared}/sources`, {
      method: "POST",
      headers: {
        ...alice.headers,
        "content-type": "application/json",
        ...length,
      },
    });
    client.on("error", () => undefined);
    client.write('{"half":');
    // The unfinished upload holds the only place until its client leaves.
    await expect
      .poll(async () => (await f.note(alice, shared)).statusCode)
      .toBe(429);
    client.destroy();
    await expect
      .poll(async () => (await f.note(alice, shared)).statusCode)
      .toBe(201);
  },
);

it("still serves the website's files from the same listener", async () => {
  const web = await mkdtemp(join(tmpdir(), "vera-usage-web-"));
  closers.push(() => rm(web, { recursive: true, force: true }));
  await writeFile(join(web, "index.html"), "<p>website</p>");
  const f = setup();
  // Registered after the API, exactly as the hosted runtime does.
  await f.app.register(fastifyStatic, { root: web, prefix: "/" });
  for (const url of ["/", "/index.html"]) {
    const page = await f.app.inject({ url });
    expect(page.statusCode).toBe(200);
    expect(page.body).toBe("<p>website</p>");
  }
});

async function chromeHeaders(person: Person) {
  const key = randomBytes(32).toString("hex");
  const origin = "chrome-extension://" + "a".repeat(32);
  await catalog.connectChrome(person, {
    id: randomUUID(),
    digest: createHash("sha256").update(key, "hex").digest("hex"),
    origin,
    expiresAt: new Date(Date.now() + minute),
  });
  return { origin, "x-vera-capture-key": key };
}

it("counts Chrome captures against the paired person and project", async () => {
  const f = setup({ count: { perPerson: 3, perProject: 9, windowMs: minute } });
  const paired = async (person: Person) => {
    const headers = await chromeHeaders(person);
    return () =>
      f.app.inject({
        method: "POST",
        url: `/extension/v1/projects/${shared}/captures`,
        headers,
        payload: {},
      });
  };
  const aliceCapture = await paired(alice);
  const bobCapture = await paired(bob);
  expect((await f.note(alice, shared)).statusCode).toBe(201);
  expect((await aliceCapture()).statusCode).toBe(400);
  expect((await aliceCapture()).statusCode).toBe(400);
  expect(refusal(await aliceCapture()).code).toBe("person_write_limit");
  expect((await bobCapture()).statusCode).toBe(400);
});

it("shares daily picture bytes across the browser and paired Chrome", async () => {
  const picture = () => ({
    kind: "page",
    requestId: randomUUID(),
    url: "https://example.org/byte-budget",
    metadata: { title: "Picture byte budget" },
    top: { data: png.toString("base64"), width: 2, height: 2 },
  });
  const bytes = Buffer.byteLength(JSON.stringify(picture()));
  const windowMs = 24 * 60 * minute;
  const f = setup({ bytes: { perPerson: bytes, perProject: bytes, windowMs } });
  const aliceHeaders = await chromeHeaders(alice);
  const bobHeaders = await chromeHeaders(bob);
  const send = (headers: typeof bobHeaders, project: string) =>
    f.app.inject({
      method: "POST",
      url: `/extension/v1/projects/${project}/captures`,
      headers,
      payload: picture(),
    });
  const startingFiles = await objects();
  const browser = await f.post(
    alice,
    `/api/projects/${shared}/extension-captures`,
    picture(),
  );
  expect(browser.statusCode, browser.body).toBe(201);
  expect(refusal(await send(aliceHeaders, shared))).toEqual({
    status: 429,
    code: "person_storage_limit",
  });
  expect(refusal(await send(bobHeaders, shared))).toEqual({
    status: 429,
    code: "project_storage_limit",
  });
  expect(await objects()).toBe(startingFiles + 1);
  const allowed = await send(bobHeaders, other);
  expect(allowed.statusCode, allowed.body).toBe(201);
  f.advance(windowMs);
  const retry = await send(aliceHeaders, shared);
  expect(retry.statusCode, retry.body).toBe(201);
});

it("shares picture upload slots between the browser and paired Chrome", async () => {
  const f = setup();
  const headers = await chromeHeaders(alice);
  const picture = () => ({
    kind: "page",
    requestId: randomUUID(),
    url: "https://example.org/picture-slots",
    metadata: { title: "Picture slots" },
    top: { data: png.toString("base64"), width: 2, height: 2 },
  });
  const chrome = () =>
    f.app.inject({
      method: "POST",
      url: `/extension/v1/projects/${shared}/captures`,
      headers,
      payload: picture(),
    });
  const publish = catalog.library.createExtensionCapture.bind(catalog.library);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const upload = vi.spyOn(catalog.library, "createExtensionCapture");
  let started = 0;
  upload.mockImplementation(async (...args) => {
    if (++started <= usageLimits.media.perPerson) await held;
    return publish(...args);
  });
  const uploads = Array.from({ length: usageLimits.media.perPerson }, () =>
    f.post(alice, `/api/projects/${shared}/extension-captures`, picture()),
  );
  try {
    await expect.poll(() => started).toBe(usageLimits.media.perPerson);
    const busy = await chrome();
    expect(busy.statusCode, busy.body).toBe(429);
    expect(refusal(busy)).toEqual({
      status: 429,
      code: "chrome_capture_refused",
    });
  } finally {
    release();
    await Promise.all(uploads);
    upload.mockRestore();
  }
  for (const response of await Promise.all(uploads))
    expect(response.statusCode, response.body).toBe(201);
  const retry = await chrome();
  expect(retry.statusCode, retry.body).toBe(201);
});

it("returns the original Library receipt after the write allowance is used", async () => {
  const f = setup({ count: { perPerson: 3, perProject: 9, windowMs: minute } });
  const source = await catalog.library.createSource(bob, shared, {
    kind: "offline",
    bibliography: { title: { value: "Receipt fixture", state: "confirmed" } },
    details: { subtype: "book" },
  });
  const items = await Promise.all(
    ["first", "second"].map(async (text) => {
      const { id, version } = await catalog.library.createItem(bob, shared, {
        kind: "quote",
        sourceId: source.id,
        content: { text },
        notes: "",
        topics: [],
      });
      return { itemId: id, version };
    }),
  );
  const payload = { originProjectId: shared, operationId: randomUUID(), items };
  const send = () =>
    f.post(bob, `/api/projects/${other}/library/imports`, payload);
  const original = await send();
  expect(original.statusCode, original.body).toBe(200);
  expect(original.json().imported).toBe(2);
  expect((await f.note(bob, other)).statusCode).toBe(201);
  const retry = await send();
  expect(retry.statusCode, retry.body).toBe(200);
  expect(retry.json()).toEqual(original.json());
  expect((await send()).statusCode).toBe(200);
  expect(refusal(await send())).toEqual({
    status: 429,
    code: "library_import_lookup_limit",
  });
});

it("charges attached capture and asset rows before copying them", async () => {
  const f = setup({ count: { perPerson: 4, perProject: 9, windowMs: minute } });
  const url = `https://example.org/${randomUUID()}`;
  const picture = () => ({
    kind: "page",
    requestId: randomUUID(),
    url,
    metadata: { title: "Source with capture history" },
    top: { data: png.toString("base64"), width: 2, height: 2 },
  });
  const captureUrl = `/api/projects/${shared}/extension-captures`;
  const first = await f.post(alice, captureUrl, picture());
  expect(first.statusCode, first.body).toBe(201);
  const second = await f.post(alice, captureUrl, picture());
  expect(second.statusCode, second.body).toBe(201);
  const { id, version } = await catalog.library.createItem(bob, shared, {
    kind: "quote",
    sourceId: first.json().sourceId,
    content: { text: "A quote" },
    notes: "",
    topics: [],
  });
  const destination = (await catalog.createProject(bob, { name: "Empty" })).id;
  const importUrl = `/api/projects/${destination}/library/imports`;
  const payload = {
    originProjectId: shared,
    operationId: randomUUID(),
    items: [{ itemId: id, version }],
  };
  const response = await f.post(bob, importUrl, payload);
  expect(response.statusCode, response.body).toBe(429);
  expect(refusal(response)).toEqual({
    status: 429,
    code: "person_write_limit",
  });
  const assertEmpty = async () => {
    for (const table of [
      "library_sources",
      "library_items",
      "extension_captures",
      "extension_capture_assets",
      "library_import_receipts",
      "library_import_provenance",
    ]) {
      const { rows } = await db.query(
        `SELECT 1 FROM ${table} WHERE project_id=$1`,
        [destination],
      );
      expect(rows, table).toEqual([]);
    }
  };
  await assertEmpty();

  // Each retained picture requires both a capture and an asset row.
  await db.query(
    `WITH added AS (
      INSERT INTO extension_captures(project_id,capture_id,actor_id,kind,request_fingerprint,source_id,page_url)
      SELECT project_id,gen_random_uuid(),actor_id,kind,request_fingerprint,source_id,page_url
      FROM extension_captures CROSS JOIN generate_series(1,249)
      WHERE project_id=$1 AND capture_id=$2
      RETURNING capture_id
    )
    INSERT INTO extension_capture_assets(project_id,capture_id,role,source_id,object_key,object_version_id,sha256,byte_size,mime_type,width,height,provenance)
    SELECT project_id,added.capture_id,role,source_id,object_key || added.capture_id::text,object_version_id,sha256,byte_size,mime_type,width,height,provenance
    FROM extension_capture_assets CROSS JOIN added
    WHERE project_id=$1 AND extension_capture_assets.capture_id=$2`,
    [shared, first.json().captureId],
  );
  const uncrowded = setup({
    count: { perPerson: 1_000, perProject: 2_000, windowMs: minute },
  });
  const capped = await uncrowded.post(bob, importUrl, payload);
  expect(capped.statusCode, capped.body).toBe(409);
  await assertEmpty();
});

it("counts each selected Library item toward the write limit before copying", async () => {
  const f = setup({ count: { perPerson: 2, perProject: 9, windowMs: minute } });
  const source = await catalog.library.createSource(bob, shared, {
    kind: "offline",
    bibliography: { title: { value: "Book", state: "confirmed" } },
    details: { subtype: "book" },
  });
  const item = await catalog.library.createItem(bob, shared, {
    kind: "quote",
    sourceId: source.id,
    content: { text: "A quote" },
    notes: "",
    topics: [],
  });
  const second = await catalog.library.createItem(bob, shared, {
    kind: "quote",
    sourceId: source.id,
    content: { text: "Another quote" },
    notes: "",
    topics: [],
  });
  const payload = {
    originProjectId: shared,
    operationId: randomUUID(),
    items: [item, second].map(({ id, version }) => ({ itemId: id, version })),
  };
  const send = () =>
    f.post(bob, `/api/projects/${other}/library/imports`, payload);
  const copied = () =>
    db.query(
      "SELECT target_item_id FROM library_import_provenance WHERE project_id=$1 AND operation_id=$2",
      [other, payload.operationId],
    );
  expect((await f.note(bob, other)).statusCode).toBe(201);
  const refused = await send();
  expect(refused.statusCode, refused.body).toBe(429);
  expect(refusal(refused)).toEqual({
    status: 429,
    code: "person_write_limit",
  });
  expect((await copied()).rows).toHaveLength(0);
  f.advance(minute);
  expect((await send()).statusCode).toBe(200);
  expect((await copied()).rows).toHaveLength(2);
});

it("keeps browser listeners limited by default and one member below a project's share", async () => {
  const { writes, media } = usageLimits;
  for (const limit of [writes.count, writes.bytes, writes.inFlight, media])
    expect(limit.perProject).toBeGreaterThan(limit.perPerson);
  expect(media.total).toBeGreaterThan(media.perProject);
  const app = createCloudApi({
    catalog,
    authenticate: authenticateDevBearer,
    browserAuth: { routes() {}, register: (() => undefined) as never },
  });
  closers.push(() => app.close());
  const calls = [];
  for (let i = 0; i <= writes.count.perPerson; i++)
    calls.push(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/extension-connections",
          headers: outsider.headers,
        })
      ).statusCode,
    );
  expect(calls.slice(0, -1).every((status) => status === 200)).toBe(true);
  expect(calls.at(-1)).toBe(429);
});

// The limits ask who may write before any route runs. An archived project (#286)
// answers "not now" to that, which must not refuse the request for its route.
it("286 lets an archived project be restored and deleted, still charging its members", async () => {
  const f = setup({
    count: { perPerson: 100, perProject: 4, windowMs: minute },
  });
  const { id } = await catalog.createProject(alice, { name: "Archived" });
  await inviteAndAcceptFixtureMember(catalog, alice, id, bob.userId, "editor");
  const state = async (who: Person, command: string) => {
    const { rows } = await db.query<{ version: number }>(
      "SELECT version FROM projects WHERE id=$1",
      [id],
    );
    return f.post(who, `/api/projects/${id}/state/${command}`, {
      expectedVersion: rows[0]!.version,
      idempotencyKey: randomUUID(),
    });
  };
  expect((await state(alice, "archive")).statusCode).toBe(200);
  // The route's own answers: too small a role, and no changes for now.
  expect((await state(bob, "restore")).statusCode).toBe(403);
  expect(refusal(await f.note(bob, id))).toEqual({
    status: 409,
    code: "project_archived",
  });
  // Someone who isn't a member charges the project nothing.
  expect((await f.note(outsider, id)).statusCode).toBe(403);
  expect((await state(alice, "restore")).statusCode).toBe(200);
  // Those four counted for the project, archived or not.
  expect(refusal(await f.note(bob, id))).toEqual({
    status: 429,
    code: "project_write_limit",
  });
  f.advance(minute + 1);
  expect((await state(alice, "archive")).statusCode).toBe(200);
  expect((await state(alice, "delete")).statusCode).toBe(200);
});

it("RS#292 charges one multi-origin batch and no second write allowance on replay or status", async () => {
  const f = setup({ count: { perPerson: 3, perProject: 9, windowMs: minute } });
  const secondOrigin = (
    await catalog.createProject(bob, { name: "Dialog quota origin" })
  ).id;
  const items = [];
  for (const originProjectId of [shared, secondOrigin]) {
    const source = await catalog.library.createSource(bob, originProjectId, {
      kind: "offline",
      bibliography: {
        title: { value: "Dialog quota book", state: "confirmed" },
      },
      details: { subtype: "book" },
    });
    const { id, version } = await catalog.library.createItem(
      bob,
      originProjectId,
      {
        kind: "quote",
        sourceId: source.id,
        content: { text: "Quota fixture" },
        notes: "",
        topics: [],
      },
    );
    items.push({ originProjectId, itemId: id, version });
  }
  const url = `/api/projects/${other}/library/imports`;
  const payload = { kind: "dialog", operationId: randomUUID(), items };
  expect((await f.note(bob, other)).statusCode).toBe(201);
  const first = await f.post(bob, url, payload);
  expect(first.statusCode, first.body).toBe(200);
  expect(first.json()).toMatchObject({ imported: 2, already: 0 });
  const status = await f.app.inject({
    method: "GET",
    url: url + "/" + payload.operationId,
    headers: bob.headers,
  });
  expect(status.statusCode, status.body).toBe(200);
  expect(status.json()).toEqual({ status: "committed", receipt: first.json() });
  const replay = await f.post(bob, url, {
    ...payload,
    items: [...items].reverse(),
  });
  expect(replay.statusCode, replay.body).toBe(200);
  expect(replay.json()).toEqual(first.json());
  const refused = await f.post(bob, url, {
    ...payload,
    operationId: randomUUID(),
  });
  expect(refused.statusCode, refused.body).toBe(429);
  expect(refusal(refused)).toMatchObject({ code: "person_write_limit" });
});

it("RS#292 applies the destination quota even if permission is gained after ingress", async () => {
  const f = setup({ count: { perPerson: 9, perProject: 1, windowMs: minute } });
  const target = (
    await catalog.createProject(bob, { name: "Dialog quota target" })
  ).id;
  const source = await catalog.library.createSource(bob, shared, {
    kind: "offline",
    bibliography: { title: { value: "Dialog quota book", state: "confirmed" } },
    details: { subtype: "book" },
  });
  const { id, version } = await catalog.library.createItem(bob, shared, {
    kind: "quote",
    sourceId: source.id,
    content: { text: "Quota fixture" },
    notes: "",
    topics: [],
  });
  expect((await f.note(bob, target)).statusCode).toBe(201);
  // Simulate the ingress view of the role before admission changes. The actual
  // catalog write still checks both current memberships against the database.
  const { AuthorizationError } = await import("@research-video/auth");
  const ingress = vi
    .spyOn(catalog, "authorizeSourceWrite")
    .mockRejectedValueOnce(new AuthorizationError());
  try {
    const operationId = randomUUID();
    const response = await f.post(
      bob,
      `/api/projects/${target}/library/imports`,
      {
        kind: "dialog",
        operationId,
        items: [{ originProjectId: shared, itemId: id, version }],
      },
    );
    expect(response.statusCode, response.body).toBe(429);
    expect(refusal(response)).toMatchObject({ code: "project_write_limit" });
    expect(
      (
        await db.query(
          "SELECT 1 FROM library_import_receipts WHERE project_id=$1 AND operation_id=$2",
          [target, operationId],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    ingress.mockRestore();
  }
});

it("RS#292 shares the capture-row budget across origins and rolls back earlier copies", async () => {
  const f = setup({
    count: { perPerson: 1_000, perProject: 2_000, windowMs: minute },
  });
  const otherOrigin = (
    await catalog.createProject(bob, { name: "Dialog capture origin" })
  ).id;
  const target = (
    await catalog.createProject(bob, { name: "Dialog capture target" })
  ).id;
  const items = [];
  for (const originProjectId of [shared, otherOrigin]) {
    const capture = await f.post(
      bob,
      `/api/projects/${originProjectId}/extension-captures`,
      {
        kind: "page",
        requestId: randomUUID(),
        url: `https://example.org/${randomUUID()}`,
        metadata: { title: "Dialog capture fixture" },
        top: { data: png.toString("base64"), width: 2, height: 2 },
      },
    );
    expect(capture.statusCode, capture.body).toBe(201);
    const { captureId, sourceId } = capture.json();
    // 126 receipts + 126 assets per origin: each alone fits, both together
    // exceed the shared 500-row budget. These synthetic rows need no live media.
    await db.query(
      `WITH added AS (
        INSERT INTO extension_captures(project_id,capture_id,actor_id,kind,request_fingerprint,source_id,page_url)
        SELECT project_id,gen_random_uuid(),actor_id,kind,request_fingerprint,source_id,page_url
        FROM extension_captures CROSS JOIN generate_series(1,125)
        WHERE project_id=$1 AND capture_id=$2 RETURNING capture_id
      )
      INSERT INTO extension_capture_assets(project_id,capture_id,role,source_id,object_key,object_version_id,sha256,byte_size,mime_type,width,height,provenance)
      SELECT project_id,added.capture_id,role,source_id,object_key || added.capture_id::text,object_version_id,sha256,byte_size,mime_type,width,height,provenance
      FROM extension_capture_assets CROSS JOIN added
      WHERE project_id=$1 AND extension_capture_assets.capture_id=$2`,
      [originProjectId, captureId],
    );
    const { id, version } = await catalog.library.createItem(
      bob,
      originProjectId,
      {
        kind: "quote",
        sourceId,
        content: { text: "Saved picture history" },
        notes: "",
        topics: [],
      },
    );
    items.push({ originProjectId, itemId: id, version });
  }
  const operationId = randomUUID();
  const response = await f.post(
    bob,
    `/api/projects/${target}/library/imports`,
    {
      kind: "dialog",
      operationId,
      items,
    },
  );
  expect(response.statusCode, response.body).toBe(409);
  expect(response.json().error.message).toContain("too many saved pictures");
  for (const table of [
    "library_sources",
    "library_items",
    "extension_captures",
    "extension_capture_assets",
    "library_import_receipts",
    "library_import_provenance",
  ])
    expect(
      (await db.query(`SELECT 1 FROM ${table} WHERE project_id=$1`, [target]))
        .rows,
      table,
    ).toEqual([]);
});

it.each([
  ["person", 3, 9],
  ["project", 9, 3],
] as const)(
  "keeps background POSTs out of the %s allowance for Library saves and edits",
  async (scope, perPerson, perProject) => {
    const f = setup({ count: { perPerson, perProject, windowMs: minute } });
    const project = (await catalog.createProject(alice, { name: randomUUID() }))
      .id;
    const source = await catalog.library.createSource(alice, project, {
      kind: "offline",
      bibliography: { title: { value: "Fixture", state: "confirmed" } },
      details: { subtype: "book" },
    });
    const base = "/api/projects/" + project;
    const { admissionEpoch } = await catalog.getOwnMembership(alice, project);
    const open = () =>
      f.post(alice, base + "/opened", { mode: "research", admissionEpoch });
    const seen = () => f.post(alice, base + "/library/seen", {});
    const hits = () => f.post(alice, base + "/sources/keyword-hits", {});
    expect((await open()).statusCode).toBe(204);
    expect((await seen()).statusCode).toBe(200);
    expect((await hits()).statusCode).toBe(200);
    const limited = { status: 429, code: scope + "_write_limit" };
    expect((await seen()).statusCode).toBe(200);
    expect(refusal(await open())).toEqual(limited);
    expect(refusal(await seen())).toEqual(limited);

    // Quotes and clips use the same POST and PATCH routes.
    const save = () =>
      f.post(alice, base + "/items", {
        sourceId: source.id,
        kind: "quote",
        content: { text: "Saved text" },
      });
    const saved = await save();
    expect(saved.statusCode, saved.body).toBe(201);
    const edit = await f.app.inject({
      method: "PATCH",
      url: base + "/items/" + saved.json().id,
      headers: alice.headers,
      payload: { expectedVersion: 1, notes: "Edited" },
    });
    expect(edit.statusCode, edit.body).toBe(200);
    expect((await save()).statusCode).toBe(201);
    expect(refusal(await save())).toEqual(limited);
    // Both change allowances are full. Listing still has its own two reads.
    expect((await hits()).statusCode).toBe(200);
    expect((await hits()).statusCode).toBe(200);
    const refused = await hits();
    expect(refusal(refused)).toEqual({
      status: 429,
      code: scope + "_read_limit",
    });
    expect(refused.headers["retry-after"]).toBe("60");
    f.advance(minute);
    expect((await hits()).statusCode).toBe(200);
    expect((await open()).statusCode).toBe(204);
    expect((await save()).statusCode).toBe(201);
  },
);
