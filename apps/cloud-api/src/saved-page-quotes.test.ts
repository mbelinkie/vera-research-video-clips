import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { SharedProjectCatalog } from "@research-video/catalog";
import type { LibraryItem, SavedPage } from "@research-video/contracts";
import { runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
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

const store = new MemoryTranscriptObjectStore();
let database: PGlite;
let cloud: ReturnType<typeof createCloudApi>;

beforeAll(async () => {
  database = new PGlite();
  await runCloudMigrations(database);
  cloud = createCloudApi({
    catalog: new SharedProjectCatalog(database, store),
    authenticate: authenticateDevBearer,
  });
}, 30_000);
afterAll(async () => {
  await cloud?.close();
  await database?.close();
});

const auth = (id: string) => ({
  authorization: `Bearer ${id}|saved-page-quote:${id}`,
});
const send = (
  method: "GET" | "POST" | "PATCH" | "DELETE",
  user: string,
  url: string,
  payload?: object,
) =>
  cloud.inject({
    method,
    url,
    headers: auth(user),
    ...(payload ? { payload } : {}),
  });
type Quote = Extract<LibraryItem, { kind: "quote" }>;

async function person(name: string) {
  const id = randomUUID();
  await send("POST", id, "/api/session/register", { displayName: name });
  return id;
}

async function savedPage() {
  const owner = await person("Owner");
  const project = (
    await send("POST", owner, "/api/projects", { name: "Words" })
  ).json<{ id: string }>().id;
  const base = `/api/projects/${project}`;
  const capture = (
    await send("POST", owner, `${base}/extension-captures`, {
      kind: "page",
      requestId: randomUUID(),
      url: "https://fixture.example/words",
      metadata: { title: "Story" },
      top: { data: await stripPicture(4, 2), width: 4, height: 2 },
    })
  ).json<{ captureId: string; sourceId: string }>();
  const saved = await send(
    "POST",
    owner,
    `${base}/extension-captures/${capture.captureId}/saved-page`,
    await savedPageRequest(),
  );
  expect(saved.statusCode, saved.body).toBe(201);
  const page = saved.json<SavedPage>();
  return {
    owner,
    project,
    base,
    page,
    quotes: `${base}/saved-pages/${page.id}/quotes`,
    log: (words: { start: number; end: number }, more = {}) =>
      send("POST", owner, `${base}/saved-pages/${page.id}/quotes`, {
        idempotencyKey: randomUUID(),
        words,
        ...more,
      }),
  };
}

describe("quoting words on a saved page", () => {
  it("takes the text from the page, exactly, and finds the same words again", async () => {
    const at = await savedPage();
    const idempotencyKey = randomUUID();
    const details = {
      idempotencyKey,
      speaker: "Ada",
      speakerTitle: "Engineer",
      notes: "Two\nlines",
      topics: ["Launch"],
    };
    const logged = await at.log({ start: 1, end: 8 }, details);
    expect(logged.statusCode, logged.body).toBe(201);
    const quote = logged.json<Quote>();
    expect(quote).toMatchObject({
      kind: "quote",
      sourceId: at.page.sourceId,
      // Line breaks, a no-break space, a zero-width space, touching words and
      // both directions, all as the page has them.
      content: {
        text: "“Élan”\u00a0👩‍👩‍👧\nمرحبا VERA\n日本語\u200bhttps://\n\t  indent",
        speaker: "Ada",
        speakerTitle: "Engineer",
      },
      notes: "Two\nlines",
      topics: ["Launch"],
    });
    const url = `${at.base}/saved-page-quotes/${quote.id}`;
    expect((await send("GET", at.owner, url)).json()).toEqual({
      itemId: quote.id,
      savedPageId: at.page.id,
      words: { start: 1, end: 8 },
    });

    // A repeat of the same save is the same quote; a changed one is refused.
    const again = await at.log({ start: 1, end: 8 }, details);
    expect(again.json<Quote>().id).toBe(quote.id);
    expect((await at.log({ start: 1, end: 7 }, details)).statusCode).toBe(409);
    const listed = await send(
      "GET",
      at.owner,
      `${at.base}/items?kind=quote&sourceId=${at.page.sourceId}`,
    );
    expect(listed.json<Quote[]>().map(({ id }) => id)).toEqual([quote.id]);
  });

  it("moves a quote to other words, and refuses a stale change", async () => {
    const at = await savedPage();
    const quote = (
      await at.log({ start: 1, end: 2 }, { notes: "Kept", speaker: "Ada" })
    ).json<Quote>();
    const url = `${at.base}/saved-page-quotes/${quote.id}`;
    const words = { start: 5, end: 6 };
    const change = { expectedVersion: quote.version, words };
    const moved = await send("PATCH", at.owner, url, change);
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json()).toMatchObject({
      id: quote.id,
      version: quote.version + 1,
      content: { text: "日本語", speaker: "Ada" },
      notes: "Kept",
    });
    expect((await send("GET", at.owner, url)).json()).toMatchObject({ words });
    const stale = await send("PATCH", at.owner, url, {
      ...change,
      words: { start: 0, end: 0 },
    });
    expect(stale.statusCode).toBe(409);
    expect((await send("GET", at.owner, url)).json()).toMatchObject({ words });

    // The ordinary editor changes everything except the words themselves.
    const edit = (content: object) =>
      send("PATCH", at.owner, `${at.base}/items/${quote.id}`, {
        expectedVersion: quote.version + 1,
        content,
      });
    const typed = await edit({ text: "Something else" });
    expect(typed.statusCode).toBe(409);
    expect(typed.json().error.message).toContain("saved page");
    expect(
      (await edit({ text: "日本語", speaker: "Grace" })).json(),
    ).toMatchObject({ content: { text: "日本語", speaker: "Grace" } });
    expect((await send("GET", at.owner, url)).json()).toMatchObject({ words });
  });

  it("refuses words the page doesn't have, and never repeats its text", async () => {
    const at = await savedPage();
    for (const [words, status] of [
      [{ start: 0, end: 9 }, 409],
      [{ start: 3, end: 2 }, 400],
      [{ start: -1, end: 2 }, 400],
      [{ start: 0.5, end: 2 }, 400],
    ] as const) {
      const refused = await at.log(words);
      expect(refused.statusCode, JSON.stringify(words)).toBe(status);
      expect(refused.body).not.toContain(pageSecret);
    }
    const none = await send(
      "GET",
      at.owner,
      `${at.base}/items?kind=quote&sourceId=${at.page.sourceId}`,
    );
    expect(none.json()).toEqual([]);
  });

  it("lets project members read and only writers quote", async () => {
    const at = await savedPage();
    const quote = (await at.log({ start: 0, end: 0 })).json<Quote>();
    const url = `${at.base}/saved-page-quotes/${quote.id}`;
    const viewer = await person("Viewer");
    await inviteAndAcceptHttpFixtureMember(
      fixtureHttpRequest(cloud, auth(at.owner)),
      fixtureHttpRequest(cloud, auth(viewer)),
      at.base,
      "viewer",
    );
    const other = await savedPage();
    const words = { start: 1, end: 1 };
    const body = { idempotencyKey: randomUUID(), words };
    const change = { expectedVersion: quote.version, words };
    expect((await send("GET", viewer, url)).statusCode).toBe(200);
    expect((await send("POST", viewer, at.quotes, body)).statusCode).toBe(403);
    const objectRead = vi.spyOn(store, "getBounded");
    try {
      expect((await send("PATCH", viewer, url, change)).statusCode).toBe(403);
      expect(objectRead).not.toHaveBeenCalled();
    } finally {
      objectRead.mockRestore();
    }
    for (const refused of [
      await send("GET", other.owner, url),
      await send("POST", other.owner, at.quotes, body),
      await send("PATCH", other.owner, url, change),
      // The right ids through the wrong project.
      await send("GET", other.owner, url.replace(at.project, other.project)),
      await send(
        "POST",
        other.owner,
        at.quotes.replace(at.project, other.project),
        body,
      ),
    ]) {
      expect([403, 404]).toContain(refused.statusCode);
      expect(refused.body).not.toContain(pageSecret);
    }
    expect((await send("GET", at.owner, url)).json()).toMatchObject({
      words: { start: 0, end: 0 },
    });
  });

  it("removes the link with the quote and keeps the page", async () => {
    const at = await savedPage();
    const quote = (await at.log({ start: 0, end: 1 })).json<Quote>();
    const removed = await send(
      "DELETE",
      at.owner,
      `${at.base}/items/${quote.id}`,
      { expectedVersion: quote.version },
    );
    expect(removed.statusCode, removed.body).toBe(204);
    const { rows } = await database.query(
      "SELECT 1 FROM library_saved_page_quotes WHERE project_id=$1",
      [at.project],
    );
    expect(rows).toEqual([]);
    const page = `${at.base}/saved-pages/${at.page.id}`;
    expect((await send("GET", at.owner, page)).json()).toEqual(at.page);
  });

  it("says a quote made another way has no page words", async () => {
    const at = await savedPage();
    const typed = (
      await send("POST", at.owner, `${at.base}/items`, {
        kind: "quote",
        sourceId: at.page.sourceId,
        content: { text: "Typed" },
      })
    ).json<Quote>();
    const url = `${at.base}/saved-page-quotes/${typed.id}`;
    const none = await send("GET", at.owner, url);
    expect(none.statusCode).toBe(200);
    expect(none.json()).toBeNull();
    const moved = await send("PATCH", at.owner, url, {
      expectedVersion: typed.version,
      words: { start: 0, end: 0 },
    });
    expect(moved.statusCode).toBe(409);
  });
});
