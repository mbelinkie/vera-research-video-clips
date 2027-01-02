import {
  fixtureHttpRequest,
  inviteAndAcceptHttpFixtureMember,
} from "../../../tests/fixtures/project-membership.ts";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  verifyResearchPdfPageBytes,
  type ResearchPdfPageManifestV1,
} from "@research-video/contracts/research-pdf-page-manifest";
import { readPageRevision } from "@research-video/contracts/page-revision";
import { PGlite } from "@electric-sql/pglite";
import { MaxPdfBytes } from "@research-video/contracts";
import { SharedProjectCatalog } from "@research-video/catalog";
import { asCloudDatabase, runCloudMigrations } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import {
  PublicEgressGuard,
  type TransportResponse,
} from "@research-video/providers/public-egress";
import {
  pdfProcessor,
  preparePdfPage,
} from "@research-video/media/pdf-documents";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  pdfFixture,
  restrictedPdfFixture,
  scannedPdfFixture,
} from "../../../tests/fixtures/pdf-document.ts";
import { authenticateDevBearer, createCloudApi } from "./app.ts";
import { createAuthoringResearchApi } from "./authoring-research.ts";
import { createPublicPdfReader } from "./pdf-import.ts";
import { UsageControl } from "./usage-control.ts";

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
  inspectPage: vi.fn(pdfProcessor.inspectPage!),
};
const store = new MemoryTranscriptObjectStore();
const usage = new UsageControl();
let database: PGlite;
let cloud: ReturnType<typeof createCloudApi>;
let catalog: SharedProjectCatalog;

