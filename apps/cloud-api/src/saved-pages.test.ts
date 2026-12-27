import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { SharedProjectCatalog } from "@research-video/catalog";
import {
  SavedPageMaxRequestBytes,
  SavedPageSchema,
  type SavedPage,
  type SavedPageRequest,
} from "@research-video/contracts";
import { runCloudMigrations, type SqlDatabase } from "@research-video/db-cloud";
import {
  LocalStagedUploadUrlIssuer,
  LocalTranscriptObjectStore,
  MemoryTranscriptObjectStore,
} from "@research-video/storage";
import {
  fixtureHttpRequest,
  inviteAndAcceptHttpFixtureMember,
} from "../../../tests/fixtures/project-membership.ts";
import {
  pageSecret,
  savedPageRequest,
  stripPicture,
} from "../../../tests/fixtures/saved-page.ts";
import { authenticateDevBearer, createCloudApi } from "./app.ts";
import { PilotWriteGate } from "./pilot-operations.ts";
import { UsageControl } from "./usage-control.ts";
import { usageLimits } from "./usage-limits.ts";

const store = new MemoryTranscriptObjectStore();
const pageUrl = "https://fixture.example/private-address-sentinel";
let database: PGlite;
let catalog: SharedProjectCatalog;
let cloud: ReturnType<typeof createCloudApi>;

beforeAll(async () => {
  database = new PGlite();
  await runCloudMigrations(database);
  catalog = new SharedProjectCatalog(database, store);
  cloud = createCloudApi({ catalog, authenticate: authenticateDevBearer });
}, 30_000);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await cloud?.close();
  await database?.close();
});

const auth = (id: string) => ({
  authorization: `Bearer ${id}|saved-page:${id}`,
});
const get = (user: string, url: string) =>
  cloud.inject({ method: "GET", url, headers: auth(user) });
const post = (user: string, url: string, payload: object) =>
  cloud.inject({ method: "POST", url, headers: auth(user), payload });

async function person(name: string) {
  const id = randomUUID();
  await post(id, "/api/session/register", { displayName: name });
  return id;
}
/** A project with an ordinary Chrome save, as made before long pages existed. */
async function savedCapture(kind: "page" | "quote" = "page") {
  const owner = await person("Owner");
  const project = (
    await post(owner, "/api/projects", { name: "Saved pages" })
  ).json<{ id: string }>().id;
  const base = `/api/projects/${project}`;
  const top = { data: await stripPicture(4, 2), width: 4, height: 2 };
  const saved = await post(owner, `${base}/extension-captures`, {
    kind,
    requestId: randomUUID(),
    url: pageUrl,
    metadata: { title: "Story" },
    top,
    ...(kind === "quote" ? { quote: { text: "A quote" } } : {}),
  });
  expect(saved.statusCode, saved.body).toBe(201);
  const capture = saved.json<{
    captureId: string;
    sourceId: string;
    itemId?: string;
  }>();
  return {
    owner,
    project,
    base,
    ...capture,
    receipt: saved.body,
    saveUrl: `${base}/extension-captures/${capture.captureId}/saved-page`,
  };
}
const stored = async (project: string) => ({
  rows: Number(
    (
      await database.query<{ n: string }>(
        `SELECT ((SELECT count(*) FROM library_saved_pages WHERE project_id=$1)
          +(SELECT count(*) FROM library_saved_page_strips WHERE project_id=$1))::text AS n`,
        [project],
      )
    ).rows[0]!.n,
  ),
  files: await store.list(`projects/${project}/saved-pages/`),
});
const nothing = { rows: 0, files: [] };

