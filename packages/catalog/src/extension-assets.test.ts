import { createHash, randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { ExtensionCaptureRequestSchema } from "@research-video/contracts";
import type { PGlite } from "@electric-sql/pglite";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { SharedProjectCatalog } from "./index.ts";
import { CatalogNotFoundError } from "./catalog-errors.ts";
import {
  MemoryTranscriptObjectStore,
  type StoredObject,
} from "@research-video/storage";
import {
  extensionCaptureFingerprint,
  extensionCaptureObjectKey,
  keepExtensionCaptureAssets,
  insertExtensionCaptureAssets,
  readExtensionCaptureReceipt,
  readExtensionCaptureAsset,
  ExtensionCaptureAssetUnavailable,
  type ExtensionCaptureRaster,
} from "./extension-assets.ts";

const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const project = "a1234567-1234-4567-8123-123456789abc";
const capture = "b1234567-1234-4567-8123-123456789abc";
const top = {
  bytes: Uint8Array.of(1, 2, 3, 4),
  mimeType: "image/png" as const,
  width: 4,
  height: 2,
  normalizedRectangles: [],
  pixelRectangles: [],
};
const digest = sha(top.bytes);

it("rejects crafted ID components before making a capture key", () => {
  for (const bad of [
    "../escape",
    "..",
    "a/b",
    "a\\b",
    "a\0b",
    "",
    "ordinary",
  ]) {
    expect(
      () => extensionCaptureObjectKey(bad, capture, "top", digest),
      bad,
    ).toThrow();
    expect(
      () => extensionCaptureObjectKey(project, bad, "top", digest),
      bad,
    ).toThrow();
  }
});

it("rejects invalid capture IDs before store access", async () => {
  const store = new MemoryTranscriptObjectStore();
  const get = vi.spyOn(store, "get");
  const put = vi.spyOn(store, "put");
  for (const bad of [
    "../escape",
    "..",
    "a/b",
    "a\\b",
    "a\0b",
    "",
    "ordinary",
  ]) {
    await expect(
      keepExtensionCaptureAssets(store, bad, capture, { top }),
    ).rejects.toThrow();
    await expect(
      keepExtensionCaptureAssets(store, project, bad, { top }),
    ).rejects.toThrow();
  }
  expect(get).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
});

it("preserves the valid key format and separates project, capture, role and checksum", () => {
  const key = extensionCaptureObjectKey(project, capture, "top", digest);
  expect(key).toBe(
    `projects/${project}/extension-captures/${capture}/top/${digest}`,
  );
  expect(
    extensionCaptureObjectKey(
      project.toUpperCase(),
      capture.toUpperCase(),
      "top",
      digest,
    ),
  ).toBe(key);
  expect(
    extensionCaptureObjectKey(randomUUID(), capture, "top", digest),
  ).not.toBe(key);
  expect(
    extensionCaptureObjectKey(project, randomUUID(), "top", digest),
  ).not.toBe(key);
  expect(
    extensionCaptureObjectKey(project, capture, "passage", digest),
  ).not.toBe(key);
  expect(
    extensionCaptureObjectKey(project, capture, "top", "a".repeat(64)),
  ).not.toBe(key);
  expect(() =>
    extensionCaptureObjectKey(project, capture, "top", "../escape"),
  ).toThrow();
  // Protect the runtime boundary, not just the TypeScript union.
  expect(() =>
    extensionCaptureObjectKey(project, capture, "../escape" as "top", digest),
  ).toThrow();
});

const url = "https://example.test/article?utm_source=fixture";
const request = ExtensionCaptureRequestSchema.parse({
  kind: "quote",
  requestId: capture,
  url,
  metadata: { title: "Fixture" },
  quote: { text: "  exact\ntext  " },
});
it("fingerprints the exact parsed request without changing retry identity", () => {
  expect(extensionCaptureFingerprint(request)).toBe(
    sha(Buffer.from(JSON.stringify(request))),
  );
  expect(extensionCaptureFingerprint(structuredClone(request))).toBe(
    extensionCaptureFingerprint(request),
  );
  for (const changed of [
    { ...request, notes: "changed" },
    { ...request, requestId: randomUUID() },
    { ...request, quote: { text: "exact text" } },
  ]) {
    expect(
      extensionCaptureFingerprint(ExtensionCaptureRequestSchema.parse(changed)),
    ).not.toBe(extensionCaptureFingerprint(request));
  }
});

const passage: ExtensionCaptureRaster = {
  bytes: Uint8Array.of(5, 6, 7, 8),
  mimeType: "image/png",
  width: 8,
  height: 4,
  normalizedRectangles: [{ x: 0.25, y: 0, width: 0.5, height: 1 }],
  pixelRectangles: [{ x: 2, y: 0, width: 4, height: 4 }],
};
const faults: [string, (object: StoredObject) => StoredObject | undefined][] = [
  ["missing", () => undefined],
  ["key", (o) => ({ ...o, key: o.key + "/other" })],
  ["version", (o) => ({ ...o, versionId: randomUUID() })],
  ["MIME", (o) => ({ ...o, contentType: "image/jpeg" })],
  ["digest", (o) => ({ ...o, sha256: "a".repeat(64) })],
  ["length", (o) => ({ ...o, bytes: Uint8Array.of(1) })],
  [
    "same-length corruption",
    (o) => ({ ...o, bytes: Uint8Array.from(o.bytes, (b) => b ^ 0xff) }),
  ],
];

it("keeps optional roles, reuses exact checksum-addressed versions and verifies the provisional result", async () => {
  const store = new MemoryTranscriptObjectStore();
  const put = vi.spyOn(store, "put");
  const get = vi.spyOn(store, "get");
  expect(await keepExtensionCaptureAssets(store, project, capture, {})).toEqual(
    [],
  );
  expect(get).not.toHaveBeenCalled();
  const first = await keepExtensionCaptureAssets(store, project, capture, {
    top,
    passage,
  });
  expect(first.map((r) => r.role)).toEqual(["top", "passage"]);
  expect(first.map((r) => r.stored.bytes)).toEqual([top.bytes, passage.bytes]);
  expect(
    await keepExtensionCaptureAssets(store, project, capture, { top, passage }),
  ).toEqual(first);
  expect(put).toHaveBeenCalledTimes(2);
  const changed = await keepExtensionCaptureAssets(store, project, capture, {
    top: { ...top, bytes: passage.bytes },
  });
  expect(changed[0]!.key).not.toBe(first[0]!.key);
  expect(await store.get(first[0]!.key, first[0]!.stored.versionId)).toEqual(
    first[0]!.stored,
  );
  const otherStore = new MemoryTranscriptObjectStore();
  const actualPut = otherStore.put.bind(otherStore);
  vi.spyOn(otherStore, "put").mockImplementation(async (input) => ({
    ...(await actualPut(input)),
    sha256: "a".repeat(64),
  }));
  await expect(
    keepExtensionCaptureAssets(otherStore, project, capture, { top }),
  ).rejects.toBeInstanceOf(ExtensionCaptureAssetUnavailable);
});

it.each(faults)(
  "refuses %s on the pinned keep verification",
  async (_name, corrupt) => {
    const store = new MemoryTranscriptObjectStore();
    const [ref] = await keepExtensionCaptureAssets(store, project, capture, {
      top,
    });
    const actualGet = store.get.bind(store);
    vi.spyOn(store, "get").mockImplementation(async (key, version) =>
      version ? corrupt(ref!.stored) : actualGet(key, version),
    );
    await expect(
      keepExtensionCaptureAssets(store, project, capture, { top }),
    ).rejects.toBeInstanceOf(ExtensionCaptureAssetUnavailable);
    expect(await actualGet(ref!.key, ref!.stored.versionId)).toEqual(
      ref!.stored,
    );
  },
);

let database: PGlite | undefined;
afterAll(async () => {
  await database?.close();
});
it("inserts and reads real scoped receipts, pins bytes and fails closed on broken storage or provenance", async () => {
  const db = (database = await createMigratedCloudTestDatabase());
  const store = new MemoryTranscriptObjectStore();
  const catalog = new SharedProjectCatalog(db, store);
  const actor = {
    userId: randomUUID(),
    externalSubject: "fixture:capture-assets",
  };
  await catalog.registerUser(actor, "Capture Assets");
  const a = await catalog.createProject(actor, { name: "Capture A" });
  const b = await catalog.createProject(actor, { name: "Capture B" });
  const pdfUrl = "https://example.test/scope.pdf";
  const keptPdf = await catalog.library.publishPdfWithDisposition(
    actor,
    a.id,
    {
      kind: "pdf",
      idempotencyKey: randomUUID(),
      bibliography: {
        title: { value: "Fixture PDF", state: "automatic" },
        url: { value: pdfUrl, state: "automatic" },
      },
      details: { pageCount: 1 },
    },
    1,
    new TextEncoder().encode("%PDF-1.4\nfixture\n%%EOF"),
  );
  expect(
    await catalog.library.lookupCaptureSource(actor, a.id, "pdf", pdfUrl),
  ).toEqual({ sourceId: keptPdf.source.id, quoteCount: 0 });
  expect(
    await catalog.library.lookupCaptureSource(actor, b.id, "pdf", pdfUrl),
  ).toEqual({ sourceId: null, quoteCount: 0 });

  const receipt = await catalog.library.createExtensionCapture(
    actor,
    a.id,
    request,
    {},
  );
  expect(receipt).toMatchObject({
    captureId: capture,
    kind: "quote",
    pageUrl: url,
    assets: [],
    missingPictures: ["top", "passage"],
  });
  expect(receipt.itemId).toBeDefined();
  expect(await readExtensionCaptureReceipt(db, a.id, capture)).toEqual(receipt);
  await expect(
    readExtensionCaptureReceipt(db, b.id, capture),
  ).rejects.toBeInstanceOf(CatalogNotFoundError);
  await expect(
    readExtensionCaptureAsset(db, store, a.id, capture, "top"),
  ).rejects.toBeInstanceOf(CatalogNotFoundError);
  const foreign = await catalog.library.createExtensionCapture(
    actor,
    b.id,
    request,
    {},
  );
  expect(foreign.sourceId).not.toBe(receipt.sourceId);
  const now = "2026-12-15T00:00:00.000Z";
  const kept = await keepExtensionCaptureAssets(store, a.id, capture, {
    top,
    passage,
  });
  const insert = (refs: typeof kept) =>
    db.transaction((tx) =>
      insertExtensionCaptureAssets(
        tx,
        a.id,
        capture,
        receipt.sourceId,
        receipt.itemId,
        refs,
        url,
        actor.userId,
        now,
      ),
    );
  await insert(kept.slice(0, 1));
  const partial = await readExtensionCaptureReceipt(db, a.id, capture);
  expect(partial.missingPictures).toEqual(["passage"]);
  expect(partial.assets.map((x) => x.role)).toEqual(["top"]);
  await insert(kept.slice(1));
  const full = await readExtensionCaptureReceipt(db, a.id, capture);
  expect(full.missingPictures).toEqual([]);
  expect(full.assets.map((x) => x.role)).toEqual(["passage", "top"]);
  expect(await readExtensionCaptureReceipt(db, b.id, capture)).toEqual(foreign);
  expect(
    await catalog.library.createExtensionCapture(actor, a.id, request, {}),
  ).toEqual(full);
  const audio = await catalog.library.createExtensionCapture(
    actor,
    a.id,
    ExtensionCaptureRequestSchema.parse({
      kind: "audio",
      requestId: randomUUID(),
      url: "https://example.test/audio.mp3",
      pageUrl: url,
      title: "Fixture audio",
    }),
    {},
  );
  expect(await readExtensionCaptureReceipt(db, a.id, audio.captureId)).toEqual(
    audio,
  );
  expect(audio.assets).toEqual([]);
  expect(audio.missingPictures).toEqual([]);
  expect(audio.itemId).toBeUndefined();
  const tagged = ExtensionCaptureRequestSchema.parse({
    kind: "audio",
    requestId: randomUUID(),
    url: "https://example.test/tagged.mp3",
    pageUrl: url,
    title: "Tagged audio",
    topics: ["News", "Editorial"],
  });
  const load = vi.fn(async () => ({
    bytes: Uint8Array.of(5, 6, 7),
    analysis: {
      durationMs: 3000,
      playbackDurationMs: 3000,
      peaks: Array(256).fill(0),
      mimeType: "audio/mpeg" as const,
      origin: { kind: "url" as const },
    },
  }));
  const taggedReceipt = await catalog.library.createExtensionCapture(
    actor,
    a.id,
    tagged,
    {},
    load,
  );
  const keptAudio = await catalog.library.getAudioManifest(
    actor,
    a.id,
    taggedReceipt.sourceId,
  );
  expect(keptAudio.durationMs).toBe(3000);
  const { rows: items } = await db.query<{ id: string }>(
    "SELECT id FROM library_items WHERE project_id=$1 AND source_id=$2 AND kind='audio'",
    [a.id, taggedReceipt.sourceId],
  );
  expect(items).toHaveLength(1);
  expect(
    await catalog.library.getItem(actor, a.id, items[0]!.id),
  ).toMatchObject({
    kind: "audio",
    content: { title: "Tagged audio", startMs: 0, endMs: 3000 },
    topics: ["Editorial", "News"],
  });
  expect(
    await catalog.library.createExtensionCapture(actor, a.id, tagged, {}, load),
  ).toEqual(taggedReceipt);
  expect(load).toHaveBeenCalledOnce();
  await expect(
    catalog.library.createExtensionCapture(
      actor,
      a.id,
      { ...tagged, topics: ["Different"] } as typeof tagged,
      {},
      load,
    ),
  ).rejects.toThrow("already in use");
  expect(load).toHaveBeenCalledOnce();
  for (const ref of kept) {
    const asset = full.assets.find((x) => x.role === ref.role)!;
    expect(asset).toEqual({
      role: ref.role,
      revisionId: expect.any(String),
      versionId: ref.stored.versionId,
      sha256: sha(ref.raster.bytes),
      byteCount: ref.raster.bytes.length,
      mimeType: ref.raster.mimeType,
      width: ref.raster.width,
      height: ref.raster.height,
      normalizedRectangles: ref.raster.normalizedRectangles,
      pixelRectangles: ref.raster.pixelRectangles,
      provenance: {
        kind: "user_supplied",
        source: "browser_extension",
        principal: { principalKind: "user", principalId: actor.userId },
        suppliedAt: now,
        sourceUrlDigest: "sha256:" + sha(Buffer.from(url)),
      },
    });
    const bytes = Uint8Array.of(99);
    await store.put({
      key: ref.key,
      bytes,
      contentType: "image/png",
      sha256: sha(bytes),
    });
    expect(
      await readExtensionCaptureAsset(
        db,
        store,
        a.id,
        capture,
        ref.role,
        asset.revisionId,
      ),
    ).toEqual({ object: ref.stored, receipt: asset });
    expect(
      await readExtensionCaptureAsset(db, store, a.id, capture, ref.role),
    ).toEqual({ object: ref.stored, receipt: asset });
    await expect(
      readExtensionCaptureAsset(
        db,
        store,
        a.id,
        capture,
        ref.role,
        randomUUID(),
      ),
    ).rejects.toBeInstanceOf(CatalogNotFoundError);
    await expect(
      readExtensionCaptureAsset(db, store, b.id, capture, ref.role),
    ).rejects.toBeInstanceOf(CatalogNotFoundError);
  }
  const ref = kept[0]!;
  for (const [_name, corrupt] of faults) {
    const spy = vi
      .spyOn(store, "get")
      .mockResolvedValueOnce(corrupt(ref.stored));
    await expect(
      readExtensionCaptureAsset(db, store, a.id, capture, "top"),
    ).rejects.toBeInstanceOf(ExtensionCaptureAssetUnavailable);
    spy.mockRestore();
  }
  const spy = vi
    .spyOn(store, "get")
    .mockRejectedValueOnce(new Error("synthetic storage failure"));
  await expect(
    readExtensionCaptureAsset(db, store, a.id, capture, "top"),
  ).rejects.toMatchObject({
    code: "extension_capture_asset_unavailable",
    statusCode: 503,
  });
  spy.mockRestore();
  // Even a valid object and matching metadata cannot be read through a foreign key.
  const [foreignRef] = await keepExtensionCaptureAssets(store, b.id, capture, {
    top,
  });
  await db.query(
    "UPDATE extension_capture_assets SET object_key=$1,object_version_id=$2 WHERE project_id=$3 AND capture_id=$4 AND role='top'",
    [foreignRef!.key, foreignRef!.stored.versionId, a.id, capture],
  );
  const foreignGet = vi.spyOn(store, "get");
  await expect(
    readExtensionCaptureAsset(db, store, a.id, capture, "top"),
  ).rejects.toBeInstanceOf(ExtensionCaptureAssetUnavailable);
  expect(foreignGet).not.toHaveBeenCalled();
  foreignGet.mockRestore();
  await db.query(
    "UPDATE extension_capture_assets SET object_key=$1,object_version_id=$2 WHERE project_id=$3 AND capture_id=$4 AND role='top'",
    [ref.key, ref.stored.versionId, a.id, capture],
  );
  await store.deleteVersion(ref.key, ref.stored.versionId);
  await expect(
    readExtensionCaptureAsset(db, store, a.id, capture, "top"),
  ).rejects.toBeInstanceOf(ExtensionCaptureAssetUnavailable);
  await db.query(
    "UPDATE extension_capture_assets SET provenance='{}'::jsonb WHERE project_id=$1 AND capture_id=$2 AND role='top'",
    [a.id, capture],
  );
  await expect(
    readExtensionCaptureReceipt(db, a.id, capture),
  ).rejects.toBeInstanceOf(ExtensionCaptureAssetUnavailable);
});

// A narrow read-boundary fixture isolates the storage failure from SQL.
// The migrated database case above separately proves the actual predicates.
it.each(["foreign key", "store error"])(
  "refuses a %s before returning capture bytes",
  async (fault) => {
    const store = new MemoryTranscriptObjectStore();
    const [ref] = await keepExtensionCaptureAssets(store, project, capture, {
      top,
    });
    const [foreign] = await keepExtensionCaptureAssets(
      store,
      randomUUID(),
      capture,
      { top },
    );
    const row = {
      revision_id: randomUUID(),
      object_key: ref!.key,
      object_version_id: ref!.stored.versionId,
      sha256: ref!.stored.sha256,
      byte_size: top.bytes.length,
      mime_type: top.mimeType,
      width: top.width,
      height: top.height,
      normalized_rectangles: [],
      pixel_rectangles: [],
      provenance: {
        kind: "user_supplied",
        source: "browser_extension",
        principal: { principalKind: "user", principalId: randomUUID() },
        suppliedAt: "2026-12-15T00:00:00.000Z",
        sourceUrlDigest: "sha256:" + digest,
      },
    };
    const session = {
      async query<Row extends Record<string, unknown>>() {
        return { rows: [row as unknown as Row] };
      },
    };
    const spy = vi.spyOn(store, "get");
    if (fault === "store error")
      spy.mockRejectedValueOnce(new Error("storage read failed"));
    else {
      row.object_key = foreign!.key;
      row.object_version_id = foreign!.stored.versionId;
    }
    await expect(
      readExtensionCaptureAsset(session, store, project, capture, "top"),
    ).rejects.toBeInstanceOf(ExtensionCaptureAssetUnavailable);
    if (fault === "foreign key") expect(spy).not.toHaveBeenCalled();
  },
);

it.each(["lookup", "put", "pinned lookup"])(
  "reports a typed capture retention error on %s failure",
  async (fault) => {
    const store = new MemoryTranscriptObjectStore();
    const error = new Error("synthetic storage failure");
    if (fault === "put") vi.spyOn(store, "put").mockRejectedValueOnce(error);
    else if (fault === "lookup")
      vi.spyOn(store, "get").mockRejectedValueOnce(error);
    else {
      const actualGet = store.get.bind(store);
      vi.spyOn(store, "get").mockImplementation(async (key, version) => {
        if (version) throw error;
        return actualGet(key, version);
      });
    }
    await expect(
      keepExtensionCaptureAssets(store, project, capture, { top }),
    ).rejects.toBeInstanceOf(ExtensionCaptureAssetUnavailable);
  },
);
