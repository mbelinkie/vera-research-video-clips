import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  SharedProjectCatalog,
  type VerifiedSavedPage,
} from "@research-video/catalog";
import {
  CreateSourceRequestSchema,
  ExtensionCaptureRequestSchema,
  type SavedPageRequest,
} from "@research-video/contracts";
import { registeredPdfPictureSize } from "@research-video/contracts/pdf-picture-sizing";
import { pdfProcessor } from "@research-video/media/pdf-documents";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../fixtures/migrated-cloud-database.ts";
import {
  copyProjectPictures,
  copySavedPages,
  readProjectLibrary,
} from "../../scripts/pilot-host/project-export.ts";
import { pdfFixture } from "../fixtures/pdf-document.ts";
import { savedPageRequest } from "../fixtures/saved-page.ts";

// #291: quotes from saved web pages and PDFs keep their own evidence in the
// project they are imported into, whatever happens to the original afterwards.
const url = "https://example.test/article";
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const raster = (value: number) => ({
  bytes: Uint8Array.of(value, 2, 3, 4),
  mimeType: "image/png" as const,
  width: 4,
  height: 2,
  normalizedRectangles: [],
  pixelRectangles: [],
});
const verified = (body: SavedPageRequest): VerifiedSavedPage => ({
  ...body,
  strips: body.strips.map(({ top, height, data }, index) => ({
    top,
    height,
    mimeType: index === 1 ? "image/jpeg" : "image/png",
    bytes: Buffer.from(data, "base64"),
  })),
});
const actor = { userId: randomUUID(), externalSubject: "fixture:291-quotes" };

let db: Awaited<ReturnType<typeof createMigratedCloudTestDatabase>>;
let store: MemoryTranscriptObjectStore;
let catalog: SharedProjectCatalog;
let origin: string;
let target: string;

beforeEach(async () => {
  db = await createMigratedCloudTestDatabase();
  store = new MemoryTranscriptObjectStore();
  catalog = new SharedProjectCatalog(db, store);
  await catalog.registerUser(actor, "Importer");
  origin = (await catalog.createProject(actor, { name: "Origin" })).id;
  target = (await catalog.createProject(actor, { name: "Target" })).id;
}, 30_000);
afterEach(() => db.close());

/** One save from Chrome: page pictures, the long page and a quote from it. */
async function savePage(shade: number, words: { start: number; end: number }) {
  const { captureId, sourceId } = await catalog.library.createExtensionCapture(
    actor,
    origin,
    ExtensionCaptureRequestSchema.parse({
      kind: "page",
      requestId: randomUUID(),
      url,
      metadata: { title: "Article" },
    }),
    { top: raster(shade) },
  );
  const body = await savedPageRequest(shade);
  const page = await catalog.library.saveSavedPage(
    actor,
    origin,
    captureId,
    verified(body),
  );
  const quote = await catalog.library.captureSavedPageQuote(
    actor,
    origin,
    page.id,
    { idempotencyKey: randomUUID(), words, notes: "", topics: [] },
  );
  return { captureId, sourceId, body, page, quote, words };
}

const importItems = (items: { id: string; version: number }[]) =>
  catalog.importLibrary(actor, target, {
    originProjectId: origin,
    operationId: randomUUID(),
    items: items.map(({ id, version }) => ({ itemId: id, version })),
  });
const importOne = async (item: { id: string; version: number }) => {
  const receipt = await importItems([item]);
  expect(receipt).toMatchObject({ imported: 1, skipped: 0 });
  return catalog.library.getItem(actor, target, receipt.items[0]!.targetItemId);
};
const deleteOrigin = () =>
  db.query("DELETE FROM projects WHERE id=$1", [origin]);

