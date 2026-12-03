import { createHash, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { SharedProjectCatalog } from "@research-video/catalog";
import { runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { PublicEgressGuard } from "@research-video/providers/public-egress";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { pdfFixture } from "../../../tests/fixtures/pdf-document.ts";
import { authenticateDevBearer, createCloudApi } from "./app.ts";
import { createPublicPdfReader } from "./pdf-import.ts";

const pdf = pdfFixture();
const publicPdfReader = vi.fn(async (_url: string) => pdf);
const store = new MemoryTranscriptObjectStore();
let database: PGlite;
let cloud: ReturnType<typeof createCloudApi>;

beforeAll(async () => {
  database = new PGlite();
  await runCloudMigrations(database);
  cloud = createCloudApi({
    catalog: new SharedProjectCatalog(database, store),
    authenticate: authenticateDevBearer,
    publicPdfReader,
  });
}, 30_000);

afterAll(async () => {
  await cloud?.close();
  await database?.close();
});

const auth = (user: string) => ({
  authorization: `Bearer ${user}|fixture:${user}`,
});

async function user(label: string) {
  const id = randomUUID();
  expect(
    (
      await cloud.inject({
        method: "POST",
        url: "/api/session/register",
        headers: auth(id),
        payload: { displayName: label },
      })
    ).statusCode,
  ).toBe(200);
  return id;
}

async function project(owner: string) {
  const result = await cloud.inject({
    method: "POST",
    url: "/api/projects",
    headers: auth(owner),
    payload: { name: "PDF research" },
  });
  expect(result.statusCode, result.body).toBe(201);
  return `/api/projects/${result.json<{ id: string }>().id}`;
}

async function upload(
  base: string,
  actor: string,
  key: string,
  bytes: Uint8Array = pdf,
) {
  const form = new FormData();
  form.set(
    "metadata",
    JSON.stringify({ idempotencyKey: key, title: "Fixture report.pdf" }),
  );
  form.set(
    "pdf",
    new Blob([Uint8Array.from(bytes)], { type: "application/pdf" }),
    "report.pdf",
  );
  const request = new Response(form);
  return cloud.inject({
    method: "POST",
    url: `${base}/pdfs/from-file`,
    headers: {
      ...auth(actor),
      "content-type": request.headers.get("content-type")!,
    },
    payload: Buffer.from(await request.arrayBuffer()),
  });
}

const quote = {
  idempotencyKey: "exact-quote",
  content: {
    text: "  The record includes\nthe first finding.  ",
    highlight: {
      page: 2,
      rectangles: [
        { x: 0.1, y: 0.2, width: 0.35, height: 0.05 },
        { x: 0.1, y: 0.3, width: 0.2, height: 0.05 },
      ],
    },
  },
  topics: ["Evidence"],
  notes: "A PDF note.",
};

it("retains a file and one upright page picture for repeated quotes, with scoped reads and exact text", async () => {
  const owner = await user("PDF owner");
  const viewer = await user("PDF viewer");
  const base = await project(owner);
  const other = await project(owner);
  expect(
    (
      await cloud.inject({
        method: "POST",
        url: `${base}/members`,
        headers: auth(owner),
        payload: { userId: viewer, role: "viewer" },
      })
    ).statusCode,
  ).toBe(204);

  const uploaded = await upload(base, owner, "report-file");
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  const source = uploaded.json<{ id: string }>();
  expect(source).toMatchObject({ kind: "pdf", details: { pageCount: 3 } });
  expect((await upload(base, owner, "report-file")).json()).toMatchObject({
    id: source.id,
  });
  expect(
    (await upload(base, owner, "report-file", pdfFixture("Changed content.")))
      .statusCode,
  ).toBe(409);
  expect(
    (await upload(base, owner, "broken-file", Buffer.from("%PDF-1.7\ninvalid")))
      .statusCode,
  ).toBe(422);
  expect((await upload(base, viewer, "viewer-file")).statusCode).toBe(403);

  const path = `${base}/pdfs/${source.id}`;
  const original = await cloud.inject({
    url: `${path}/document`,
    headers: auth(viewer),
  });
  expect(original.statusCode).toBe(200);
  expect(original.headers).toMatchObject({
    "content-type": "application/pdf",
    "cache-control": "private, no-store",
  });
  expect(original.rawPayload).toEqual(pdf);
  expect(
    (
      await cloud.inject({
        url: `${other}/pdfs/${source.id}/document`,
        headers: auth(owner),
      })
    ).statusCode,
  ).toBe(404);
  expect((await cloud.inject({ url: `${path}/document` })).statusCode).toBe(
    401,
  );

  const save = (payload: unknown, actor = owner, target = path) =>
    cloud.inject({
      method: "POST",
      url: `${target}/quotes`,
      headers: auth(actor),
      payload: JSON.stringify(payload),
    });
  const jsonHeaders = { ...auth(owner), "content-type": "application/json" };
  const saveJson = (payload: typeof quote) =>
    cloud.inject({
      method: "POST",
      url: `${path}/quotes`,
      headers: jsonHeaders,
      payload,
    });
  expect((await save(quote, viewer)).statusCode).toBe(403);
  expect(
    (
      await cloud.inject({
        method: "POST",
        url: `${other}/pdfs/${source.id}/quotes`,
        headers: jsonHeaders,
        payload: quote,
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await saveJson({
        ...quote,
        content: {
          ...quote.content,
          highlight: { ...quote.content.highlight, page: 4 },
        },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (
      await saveJson({
        ...quote,
        content: {
          ...quote.content,
          highlight: {
            page: 2,
            rectangles: [{ x: 0.9, y: 0.3, width: 0.2, height: 0.05 }],
          },
        },
      })
    ).statusCode,
  ).toBe(400);

  const [saved, retry] = await Promise.all([saveJson(quote), saveJson(quote)]);
  expect(saved.statusCode, saved.body).toBe(201);
  const item = saved.json<{ id: string }>();
  expect(item).toMatchObject({
    kind: "quote",
    sourceId: source.id,
    content: { ...quote.content, location: "p. 2" },
    notes: quote.notes,
    topics: quote.topics,
    createdBy: owner,
  });
  expect(retry.statusCode, retry.body).toBe(201);
  expect(retry.json()).toMatchObject({ id: item.id });
  expect((await saveJson({ ...quote, notes: "Changed." })).statusCode).toBe(
    409,
  );

  const imagePath = `${path}/pages/2/picture`;
  const picture = await cloud.inject({ url: imagePath, headers: auth(viewer) });
  expect(picture.statusCode, picture.body.slice(0, 100)).toBe(200);
  expect(picture.headers).toMatchObject({
    "content-type": "image/png",
    "cache-control": "private, no-store",
    etag: `"${createHash("sha256").update(picture.rawPayload).digest("hex")}"`,
  });
  expect(await sharp(picture.rawPayload).metadata()).toMatchObject({
    width: 2560,
    height: 1707,
  });
  expect(
    (
      await cloud.inject({
        url: `${other}/pdfs/${source.id}/pages/2/picture`,
        headers: auth(owner),
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await cloud.inject({
        url: `${path}/pages/1/picture`,
        headers: auth(viewer),
      })
    ).statusCode,
  ).toBe(404);
  const second = await saveJson({ ...quote, idempotencyKey: "second-quote" });
  expect(second.statusCode, second.body).toBe(201);
  expect(second.json<{ id: string }>().id).not.toBe(item.id);
  expect(
    await store.list(
      `projects/${base.split("/").at(-1)}/library/pdfs/${source.id}/2/`,
    ),
  ).toHaveLength(1);
  expect(
    (await cloud.inject({ url: imagePath, headers: auth(viewer) })).rawPayload,
  ).toEqual(picture.rawPayload);

  const rejected = await cloud.inject({
    method: "PATCH",
    url: `${base}/items/${item.id}`,
    headers: jsonHeaders,
    payload: {
      expectedVersion: 1,
      content: { text: "Incorrect replacement.", speaker: "Fixture speaker" },
    },
  });
  expect(rejected.statusCode, rejected.body).toBe(409);
  expect(rejected.json()).toMatchObject({
    error: { message: "The captured text of a PDF quote cannot be changed." },
  });

  const edited = await cloud.inject({
    method: "PATCH",
    url: `${base}/items/${item.id}`,
    headers: jsonHeaders,
    payload: {
      expectedVersion: 1,
      content: {
        text: quote.content.text,
        speaker: "Fixture speaker",
        location: "p. 2",
      },
    },
  });
  expect(edited.statusCode, edited.body).toBe(200);
  expect(edited.json()).toMatchObject({
    version: 2,
    content: { ...quote.content, speaker: "Fixture speaker", location: "p. 2" },
  });
}, 30_000);

it("rolls back publication when the pinned PDF or picture bytes do not verify", async () => {
  const owner = await user("PDF integrity tester");
  const base = await project(owner);
  const originalRead = store.getBounded.bind(store);
  const corrupt = vi.spyOn(store, "getBounded");
  function breakMime(mime: string) {
    corrupt.mockImplementation(async (...args) => {
      const object = await originalRead(...args);
      return object?.contentType === mime
        ? { ...object, bytes: new Uint8Array(object.bytes.length) }
        : object;
    });
  }
  try {
    breakMime("application/pdf");
    expect((await upload(base, owner, "failed-original")).statusCode).toBe(503);
    expect(
      (
        await cloud.inject({ url: `${base}/sources`, headers: auth(owner) })
      ).json(),
    ).toEqual([]);
    corrupt.mockImplementation(originalRead);
    const uploaded = await upload(base, owner, "failed-original");
    expect(uploaded.statusCode, uploaded.body).toBe(201);
    const path = `${base}/pdfs/${uploaded.json<{ id: string }>().id}`;
    const capture = () =>
      cloud.inject({
        method: "POST",
        url: `${path}/quotes`,
        headers: auth(owner),
        payload: quote,
      });
    breakMime("application/pdf");
    expect(
      (await cloud.inject({ url: `${path}/document`, headers: auth(owner) }))
        .statusCode,
    ).toBe(503);
    expect((await capture()).statusCode).toBe(503);
    breakMime("image/png");
    expect((await capture()).statusCode).toBe(503);
    expect(
      (
        await cloud.inject({ url: `${base}/items`, headers: auth(owner) })
      ).json(),
    ).toEqual([]);
    expect(
      (
        await cloud.inject({
          url: `${path}/pages/2/picture`,
          headers: auth(owner),
        })
      ).statusCode,
    ).toBe(404);
    corrupt.mockImplementation(originalRead);
    expect((await capture()).statusCode).toBe(201);
    breakMime("image/png");
    expect(
      (
        await cloud.inject({
          url: `${path}/pages/2/picture`,
          headers: auth(owner),
        })
      ).statusCode,
    ).toBe(503);
  } finally {
    corrupt.mockRestore();
  }
}, 30_000);

it("authorizes URL import before downloading and reads the retained PDF without refetching", async () => {
  publicPdfReader.mockClear();
  const owner = await user("URL importer");
  const outsider = await user("Other researcher");
  const base = await project(owner);
  const payload = {
    url: "https://example.org/case.pdf#page=2",
    idempotencyKey: "pdf-url",
  };
  const add = (actor: string) =>
    cloud.inject({
      method: "POST",
      url: `${base}/pdfs/from-url`,
      headers: auth(actor),
      payload,
    });
  expect((await add(outsider)).statusCode).toBe(403);
  expect(publicPdfReader).not.toHaveBeenCalled();
  const imported = await add(owner);
  expect(imported.statusCode, imported.body).toBe(201);
  const source = imported.json<{ id: string }>();
  expect(source).toMatchObject({
    bibliography: { url: { value: "https://example.org/case.pdf" } },
  });
  expect(publicPdfReader).toHaveBeenCalledExactlyOnceWith(
    "https://example.org/case.pdf",
  );
  expect(
    (
      await cloud.inject({
        url: `${base}/pdfs/${source.id}/document`,
        headers: auth(owner),
      })
    ).rawPayload,
  ).toEqual(pdf);
  expect(publicPdfReader).toHaveBeenCalledTimes(1);
});

it("applies the public egress guard before opening a socket to an unavailable private destination", async () => {
  const transport = { request: vi.fn() };
  const guard = new PublicEgressGuard(
    {
      resolve: vi.fn(async () => [
        { address: "127.0.0.1", family: 4 as const },
      ]),
    },
    transport,
  );
  await expect(
    createPublicPdfReader(guard)("https://fixture.example/report.pdf"),
  ).rejects.toMatchObject({ statusCode: 400 });
  expect(transport.request).not.toHaveBeenCalled();
});