beforeAll(async () => {
  database = new PGlite();
  await runCloudMigrations(database);
  catalog = new SharedProjectCatalog(database, store);
  cloud = createCloudApi({
    catalog,
    authenticate: authenticateDevBearer,
    publicPdfReader,
    pdfProcessor: processor,
    usage,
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
    payload: { name: "PDF research " + randomUUID() },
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

it("persists actual preparation, per-page failures, authorized retry/skip and a separate verified thumbnail", async () => {
  const owner = await user("Preparation owner");
  const viewer = await user("Preparation viewer");
  const outsider = await user("Preparation outsider");
  const base = await project(owner);
  const other = await project(owner);
  await inviteAndAcceptHttpFixtureMember(
    fixtureHttpRequest(cloud, auth(owner)),
    fixtureHttpRequest(cloud, auth(viewer)),
    base,
    "viewer",
  );
  const uploaded = await upload(base, owner, "preparation-report");
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  const { id: sourceId } = uploaded.json<{ id: string }>();
  const path = `${base}/pdfs/${sourceId}`;
  const digest = createHash("sha256").update(pdf).digest("hex");
  const status = async (actor = viewer) => {
    const response = await cloud.inject({
      url: path + "/preparation",
      headers: auth(actor),
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const action = (actor: string, page: number, choice: string, sha = digest) =>
    cloud.inject({
      method: "POST",
      url: `${path}/pages/${page}/preparation`,
      headers: auth(actor),
      payload: { documentSha256: sha, action: choice },
    });
  const thumbnail = (actor: string) =>
    cloud.inject({ url: path + "/thumbnail", headers: auth(actor) });
  expect(await status()).toMatchObject({
    documentSha256: digest,
    ready: 0,
    skipped: 0,
    failed: 0,
    open: false,
    stalled: false,
    thumbnailSha256: null,
    pages: [
      { page: 1, state: "queued" },
      { page: 2, state: "queued" },
      { page: 3, state: "queued" },
    ],
  });
  expect((await thumbnail(viewer)).statusCode).toBe(404);
  expect(
    (
      await cloud.inject({
        url: path + "/preparation",
        headers: auth(outsider),
      })
    ).statusCode,
  ).toBe(403);
  expect(
    (
      await cloud.inject({
        url: `${other}/pdfs/${sourceId}/preparation`,
        headers: auth(owner),
      })
    ).statusCode,
  ).toBe(404);
  expect((await action(viewer, 1, "skip")).statusCode).toBe(403);
  expect((await action(owner, 1, "skip")).statusCode).toBe(409);
  await database.query(
    "UPDATE library_pdf_preparation SET queued_at=clock_timestamp()-interval '61 seconds' WHERE source_id=$1",
    [sourceId],
  );
  expect(await status()).toMatchObject({ ready: 0, stalled: true });
  const render = vi.fn(async (bytes: Uint8Array, page: number) => {
    expect(Buffer.from(bytes)).toEqual(pdf);
    if (page === 2) throw new Error("Synthetic transient page render failure");
    return preparePdfPage(bytes, page);
  });
  expect(await catalog.library.runPdfPreparationOnce(render)).toBe(true);
  const first = await status();
  expect(first).toMatchObject({
    ready: 1,
    failed: 0,
    stalled: false,
    open: false,
    pages: [
      { page: 1, state: "ready-text" },
      { page: 2, state: "queued" },
      { page: 3, state: "queued" },
    ],
  });
  const preview = await thumbnail(viewer);
  expect(preview.statusCode, preview.body).toBe(200);
  expect(preview.headers).toMatchObject({
    "content-type": "image/png",
    "cache-control": "private, no-store",
    etag: `"${first.thumbnailSha256}"`,
  });
  expect(createHash("sha256").update(preview.rawPayload).digest("hex")).toBe(
    first.thumbnailSha256,
  );
  expect(preview.rawPayload.readUInt32BE(20)).toBeLessThanOrEqual(192);
  expect((await thumbnail(outsider)).statusCode).toBe(403);
  // Never pre-insert an unqualified canonical page picture.
  expect(
    (
      await database.query(
        "SELECT 1 FROM library_pdf_pages WHERE source_id=$1",
        [sourceId],
      )
    ).rows,
  ).toEqual([]);
  expect(await catalog.library.runPdfPreparationOnce(render)).toBe(true);
  expect(await status()).toMatchObject({
    ready: 1,
    failed: 1,
    open: false,
    stalled: false,
  });
  expect((await action(owner, 2, "skip", "0".repeat(64))).statusCode).toBe(409);
  expect((await action(viewer, 2, "skip")).statusCode).toBe(403);
  expect((await action(owner, 2, "skip")).json()).toMatchObject({
    ready: 1,
    failed: 0,
    skipped: 1,
    open: false,
  });
  // A new catalog instance is able to resume work, not merely a browser timer.
  const restarted = new SharedProjectCatalog(database, store);
  expect(await restarted.library.runPdfPreparationOnce(render)).toBe(true);
  expect(await status()).toMatchObject({
    ready: 2,
    skipped: 1,
    open: true,
    pages: [
      { page: 1, state: "ready-text" },
      { page: 2, state: "skipped" },
      { page: 3, state: "ready-no-text" },
    ],
  });
  expect((await action(owner, 2, "retry")).json()).toMatchObject({
    ready: 2,
    skipped: 0,
    open: false,
  });
  expect(await restarted.library.runPdfPreparationOnce(preparePdfPage)).toBe(
    true,
  );
  expect(await status()).toMatchObject({
    ready: 3,
    skipped: 0,
    failed: 0,
    open: true,
    stalled: false,
  });
  expect(await restarted.library.runPdfPreparationOnce(render)).toBe(false);
  expect((await thumbnail(viewer)).rawPayload).toEqual(preview.rawPayload);
}, 60_000);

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

it("refuses an oversized scanned page before publishing a PDF source", async () => {
  const owner = await user("Scan owner");
  const base = await project(owner);
  const rejected = await upload(
    base,
    owner,
    "oversized-scan",
    scannedPdfFixture(600, { leadingBlank: true }),
  );
  expect(rejected.statusCode, rejected.body).toBe(422);
  expect(rejected.json()).toMatchObject({
    error: {
      code: "invalid_pdf",
      message: expect.stringMatching(/page 2.*image/i),
      retryable: false,
    },
  });
  const sources = await cloud.inject({
    url: `${base}/sources`,
    headers: auth(owner),
  });
  expect(sources.statusCode, sources.body).toBe(200);
  expect(sources.json()).toEqual([]);
});

it("publishes and retains an owner-password-only PDF with object streams", async () => {
  const owner = await user("Restricted PDF owner");
  const base = await project(owner);
  const bytes = restrictedPdfFixture();
  const imported = await upload(base, owner, "restricted-pdf", bytes);
  expect(imported.statusCode, imported.body).toBe(201);
  const source = imported.json<{ id: string }>();
  expect(source).toMatchObject({ kind: "pdf", details: { pageCount: 3 } });
  const document = await cloud.inject({
    url: `${base}/pdfs/${source.id}/document`,
    headers: auth(owner),
  });
  expect(document.statusCode, document.body).toBe(200);
  expect(document.rawPayload).toEqual(bytes);
  expect(document.headers.etag).toBe(
    `"${createHash("sha256").update(bytes).digest("hex")}"`,
  );
}, 30_000);

it("refuses a PDF requiring a user password before publishing a source", async () => {
  const owner = await user("Password PDF owner");
  const base = await project(owner);
  const rejected = await upload(
    base,
    owner,
    "password-pdf",
    restrictedPdfFixture("user-password"),
  );
  expect(rejected.statusCode, rejected.body).toBe(422);
  expect(rejected.json()).toMatchObject({
    error: {
      code: "invalid_pdf",
      message: "Password-protected PDFs cannot be imported.",
      retryable: false,
    },
  });
  const sources = await cloud.inject({
    url: `${base}/sources`,
    headers: auth(owner),
  });
  expect(sources.statusCode, sources.body).toBe(200);
  expect(sources.json()).toEqual([]);
});

it("distinguishes historical PDFs without retained documents from other missing assets", async () => {
  const owner = await user("Historical PDF owner");
  const viewer = await user("Historical PDF viewer");
  const base = await project(owner);
  await inviteAndAcceptHttpFixtureMember(
    fixtureHttpRequest(cloud, auth(owner)),
    fixtureHttpRequest(cloud, auth(viewer)),
    base,
    "viewer",
  );
  const createSource = (kind: "pdf" | "web_page") =>
    cloud.inject({
      method: "POST",
      url: `${base}/sources`,
      headers: auth(owner),
      payload: { kind, idempotencyKey: `historical-${kind}` },
    });
  const legacy = await createSource("pdf");
  expect(legacy.statusCode, legacy.body).toBe(201);
  const { id } = legacy.json<{ id: string }>();
  const quote = await cloud.inject({
    method: "POST",
    url: `${base}/items`,
    headers: auth(owner),
    payload: {
      sourceId: id,
      kind: "quote",
      idempotencyKey: "historical-quote",
      content: { text: "Previously saved passage" },
    },
  });
  expect(quote.statusCode, quote.body).toBe(201);
  const other = await createSource("web_page");
  expect(other.statusCode, other.body).toBe(201);
  for (const sourceId of [id, other.json<{ id: string }>().id, randomUUID()]) {
    for (const suffix of ["document", "pages/1/picture"]) {
      const response = await cloud.inject({
        url: `${base}/pdfs/${sourceId}/${suffix}`,
        headers: auth(viewer),
      });
      expect(response.statusCode, response.body).toBe(404);
      expect(response.json()).toMatchObject({
        error: {
          code: sourceId === id ? "pdf_not_retained" : "not_found",
          retryable: false,
        },
      });
    }
  }
  const source = await cloud.inject({
    url: `${base}/sources/${id}`,
    headers: auth(viewer),
  });
  expect(source.statusCode, source.body).toBe(200);
  expect(source.json()).toMatchObject({ id, kind: "pdf" });
  const quotes = await cloud.inject({
    url: `${base}/items?kind=quote&sourceId=${id}`,
    headers: auth(viewer),
  });
  expect(quotes.statusCode, quotes.body).toBe(200);
  expect(quotes.json()).toMatchObject([
    {
      id: quote.json().id,
      content: { text: "Previously saved passage" },
    },
  ]);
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
    const unavailable = await cloud.inject({
      url: `${path}/document`,
      headers: auth(owner),
    });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toMatchObject({
      error: { code: "pdf_asset_unavailable", retryable: true },
    });
    expect((await upload(base, owner, "failed-original")).statusCode).toBe(503);
  } finally {
    corrupt.mockRestore();
  }
}, 30_000);

it("rejects a wrong retained PDF version even when the bytes and digest match", async () => {
  const owner = await user("PDF version tester");
  const base = await project(owner);
  const uploaded = await upload(base, owner, "version-bound");
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  const path = `${base}/pdfs/${uploaded.json<{ id: string }>().id}/document`;
  const read = store.getBounded.bind(store);
  const wrongVersion = vi
    .spyOn(store, "getBounded")
    .mockImplementation(async (...args) => {
      const object = await read(...args);
      return object ? { ...object, versionId: "wrong-version" } : object;
    });
  try {
    expect(
      (await cloud.inject({ url: path, headers: auth(owner) })).statusCode,
    ).toBe(503);
  } finally {
    wrongVersion.mockRestore();
  }
  expect(
    (await cloud.inject({ url: path, headers: auth(owner) })).rawPayload,
  ).toEqual(pdf);
});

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
    owner,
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
  const deliberate = await cloud.inject({
    method: "POST",
    url: `${base}/pdfs/from-url`,
    headers: auth(owner),
    payload: { ...payload, idempotencyKey: "pdf-url-deliberate-repeat" },
  });
  expect(deliberate.statusCode, deliberate.body).toBe(201);
  const repeated = deliberate.json<{ id: string }>();
  expect(repeated.id).not.toBe(source.id);
  const rows = await cloud.inject({
    url: `${base}/sources`,
    headers: auth(owner),
  });
  expect(rows.statusCode, rows.body).toBe(200);
  expect(
    rows
      .json<{ id: string }[]>()
      .map(({ id }) => id)
      .sort(),
  ).toEqual([source.id, repeated.id].sort());
});

it("replays a saved PDF URL after the origin disappears and rejects mismatched retries", async () => {
  const owner = await user("PDF lost reply");
  const outsider = await user("PDF outsider");
  const viewer = await user("PDF retry viewer");
  const base = await project(owner);
  await inviteAndAcceptHttpFixtureMember(
    fixtureHttpRequest(cloud, auth(owner)),
    fixtureHttpRequest(cloud, auth(viewer)),
    base,
    "viewer",
  );
  const url = "https://example.org/retry.pdf";
  const payload = { url: url + "#page=2", idempotencyKey: "lost-pdf-reply" };
  const add = (actor: string, fields = payload) =>
    cloud.inject({
      method: "POST",
      url: `${base}/pdfs/from-url`,
      headers: auth(actor),
      payload: fields,
    });
  publicPdfReader.mockClear();
  transport.request.mockClear();
  processor.validate.mockClear();
  try {
    const first = await add(owner);
    expect(first.statusCode, first.body).toBe(201);
    const saved = first.json<{ id: string; version: number }>();
    // Independently reconstruct the pre-fix persisted fingerprint.
    const oldFingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          `pdf:${createHash("sha256").update(pdf).digest("hex")}`,
          {
            kind: "pdf",
            idempotencyKey: payload.idempotencyKey,
            bibliography: { url: { value: url, state: "automatic" } },
            details: { pageCount: 3 },
          },
        ]),
      )
      .digest("hex");
    const receipt = await database.query(
      "SELECT create_fingerprint FROM library_sources WHERE id=$1",
      [saved.id],
    );
    expect(receipt.rows).toEqual([{ create_fingerprint: oldFingerprint }]);
    const pins = () =>
      database.query(
        "SELECT * FROM library_pdf_documents WHERE project_id=$1",
        [base.split("/").pop()],
      );
    const original = (await pins()).rows;
    expect(original).toHaveLength(1);
    const objectPrefix = `projects/${base.split("/").pop()}/library/pdfs/`;
    const objects = await store.list(objectPrefix);
    expect(objects).toHaveLength(1);

    transport.request.mockImplementation(async () =>
      transportResponse({ status: 404 }),
    );
    const replay = await add(owner);
    expect(replay.statusCode, replay.body).toBe(201);
    expect(replay.json()).toEqual(first.json());
    expect(
      (await add(owner, { ...payload, url: "https://example.org/other.pdf" }))
        .statusCode,
    ).toBe(409);
    for (const actor of [viewer, outsider]) {
      const denied = await add(actor);
      const unknown = await add(actor, {
        ...payload,
        idempotencyKey: "unknown",
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toEqual(unknown.json());
    }
    expect(publicPdfReader).toHaveBeenCalledTimes(1);
    expect(transport.request).toHaveBeenCalledTimes(1);
    expect(processor.validate).toHaveBeenCalledTimes(1);

    const retained = await cloud.inject({
      url: `${base}/pdfs/${saved.id}/document`,
      headers: auth(owner),
    });
    expect(retained.statusCode, retained.body).toBe(200);
    expect(retained.rawPayload).toEqual(pdf);
    expect((await pins()).rows).toEqual(original);
    expect(await store.list(objectPrefix)).toEqual(objects);
    // The receipt is not permission to return an unavailable retained document.
    const get = store.getBounded.bind(store);
    const corrupt = vi
      .spyOn(store, "getBounded")
      .mockImplementation(async (...args) => {
        const object = await get(...args);
        return object
          ? { ...object, bytes: new Uint8Array(object.bytes.length) }
          : object;
      });
    try {
      expect((await add(owner)).statusCode).toBe(503);
      expect(publicPdfReader).toHaveBeenCalledTimes(1);
    } finally {
      corrupt.mockRestore();
    }
    expect(
      (
        await cloud.inject({ url: base + "/sources", headers: auth(owner) })
      ).json(),
    ).toHaveLength(1);
    expect(
      (await add(owner, { ...payload, idempotencyKey: "fresh-key" }))
        .statusCode,
    ).toBe(422);
  } finally {
    transport.request.mockImplementation(async () => transportResponse());
  }
});

it("returns the committed PDF URL winner when concurrent downloads differ", async () => {
  const owner = await user("PDF race owner");
  const base = await project(owner);
  const projectId = base.split("/").pop()!;
  const payload = {
    url: "https://example.org/race.pdf",
    idempotencyKey: "race-pdf",
  };
  const add = () =>
    cloud.inject({
      method: "POST",
      url: base + "/pdfs/from-url",
      headers: auth(owner),
      payload,
    });
  let signal!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    signal = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  const changed = pdfFixture("Concurrent changed document.");
  transport.request.mockResolvedValueOnce(transportResponse());
  processor.validate.mockImplementationOnce(async (...args) => {
    signal();
    await resume;
    return pdfProcessor.validate(...args);
  });
  transport.request.mockResolvedValueOnce(transportResponse({ body: changed }));
  const first = add().then((response) => response);
  try {
    await Promise.race([
      entered,
      first.then((response) => {
        throw new Error("First PDF finished before download: " + response.body);
      }),
    ]);
    const winner = await add();
    expect(winner.statusCode, winner.body).toBe(201);
    release();
    const loser = await first;
    expect(loser.statusCode, loser.body).toBe(201);
    expect(loser.json()).toEqual(winner.json());
    const id = winner.json<{ id: string }>().id;
    expect(
      (
        await database.query(
          "SELECT id FROM library_sources WHERE project_id=$1",
          [projectId],
        )
      ).rows,
    ).toEqual([{ id }]);
    expect(
      (
        await database.query(
          "SELECT source_id FROM library_pdf_documents WHERE project_id=$1",
          [projectId],
        )
      ).rows,
    ).toEqual([{ source_id: id }]);
    const retained = await cloud.inject({
      url: base + "/pdfs/" + id + "/document",
      headers: auth(owner),
    });
    expect(retained.statusCode, retained.body).toBe(200);
    expect(retained.rawPayload).toEqual(changed);
    expect(
      await store.list(`projects/${projectId}/library/pdfs/`),
    ).toHaveLength(1);
  } finally {
    release();
    await first;
    transport.request.mockReset();
    transport.request.mockImplementation(async () => transportResponse());
  }
});

it("scopes PDF URL receipts to actor and project and ignores editable bibliography", async () => {
  const owner = await user("PDF scoped owner");
  const peer = await user("PDF scoped peer");
  const base = await project(owner);
  const other = await project(owner);
  await inviteAndAcceptHttpFixtureMember(
    fixtureHttpRequest(cloud, auth(owner)),
    fixtureHttpRequest(cloud, auth(peer)),
    base,
    "researcher",
  );
  const payload = {
    url: "https://example.org/scoped.pdf",
    idempotencyKey: "scoped-pdf",
  };
  const add = (path: string, actor: string, key = payload.idempotencyKey) =>
    cloud.inject({
      method: "POST",
      url: path + "/pdfs/from-url",
      headers: auth(actor),
      payload: { ...payload, idempotencyKey: key },
    });
  publicPdfReader.mockClear();
  const first = await add(base, owner);
  expect(first.statusCode, first.body).toBe(201);
  const id = first.json<{ id: string }>().id;
  const edited = await cloud.inject({
    method: "PATCH",
    url: base + "/sources/" + id,
    headers: auth(owner),
    payload: {
      expectedVersion: 1,
      bibliography: {
        title: { value: "Edited PDF", state: "confirmed" },
        url: { value: "https://example.org/edited.pdf", state: "confirmed" },
      },
    },
  });
  expect(edited.statusCode, edited.body).toBe(200);
  const replay = await add(base, owner);
  expect(replay.statusCode, replay.body).toBe(201);
  expect(replay.json()).toEqual(edited.json());
  expect(publicPdfReader).toHaveBeenCalledTimes(1);
  const ids = new Set([id]);
  for (const [path, actor] of [
    [base, peer],
    [other, owner],
  ] as const) {
    const result = await add(path, actor);
    expect(result.statusCode, result.body).toBe(201);
    ids.add(result.json<{ id: string }>().id);
  }
  expect(ids.size).toBe(3);
  const projectId = base.split("/").pop()!;
  const member = await database.query<{ version: number }>(
    "SELECT version FROM project_members WHERE project_id=$1 AND user_id=$2",
    [projectId, peer],
  );
  const demoted = await cloud.inject({
    method: "PATCH",
    url: base + "/members/" + peer,
    headers: auth(owner),
    payload: { role: "viewer", expectedVersion: member.rows[0]!.version },
  });
  expect(demoted.statusCode, demoted.body).toBe(204);
  expect((await add(base, peer)).statusCode).toBe(403);
  // Bypass the HTTP hook to prove that the catalog independently checks
  // the current membership before touching a known receipt.
  const direct = new SharedProjectCatalog(database, store).library;
  await expect(
    direct.replayPdfUrlImport(
      { userId: peer, externalSubject: "fixture:" + peer },
      projectId,
      payload.url,
      payload.idempotencyKey,
    ),
  ).rejects.toMatchObject({ statusCode: 403 });
  const ordinary = await cloud.inject({
    method: "POST",
    url: base + "/sources",
    headers: auth(owner),
    payload: {
      kind: "web_page",
      idempotencyKey: "web-key",
      bibliography: {
        url: { value: "https://example.org/web", state: "confirmed" },
      },
      details: { submittedUrl: "https://example.org/web" },
    },
  });
  expect(ordinary.statusCode, ordinary.body).toBe(201);
  expect((await add(base, owner, "web-key")).statusCode).toBe(409);
  expect((await upload(base, owner, "file-key")).statusCode).toBe(201);
  expect((await add(base, owner, "file-key")).statusCode).toBe(409);
  expect((await upload(base, owner, payload.idempotencyKey)).statusCode).toBe(
    409,
  );
  expect(publicPdfReader).toHaveBeenCalledTimes(3);
});

async function pairedPdfClient(owner: string) {
  const origin = "chrome-extension://" + "a".repeat(32);
  const key = randomBytes(32);
  const headers = { origin, "x-vera-capture-key": key.toString("hex") };
  const pair = await cloud.inject({
    method: "POST",
    url: "/extension/v1/pair",
    headers: { origin },
    payload: { digest: createHash("sha256").update(key).digest("hex") },
  });
  expect(pair.statusCode, pair.body).toBe(200);
  const approved = await cloud.inject({
    method: "POST",
    url: "/api/extension-connections",
    headers: auth(owner),
    payload: pair.json(),
  });
  expect(approved.statusCode, approved.body).toBe(200);
  return headers;
}

function savePdf(
  base: string,
  headers: Record<string, string>,
  url: string,
  requestId = randomUUID(),
  topics?: string[],
  offlineSave?: { accountId: string; savedAt: string },
) {
  return cloud.inject({
    method: "POST",
    url: base.replace("/api/", "/extension/v1/") + "/pdf",
    headers,
    payload: {
      url,
      requestId,
      ...(topics ? { topics } : {}),
      ...(offlineSave && { offlineSave }),
    },
  });
}

it("saves a paired PDF URL once, reuses the retained source across requests, and charges the selected project", async () => {
  const owner = await user("Chrome PDF importer");
  const base = await project(owner);
  const headers = await pairedPdfClient(owner);
  const url = "https://example.org/chrome-document?edition=2";
  const requestId = randomUUID();
  const admission = vi.spyOn(usage, "admit");
  publicPdfReader.mockClear();
  const offlineSave = { accountId: owner, savedAt: "2026-01-01T12:00:00.000Z" };
  try {
    const first = await savePdf(
      base,
      headers,
      url + "#page=2",
      requestId,
      ["PDF topic"],
      offlineSave,
    );
    expect(first.statusCode, first.body).toBe(201);
    const { sourceId } = first.json<{ sourceId: string }>();
    expect(first.json()).toEqual({ sourceId, sourceDisposition: "created" });
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(admission).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        person: `fixture:${owner}`,
        project: base.split("/").pop(),
      }),
    );
    const replay = await savePdf(
      base,
      headers,
      url,
      requestId,
      ["PDF topic"],
      offlineSave,
    );
    expect(replay.statusCode, replay.body).toBe(201);
    expect(replay.json()).toEqual(first.json());
    const reuseKey = randomUUID();
    const reused = await savePdf(base, headers, url, reuseKey, ["Added PDF"]);
    expect(reused.statusCode, reused.body).toBe(200);
    expect(reused.json()).toEqual({ sourceId, sourceDisposition: "reused" });
    expect(
      (await savePdf(base, headers, url, reuseKey, ["Added PDF"])).json(),
    ).toEqual(reused.json());
    expect(
      (await savePdf(base, headers, url + "&different=1", requestId))
        .statusCode,
    ).toBe(409);
    expect(
      (await savePdf(base, headers, url, requestId, ["Changed"])).statusCode,
    ).toBe(409);
    expect(publicPdfReader).toHaveBeenCalledExactlyOnceWith(url, owner);
    const lookup = await cloud.inject({
      method: "POST",
      url: base.replace("/api/", "/extension/v1/") + "/capture-source",
      headers,
      payload: { kind: "pdf", url: url + "#page=2" },
    });
    expect(lookup.json()).toMatchObject({
      sourceId,
      topics: ["Added PDF", "PDF topic"],
    });
    const filtered = await cloud.inject({
      url: base + "/sources?topic=PDF%20topic",
      headers: auth(owner),
    });
    expect(filtered.json()).toEqual([
      expect.objectContaining({
        id: sourceId,
        topics: ["Added PDF", "PDF topic"],
      }),
    ]);
    const document = await cloud.inject({
      url: `${base}/pdfs/${sourceId}/document`,
      headers: auth(owner),
    });
    expect(document.statusCode).toBe(200);
    expect(document.rawPayload).toEqual(pdf);
    const list = await cloud.inject({
      url: `${base}/sources`,
      headers: auth(owner),
    });
    expect(list.json()).toEqual([
      expect.objectContaining({
        id: sourceId,
        kind: "pdf",
        addedBy: owner,
        addedAt: offlineSave.savedAt,
        details: { pageCount: 3 },
      }),
    ]);
  } finally {
    admission.mockRestore();
  }
});

