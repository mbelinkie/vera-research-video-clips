import { createHash, randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import {
  CreateSourceRequestSchema,
  CreateItemRequestSchema,
} from "@research-video/contracts";
import type { PGlite } from "@electric-sql/pglite";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { SharedProjectCatalog } from "./index.ts";
import { CatalogNotFoundError } from "./catalog-errors.ts";
import {
  MemoryTranscriptObjectStore,
  type StoredObject,
} from "@research-video/storage";
import {
  keepStillAssets,
  verifiedStillObject,
  insertStillAssets,
  readStillManifest,
  readStillObject,
  StillBytesUnavailable,
  type StillImages,
} from "./library-still-assets.ts";

const images: StillImages = {
  original: {
    bytes: Uint8Array.of(1, 2, 3),
    mimeType: "image/png",
    width: 4,
    height: 2,
  },
  display: {
    bytes: Uint8Array.of(4, 5),
    mimeType: "image/webp",
    width: 4,
    height: 2,
  },
  thumbnail: {
    bytes: Uint8Array.of(6),
    mimeType: "image/webp",
    width: 2,
    height: 1,
  },
};

it("rejects unsafe still key components before any store access", async () => {
  const store = new MemoryTranscriptObjectStore();
  const put = vi.spyOn(store, "put");
  const get = vi.spyOn(store, "get");
  const id = randomUUID();
  for (const bad of [
    "../escape",
    "a/b",
    "a\0b",
    "a\\b",
    "..",
    "",
    "ordinary",
  ]) {
    await expect(keepStillAssets(store, bad, id, images)).rejects.toThrow();
    await expect(keepStillAssets(store, id, bad, images)).rejects.toThrow();
  }
  expect(put).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  expect(await store.list("")).toEqual([]);
});

const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
it("uses the existing lowercase key format and isolates projects, items, roles and immutable versions", async () => {
  const store = new MemoryTranscriptObjectStore();
  const project = randomUUID(),
    item = randomUUID();
  const refs = await keepStillAssets(
    store,
    project.toUpperCase(),
    item.toUpperCase(),
    images,
  );
  expect(refs.map((r) => r.role)).toEqual(["original", "display", "thumbnail"]);
  const again = await keepStillAssets(store, project, item, images);
  const foreign = await keepStillAssets(store, randomUUID(), item, images);
  const other = await keepStillAssets(store, project, randomUUID(), images);
  for (const [i, { role, key, asset }] of refs.entries()) {
    const expected = images[role];
    expect(key).toBe(
      `projects/${project}/library/stills/${item}/${role}/${sha(expected.bytes)}`,
    );
    expect(asset).toEqual({
      versionId: expect.any(String),
      sha256: sha(expected.bytes),
      byteCount: expected.bytes.length,
      mimeType: expected.mimeType,
      width: expected.width,
      height: expected.height,
    });
    expect(again[i]!.key).toBe(key);
    expect(again[i]!.asset.versionId).not.toBe(asset.versionId);
    expect(foreign[i]!.key).not.toBe(key);
    expect(other[i]!.key).not.toBe(key);
    const bytes = Uint8Array.of(99);
    await store.put({
      key,
      bytes,
      contentType: expected.mimeType,
      sha256: sha(bytes),
    });
    expect((await verifiedStillObject(store, key, asset)).bytes).toEqual(
      expected.bytes,
    );
    await store.deleteVersion(key, asset.versionId);
    await expect(verifiedStillObject(store, key, asset)).rejects.toMatchObject({
      code: "still_bytes_unavailable",
      statusCode: 503,
    });
  }
});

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
it.each(faults)("refuses %s in a pinned still read", async (_name, corrupt) => {
  const store = new MemoryTranscriptObjectStore();
  const [ref] = await keepStillAssets(
    store,
    randomUUID(),
    randomUUID(),
    images,
  );
  const actual = await store.get(ref!.key, ref!.asset.versionId);
  vi.spyOn(store, "get").mockResolvedValueOnce(corrupt(actual!));
  await expect(
    verifiedStillObject(store, ref!.key, ref!.asset),
  ).rejects.toBeInstanceOf(StillBytesUnavailable);
  expect(await store.get(ref!.key, ref!.asset.versionId)).toEqual(actual);
});

it("fails closed on put or pinned-get errors during retention", async () => {
  const store = new MemoryTranscriptObjectStore();
  const project = randomUUID(),
    item = randomUUID();
  const put = vi
    .spyOn(store, "put")
    .mockRejectedValueOnce(new Error("synthetic put failure"));
  await expect(
    keepStillAssets(store, project, item, images),
  ).rejects.toBeInstanceOf(StillBytesUnavailable);
  put.mockRestore();
  const get = vi
    .spyOn(store, "get")
    .mockRejectedValueOnce(new Error("synthetic read failure"));
  await expect(
    keepStillAssets(store, project, item, images),
  ).rejects.toBeInstanceOf(StillBytesUnavailable);
  get.mockRestore();
  const [ref] = await keepStillAssets(store, project, item, images);
  vi.spyOn(store, "get").mockRejectedValueOnce(
    new Error("synthetic read failure"),
  );
  await expect(
    verifiedStillObject(store, ref!.key, ref!.asset),
  ).rejects.toBeInstanceOf(StillBytesUnavailable);
});

it("removes what it stored when a later picture is refused", async () => {
  const store = new MemoryTranscriptObjectStore();
  const put = store.put.bind(store);
  let stored = 0;
  vi.spyOn(store, "put").mockImplementation(async (input) => {
    if (stored++) throw new Error("synthetic storage limit");
    return put(input);
  });
  await expect(
    keepStillAssets(store, randomUUID(), randomUUID(), images),
  ).rejects.toBeInstanceOf(StillBytesUnavailable);
  expect(stored).toBe(2);
  expect(await store.list("")).toEqual([]);
});

let database: PGlite | undefined;
afterAll(async () => {
  await database?.close();
});
it("inserts complete manifests on real catalog rows, reads pinned bytes and rejects foreign, incomplete or corrupt rows", async () => {
  const db = (database = await createMigratedCloudTestDatabase());
  const store = new MemoryTranscriptObjectStore();
  const catalog = new SharedProjectCatalog(db, store);
  const actor = {
    userId: randomUUID(),
    externalSubject: "fixture:still-assets",
  };
  await catalog.registerUser(actor, "Still Assets");
  const a = await catalog.createProject(actor, { name: "Still A" });
  const b = await catalog.createProject(actor, { name: "Still B" });
  const seed = async (project: string) => {
    const source = await catalog.library.createSource(
      actor,
      project,
      CreateSourceRequestSchema.parse({
        kind: "web_page",
        bibliography: {
          url: { value: "https://example.test/still", state: "confirmed" },
        },
      }),
    );
    return catalog.library.createItem(
      actor,
      project,
      CreateItemRequestSchema.parse({
        kind: "still",
        sourceId: source.id,
        content: { title: "Fixture still" },
      }),
    );
  };
  const item = await seed(a.id),
    foreignItem = await seed(b.id);
  await expect(readStillManifest(db, a.id, item.id)).rejects.toBeInstanceOf(
    CatalogNotFoundError,
  );
  const refs = await keepStillAssets(store, a.id, item.id, images);
  const provenance = {
    kind: "file" as const,
    inputSha256: sha(images.original.bytes),
    altText: "Fixture",
  };
  await db.transaction((tx) =>
    insertStillAssets(tx, a.id, item.id, refs, provenance),
  );
  const manifest = await readStillManifest(db, a.id, item.id);
  expect(manifest).toEqual({
    assets: Object.fromEntries(refs.map((r) => [r.role, r.asset])),
    provenance,
  });
  await expect(readStillManifest(db, b.id, item.id)).rejects.toBeInstanceOf(
    CatalogNotFoundError,
  );
  await expect(
    readStillManifest(db, a.id, foreignItem.id),
  ).rejects.toBeInstanceOf(CatalogNotFoundError);
  await expect(
    readStillObject(db, store, b.id, item.id, "original"),
  ).rejects.toBeInstanceOf(CatalogNotFoundError);
  const newer = await keepStillAssets(store, a.id, item.id, images);
  for (const ref of refs) {
    const asset = images[ref.role];
    expect(await readStillObject(db, store, a.id, item.id, ref.role)).toEqual({
      key: ref.key,
      versionId: ref.asset.versionId,
      bytes: asset.bytes,
      contentType: asset.mimeType,
      sha256: sha(asset.bytes),
      provenance,
    });
  }
  const original = refs[0]!;
  const foreign = await keepStillAssets(store, b.id, foreignItem.id, images);
  await db.query(
    "UPDATE library_still_assets SET object_key=$1,object_version_id=$2 WHERE project_id=$3 AND item_id=$4 AND role='original'",
    [foreign[0]!.key, foreign[0]!.asset.versionId, a.id, item.id],
  );
  const get = vi.spyOn(store, "get");
  await expect(
    readStillObject(db, store, a.id, item.id, "original"),
  ).rejects.toBeInstanceOf(StillBytesUnavailable);
  expect(get).not.toHaveBeenCalled();
  get.mockRestore();
  await db.query(
    "UPDATE library_still_assets SET object_key=$1,object_version_id=$2 WHERE project_id=$3 AND item_id=$4 AND role='original'",
    [original.key, original.asset.versionId, a.id, item.id],
  );
  await store.deleteVersion(original.key, original.asset.versionId);
  expect(
    await store.get(original.key, newer[0]!.asset.versionId),
  ).toBeDefined();
  await expect(
    readStillObject(db, store, a.id, item.id, "original"),
  ).rejects.toBeInstanceOf(StillBytesUnavailable);
  await db.query(
    "UPDATE library_still_assets SET provenance='{}'::jsonb WHERE project_id=$1 AND item_id=$2 AND role='original'",
    [a.id, item.id],
  );
  await expect(readStillManifest(db, a.id, item.id)).rejects.toBeInstanceOf(
    StillBytesUnavailable,
  );
  await db.query(
    "UPDATE library_still_assets SET provenance=$1::jsonb WHERE project_id=$2 AND item_id=$3 AND role='original'",
    [JSON.stringify(provenance), a.id, item.id],
  );
  await db.query(
    "DELETE FROM library_still_assets WHERE project_id=$1 AND item_id=$2 AND role='thumbnail'",
    [a.id, item.id],
  );
  await expect(readStillManifest(db, a.id, item.id)).rejects.toBeInstanceOf(
    StillBytesUnavailable,
  );
});
