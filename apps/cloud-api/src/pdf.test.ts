import {
  fixtureHttpRequest,
  inviteAndAcceptHttpFixtureMember,
} from "../../../tests/fixtures/project-membership.ts";
import { createHash, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { MaxPdfBytes } from "@research-video/contracts";
import { SharedProjectCatalog } from "@research-video/catalog";
import { runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  PublicEgressGuard,
  type TransportResponse,
} from "@research-video/providers/public-egress";
import { pdfProcessor } from "@research-video/media/pdf-documents";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { pdfFixture } from "../../../tests/fixtures/pdf-document.ts";
import { authenticateDevBearer, createCloudApi } from "./app.ts";
import { createPublicPdfReader } from "./pdf-import.ts";

const pdf = pdfFixture();
const publicAddress = { address: "93.184.216.34", family: 4 as const };
const transportResponse = (
  overrides: Partial<TransportResponse> = {},
): TransportResponse => ({
  status: 200,
  headers: { "content-type": "application/pdf" },
  body: pdf,
  remoteAddress: publicAddress.address,
  tls: {
    availability: "unavailable",
    protocol: null,
    cipher: null,
    peerCertificateSha256: null,
    unavailableReason: "Synthetic fixture",
  },
  ...overrides,
});
const transport = { request: vi.fn(async () => transportResponse()) };
const resolver = { resolve: vi.fn(async () => [publicAddress]) };
const publicPdfReader = vi.fn(
  createPublicPdfReader(
    new PublicEgressGuard(resolver, transport, {
      maxResponseBytes: MaxPdfBytes,
    }),
  ),
);
const processor = {
  validate: vi.fn(pdfProcessor.validate),
  renderPage: vi.fn(pdfProcessor.renderPage),
};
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
    pdfProcessor: processor,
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

it("retains exact file bytes, verified page count, and scoped reads; rejects unsafe imports and replays", async () => {
  const owner = await user("PDF owner");
  const viewer = await user("PDF viewer");
  const base = await project(owner);
  const other = await project(owner);
  await inviteAndAcceptHttpFixtureMember(
    fixtureHttpRequest(cloud, auth(owner)),
    fixtureHttpRequest(cloud, auth(viewer)),
    base,
    "viewer",
  );

  const [uploaded, concurrent] = await Promise.all([
    upload(base, owner, "report-file"),
    upload(base, owner, "report-file"),
  ]);
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  expect(concurrent.statusCode, concurrent.body).toBe(201);
  expect(concurrent.json()).toMatchObject({
    id: uploaded.json<{ id: string }>().id,
  });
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
  expect(original.headers.etag).toBe(
    `"${createHash("sha256").update(pdf).digest("hex")}"`,
  );
  expect(original.headers["x-content-type-options"]).toBe("nosniff");
  const { rows } = await database.query<{
    object_key: string;
    object_version_id: string;
    sha256: string;
    byte_size: number;
    page_count: number;
  }>(
    "SELECT object_key, object_version_id, sha256, byte_size, page_count FROM library_pdf_documents WHERE source_id=$1",
    [source.id],
  );
  expect(rows).toHaveLength(1);
  const ref = rows[0]!;
  expect(ref).toMatchObject({
    page_count: 3,
    byte_size: pdf.length,
    sha256: createHash("sha256").update(pdf).digest("hex"),
  });
  expect(ref.object_version_id).toBeTruthy();
  const pinned = await store.get(ref.object_key, ref.object_version_id);
  expect(Buffer.from(pinned!.bytes)).toEqual(pdf);
  // A newer object under the same key cannot change the pinned read.
  await store.put({
    key: ref.object_key,
    bytes: pdfFixture("Newer content."),
    contentType: "application/pdf",
    sha256: ref.sha256,
  });
  expect(
    (await cloud.inject({ url: `${path}/document`, headers: auth(owner) }))
      .rawPayload,
  ).toEqual(pdf);
  expect(
    (await upload(base, owner, "too-large", Buffer.alloc(MaxPdfBytes + 1)))
      .statusCode,
  ).toBe(413);
  const outsider = await user("PDF outsider");
  expect(
    (await cloud.inject({ url: `${path}/document`, headers: auth(outsider) }))
      .statusCode,
  ).toBe(403);
  const patch = await cloud.inject({
    method: "PATCH",
    url: `${base}/sources/${source.id}`,
    headers: auth(owner),
    payload: { expectedVersion: 1, details: { pageCount: 999 } },
  });
  expect(patch.statusCode, patch.body).toBe(409);
  expect(
    (
      await cloud.inject({ url: `${base}/sources`, headers: auth(owner) })
    ).json(),
  ).toHaveLength(1);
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
}, 30_000);

it("rolls back publication when the pinned PDF bytes do not verify", async () => {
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
    breakMime("application/pdf");
    expect(
      (await cloud.inject({ url: `${path}/document`, headers: auth(owner) }))
        .statusCode,
    ).toBe(503);
    expect((await upload(base, owner, "failed-original")).statusCode).toBe(503);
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
  expect(transport.request).toHaveBeenCalledWith(
    expect.objectContaining({
      pinnedAddress: publicAddress.address,
      method: "GET",
      maxBytes: MaxPdfBytes,
    }),
  );
  const replay = await add(owner);
  expect(replay.statusCode, replay.body).toBe(201);
  expect(replay.json()).toMatchObject({ id: source.id });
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

it("refuses a redirect to a private destination before connecting there", async () => {
  const request = vi.fn(async () =>
    transportResponse({
      status: 302,
      headers: { location: "https://private.fixture.example/report.pdf" },
    }),
  );
  const resolve = vi
    .fn()
    .mockResolvedValueOnce([publicAddress])
    .mockResolvedValueOnce([{ address: "10.0.0.1", family: 4 }]);
  const guard = new PublicEgressGuard(
    { resolve },
    { request },
    { maxResponseBytes: MaxPdfBytes },
  );
  await expect(
    createPublicPdfReader(guard)("https://fixture.example/report.pdf"),
  ).rejects.toMatchObject({ statusCode: 400 });
  expect(request).toHaveBeenCalledTimes(1);
  expect(resolve).toHaveBeenCalledTimes(2);
});

it("rejects oversized or forged metadata before invoking the processor; supports a deterministic test adapter", async () => {
  const owner = await user("PDF adapter test");
  const base = await project(owner);
  processor.validate.mockClear();
  expect(
    (await upload(base, owner, "bad-magic", Buffer.from("not a PDF")))
      .statusCode,
  ).toBe(422);
  expect(
    (await upload(base, owner, "oversized", Buffer.alloc(MaxPdfBytes + 1)))
      .statusCode,
  ).toBe(413);
  const invalid = await cloud.inject({
    method: "POST",
    url: `${base}/pdfs/from-url`,
    headers: auth(owner),
    payload: {
      url: "https://fixture.example/report.pdf",
      idempotencyKey: "forged",
      pageCount: 999,
    },
  });
  expect(invalid.statusCode).toBe(400);
  expect(processor.validate).not.toHaveBeenCalled();
  processor.validate.mockResolvedValueOnce(0);
  expect((await upload(base, owner, "invalid-count")).statusCode).toBe(400);
  expect(
    (
      await cloud.inject({ url: `${base}/sources`, headers: auth(owner) })
    ).json(),
  ).toEqual([]);
  processor.validate.mockResolvedValueOnce(3);
  const imported = await upload(base, owner, "fake-processor");
  expect(imported.statusCode, imported.body).toBe(201);
  expect(imported.json()).toMatchObject({
    kind: "pdf",
    details: { pageCount: 3 },
  });
});
