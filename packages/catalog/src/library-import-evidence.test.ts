import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { ExtensionCaptureRequestSchema } from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { SharedProjectCatalog } from "./index.ts";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { verifyLibraryImportEvidence } from "../../../tests/fixtures/library-import-evidence.ts";

it("retains exact media and transcript publications without storage I/O during import; preserves target active transcript and supports chained copies", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    await verifyLibraryImportEvidence(db, new MemoryTranscriptObjectStore());
  } finally {
    await db.close();
  }
});

it.each(["none", "different"] as const)(
  "reuses the target article with %s page pictures and preserves the imported quote's own picture",
  async (targetPictures) => {
    const db = await createMigratedCloudTestDatabase();
    try {
      const catalog = new SharedProjectCatalog(
        db,
        new MemoryTranscriptObjectStore(),
      );
      const actor = {
        userId: randomUUID(),
        externalSubject: "fixture:article-import",
      };
      await catalog.registerUser(actor, "Article Importer");
      const origin = (await catalog.createProject(actor, { name: "Origin" }))
        .id;
      const target = (await catalog.createProject(actor, { name: "Target" }))
        .id;
      const url = "https://example.test/article";
      const raster = (value: number) => ({
        bytes: Uint8Array.of(value, 2, 3, 4),
        mimeType: "image/png" as const,
        width: 4,
        height: 2,
        normalizedRectangles: [],
        pixelRectangles: [],
      });
      const page = (title: string) =>
        ExtensionCaptureRequestSchema.parse({
          kind: "page",
          requestId: randomUUID(),
          url,
          metadata: { title },
        });
      const originalPage = await catalog.library.createExtensionCapture(
        actor,
        origin,
        page("Origin article"),
        { top: raster(1) },
      );
      const targetPage = await catalog.library.createExtensionCapture(
        actor,
        target,
        page("Target article"),
        targetPictures === "different" ? { top: raster(2) } : {},
      );
      const originalQuote = await catalog.library.createExtensionCapture(
        actor,
        origin,
        ExtensionCaptureRequestSchema.parse({
          kind: "quote",
          requestId: randomUUID(),
          url,
          metadata: { title: "Origin article" },
          quote: { text: "Selected passage" },
        }),
        { passage: raster(3) },
      );
      expect(originalQuote.sourceId).toBe(originalPage.sourceId);
      const quote = await catalog.library.getItem(
        actor,
        origin,
        originalQuote.itemId!,
      );
      const before = await catalog.library.getSource(
        actor,
        target,
        targetPage.sourceId,
      );
      const sourceCaptures = () =>
        db.query(
          "SELECT * FROM extension_captures WHERE project_id=$1 AND source_id=$2 AND item_id IS NULL ORDER BY capture_id",
          [target, targetPage.sourceId],
        );
      const beforeCaptures = (await sourceCaptures()).rows;
      const request = {
        originProjectId: origin,
        operationId: randomUUID(),
        items: [{ itemId: quote.id, version: quote.version }],
      };
      const receipt = await catalog.importLibrary(actor, target, request);
      expect(receipt).toMatchObject({ imported: 1, skipped: 0 });
      const itemId = receipt.items[0]!.targetItemId;
      expect(
        await catalog.library.getItem(actor, target, itemId),
      ).toMatchObject({
        sourceId: targetPage.sourceId,
        content: quote.content,
      });
      expect(
        await catalog.library.getSource(actor, target, targetPage.sourceId),
      ).toEqual(before);
      expect((await sourceCaptures()).rows).toEqual(beforeCaptures);
      expect(
        await catalog.library.getExtensionCapture(
          actor,
          target,
          targetPage.captureId,
        ),
      ).toEqual(targetPage);
      const top = await catalog.library.getTopExtensionCaptureForSource(
        actor,
        target,
        targetPage.sourceId,
      );
      if (targetPictures === "different") {
        expect(top?.captureId).toBe(targetPage.captureId);
        expect(
          (
            await catalog.library.getExtensionCaptureAsset(
              actor,
              target,
              targetPage.captureId,
              "top",
            )
          ).object.bytes,
        ).toEqual(raster(2).bytes);
      } else {
        expect(top).toBeUndefined();
      }
      const importedCapture = await catalog.library.getExtensionCaptureForItem(
        actor,
        target,
        itemId,
      );
      expect(importedCapture).toMatchObject({
        sourceId: targetPage.sourceId,
        itemId,
        assets: [
          expect.objectContaining({
            role: "passage",
            sha256: originalQuote.assets[0]!.sha256,
          }),
        ],
      });
      expect(importedCapture.captureId).not.toBe(originalQuote.captureId);
      const importedAsset = await catalog.library.getExtensionCaptureAsset(
        actor,
        target,
        importedCapture.captureId,
        "passage",
      );
      const originAsset = await catalog.library.getExtensionCaptureAsset(
        actor,
        origin,
        originalQuote.captureId,
        "passage",
      );
      expect(importedAsset.object.bytes).toEqual(raster(3).bytes);
      expect(importedAsset.object.versionId).toBe(originAsset.object.versionId);
      expect(await catalog.importLibrary(actor, target, request)).toEqual(
        receipt,
      );
    } finally {
      await db.close();
    }
  },
);