describe("saving a long web page", () => {
  it("stores words and strips, reads them back exactly, and answers a repeat with the same page", async () => {
    const at = await savedCapture();
    const body = await savedPageRequest();
    const saved = await post(at.owner, at.saveUrl, body);
    expect(saved.statusCode, saved.body).toBe(201);
    const page = SavedPageSchema.parse(saved.json());
    expect(page).toMatchObject({
      projectId: at.project,
      sourceId: at.sourceId,
      captureId: at.captureId,
      viewportWidth: 40,
      documentHeight: 812,
      scale: 2,
      raster: { width: 80, height: 120 },
      captured: { width: 40, height: 60 },
      words: { count: body.words.length },
      warnings: body.warnings,
    });
    expect(
      page.strips.map((s) => [s.index, s.top, s.height, s.mimeType]),
    ).toEqual([
      [0, 0, 50, "image/png"],
      [1, 50, 50, "image/jpeg"],
      [2, 100, 20, "image/png"],
    ]);

    const url = `${at.base}/saved-pages/${page.id}`;
    const opened = await get(at.owner, url);
    expect(opened.json()).toEqual(page);
    expect(opened.headers["cache-control"]).toBe("private, no-store");
    const words = await get(at.owner, `${url}/words`);
    expect(words.headers["cache-control"]).toBe("private, no-store");
    expect(words.json()).toEqual({
      version: 1,
      paragraphs: body.paragraphs,
      words: body.words,
    });
    for (const [index, strip] of body.strips.entries()) {
      const read = await get(at.owner, `${url}/strips/${index}`);
      expect(read.rawPayload.toString("base64")).toBe(strip.data);
      expect(read.headers["content-type"]).toBe(page.strips[index]!.mimeType);
      expect(read.headers["x-content-type-options"]).toBe("nosniff");
      expect(read.headers["cache-control"]).toBe("private, no-store");
    }
    expect((await get(at.owner, `${url}/strips/3`)).statusCode).toBe(404);

    const list = await get(
      at.owner,
      `${at.base}/sources/${at.sourceId}/saved-pages`,
    );
    expect(list.json()).toEqual([page]);
    const receipt = await get(
      at.owner,
      `${at.base}/extension-captures/${at.captureId}`,
    );
    expect(receipt.json()).toEqual({
      ...JSON.parse(at.receipt),
      savedPage: { id: page.id, words: body.words.length, strips: 3 },
    });

    const before = await stored(at.project);
    const repeat = await post(at.owner, at.saveUrl, body);
    expect(repeat.json()).toEqual(page);
    const changed = await post(
      at.owner,
      at.saveUrl,
      await savedPageRequest(40),
    );
    expect(changed.statusCode).toBe(409);
    expect(await stored(at.project)).toEqual(before);
    expect(before.files).toHaveLength(4);
  });

  it("refuses wrong sizes, words outside the page, a missing strip and too much data, and stores nothing", async () => {
    const at = await savedCapture();
    const good = await savedPageRequest();
    const cases: [string, Partial<SavedPageRequest>, string][] = [
      [
        "a picture that isn't its stated size",
        {
          strips: good.strips.with(2, {
            ...good.strips[2]!,
            data: await stripPicture(80, 21),
          }),
        },
        "wrong_size",
      ],
      [
        "a narrower strip",
        {
          strips: good.strips.with(1, {
            ...good.strips[1]!,
            data: await stripPicture(79, 50),
          }),
        },
        "wrong_size",
      ],
      ["the wrong scale", { scale: 1 }, "wrong_size"],
      [
        "a word outside",
        { words: good.words.with(8, { ...good.words[8]!, y: 55 }) },
        "word_outside_page",
      ],
      ["no last strip", { strips: good.strips.slice(0, 2) }, "missing_strip"],
      [
        "no middle strip",
        { strips: good.strips.toSpliced(1, 1) },
        "missing_strip",
      ],
      [
        "too many words",
        { words: Array(60_001).fill(good.words[0]) },
        "too_much_data",
      ],
      [
        "a cut-off picture",
        {
          strips: good.strips.with(1, {
            ...good.strips[1]!,
            data: Buffer.from(good.strips[1]!.data, "base64")
              .subarray(0, -60)
              .toString("base64"),
          }),
        },
        "invalid",
      ],
      [
        "text instead of a picture",
        {
          strips: good.strips.with(1, {
            ...good.strips[1]!,
            data: Buffer.from("<svg/>").toString("base64"),
          }),
        },
        "invalid",
      ],
      [
        "an unknown field",
        { [pageSecret]: pageUrl } as Partial<SavedPageRequest>,
        "invalid",
      ],
    ];
    const put = vi.spyOn(store, "put");
    for (const [name, change, reason] of cases) {
      const refused = await post(at.owner, at.saveUrl, { ...good, ...change });
      expect(refused.statusCode, name).toBe(400);
      expect(refused.json().error.code, name).toBe(`saved_page_${reason}`);
      expect(refused.body, name).not.toContain(pageSecret);
      expect(refused.body, name).not.toContain("private-address");
    }
    const huge = await cloud.inject({
      method: "POST",
      url: at.saveUrl,
      headers: {
        ...auth(at.owner),
        "content-type": "application/json",
        "content-length": String(SavedPageMaxRequestBytes + 1),
      },
      payload: "{}",
    });
    expect(huge.statusCode).toBe(413);
    expect(put).not.toHaveBeenCalled();
    expect(await stored(at.project)).toEqual(nothing);
    // The same page still saves afterwards.
    expect((await post(at.owner, at.saveUrl, good)).statusCode).toBe(201);
  });

  it("leaves nothing behind when storage or the database fails part way, and then saves", async () => {
    const at = await savedCapture();
    const body = await savedPageRequest();
    const put = store.put.bind(store);
    for (const failAt of [1, 3, 4]) {
      let calls = 0;
      const spy = vi.spyOn(store, "put").mockImplementation(async (input) => {
        if (++calls === failAt) throw new Error(pageSecret);
        return put(input);
      });
      const failed = await post(at.owner, at.saveUrl, body);
      spy.mockRestore();
      expect(failed.statusCode).toBe(503);
      expect(failed.body).not.toContain(pageSecret);
      expect(await stored(at.project), `put ${failAt}`).toEqual(nothing);
    }
    // The database refuses the last strip, after the page and two strips.
    await database.exec(`CREATE FUNCTION fail_strip() RETURNS trigger AS $$
      BEGIN IF NEW.strip_index=2 THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_strip BEFORE INSERT ON library_saved_page_strips
      FOR EACH ROW EXECUTE FUNCTION fail_strip();`);
    const failed = await post(at.owner, at.saveUrl, body);
    await database.exec("DROP FUNCTION fail_strip CASCADE");
    expect(failed.statusCode).toBe(500);
    expect(await stored(at.project)).toEqual(nothing);
    expect(
      (await get(at.owner, `${at.base}/extension-captures/${at.captureId}`))
        .body,
    ).toBe(at.receipt);

    expect((await post(at.owner, at.saveUrl, body)).statusCode).toBe(201);
    expect((await stored(at.project)).files).toHaveLength(4);
  });

  it("keeps a page whose commit went through although its answer was lost", async () => {
    const at = await savedCapture();
    const body = await savedPageRequest();
    const { db } = catalog.library as unknown as {
      db: Required<Pick<SqlDatabase, "withTransaction">>;
    };
    const transaction = db.withTransaction.bind(db);
    let calls = 0;
    const spy = vi
      .spyOn(db, "withTransaction")
      .mockImplementation(async (work) => {
        const result = await transaction(work);
        if (++calls === 2) throw new Error("connection lost");
        return result;
      });
    const saved = await post(at.owner, at.saveUrl, body);
    spy.mockRestore();
    expect(calls).toBe(3);
    expect(saved.statusCode, saved.body).toBe(201);
    const page = saved.json<SavedPage>();
    expect(
      (await get(at.owner, `${at.base}/saved-pages/${page.id}/words`)).json()
        .words,
    ).toEqual(body.words);
  });

  it("shares bounded download slots between words and strips", async () => {
    const at = await savedCapture();
    const viewer = await person("Viewer");
    const another = await person("Another viewer");
    for (const member of [viewer, another])
      await inviteAndAcceptHttpFixtureMember(
        fixtureHttpRequest(cloud, auth(at.owner)),
        fixtureHttpRequest(cloud, auth(member)),
        at.base,
        "viewer",
      );
    const saved = await post(at.owner, at.saveUrl, await savedPageRequest());
    expect(saved.statusCode, saved.body).toBe(201);
    const url = `${at.base}/saved-pages/${saved.json<SavedPage>().id}`;
    const read = store.getBounded.bind(store);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started = 0;
    let holdThrough = usageLimits.media.perPerson;
    vi.spyOn(store, "getBounded").mockImplementation(async (...args) => {
      if (++started <= holdThrough) await held;
      return read(...args);
    });
    const downloads = Array.from({ length: usageLimits.media.perPerson }, () =>
      get(at.owner, `${url}/words`),
    );
    try {
      await expect.poll(() => started).toBe(holdThrough);
      expect((await get(at.owner, `${url}/strips/0`)).statusCode).toBe(429);
      expect(started).toBe(holdThrough);
      expect((await get(viewer, `${url}/strips/0`)).statusCode).toBe(200);
      holdThrough = usageLimits.media.total + 1;
      for (
        let n = usageLimits.media.perPerson;
        n < usageLimits.media.total;
        n++
      )
        downloads.push(get(viewer, `${url}/strips/0`));
      await expect.poll(() => started).toBe(holdThrough);
      // An extra read would return immediately if it reached the object store.
      expect((await get(another, `${url}/words`)).statusCode).toBe(429);
      expect(started).toBe(holdThrough);
    } finally {
      release();
      await Promise.all(downloads);
    }
    for (const response of await Promise.all(downloads))
      expect(response.statusCode, response.body).toBe(200);
    expect((await get(at.owner, `${url}/strips/0`)).statusCode).toBe(200);
  });

  it("refuses a paired editor before parsing another member's saved-page upload", async () => {
    const at = await savedCapture();
    const editor = await person("Editor");
    await inviteAndAcceptHttpFixtureMember(
      fixtureHttpRequest(cloud, auth(at.owner)),
      fixtureHttpRequest(cloud, auth(editor)),
      at.base,
      "editor",
    );
    const key = randomBytes(32);
    const origin = "chrome-extension://" + "a".repeat(32);
    await catalog.connectChrome(
      { userId: editor, externalSubject: `saved-page:${editor}` },
      {
        id: randomUUID(),
        digest: createHash("sha256").update(key).digest("hex"),
        origin,
        expiresAt: new Date(Date.now() + 60_000),
      },
    );
    const refusal = await cloud.inject({
      method: "POST",
      url: `/extension/v1/projects/${at.project}/captures/${at.captureId}/saved-page`,
      headers: {
        origin,
        "x-vera-capture-key": key.toString("hex"),
        "content-type": "application/json",
      },
      payload: "{",
    });
    expect(refusal.statusCode, refusal.body).toBe(404);
    expect(await stored(at.project)).toEqual(nothing);
  });

  it("gives words and strips to project members only, and saving to the capture's author", async () => {
    const at = await savedCapture();
    const other = await savedCapture();
    const viewer = await person("Viewer");
    const editor = await person("Editor");
    for (const [id, role] of [
      [viewer, "viewer"],
      [editor, "editor"],
    ] as const)
      await inviteAndAcceptHttpFixtureMember(
        fixtureHttpRequest(cloud, auth(at.owner)),
        fixtureHttpRequest(cloud, auth(id)),
        at.base,
        role,
      );
    const body = await savedPageRequest();
    expect((await post(viewer, at.saveUrl, body)).statusCode).toBe(403);
    expect((await post(editor, at.saveUrl, body)).statusCode).toBe(404);
    expect((await post(other.owner, at.saveUrl, body)).statusCode).toBe(403);
    const notOwned = await cloud.inject({
      method: "POST",
      url: at.saveUrl,
      headers: { ...auth(editor), "content-type": "application/json" },
      payload: "{",
    });
    expect(notOwned.statusCode, notOwned.body).toBe(404);
    expect(await stored(at.project)).toEqual(nothing);
    const page = (await post(at.owner, at.saveUrl, body)).json<SavedPage>();

    const paths = (base: string) => [
      `${base}/saved-pages/${page.id}`,
      `${base}/saved-pages/${page.id}/words`,
      `${base}/saved-pages/${page.id}/strips/0`,
    ];
    const list = `${at.base}/sources/${at.sourceId}/saved-pages`;
    for (const url of [...paths(at.base), list]) {
      expect((await get(viewer, url)).statusCode, url).toBe(200);
      const refused = await get(other.owner, url);
      expect(refused.statusCode, url).toBe(403);
      expect(refused.body).not.toContain(pageSecret);
      expect((await cloud.inject({ method: "GET", url })).statusCode, url).toBe(
        401,
      );
    }
    const objectRead = vi.spyOn(store, "getBounded");
    expect(
      (
        await post(viewer, `${at.base}/saved-pages/${page.id}/quotes`, {
          idempotencyKey: randomUUID(),
          words: { start: 0, end: 0 },
        })
      ).statusCode,
    ).toBe(403);
    expect(objectRead).not.toHaveBeenCalled();
    expect(
      (await post(editor, at.saveUrl, { ...body, strips: [] })).statusCode,
    ).toBe(404);
    // Knowing the id doesn't open it through a project the person does have.
    for (const url of paths(other.base))
      expect((await get(other.owner, url)).statusCode, url).toBe(404);
    // Access ends with membership.
    const members = await database.query(
      "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2 RETURNING user_id",
      [at.project, viewer],
    );
    expect(members.rows).toHaveLength(1);
    for (const url of paths(at.base))
      expect((await get(viewer, url)).statusCode, url).toBe(403);
  });

  it("refuses files that no longer match, and any change to a saved page", async () => {
    const at = await savedCapture();
    const page = (
      await post(at.owner, at.saveUrl, await savedPageRequest())
    ).json<SavedPage>();
    for (const table of ["library_saved_pages", "library_saved_page_strips"])
      await expect(
        database.query(`UPDATE ${table} SET byte_size=1 WHERE project_id=$1`, [
          at.project,
        ]),
      ).rejects.toThrow("saved pages never change");
    const url = `${at.base}/saved-pages/${page.id}`;
    const getBounded = store.getBounded.bind(store);
    vi.spyOn(store, "getBounded").mockImplementation(async (...args) => {
      const object = await getBounded(...args);
      return object && { ...object, bytes: object.bytes.map((b) => b ^ 1) };
    });
    for (const part of ["words", "strips/1"])
      expect((await get(at.owner, `${url}/${part}`)).statusCode).toBe(503);
    vi.restoreAllMocks();
    await database.query(
      "DELETE FROM library_saved_page_strips WHERE saved_page_id=$1 AND strip_index=1",
      [page.id],
    );
    expect((await get(at.owner, url)).statusCode).toBe(503);
  });

  it("keeps the page when its first quote is deleted, and removes it with its source", async () => {
    const at = await savedCapture("quote");
    const page = (
      await post(at.owner, at.saveUrl, await savedPageRequest())
    ).json<SavedPage>();
    const actor = {
      userId: at.owner,
      externalSubject: `saved-page:${at.owner}`,
    };
    await catalog.library.deleteQuote(actor, at.project, at.itemId!, 1);
    const url = `${at.base}/saved-pages/${page.id}`;
    expect((await get(at.owner, url)).json()).toEqual(page);
    expect((await get(at.owner, `${url}/words`)).statusCode).toBe(200);
    await database.query(
      "DELETE FROM library_sources WHERE project_id=$1 AND id=$2",
      [at.project, at.sourceId],
    );
    expect((await get(at.owner, url)).statusCode).toBe(404);
    expect((await stored(at.project)).rows).toBe(0);
  });

  it("opens saves made before long pages exactly as before", async () => {
    const at = await savedCapture("quote");
    const older = [
      `${at.base}/extension-captures/${at.captureId}`,
      `${at.base}/items/${at.itemId}/extension-capture`,
    ];
    for (const url of older)
      expect((await get(at.owner, url)).body).toBe(at.receipt);
    for (const query of ["", "?role=top"])
      expect(
        (
          await get(
            at.owner,
            `${at.base}/sources/${at.sourceId}/extension-captures${query}`,
          )
        ).body,
      ).toBe(`[${at.receipt}]`);
    const picture = await get(
      at.owner,
      `${at.base}/extension-captures/${at.captureId}/assets/top`,
    );
    expect(picture.rawPayload.toString("base64")).toBe(
      await stripPicture(4, 2),
    );
    expect(
      (
        await get(at.owner, `${at.base}/sources/${at.sourceId}/saved-pages`)
      ).json(),
    ).toEqual([]);
  });

  it("saves through the paired extension, and logs neither text nor address", async () => {
    const lines: unknown[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, method).mockImplementation((...args) => {
        lines.push(args);
      });
    for (const stream of [process.stdout, process.stderr])
      vi.spyOn(stream, "write").mockImplementation((chunk) => {
        lines.push(String(chunk));
        return true;
      });
    const at = await savedCapture();
    const key = randomBytes(32);
    const origin = "chrome-extension://" + "a".repeat(32);
    const client = { origin, "x-vera-capture-key": key.toString("hex") };
    const pair = await cloud.inject({
      method: "POST",
      url: "/extension/v1/pair",
      headers: { origin },
      payload: { digest: createHash("sha256").update(key).digest("hex") },
    });
    await post(at.owner, "/api/extension-connections", pair.json());
    const url = `/extension/v1/projects/${at.project}/captures/${at.captureId}/saved-page`;
    const send = (headers: Record<string, string>, payload: object) =>
      cloud.inject({ method: "POST", url, headers, payload });
    const body = await savedPageRequest();
    expect((await send({ origin }, body)).statusCode).toBe(401);
    const refused = await send(client, { ...body, strips: [] });
    expect(refused.json().error.code).toBe("saved_page_missing_strip");
    const saved = await send(client, body);
    expect(saved.statusCode, saved.body).toBe(201);
    expect(saved.headers["cache-control"]).toBe("no-store");
    expect(saved.body).not.toContain(pageSecret);
    vi.restoreAllMocks();
    expect(JSON.stringify(lines)).not.toContain(pageSecret);
    expect(JSON.stringify(lines)).not.toContain("private-address");
  });

  it("never charges a busy refusal, and lets a backup drain after the client leaves mid-save", async () => {
    const root = await mkdtemp(join(tmpdir(), "vera904-gate-"));
    const gate = new PilotWriteGate(root);
    const usage = new UsageControl();
    const admit = vi.spyOn(usage, "admit");
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
      usage,
      localArtifacts: {
        store: new LocalTranscriptObjectStore(root),
        issuer: new LocalStagedUploadUrlIssuer(
          "http://127.0.0.1:1/",
          "s".repeat(64),
        ),
        objectRoot: root,
        gate,
      },
    });
    const at = await savedCapture();
    const key = randomBytes(32);
    const origin = "chrome-extension://" + "c".repeat(32);
    const client = { origin, "x-vera-capture-key": key.toString("hex") };
    const url = `/extension/v1/projects/${at.project}/captures/${at.captureId}/saved-page`;
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    try {
      const pair = await app.inject({
        method: "POST",
        url: "/extension/v1/pair",
        headers: { origin },
        payload: { digest: createHash("sha256").update(key).digest("hex") },
      });
      await app.inject({
        method: "POST",
        url: "/api/extension-connections",
        headers: auth(at.owner),
        payload: pair.json(),
      });
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const put = store.put.bind(store);
      let started!: () => void;
      const saving = new Promise<void>((resolve) => (started = resolve));
      vi.spyOn(store, "put").mockImplementation(async (input) => {
        started();
        await held;
        return put(input);
      });
      admit.mockClear();
      const leaving = new AbortController();
      const send = (signal?: AbortSignal) =>
        fetch(address + url, {
          method: "POST",
          headers: { ...client, "content-type": "application/json" },
          body,
          ...(signal ? { signal } : {}),
        });
      const body = JSON.stringify(await savedPageRequest());
      const left = send(leaving.signal).catch(() => "left");
      await saving;
      const busy = await send();
      expect(busy.status).toBe(429);
      expect(busy.headers.get("retry-after")).toBe("5");
      const browserBusy = await app.inject({
        method: "POST",
        url: at.saveUrl,
        headers: auth(at.owner),
        payload: {},
      });
      expect(browserBusy.statusCode, browserBusy.body).toBe(429);
      expect(admit).toHaveBeenCalledTimes(1);
      leaving.abort();
      expect(await left).toBe("left");
      // The save is still writing, so a backup must still wait for it.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(gate.inFlightWrites).toBe(1);
      finish();
      await vi.waitFor(() => expect(gate.inFlightWrites).toBe(0));
      expect((await stored(at.project)).files).toHaveLength(4);
      expect((await send()).status).toBe(201);
    } finally {
      finish();
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("frees an upload whose client left before the save ended", async () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    const app = createCloudApi({
      catalog,
      authenticate: authenticateDevBearer,
    });
    const at = await savedCapture();
    const key = randomBytes(32);
    const origin = "chrome-extension://" + "d".repeat(32);
    const client = { origin, "x-vera-capture-key": key.toString("hex") };
    // Watches only the request that carries the page, without holding it.
    let upload: WeakRef<object> | undefined;
    app.addHook("preHandler", async (request) => {
      if (request.url.endsWith("/saved-page"))
        upload = new WeakRef(request.body as object);
    });
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    try {
      const pair = await app.inject({
        method: "POST",
        url: "/extension/v1/pair",
        headers: { origin },
        payload: { digest: createHash("sha256").update(key).digest("hex") },
      });
      await app.inject({
        method: "POST",
        url: "/api/extension-connections",
        headers: auth(at.owner),
        payload: pair.json(),
      });
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const put = store.put.bind(store);
      let started!: () => void;
      const saving = new Promise<void>((resolve) => (started = resolve));
      vi.spyOn(store, "put").mockImplementation(async (input) => {
        started();
        await held;
        return put(input);
      });
      const leaving = new AbortController();
      const left = fetch(
        `${address}/extension/v1/projects/${at.project}/captures/${at.captureId}/saved-page`,
        {
          method: "POST",
          headers: { ...client, "content-type": "application/json" },
          body: JSON.stringify(await savedPageRequest()),
          signal: leaving.signal,
        },
      ).catch(() => "left");
      await saving;
      leaving.abort();
      expect(await left).toBe("left");
      await new Promise((resolve) => setTimeout(resolve, 100));
      const kept = () => upload!.deref() !== undefined;
      expect(kept()).toBe(true);
      finish();
      vi.restoreAllMocks();
      await vi.waitFor(
        () => {
          collect();
          expect(kept()).toBe(false);
        },
        { timeout: 5_000, interval: 100 },
      );
    } finally {
      finish();
      await app.close();
    }
  });
});