it("reuses a PDF previously imported in Research only in its own project", async () => {
  const owner = await user("Existing PDF importer");
  const base = await project(owner);
  const other = await project(owner);
  const url = "https://example.org/ordinary-report.pdf";
  const headers = await pairedPdfClient(owner);
  const original = await cloud.inject({
    method: "POST",
    url: base + "/pdfs/from-url",
    headers: auth(owner),
    payload: { url, idempotencyKey: "ordinary-pdf" },
  });
  expect(original.statusCode, original.body).toBe(201);
  publicPdfReader.mockClear();
  const reused = await savePdf(base, headers, url);
  expect(reused.statusCode, reused.body).toBe(200);
  expect(reused.json()).toEqual({
    sourceId: original.json<{ id: string }>().id,
    sourceDisposition: "reused",
  });
  expect(publicPdfReader).not.toHaveBeenCalled();
  const distinct = await savePdf(other, headers, url);
  expect(distinct.statusCode, distinct.body).toBe(201);
  expect(distinct.json()).toMatchObject({ sourceDisposition: "created" });
  expect(distinct.json<{ sourceId: string }>().sourceId).not.toBe(
    original.json<{ id: string }>().id,
  );
});

it("refuses non-writers and ended connections before PDF download or usage admission", async () => {
  const owner = await user("PDF project owner");
  const viewer = await user("Chrome PDF viewer");
  const base = await project(owner);
  await inviteAndAcceptHttpFixtureMember(
    fixtureHttpRequest(cloud, auth(owner)),
    fixtureHttpRequest(cloud, auth(viewer)),
    base,
    "viewer",
  );
  const viewerHeaders = await pairedPdfClient(viewer);
  const ownerHeaders = await pairedPdfClient(owner);
  publicPdfReader.mockClear();
  const admission = vi.spyOn(usage, "admit");
  try {
    const url = "https://example.org/report.pdf";
    expect(
      (await savePdf(base, viewerHeaders, url, randomUUID(), ["Forbidden"]))
        .statusCode,
    ).toBe(403);
    const disconnected = await cloud.inject({
      method: "POST",
      url: "/extension/v1/disconnect",
      headers: ownerHeaders,
      payload: {},
    });
    expect(disconnected.statusCode, disconnected.body).toBe(200);
    expect((await savePdf(base, ownerHeaders, url)).statusCode).toBe(401);
    expect(publicPdfReader).not.toHaveBeenCalled();
    expect(admission).not.toHaveBeenCalled();
  } finally {
    admission.mockRestore();
  }
});

