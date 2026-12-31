import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  CreateClipCandidateRequestSchema,
  CreateItemRequestSchema,
  CreateSourceRequestSchema,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { SharedProjectCatalog } from "./index.ts";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";

it("copies ordinary records and legacy clips with durable receipts, version selection and normalized topics", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
    );
    const actor = { userId: randomUUID(), externalSubject: "fixture:import" };
    await catalog.registerUser(actor, "Importer");
    const origin = (
      await catalog.createProject(actor, { name: "Origin", kind: "shared" })
    ).id;
    const target = (
      await catalog.createProject(actor, { name: "Target", kind: "shared" })
    ).id;
    const source = await catalog.library.createSource(
      actor,
      origin,
      CreateSourceRequestSchema.parse({
        kind: "web_page",
        bibliography: {
          title: { value: "Origin title", state: "confirmed" },
          url: { value: "https://example.test/article", state: "confirmed" },
        },
        details: {},
      }),
    );
    const existing = await catalog.library.createSource(
      actor,
      target,
      CreateSourceRequestSchema.parse({
        kind: "web_page",
        bibliography: {
          title: { value: "Target title", state: "confirmed" },
          url: { value: "https://example.test/article", state: "confirmed" },
        },
        details: {},
      }),
    );
    await catalog.library.createItem(
      actor,
      target,
      CreateItemRequestSchema.parse({
        kind: "quote",
        sourceId: existing.id,
        content: { text: "Existing" },
        topics: ["weather"],
      }),
    );
    const quote = await catalog.library.createItem(
      actor,
      origin,
      CreateItemRequestSchema.parse({
        kind: "quote",
        sourceId: source.id,
        content: { text: "Selected quote" },
        notes: "Copied note",
        topics: ["Weather"],
      }),
    );
    const modern = await catalog.library.createItem(
      actor,
      origin,
      CreateItemRequestSchema.parse({
        kind: "clip",
        sourceId: source.id,
        content: { startMs: 0, endMs: 1000 },
        notes: "Modern clip",
      }),
    );
    const legacy = await catalog.createClipCandidate(
      actor,
      origin,
      CreateClipCandidateRequestSchema.parse({
        idempotencyKey: "origin-legacy",
        video: {
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "Legacy video",
        },
        selection: {
          selectionType: "player_time_range",
          sourceStartMs: 1000,
          sourceEndMs: 2000,
          exportStartMs: 1000,
          exportEndMs: 2000,
          origin: "manual_player",
          speechStatus: "transcript_unavailable",
        },
        notes: "Legacy note",
        tags: ["Weather"],
      }),
    );
    const items = [quote, modern, legacy].map(({ id, version }) => ({
      itemId: id,
      version,
    }));
    const request = {
      originProjectId: origin,
      operationId: randomUUID(),
      items,
    };
    const receipt = await catalog.importLibrary(actor, target, request);
    expect(receipt).toMatchObject({
      imported: 3,
      skipped: 0,
      originProjectName: "Origin",
      importedBy: actor.userId,
    });
    const mapping = (id: string) =>
      receipt.items.find((x) => x.originItemId === id)!;
    const importedQuote = await catalog.library.getItem(
      actor,
      target,
      mapping(quote.id).targetItemId,
    );
    expect(importedQuote).toMatchObject({
      sourceId: existing.id,
      content: quote.content,
      notes: "Copied note",
      topics: ["weather"],
      version: 1,
      importProvenance: {
        originProjectId: origin,
        originItemId: quote.id,
        originVersion: quote.version,
        importerDisplayName: "Importer",
        originalLoggerDisplayName: "Importer",
      },
    });
    expect(
      new Date(importedQuote.importProvenance!.originalLoggedAt!).toISOString(),
    ).toBe(quote.createdAt);
    expect(importedQuote.id).not.toBe(quote.id);
    expect(
      (await catalog.library.getSource(actor, target, existing.id))
        .bibliography,
    ).toEqual(existing.bibliography);
    expect(
      await catalog.library.getItem(
        actor,
        target,
        mapping(modern.id).targetItemId,
      ),
    ).toMatchObject({
      kind: "clip",
      content: modern.content,
      notes: "Modern clip",
    });
    expect(
      await catalog.getClipCandidate(
        actor,
        target,
        mapping(legacy.id).targetItemId,
      ),
    ).toMatchObject({
      selection: legacy.selection,
      languageEvidence: legacy.languageEvidence,
      notes: "Legacy note",
      exportStatus: "not_requested",
      version: 1,
    });
    const targetClip = mapping(legacy.id).targetItemId;
    const originalLegacy = await catalog.library.getItem(
      actor,
      origin,
      legacy.id,
    );
    const importedLegacy = await catalog.library.getItem(
      actor,
      target,
      targetClip,
    );
    expect(importedLegacy.importProvenance).toMatchObject({
      importerDisplayName: "Importer",
      originalLoggerDisplayName: "Importer",
    });
    expect(
      new Date(
        importedLegacy.importProvenance!.originalLoggedAt!,
      ).toISOString(),
    ).toBe(originalLegacy.createdAt);
    expect(
      (await catalog.listAuthoringClipCatalog(actor, target, { limit: 50 }))
        .clips,
    ).toContainEqual(
      expect.objectContaining({
        id: targetClip,
        projectId: target,
        version: 1,
      }),
    );
    expect(
      await catalog.createAuthoringBuildSnapshot(actor, target, {
        idempotencyKey: "imported-authoring",
        clips: [
          { clipId: targetClip, expectedClipVersion: 1, promotedComments: [] },
        ],
      }),
    ).toMatchObject({
      projectId: target,
      clips: [{ clipId: targetClip, clipVersion: 1 }],
    });
    expect(
      (
        await db.query(
          "SELECT entity_id FROM sync_events WHERE project_id=$1 AND event_type='clip_candidate.created'",
          [target],
        )
      ).rows,
    ).toContainEqual({ entity_id: mapping(legacy.id).targetItemId });
    expect(
      await catalog.importLibrary(actor, target, {
        ...request,
        items: [...items].reverse(),
      }),
    ).toEqual(receipt);
    expect(
      await catalog.importLibrary(actor, target, {
        ...request,
        operationId: randomUUID(),
      }),
    ).toMatchObject({ imported: 0, skipped: 3 });
    await expect(
      catalog.importLibrary(actor, target, { ...request, items: [items[0]!] }),
    ).rejects.toMatchObject({ statusCode: 409 });
    // A failed mixed selection cannot persist a copy or receipt.
    const fresh = await catalog.library.createItem(
      actor,
      origin,
      CreateItemRequestSchema.parse({
        kind: "quote",
        sourceId: source.id,
        content: { text: "Fresh" },
      }),
    );
    const missingOperation = randomUUID();
    await expect(
      catalog.importLibrary(actor, target, {
        originProjectId: origin,
        operationId: missingOperation,
        items: [
          { itemId: fresh.id, version: fresh.version },
          { itemId: "ffffffff-ffff-4fff-bfff-ffffffffffff", version: 1 },
        ],
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(
      (
        await db.query(
          "SELECT target_item_id FROM library_import_provenance WHERE project_id=$1 AND origin_item_id=$2",
          [target, fresh.id],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await db.query(
          "SELECT operation_id FROM library_import_receipts WHERE project_id=$1 AND operation_id=$2",
          [target, missingOperation],
        )
      ).rows,
    ).toEqual([]);
    await db.query(
      "UPDATE library_items SET notes='Edited',version=version+1 WHERE project_id=$1 AND id=$2",
      [origin, quote.id],
    );
    const updated = await catalog.importLibrary(actor, target, {
      originProjectId: origin,
      operationId: randomUUID(),
      items: [{ itemId: quote.id, version: quote.version + 1 }],
    });
    expect(updated.imported).toBe(1);
    expect(updated.items[0]!.targetItemId).not.toBe(importedQuote.id);
    await db.query("DELETE FROM library_items WHERE project_id=$1 AND id=$2", [
      target,
      updated.items[0]!.targetItemId,
    ]);
    const recreated = await catalog.importLibrary(actor, target, {
      originProjectId: origin,
      operationId: randomUUID(),
      items: [{ itemId: quote.id, version: quote.version + 1 }],
    });
    expect(recreated.imported).toBe(1);
    expect(recreated.items[0]!.targetItemId).not.toBe(
      updated.items[0]!.targetItemId,
    );
    expect(
      (
        await catalog.library.getItem(
          actor,
          target,
          recreated.items[0]!.targetItemId,
        )
      ).notes,
    ).toBe("Edited");

    expect(
      (await catalog.library.getItem(actor, target, importedQuote.id)).notes,
    ).toBe("Copied note");
    await db.query("DELETE FROM library_items WHERE project_id=$1 AND id=$2", [
      target,
      importedQuote.id,
    ]);
    expect(await catalog.importLibrary(actor, target, request)).toEqual(
      receipt,
    );
    await expect(
      catalog.importLibrary(actor, target, {
        originProjectId: origin,
        operationId: randomUUID(),
        items: [{ itemId: quote.id, version: quote.version }],
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  } finally {
    await db.close();
  }
});

it("copies a clip made from transcript text with its evidence in both languages, and places it in Authoring", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
    );
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:import-transcript",
    };
    await catalog.registerUser(actor, "Importer");
    const origin = (await catalog.createProject(actor, { name: "Origin" })).id;
    const target = (await catalog.createProject(actor, { name: "Target" })).id;
    const native = {
      role: "native" as const,
      language: "es",
      text: "Texto seleccionado",
      trackId: randomUUID(),
      trackVersion: 1,
      timingPrecision: "word" as const,
    };
    const english = {
      ...native,
      role: "english" as const,
      language: "en",
      text: "Selected text",
      trackId: randomUUID(),
      sourceTrackId: native.trackId,
      timingPrecision: "cue" as const,
    };
    const clip = await catalog.createClipCandidate(
      actor,
      origin,
      CreateClipCandidateRequestSchema.parse({
        idempotencyKey: "transcript-clip",
        video: {
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "Spanish video",
          sourceLanguage: "es",
        },
        selection: {
          selectionType: "transcript_range",
          trackId: english.trackId,
          transcriptVersion: 1,
          firstSegmentId: randomUUID(),
          lastSegmentId: randomUUID(),
          transcriptStartMs: 1000,
          transcriptEndMs: 2000,
          exportStartMs: 500,
          exportEndMs: 2500,
          text: english.text,
          timingPrecision: "cue",
        },
        languageEvidence: { schemaVersion: 2, native, english },
        notes: "From the transcript",
        tags: [],
      }),
    );
    expect(clip.languageEvidence).toBeDefined();
    const receipt = await catalog.importLibrary(actor, target, {
      originProjectId: origin,
      operationId: randomUUID(),
      items: [{ itemId: clip.id, version: clip.version }],
    });
    await db.query("DELETE FROM projects WHERE id=$1", [origin]);
    const id = receipt.items[0]!.targetItemId;
    expect(await catalog.getClipCandidate(actor, target, id)).toMatchObject({
      projectId: target,
      selection: clip.selection,
      languageEvidence: clip.languageEvidence,
      notes: "From the transcript",
    });
    expect(
      await catalog.createAuthoringBuildSnapshot(actor, target, {
        idempotencyKey: "transcript-authoring",
        clips: [{ clipId: id, expectedClipVersion: 1, promotedComments: [] }],
      }),
    ).toMatchObject({
      projectId: target,
      clips: [{ clipId: id, clipVersion: 1 }],
    });
  } finally {
    await db.close();
  }
});
