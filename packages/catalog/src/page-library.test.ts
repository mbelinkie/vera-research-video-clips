import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import {
  CreateSourceRequestSchema,
  CreateItemRequestSchema,
  ItemListQuerySchema,
} from "@research-video/contracts";
import { EditPageRequestSchema } from "@research-video/contracts/page-library";
import { applyPageEdit } from "@research-video/contracts/page-revision";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { SharedProjectCatalog } from "./index.ts";
import {
  appendPageRevision,
  loadPageHistory,
  readPageRaster,
  readPageCaptureMetadata,
} from "./library-pages.ts";

const databases: PGlite[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.close()));
});
const bytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

it("persists exact revisions, isolates legacy items, refuses stale writers, and rolls back publication", async () => {
  const db = await createMigratedCloudTestDatabase();
  databases.push(db);
  const store = new MemoryTranscriptObjectStore();
  const catalog = new SharedProjectCatalog(db, store);
  const owner = { userId: randomUUID(), externalSubject: "fixture:page-owner" };
  const second = {
    userId: randomUUID(),
    externalSubject: "fixture:page-second",
  };
  await catalog.registerUser(owner, "Page Owner", "page_owner");
  await catalog.registerUser(second, "Page Second", "page_second");
  const project = await catalog.createProject(owner, {
    name: "Page fixture",
    kind: "shared",
  });
  await inviteAndAcceptFixtureMember(
    catalog,
    owner,
    project.id,
    second.userId,
    "researcher",
  );
  const lib = catalog.library;
  const source = await lib.createSource(
    owner,
    project.id,
    CreateSourceRequestSchema.parse({
      kind: "web_page",
      bibliography: {
        url: {
          value: "https://example.org/page",
          state: "confirmed",
        },
      },
    }),
  );
  const other = await lib.createSource(
    owner,
    project.id,
    CreateSourceRequestSchema.parse({
      kind: "web_page",
      bibliography: {
        url: { value: "https://example.org/other-page", state: "confirmed" },
      },
    }),
  );
  const quote = await lib.createItem(
    owner,
    project.id,
    CreateItemRequestSchema.parse({
      sourceId: source.id,
      kind: "quote",
      content: { text: "Independent quote" },
    }),
  );
  const raster = {
    bytes,
    width: 1,
    height: 1,
    intendedPageExtent: true as const,
  };
  const capture = await lib.retainPageCapture(
    owner,
    project.id,
    source.id,
    source.version,
    raster,
  );
  const create = {
    capture,
    expectedSourceVersion: source.version,
    idempotencyKey: "create",
  };
  // Display metadata must be independently scoped to the exact retained
  // receipt, even before the revision foreign keys come into play.
  const metadata = await readPageCaptureMetadata(
    db,
    project.id,
    source.id,
    capture,
  );
  expect(metadata).toEqual({
    captureId: capture.captureId,
    confirmedAt: expect.any(String),
  });
  await expect(
    readPageCaptureMetadata(db, randomUUID(), source.id, capture),
  ).rejects.toThrow("not found");
  await expect(
    readPageCaptureMetadata(db, project.id, other.id, capture),
  ).rejects.toThrow("not found");
  for (const wrong of [
    { ...capture, captureId: randomUUID() },
    { ...capture, rasterDigest: "sha256:" + "f".repeat(64) },
    { ...capture, width: 2 },
    { ...capture, height: 2 },
  ]) {
    await expect(
      readPageCaptureMetadata(db, project.id, source.id, wrong),
    ).rejects.toThrow("not found");
  }
  // Check the read boundary separately from the database's revision foreign keys.
  await expect(
    readPageRaster(db, store, project.id, other.id, capture),
  ).rejects.toThrow("not found");
  // Reject mismatched metadata before consulting the object store, independently
  // of the subsequent PNG header check (which also refuses the wrong height).
  const readObject = vi.spyOn(store, "getBounded");
  try {
    const result = await readPageRaster(db, store, project.id, source.id, {
      ...capture,
      height: 2,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(readObject).not.toHaveBeenCalled();
    expect(result).toBeInstanceOf(Error);
    expect(result).toHaveProperty("message", "Page capture identity changed.");
  } finally {
    readObject.mockRestore();
  }
  await expect(
    readPageRaster(db, store, project.id, source.id, {
      ...capture,
      rasterDigest: "sha256:" + "f".repeat(64),
    }),
  ).rejects.toThrow("capture identity");
  await expect(
    lib.createPage(owner, project.id, other.id, {
      ...create,
      idempotencyKey: "wrong-source",
    }),
  ).rejects.toThrow();
  await expect(
    lib.createPage(owner, project.id, source.id, {
      ...create,
      capture: { ...capture, height: 2 },
      idempotencyKey: "wrong-height",
    }),
  ).rejects.toThrow();
  await expect(
    lib.createPage(owner, project.id, source.id, {
      ...create,
      capture: { ...capture, rasterDigest: "sha256:" + "f".repeat(64) },
      idempotencyKey: "wrong-digest",
    }),
  ).rejects.toThrow();
  const first = await lib.createPage(owner, project.id, source.id, create);
  expect(first.revision.groups).toEqual([]);
  expect(await lib.createPage(owner, project.id, source.id, create)).toEqual(
    first,
  );
  await expect(
    lib.createPage(owner, project.id, source.id, {
      ...create,
      idempotencyKey: "duplicate",
    }),
  ).rejects.toThrow();
  await expect(
    db.query(
      "INSERT INTO library_items(id,project_id,source_id,kind,content,created_by) VALUES($1,$2,$3,'page','{}',$4)",
      [randomUUID(), project.id, source.id, owner.userId],
    ),
  ).rejects.toThrow();
  expect(
    await lib.listItems(
      owner,
      project.id,
      ItemListQuerySchema.parse({ limit: 1 }),
    ),
  ).toEqual([quote]);
  await expect(lib.getItem(owner, project.id, first.id)).rejects.toThrow();
  expect(await lib.listPages(owner, project.id, {})).toEqual([first]);
  const edit = EditPageRequestSchema.parse({
    expected: first.head,
    idempotencyKey: "edit",
    edit: { kind: "add_group", groupId: randomUUID(), name: "First" },
  });
  const stale = EditPageRequestSchema.parse({
    expected: first.head,
    idempotencyKey: "stale",
    edit: { kind: "add_group", groupId: randomUUID(), name: "Second" },
  });
  const candidate = applyPageEdit(
    await loadPageHistory(db, project.id, first.id),
    first.head,
    edit.edit,
    new Date().toISOString(),
  );
  if (!candidate.ok) throw Error(candidate.reason);
  await expect(
    db.transaction((tx) =>
      appendPageRevision(
        tx,
        project.id,
        { ...first.head, revisionHash: "sha256:" + "f".repeat(64) },
        candidate.revision,
      ),
    ),
  ).rejects.toThrow("Page head changed");
  expect(await lib.getPage(owner, project.id, first.id)).toEqual(first);
  const next = await lib.editPage(owner, project.id, first.id, edit);
  await expect(
    lib.editPage(second, project.id, first.id, stale),
  ).rejects.toThrow("stale_head");
  await expect(
    lib.editPage(second, project.id, first.id, {
      ...stale,
      expected: { revision: 2, revisionHash: first.head.revisionHash },
    }),
  ).rejects.toThrow("stale_head");
  expect(await lib.editPage(owner, project.id, first.id, edit)).toEqual(next);
  await expect(
    lib.editPage(owner, project.id, first.id, {
      ...stale,
      idempotencyKey: edit.idempotencyKey,
    }),
  ).rejects.toThrow("Idempotency");
  const undo = EditPageRequestSchema.parse({
    expected: next.head,
    idempotencyKey: "undo",
    edit: {
      kind: "restore_revision",
      revision: 1,
      revisionHash: first.head.revisionHash,
    },
  });
  // Fail after the revision and head have been written, before the receipt.
  await db.exec(
    "ALTER TABLE library_page_receipts ADD CHECK (retry_key <> 'undo')",
  );
  await expect(
    lib.editPage(owner, project.id, first.id, undo),
  ).rejects.toThrow();
  expect(await lib.getPage(owner, project.id, first.id)).toEqual(next);
  expect(
    (
      await db.query(
        "SELECT revision FROM library_page_revisions ORDER BY revision",
      )
    ).rows,
  ).toHaveLength(2);
  await db.exec(
    "ALTER TABLE library_page_receipts DROP CONSTRAINT library_page_receipts_retry_key_check",
  );
  const restored = await lib.editPage(owner, project.id, first.id, undo);
  expect(restored.head.revision).toBe(3);
  expect(restored.revision.groups).toEqual([]);
  const reopened = new SharedProjectCatalog(db, store).library;
  expect(
    await reopened.getPageRevision(
      owner,
      project.id,
      first.id,
      1,
      first.head.revisionHash,
    ),
  ).toEqual(first.revision);
  expect(
    await reopened.getPageRevision(
      owner,
      project.id,
      first.id,
      2,
      next.head.revisionHash,
    ),
  ).toEqual(next.revision);
  expect(await reopened.getPage(owner, project.id, first.id)).toEqual(restored);
  expect(
    Buffer.from(
      (await reopened.getPageRaster(owner, project.id, first.id, 1)).bytes,
    ),
  ).toEqual(bytes);
  // Corruption of the pinned object must not be masked by its stored metadata.
  const getBounded = store.getBounded.bind(store);
  const corrupt = vi
    .spyOn(store, "getBounded")
    .mockImplementation(async (...args) => {
      const original = await getBounded(...args);
      if (!original) return original;
      const damaged = Uint8Array.from(original.bytes);
      damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
      return { ...original, bytes: damaged };
    });
  try {
    await expect(
      reopened.getPageRaster(owner, project.id, first.id, 1),
    ).rejects.toThrow("Pinned Page raster unavailable");
  } finally {
    corrupt.mockRestore();
  }
  expect(
    Buffer.from(
      (await reopened.getPageRaster(owner, project.id, first.id, 1)).bytes,
    ),
  ).toEqual(bytes);
  await expect(
    reopened.getPageRevision(
      owner,
      project.id,
      first.id,
      1,
      next.head.revisionHash,
    ),
  ).rejects.toThrow();
  // The database itself refuses a head that does not name an exact revision.
  await expect(
    db.query(
      "UPDATE library_page_heads SET revision_hash=$1 WHERE page_id=$2",
      [first.head.revisionHash, first.id],
    ),
  ).rejects.toThrow();
});