async function expectSavedPageQuote(
  itemId: string,
  { body, page, words }: Awaited<ReturnType<typeof savePage>>,
) {
  const link = await catalog.library.getSavedPageQuote(actor, target, itemId);
  expect(link).toMatchObject({ itemId, words });
  const copy = link!.savedPageId;
  expect(copy).not.toBe(page.id);
  expect(
    (await catalog.library.getSavedPageWords(actor, target, copy)).text.words,
  ).toEqual(body.words);
  for (const [index, strip] of body.strips.entries())
    expect(
      Buffer.from(
        (await catalog.library.getSavedPageStrip(actor, target, copy, index))
          .bytes,
      ).toString("base64"),
    ).toBe(strip.data);
  return copy;
}

it("imports another quote after the page is saved again in the origin", async () => {
  const first = await savePage(10, { start: 0, end: 1 });
  const imported = await importOne(first.quote);
  const pictures = () =>
    db.query(
      `SELECT c.capture_id,a.role,a.revision_id,a.sha256,a.object_version_id
       FROM extension_captures c JOIN extension_capture_assets a
         ON a.project_id=c.project_id AND a.capture_id=c.capture_id
       WHERE c.project_id=$1 AND c.item_id IS NULL ORDER BY 1,2`,
      [target],
    );
  const before = {
    source: await catalog.library.getSource(actor, target, imported.sourceId),
    pictures: (await pictures()).rows,
  };
  expect(before.pictures).toHaveLength(1);

  // Saved again: the same article in the origin, now with other pictures.
  const second = await savePage(60, { start: 3, end: 4 });
  expect(second.sourceId).toBe(first.sourceId);
  expect(second.captureId).not.toBe(first.captureId);
  const again = await importOne(second.quote);

  // The target keeps its one article and that article's pictures.
  expect(again.sourceId).toBe(imported.sourceId);
  expect({
    source: await catalog.library.getSource(actor, target, imported.sourceId),
    pictures: (await pictures()).rows,
  }).toEqual(before);
  // Each quote keeps the page it was selected on, without the origin.
  await deleteOrigin();
  const firstCopy = await expectSavedPageQuote(imported.id, first);
  const secondCopy = await expectSavedPageQuote(again.id, second);
  expect(secondCopy).not.toBe(firstCopy);
}, 30_000);

it("copies a saved page once per article, also after the target changes the article's address", async () => {
  const saved = await savePage(10, { start: 0, end: 1 });
  const imported = await importOne(saved.quote);
  const more = async (start: number, end: number) => {
    const words = { start, end };
    const quote = await catalog.library.captureSavedPageQuote(
      actor,
      origin,
      saved.page.id,
      { idempotencyKey: randomUUID(), words, notes: "", topics: [] },
    );
    return { ...saved, quote, words };
  };
  const same = await more(3, 4);
  const sameCopy = await importOne(same.quote);
  const copy = await expectSavedPageQuote(imported.id, saved);
  expect(await expectSavedPageQuote(sameCopy.id, same)).toBe(copy);

  const source = await catalog.library.getSource(
    actor,
    target,
    imported.sourceId,
  );
  await catalog.library.updateSource(actor, target, source.id, {
    expectedVersion: source.version,
    bibliography: {
      url: { value: "https://example.test/moved", state: "confirmed" },
    },
  });
  const later = await more(5, 6);
  const laterCopy = await importOne(later.quote);
  expect(laterCopy.sourceId).not.toBe(source.id);
  expect(await expectSavedPageQuote(laterCopy.id, later)).not.toBe(copy);
  expect(await expectSavedPageQuote(imported.id, saved)).toBe(copy);
}, 30_000);