it("rejects refused, non-PDF, over-limit and disallowed PDF links without publishing a source", async () => {
  const owner = await user("Chrome PDF refusal fixture");
  const base = await project(owner);
  const headers = await pairedPdfClient(owner);
  const url = "https://example.org/refused.pdf";
  transport.request.mockResolvedValueOnce(transportResponse({ status: 403 }));
  expect((await savePdf(base, headers, url)).statusCode).toBe(422);
  transport.request.mockResolvedValueOnce(
    transportResponse({ body: Buffer.from("<html>not a PDF</html>") }),
  );
  expect((await savePdf(base, headers, url)).statusCode).toBe(422);
  transport.request.mockResolvedValueOnce(
    transportResponse({ body: Buffer.alloc(MaxPdfBytes + 1) }),
  );
  expect((await savePdf(base, headers, url)).statusCode).toBe(413);
  transport.request.mockClear();
  resolver.resolve.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
  expect((await savePdf(base, headers, url)).statusCode).toBe(400);
  expect(
    (await savePdf(base, headers, "file:///fixture/report.pdf")).statusCode,
  ).toBe(400);
  expect(transport.request).not.toHaveBeenCalled();
  expect(
    (
      await cloud.inject({ url: base + "/sources", headers: auth(owner) })
    ).json(),
  ).toEqual([]);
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

const documentSha256 = createHash("sha256").update(pdf).digest("hex");
const rectangles = [
  { x: 0.1, y: 0.12, width: 0.75, height: 0.04 },
  { x: 0.1, y: 0.17, width: 0.7, height: 0.04 },
];
const quoteText =
  "The record includes the first finding.\nThe next finding follows on this line.";
function quoteRequest(idempotencyKey: string, page = 1) {
  return {
    idempotencyKey,
    documentSha256,
    content: { text: quoteText, highlight: { page, rectangles } },
    notes: "Keep the original wording.",
    topics: ["Evidence"],
  };
}
function capture(
  path: string,
  actor: string,
  payload: ReturnType<typeof quoteRequest>,
) {
  return cloud.inject({
    method: "POST",
    url: path + "/quotes",
    headers: auth(actor),
    payload,
  });
}
function picture(path: string, actor: string, page = 1) {
  return cloud.inject({
    url: path + `/pages/${page}/picture`,
    headers: auth(actor),
  });
}
async function pageRows(sourceId: string) {
  return (
    await database.query<{
      object_key: string;
      object_version_id: string;
      sha256: string;
      byte_size: number;
      page_number: number;
    }>(
      "SELECT * FROM library_pdf_pages WHERE source_id=$1 ORDER BY page_number",
      [sourceId],
    )
  ).rows;
}

it("captures exact text and geometry, reuses the immutable page for another quote, and protects replay and project boundaries", async () => {
  const owner = await user("PDF quote owner");
  const viewer = await user("PDF quote viewer");
  const outsider = await user("PDF quote outsider");
  const base = await project(owner);
  const other = await project(owner);
  await inviteAndAcceptHttpFixtureMember(
    fixtureHttpRequest(cloud, auth(owner)),
    fixtureHttpRequest(cloud, auth(viewer)),
    base,
    "viewer",
  );
  const uploaded = await upload(base, owner, "capture-report");
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  const { id: sourceId } = uploaded.json<{ id: string }>();
  const path = `${base}/pdfs/${sourceId}`;
  const payload = quoteRequest("quote-first");
  processor.renderPage.mockClear();
  const missingPicture = await picture(path, viewer);
  expect(missingPicture.statusCode).toBe(404);
  expect(missingPicture.json()).toMatchObject({
    error: { code: "not_found", retryable: false },
  });
  expect((await capture(path, viewer, payload)).statusCode).toBe(403);
  expect((await capture(path, outsider, payload)).statusCode).toBe(403);
  expect(
    (await capture(`${other}/pdfs/${sourceId}`, owner, payload)).statusCode,
  ).toBe(404);
  expect(
    (await capture(path, owner, { ...payload, documentSha256: "0".repeat(64) }))
      .statusCode,
  ).toBe(409);
  expect(
    (await capture(path, owner, quoteRequest("out-of-range", 4))).statusCode,
  ).toBe(409);
  expect(
    (
      await capture(path, owner, {
        ...payload,
        content: {
          ...payload.content,
          highlight: {
            page: 1,
            rectangles: [{ x: 0.9, y: 0.1, width: 0.2, height: 0.1 }],
          },
        },
      })
    ).statusCode,
  ).toBe(400);
  expect(processor.renderPage).not.toHaveBeenCalled();

  const result = await capture(path, owner, payload);
  expect(result.statusCode, result.body).toBe(201);
  const item = result.json<{
    id: string;
    version: number;
    content: typeof payload.content;
  }>();
  expect(item).toMatchObject({
    sourceId,
    kind: "quote",
    content: { ...payload.content, location: "p. 1" },
    notes: payload.notes,
    topics: payload.topics,
  });
  expect(processor.renderPage).toHaveBeenCalledExactlyOnceWith(
    expect.any(Uint8Array),
    1,
  );
  expect(Buffer.from(processor.renderPage.mock.calls[0]![0])).toEqual(pdf);
  const firstPicture = await picture(path, viewer);
  expect(firstPicture.statusCode, firstPicture.body).toBe(200);
  expect(firstPicture.headers).toMatchObject({
    "content-type": "image/png",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
  expect(firstPicture.rawPayload.subarray(0, 8)).toEqual(
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  );
  expect(firstPicture.rawPayload.readUInt32BE(16)).toBeLessThan(
    firstPicture.rawPayload.readUInt32BE(20),
  );
  const [ref] = await pageRows(sourceId);
  expect(ref).toMatchObject({
    page_number: 1,
    byte_size: firstPicture.rawPayload.length,
    sha256: createHash("sha256").update(firstPicture.rawPayload).digest("hex"),
  });
  expect(firstPicture.headers.etag).toBe(`"${ref!.sha256}"`);
  const replay = await capture(path, owner, payload);
  expect(replay.statusCode, replay.body).toBe(201);
  expect(replay.json()).toMatchObject({ id: item.id });
  expect(
    (await capture(path, owner, { ...payload, notes: "Changed request" }))
      .statusCode,
  ).toBe(409);

  const second = await capture(path, owner, {
    ...quoteRequest("quote-second"),
    content: {
      ...payload.content,
      text: "The next finding follows on this line.",
    },
  });
  expect(second.statusCode, second.body).toBe(201);
  expect(second.json().id).not.toBe(item.id);
  expect(processor.renderPage).toHaveBeenCalledTimes(1);
  expect(await pageRows(sourceId)).toEqual([ref]);
  const linked = await database.query<{ pdf_page_number: number }>(
    "SELECT pdf_page_number FROM library_items WHERE source_id=$1",
    [sourceId],
  );
  expect(linked.rows).toEqual([{ pdf_page_number: 1 }, { pdf_page_number: 1 }]);
  await store.put({
    key: ref!.object_key,
    bytes: new Uint8Array([1, 2, 3]),
    contentType: "image/png",
    sha256: ref!.sha256,
  });
  expect((await picture(path, owner)).rawPayload).toEqual(
    firstPicture.rawPayload,
  );
  expect((await picture(path, outsider)).statusCode).toBe(403);
  expect((await picture(`${other}/pdfs/${sourceId}`, owner)).statusCode).toBe(
    404,
  );
  expect((await picture(path, owner, 0)).statusCode).toBe(400);
  expect((await picture(path, owner, 4)).statusCode).toBe(404);

  const changedText = await cloud.inject({
    method: "PATCH",
    url: `${base}/items/${item.id}`,
    headers: auth(owner),
    payload: {
      expectedVersion: item.version,
      content: { ...item.content, text: "Changed original" },
    },
  });
  expect(changedText.statusCode, changedText.body).toBe(409);
  const edit = await cloud.inject({
    method: "PATCH",
    url: `${base}/items/${item.id}`,
    headers: auth(owner),
    payload: {
      expectedVersion: item.version,
      content: {
        ...item.content,
        speaker: "Witness",
        highlight: { page: 2, rectangles },
      },
    },
  });
  expect(edit.statusCode, edit.body).toBe(200);
  expect(edit.json().content).toMatchObject({
    text: quoteText,
    highlight: payload.content.highlight,
    speaker: "Witness",
  });
}, 30_000);

it("rolls back both page and quote when verification or the final quote reference fails; allows a clean retry", async () => {
  const owner = await user("PDF quote rollback");
  const base = await project(owner);
  const uploaded = await upload(base, owner, "rollback-report");
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  const { id: sourceId } = uploaded.json<{ id: string }>();
  const path = `${base}/pdfs/${sourceId}`;
  const payload = quoteRequest("rollback-quote", 2);
  const noPublication = async () => {
    expect(await pageRows(sourceId)).toEqual([]);
    expect(
      (
        await database.query(
          "SELECT id FROM library_items WHERE source_id=$1",
          [sourceId],
        )
      ).rows,
    ).toEqual([]);
    expect((await picture(path, owner, 2)).statusCode).toBe(404);
  };
  const read = store.getBounded.bind(store);
  const corrupt = vi
    .spyOn(store, "getBounded")
    .mockImplementation(async (...args) => {
      const object = await read(...args);
      return object?.contentType === "image/png"
        ? { ...object, bytes: new Uint8Array(object.bytes.length) }
        : object;
    });
  try {
    expect((await capture(path, owner, payload)).statusCode).toBe(503);
    await noPublication();
  } finally {
    corrupt.mockRestore();
  }
  // Fail *after* the page row and item have been inserted.
  await database.exec(`
    CREATE FUNCTION reject_pdf_quote_link() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.pdf_page_number IS NOT NULL THEN RAISE EXCEPTION 'synthetic quote-link failure'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER reject_pdf_quote_link BEFORE UPDATE OF pdf_page_number ON library_items
    FOR EACH ROW EXECUTE FUNCTION reject_pdf_quote_link();
  `);
  try {
    expect((await capture(path, owner, payload)).statusCode).toBe(500);
    await noPublication();
  } finally {
    await database.exec(
      "DROP TRIGGER reject_pdf_quote_link ON library_items; DROP FUNCTION reject_pdf_quote_link()",
    );
  }
  const [first, replay] = await Promise.all([
    capture(path, owner, payload),
    capture(path, owner, payload),
  ]);
  expect(first.statusCode, first.body).toBe(201);
  expect(replay.statusCode, replay.body).toBe(201);
  expect(replay.json().id).toBe(first.json().id);
  expect(await pageRows(sourceId)).toHaveLength(1);
  const raster = await picture(path, owner, 2);
  expect(raster.statusCode).toBe(200);
  expect(raster.rawPayload.readUInt32BE(16)).toBeGreaterThan(
    raster.rawPayload.readUInt32BE(20),
  );
  const badPage = vi
    .spyOn(store, "getBounded")
    .mockImplementation(async (...args) => {
      const object = await read(...args);
      return object?.contentType === "image/png"
        ? { ...object, versionId: "wrong-version" }
        : object;
    });
  try {
    expect((await picture(path, owner, 2)).statusCode).toBe(503);
    expect((await capture(path, owner, payload)).statusCode).toBe(503);
    expect(
      (await capture(path, owner, quoteRequest("new-quote", 2))).statusCode,
    ).toBe(503);
    expect(
      (
        await database.query(
          "SELECT id FROM library_items WHERE source_id=$1",
          [sourceId],
        )
      ).rows,
    ).toHaveLength(1);
  } finally {
    badPage.mockRestore();
  }
}, 30_000);

it("discovers an exact PDF revision digest through the private Authoring listener", async () => {
  const owner = await user("Authoring PDF owner");
  const viewer = await user("Authoring PDF viewer");
  const outsider = await user("Authoring PDF outsider");
  const base = await project(owner);
  await project(outsider);
  await inviteAndAcceptHttpFixtureMember(
    fixtureHttpRequest(cloud, auth(owner)),
    fixtureHttpRequest(cloud, auth(viewer)),
    base,
    "viewer",
  );
  const bytes = pdfFixture(undefined, false, undefined, undefined, "qualified");
  const uploaded = await upload(base, owner, "authoring-digest", bytes);
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  const sourceId = uploaded.json<{ id: string }>().id;
  const path = `${base}/pdfs/${sourceId}`;
  const quote = await capture(path, owner, {
    ...quoteRequest("authoring-digest-quote"),
    documentSha256: createHash("sha256").update(bytes).digest("hex"),
  });
  expect(quote.statusCode, quote.body).toBe(201);
  const quoteId = quote.json<{ id: string }>().id;
  const discovery = await cloud.inject({
    url: `${path}/quotes/${quoteId}/pdf-representation`,
    headers: auth(owner),
  });
  expect(discovery.statusCode, discovery.body).toBe(200);
  const { manifest, manifestDigest } = discovery.json<{
    manifest: ResearchPdfPageManifestV1;
    manifestDigest: string;
  }>();
  const root = `${base}/pages/${quoteId}/revisions/1`;
  const digestPath = `${root}/pdf-representation/digest`;
  const hash = `revisionHash=${manifest.source.revisionHash}`;
  const secret = "synthetic-authoring-pdf-digest-secret";
  let now = Date.now();
  const authoring = createAuthoringResearchApi({
    database: asCloudDatabase(database),
    catalog,
    secret,
    now: () => now,
  });
  const mint = async (personId: string) => {
    const body = JSON.stringify({
      personId,
      admissionGeneration: "0",
      issuedAt: ++now,
    });
    const proof = createHmac("sha256", secret)
      .update("vera-authoring-research/v1\n")
      .update(body)
      .digest("base64url");
    const response = await authoring.inject({
      method: "POST",
      url: "/internal/authoring/v1/credential",
      headers: {
        host: "127.0.0.1",
        "content-type": "application/json",
        "x-vera-authoring-proof": proof,
      },
      payload: body,
    });
    expect(response.statusCode, response.body).toBe(204);
    return `Bearer ${response.headers["x-vera-research-credential"]}`;
  };
  try {
    const authorization = await mint(viewer);
    const outsiderAuthorization = await mint(outsider);
    const get = (url: string, token = authorization) =>
      authoring.inject({
        url,
        headers: { host: "127.0.0.1", authorization: token },
      });
    const result = await get(`${digestPath}?${hash}`);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.json()).toEqual({ manifestDigest });
    const representation = await get(
      `${root}/pdf-representation?${hash}&manifestDigest=${result.json().manifestDigest}`,
    );
    expect(representation.statusCode, representation.body).toBe(200);
    expect(representation.json()).toEqual(manifest);
    expect(
      (await get(`${digestPath}?${hash}`, outsiderAuthorization)).statusCode,
    ).toBe(403);
    expect((await get(`${digestPath}?${hash}`, "")).statusCode).toBe(401);
    // The public listener uses the catalog authorization directly; the
    // private listener also has its independent admission boundary.
    expect(
      (
        await cloud.inject({
          url: `${digestPath}?${hash}`,
          headers: auth(outsider),
        })
      ).statusCode,
    ).toBe(403);
    const publicRead = await cloud.inject({
      url: `${digestPath}?${hash}`,
      headers: auth(viewer),
    });
    expect(publicRead.statusCode, publicRead.body).toBe(200);
    expect(publicRead.headers["cache-control"]).toBe("private, no-store");
    expect(publicRead.json()).toEqual({ manifestDigest });
    expect((await get(digestPath)).statusCode).toBe(400);
    for (const url of [
      `${digestPath}?revisionHash=sha256:${"0".repeat(64)}`,
      `${digestPath.replace("/revisions/1/", "/revisions/2/")}?${hash}`,
      `${digestPath.replace(quoteId, randomUUID())}?${hash}`,
    ]) {
      expect((await get(url)).statusCode, url).toBe(404);
    }
    // The ordinary Page response is still the canonical revision, not an
    // envelope with extra fields; discovery refuses wrong web revision hashes.
    const actor = { userId: owner, externalSubject: `fixture:${owner}` };
    const projectId = base.split("/").at(-1)!;
    const webSource = await catalog.library.createSource(actor, projectId, {
      kind: "web_page",
      details: {},
      bibliography: {
        url: { value: "https://example.org/page", state: "confirmed" },
      },
    });
    const retained = await catalog.library.retainPageCapture(
      actor,
      projectId,
      webSource.id,
      webSource.version,
      {
        bytes: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
          "base64",
        ),
        width: 1,
        height: 1,
        intendedPageExtent: true,
      },
    );
    const page = await catalog.library.createPage(
      actor,
      projectId,
      webSource.id,
      {
        capture: retained,
        expectedSourceVersion: webSource.version,
        idempotencyKey: "authoring-digest-web-page",
      },
    );
    const webRoot = `${base}/pages/${page.id}/revisions/1`;
    const webHash = `revisionHash=${page.head.revisionHash}`;
    const ordinary = await get(`${webRoot}?${webHash}`);
    expect(ordinary.statusCode, ordinary.body).toBe(200);
    expect(ordinary.json()).toEqual(page.revision);
    const absent = await get(`${webRoot}/pdf-representation/digest?${webHash}`);
    expect(absent.statusCode, absent.body).toBe(200);
    expect(absent.json()).toEqual({ manifestDigest: null });
    expect(
      (await get(`${webRoot}/pdf-representation/digest?${hash}`)).statusCode,
    ).toBe(404);
  } finally {
    await authoring.close();
  }
}, 30_000);

it("publishes an atomic qualified PDF quote pin through the real exact revision routes, without weakening private or legacy reads", async () => {
  const owner = await user("PDF handoff owner");
  const viewer = await user("PDF handoff viewer");
  const outsider = await user("PDF handoff outsider");
  const base = await project(owner);
  const other = await project(owner);
  await inviteAndAcceptHttpFixtureMember(
    fixtureHttpRequest(cloud, auth(owner)),
    fixtureHttpRequest(cloud, auth(viewer)),
    base,
    "viewer",
  );
  const bytes = pdfFixture(undefined, false, undefined, undefined, "qualified");
  const uploaded = await upload(base, owner, "qualified-handoff", bytes);
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  const sourceId = uploaded.json<{ id: string }>().id;
  const path = `${base}/pdfs/${sourceId}`;
  const payload = {
    ...quoteRequest("qualified-quote"),
    documentSha256: createHash("sha256").update(bytes).digest("hex"),
  };
  // Fail the final receipt insert after the verified picture and quote have
  // been staged, proving all three catalog records share one transaction.
  await database.exec(`
    CREATE FUNCTION reject_pdf_handoff() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic handoff rollback'; END $$;
    CREATE TRIGGER reject_pdf_handoff BEFORE INSERT ON library_pdf_quote_revisions
    FOR EACH ROW EXECUTE FUNCTION reject_pdf_handoff();
  `);
  try {
    const failed = await capture(path, owner, payload);
    expect(failed.statusCode, failed.body).toBe(500);
    expect(await pageRows(sourceId)).toEqual([]);
    for (const table of [
      "library_pdf_page_representations",
      "library_pdf_quote_revisions",
      "library_items",
    ])
      expect(
        (
          await database.query(`SELECT 1 FROM ${table} WHERE source_id=$1`, [
            sourceId,
          ])
        ).rows,
      ).toEqual([]);
  } finally {
    await database.exec(
      "DROP TRIGGER reject_pdf_handoff ON library_pdf_quote_revisions; DROP FUNCTION reject_pdf_handoff()",
    );
  }
  const [created, replay] = await Promise.all([
    capture(path, owner, payload),
    capture(path, owner, payload),
  ]);
  expect(created.statusCode, created.body).toBe(201);
  expect(replay.statusCode, replay.body).toBe(201);
  const quote = created.json<{ id: string; content: typeof payload.content }>();
  expect(quote.content).toMatchObject(payload.content);
  expect(replay.json().id).toBe(quote.id);
  const discovery = `${path}/quotes/${quote.id}/pdf-representation`;
  const get = (url: string, actor: string = viewer) =>
    cloud.inject({ url, headers: auth(actor) });
  const discovered = await get(discovery);
  expect(discovered.statusCode, discovered.body).toBe(200);
  expect(discovered.headers["cache-control"]).toBe("private, no-store");
  const { manifest, manifestDigest } = discovered.json<{
    manifest: ResearchPdfPageManifestV1;
    manifestDigest: string;
  }>();
  const pin = {
    source: manifest.source,
    manifestDigest,
    rasterArtifactId: manifest.raster.artifactId,
    pdfArtifactId: manifest.pdf.artifactId,
    pdfDigest: manifest.pdf.digest,
    pageIndex: manifest.pdf.pageIndex,
  };
  expect(pin.source).toMatchObject({
    kind: "research_page_revision",
    researchProjectId: base.split("/").at(-1),
    sourceId,
    pageId: quote.id,
    revision: 1,
    width: 2000,
    height: 2500,
  });
  expect(pin.pageIndex).toBe(1);
  expect(manifest.pdf.pageBox).toEqual({ x: 0, y: 0, width: 400, height: 500 });
  expect(manifest.raster.artifactId).not.toBe(manifest.pdf.artifactId);
  const root = `${base}/pages/${quote.id}/revisions/1`;
  const hash = `revisionHash=${pin.source.revisionHash}`;
  const query = `?${hash}&manifestDigest=${manifestDigest}`;
  const exact = `${root}/pdf-representation`;
  const artifact = `${exact}/artifacts/${pin.pdfArtifactId}`;
  const revisionReply = await get(`${root}?${hash}`);
  expect(revisionReply.statusCode, revisionReply.body).toBe(200);
  const revision = readPageRevision(revisionReply.json());
  expect(revision.capture).toMatchObject({
    captureId: pin.source.captureId,
    rasterDigest: pin.source.rasterDigest,
  });
  expect(revision.groups[0]?.regions[0]?.lineBoxes).toEqual(
    rectangles.map(({ x, y, width, height }) => {
      const left = Math.floor(x * 2000),
        top = Math.floor(y * 2500);
      return {
        x: left,
        y: top,
        width: Math.ceil((x + width) * 2000) - left,
        height: Math.ceil((y + height) * 2500) - top,
      };
    }),
  );
  const raster = await get(`${root}/raster?${hash}`);
  expect(raster.statusCode).toBe(200);
  expect(raster.rawPayload).toEqual((await picture(path, viewer)).rawPayload);
  const representation = await get(exact + query);
  expect(representation.statusCode, representation.body).toBe(200);
  expect(representation.json()).toEqual(manifest);
  const original = await get(artifact + query);
  expect(original.statusCode, original.body).toBe(200);
  expect(original.headers).toMatchObject({
    "content-type": "application/pdf",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
  expect(original.rawPayload).toEqual(bytes);
  expect(
    verifyResearchPdfPageBytes(
      manifest,
      pin,
      raster.rawPayload,
      original.rawPayload,
    ),
  ).toEqual(manifest);
  expect((await get(discovery, owner)).json()).toEqual({
    manifest,
    manifestDigest,
  });
  for (const url of [
    discovery,
    exact + query,
    artifact + query,
    `${root}/raster?${hash}`,
  ]) {
    expect((await get(url, outsider)).statusCode).toBe(403);
    expect((await get(url.replace(base, other), owner)).statusCode).toBe(404);
  }
  for (const url of [
    discovery.replace(sourceId, randomUUID()),
    exact.replace(quote.id, randomUUID()) + query,
    exact.replace("/revisions/1/", "/revisions/2/") + query,
    exact + query.replace(pin.source.revisionHash, "sha256:" + "0".repeat(64)),
    exact + query.replace(manifestDigest, "sha256:" + "0".repeat(64)),
    artifact.replace(pin.pdfArtifactId, pin.rasterArtifactId) + query,
    `${root}/raster`,
  ])
    expect((await get(url)).statusCode, url).toBe(404);
  expect((await get(exact + "?" + hash)).statusCode).toBe(400);
  // A second selection on the same qualified native page shares its frozen
  // capture/asset identity, not the first quote's revision.
  const second = await capture(path, owner, {
    ...payload,
    idempotencyKey: "qualified-quote-two",
  });
  expect(second.statusCode, second.body).toBe(201);
  const secondId = second.json().id;
  const secondManifest = (
    await get(discovery.replace(quote.id, secondId))
  ).json().manifest;
  expect(secondManifest.source).toMatchObject({
    pageId: secondId,
    captureId: pin.source.captureId,
  });
  expect(secondManifest.pdf.artifactId).toBe(pin.pdfArtifactId);
  expect(secondManifest.source.revisionHash).not.toBe(pin.source.revisionHash);
  // A rotated selected page is usable as PNG but cannot publish a PDF pin.
  const rotated = await capture(path, owner, {
    ...payload,
    idempotencyKey: "rotated-quote",
    content: { ...payload.content, highlight: { page: 2, rectangles } },
  });
  expect(rotated.statusCode, rotated.body).toBe(201);
  expect(
    (await get(discovery.replace(quote.id, rotated.json().id))).statusCode,
  ).toBe(404);
  expect((await picture(path, viewer, 2)).statusCode).toBe(200);
  // Deliberately corrupt one exact version response; the other retained
  // version and prior pin must never be silently substituted.
  const read = store.getBounded.bind(store);
  const corrupt = vi
    .spyOn(store, "getBounded")
    .mockImplementation(async (...args) => {
      const object = await read(...args);
      return object?.contentType === "application/pdf"
        ? { ...object, bytes: new Uint8Array(object.bytes.length) }
        : object;
    });
  try {
    expect((await get(artifact + query)).statusCode).toBe(503);
    expect((await get(exact + query)).statusCode).toBe(503);
  } finally {
    corrupt.mockRestore();
  }
  expect((await get(artifact + query)).rawPayload).toEqual(bytes);
  // Optional cross-repo evidence, exclusively synthetic fixture bytes.
  const handoff = process.env.VERA_RESEARCH_PDF_SYNTHETIC_HANDOFF;
  if (handoff) {
    await mkdir(handoff, { recursive: true });
    await writeFile(join(handoff, "original.pdf"), original.rawPayload);
    await writeFile(join(handoff, "capture.png"), raster.rawPayload);
    await writeFile(
      join(handoff, "receipt.json"),
      JSON.stringify({ manifest, manifestDigest, pin, revision }, null, 2) +
        "\n",
    );
  }
}, 60_000);

it("does not attach a PDF representation retroactively to a legacy page picture", async () => {
  const owner = await user("Legacy PDF quote owner");
  const base = await project(owner);
  const bytes = pdfFixture(undefined, false, undefined, undefined, "qualified");
  const source = await upload(base, owner, "legacy-picture", bytes);
  expect(source.statusCode, source.body).toBe(201);
  const sourceId = source.json().id;
  const path = `${base}/pdfs/${sourceId}`;
  const payload = {
    ...quoteRequest("legacy-first"),
    documentSha256: createHash("sha256").update(bytes).digest("hex"),
  };
  processor.inspectPage.mockResolvedValueOnce(null);
  const first = await capture(path, owner, payload);
  expect(first.statusCode, first.body).toBe(201);
  const second = await capture(path, owner, {
    ...payload,
    idempotencyKey: "legacy-second",
  });
  expect(second.statusCode, second.body).toBe(201);
  for (const item of [first, second]) {
    const discovery = await cloud.inject({
      url: `${path}/quotes/${item.json().id}/pdf-representation`,
      headers: auth(owner),
    });
    expect(discovery.statusCode).toBe(404);
  }
  expect((await picture(path, owner)).statusCode).toBe(200);
  expect(
    (
      await database.query(
        "SELECT 1 FROM library_pdf_page_representations WHERE source_id=$1",
        [sourceId],
      )
    ).rows,
  ).toEqual([]);
}, 30_000);

it("cites a selected quote's page as it is printed (#1005)", async () => {
  const owner = await user("PDF label owner");
  const base = await project(owner);
  const bytes = pdfFixture(
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    true,
  );
  const uploaded = await upload(base, owner, "labelled-report", bytes);
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  const sourceId = uploaded.json<{ id: string }>().id;
  while (await catalog.library.runPdfPreparationOnce(preparePdfPage));
  const payload = quoteRequest("labelled");
  const result = await capture(`${base}/pdfs/${sourceId}`, owner, {
    ...payload,
    documentSha256: createHash("sha256").update(bytes).digest("hex"),
  });
  expect(result.statusCode, result.body).toBe(201);
  expect(result.json()).toMatchObject({
    version: 1,
    content: { location: "p. iv (PDF page 1)" },
  });
}, 30_000);

it("retains typed quote evidence without fabricated highlights, replays, and qualifies later selected text", async () => {
  const owner = await user("Typed PDF owner");
  const viewer = await user("Typed PDF viewer");
  const base = await project(owner);
  await inviteAndAcceptHttpFixtureMember(
    fixtureHttpRequest(cloud, auth(owner)),
    fixtureHttpRequest(cloud, auth(viewer)),
    base,
    "viewer",
  );
  const bytes = pdfFixture(undefined, false, undefined, undefined, "qualified");
  const uploaded = await upload(base, owner, "typed-report", bytes);
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  const sourceId = uploaded.json().id;
  const path = base + "/pdfs/" + sourceId;
  const sha = createHash("sha256").update(bytes).digest("hex");
  const payload = {
    idempotencyKey: "typed",
    documentSha256: sha,
    page: 1,
    content: { text: "Transcribed from the page" },
  };
  const submit = (actor = owner, body: unknown = payload) =>
    cloud.inject({
      method: "POST",
      url: path + "/typed-quotes",
      headers: auth(actor),
      payload: body as object,
    });
  expect((await submit(viewer)).statusCode).toBe(403);
  expect(
    (await submit(owner, { ...payload, documentSha256: "0".repeat(64) }))
      .statusCode,
  ).toBe(409);
  expect(
    (
      await submit(owner, {
        ...payload,
        content: { ...payload.content, highlight: { page: 1, rectangles } },
      })
    ).statusCode,
  ).toBe(400);
  await database.exec(`
    CREATE FUNCTION reject_typed_binding() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic typed quote failure'; END $$;
    CREATE TRIGGER reject_typed_binding BEFORE UPDATE OF pdf_typed_page_number ON library_items
    FOR EACH ROW EXECUTE FUNCTION reject_typed_binding();
  `);
  try {
    expect((await submit()).statusCode).toBe(500);
    expect(await pageRows(sourceId)).toEqual([]);
    expect(
      (
        await database.query(
          "SELECT id FROM library_items WHERE source_id=$1",
          [sourceId],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await database.exec(
      "DROP TRIGGER reject_typed_binding ON library_items; DROP FUNCTION reject_typed_binding()",
    );
  }
  const saved = await submit();
  expect(saved.statusCode, saved.body).toBe(201);
  const item = saved.json();
  expect(item.content).toMatchObject({
    ...payload.content,
    pdfTypedPage: { page: 1, label: null },
  });
  expect(item.content.highlight).toBeUndefined();
  expect((await submit()).json().id).toBe(item.id);
  expect(
    (await submit(owner, { ...payload, content: { text: "Different text" } }))
      .statusCode,
  ).toBe(409);
  expect((await picture(path, viewer)).statusCode).toBe(200);
  expect(
    (
      await cloud.inject({
        url: path + "/quotes/" + item.id + "/pdf-representation",
        headers: auth(owner),
      })
    ).statusCode,
  ).toBe(404);
  const edit = await cloud.inject({
    method: "PATCH",
    url: base + "/items/" + item.id,
    headers: auth(owner),
    payload: {
      expectedVersion: item.version,
      content: { text: "Corrected transcription" },
    },
  });
  expect(edit.statusCode, edit.body).toBe(200);
  expect(edit.json().content).toMatchObject({
    text: "Corrected transcription",
    pdfTypedPage: { page: 1, label: null },
  });
  const selected = await capture(path, owner, {
    ...quoteRequest("selected-after-typed"),
    documentSha256: sha,
  });
  expect(selected.statusCode, selected.body).toBe(201);
  // Both quote kinds contribute exactly once per physical page. Viewer
  // readers receive the same bounded map, never another project's rows.
  const second = await capture(path, owner, {
    ...quoteRequest("strip-second-page", 2),
    documentSha256: sha,
  });
  expect(second.statusCode, second.body).toBe(201);
  const summary = (actor: string, root = path) =>
    cloud.inject({
      url: root + "/quote-pages",
      headers: auth(actor),
    });
  for (const actor of [owner, viewer]) {
    const result = await summary(actor);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toEqual({
      documentSha256: sha,
      pages: [1, 2],
      ownPages: actor === owner ? [1, 2] : [],
    });
  }
  const outsider = await user("PDF strip outsider");
  expect((await summary(outsider)).statusCode).toBe(403);
  const other = await project(owner);
  expect((await summary(owner, other + "/pdfs/" + sourceId)).statusCode).toBe(
    404,
  );
  expect(
    (
      await cloud.inject({
        url: path + "/quotes/" + selected.json().id + "/pdf-representation",
        headers: auth(owner),
      })
    ).statusCode,
  ).toBe(200);
}, 30_000);

it("publishes scoped PDF stills from canonical page bytes and rejects tampered or mismatched requests", async () => {
  const owner = await user("PDF still owner");
  const viewer = await user("PDF still viewer");
  const base = await project(owner);
  await inviteAndAcceptHttpFixtureMember(
    fixtureHttpRequest(cloud, auth(owner)),
    fixtureHttpRequest(cloud, auth(viewer)),
    base,
    "viewer",
  );
  const uploaded = await upload(base, owner, "still-report");
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  const sourceId = uploaded.json().id;
  const path = base + "/pdfs/" + sourceId;
  const payload = {
    idempotencyKey: "pdf-still",
    documentSha256,
    page: 1,
    title: "Caption",
    credit: "Credit",
    crop: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
  };
  const submit = (actor = owner, body: unknown = payload) =>
    cloud.inject({
      method: "POST",
      url: path + "/stills",
      headers: auth(actor),
      payload: body as object,
    });
  expect((await submit(viewer)).statusCode).toBe(403);
  expect(
    (await submit(owner, { ...payload, documentSha256: "0".repeat(64) }))
      .statusCode,
  ).toBe(409);
  expect((await submit(owner, { ...payload, page: 4 })).statusCode).toBe(409);
  expect(
    (await submit(owner, { ...payload, bytes: "forged" })).statusCode,
  ).toBe(400);
  await database.exec(`
    CREATE FUNCTION reject_pdf_still_asset() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'reject still asset'; END;
    $$;
    CREATE TRIGGER reject_pdf_still_asset BEFORE INSERT ON library_still_assets
      FOR EACH ROW EXECUTE FUNCTION reject_pdf_still_asset();
  `);
  try {
    expect((await submit()).statusCode).toBe(500);
    expect(await pageRows(sourceId)).toEqual([]);
    expect(
      (
        await database.query(
          "SELECT id FROM library_items WHERE source_id=$1",
          [sourceId],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await database.exec(
      "DROP TRIGGER reject_pdf_still_asset ON library_still_assets; DROP FUNCTION reject_pdf_still_asset()",
    );
  }
  const saved = await submit();
  expect(saved.statusCode, saved.body).toBe(201);
  const item = saved.json();
  expect(item).toMatchObject({
    sourceId,
    kind: "still",
    content: { title: "Caption", credit: "Credit" },
  });
  expect((await submit()).json().id).toBe(item.id);
  expect((await submit(owner, { ...payload, page: 2 })).statusCode).toBe(409);
  expect(await pageRows(sourceId)).toHaveLength(1);
  // A caption is optional; the same request again is the same still.
  const { title: _title, ...untitled } = { ...payload, idempotencyKey: "bare" };
  const bare = await submit(owner, untitled);
  expect(bare.statusCode, bare.body).toBe(201);
  expect(bare.json().content).toEqual({ credit: "Credit" });
  expect((await submit(owner, untitled)).json().id).toBe(bare.json().id);
  expect(
    (await submit(owner, { ...untitled, title: "Later" })).statusCode,
  ).toBe(409);
  const manifest = await cloud.inject({
    url: base + "/stills/" + item.id + "/assets",
    headers: auth(viewer),
  });
  expect(manifest.statusCode, manifest.body).toBe(200);
  const page = (await pageRows(sourceId))[0]!;
  expect(manifest.json().provenance).toMatchObject({
    kind: "pdf_page_crop",
    pdfPage: { page: 1, documentSha256 },
    inputSha256: page.sha256,
    crop: payload.crop,
  });
}, 30_000);

it("removes only confirmed unused stalled PDFs, retaining shared or captured evidence", async () => {
  const owner = await user("Remove PDF owner");
  const viewer = await user("Remove PDF viewer");
  const base = await project(owner);
  await inviteAndAcceptHttpFixtureMember(
    fixtureHttpRequest(cloud, auth(owner)),
    fixtureHttpRequest(cloud, auth(viewer)),
    base,
    "viewer",
  );
  const created = await upload(base, owner, "remove-pdf");
  expect(created.statusCode, created.body).toBe(201);
  const id = created.json().id;
  const path = base + "/pdfs/" + id;
  const body = { confirmed: true, documentSha256, expectedVersion: 1 };
  const remove = (actor = owner, payload: unknown = body) =>
    cloud.inject({
      method: "POST",
      url: path + "/remove-unused",
      headers: auth(actor),
      payload: payload as object,
    });
  expect((await remove()).statusCode).toBe(409);
  await database.query(
    "UPDATE library_pdf_preparation SET queued_at=clock_timestamp()-interval '61 seconds' WHERE source_id=$1",
    [id],
  );
  expect((await remove(viewer)).statusCode).toBe(403);
  expect((await remove(owner, { ...body, confirmed: false })).statusCode).toBe(
    400,
  );
  expect(
    (await remove(owner, { ...body, documentSha256: "0".repeat(64) }))
      .statusCode,
  ).toBe(409);
  const saved = await remove();
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json()).toEqual({ sourceId: id });
  expect(
    (
      await database.query(
        "SELECT 1 FROM library_pdf_preparation WHERE source_id=$1",
        [id],
      )
    ).rows,
  ).toEqual([]);
  const used = await upload(base, owner, "used-pdf");
  const usedId = used.json().id;
  const usedPath = base + "/pdfs/" + usedId;
  expect(
    (await capture(usedPath, owner, quoteRequest("kept-quote"))).statusCode,
  ).toBe(201);
  await database.query(
    "UPDATE library_pdf_preparation SET queued_at=clock_timestamp()-interval '61 seconds' WHERE source_id=$1",
    [usedId],
  );
  expect(
    (
      await cloud.inject({
        method: "POST",
        url: usedPath + "/remove-unused",
        headers: auth(owner),
        payload: body,
      })
    ).statusCode,
  ).toBe(409);
  expect((await picture(usedPath, owner)).statusCode).toBe(200);
}, 30_000);