it("keeps a PDF quote's exact page and file after the origin is deleted", async () => {
  const bytes = pdfFixture(undefined, false, undefined, undefined, "letter");
  const pdf = await catalog.library.publishPdf(
    actor,
    origin,
    CreateSourceRequestSchema.parse({
      kind: "pdf",
      idempotencyKey: "pdf",
      bibliography: {},
      details: { pageCount: 3 },
    }),
    3,
    bytes,
  );
  const capture = (text: string, x: number) =>
    catalog.library.capturePdfQuote(
      actor,
      origin,
      pdf.id,
      {
        idempotencyKey: text,
        documentSha256: sha(bytes),
        content: {
          text,
          highlight: {
            page: 1,
            rectangles: [{ x, y: 0.1, width: 0.3, height: 0.1 }],
          },
        },
        notes: "",
        topics: [],
      },
      (file, page) => pdfProcessor.renderPage(file, page),
      // The fixture's first page is an uncropped, unrotated letter page.
      async () => {
        const picture = registeredPdfPictureSize(612, 792)!;
        return {
          width: 612,
          height: 792,
          rasterWidth: picture.width,
          rasterHeight: picture.height,
        };
      },
    );
  const represent = (project: string, item: { id: string; sourceId: string }) =>
    catalog.library.getPdfQuoteRepresentation(actor, project, item.id, {
      sourceId: item.sourceId,
    });
  const quote = await capture("The record includes", 0.1);
  const original = await represent(origin, quote);
  const imported = await importOne(quote);
  const other = await importOne(await capture("the first finding", 0.4));
  // The same file is one source in the target, not one for each quote.
  expect(imported.sourceId).not.toBe(pdf.id);
  expect(other.sourceId).toBe(imported.sourceId);

  await deleteOrigin();
  for (const item of [imported, other]) {
    const copy = await represent(target, item);
    expect(Buffer.from(copy.original.bytes)).toEqual(Buffer.from(bytes));
    expect(copy.manifest.source).toMatchObject({
      researchProjectId: target,
      sourceId: item.sourceId,
      pageId: item.id,
      rasterDigest: original.manifest.source.rasterDigest,
    });
    expect(copy.manifest.pdf.digest).toBe(original.manifest.pdf.digest);
    expect(copy.manifest.pdf.artifactId).not.toBe(
      original.manifest.pdf.artifactId,
    );
  }
  expect(imported.content).toEqual(quote.content);
}, 60_000);

it("exports a project holding imported browser pictures and saved pages", async () => {
  const saved = await savePage(10, { start: 0, end: 1 });
  await savePage(60, { start: 0, end: 1 });
  const captured = await catalog.library.createExtensionCapture(
    actor,
    origin,
    ExtensionCaptureRequestSchema.parse({
      kind: "quote",
      requestId: randomUUID(),
      url,
      metadata: { title: "Article" },
      quote: { text: "Selected passage" },
    }),
    { passage: raster(3) },
  );
  const quote = await catalog.library.getItem(actor, origin, captured.itemId!);
  await importItems([quote, saved.quote]);
  // The article still shows its newest page picture, not the first one copied.
  const copy = (
    await db.query<{ id: string }>(
      "SELECT id FROM library_sources WHERE project_id=$1",
      [target],
    )
  ).rows[0]!.id;
  const top = await catalog.library.getTopExtensionCaptureForSource(
    actor,
    target,
    copy,
  );
  expect(top!.assets[0]!.sha256).toBe(sha(raster(60).bytes));

  await deleteOrigin();
  const snapshot = await readProjectLibrary(db, target);
  const files = new Map<string, string | Uint8Array>();
  const write = async (path: string, bytes: string | Uint8Array) => {
    files.set(path, bytes);
  };
  const { pictures } = await copyProjectPictures(db, store, snapshot, write);
  expect(
    pictures.map(({ role, sha256 }) => `${role} ${sha256}`).sort(),
  ).toEqual(
    [
      `passage ${sha(raster(3).bytes)}`,
      `top ${sha(raster(10).bytes)}`,
      `top ${sha(raster(60).bytes)}`,
    ].sort(),
  );
  const pages = await copySavedPages(
    db,
    store,
    snapshot,
    write,
    async () => undefined,
  );
  expect(pages).toMatchObject({ count: 1 });
  expect(pages.pictures).toHaveLength(saved.body.strips.length);
  expect(files.size).toBeGreaterThan(pictures.length + pages.pictures.length);
}, 30_000);
