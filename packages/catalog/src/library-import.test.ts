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

it("RS#292 resolves current versions across origins atomically, preserves durable outcomes and the strict import variant", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
    );
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:dialog-import",
    };
    await catalog.registerUser(actor, "Importer");
    const origins = [
      (await catalog.createProject(actor, { name: "First" })).id,
      (await catalog.createProject(actor, { name: "Second" })).id,
    ].sort();
    const [a, b] = origins as [string, string];
    const target = (await catalog.createProject(actor, { name: "Target" })).id;
    const source = (project: string, title: string) =>
      catalog.library.createSource(
        actor,
        project,
        CreateSourceRequestSchema.parse({
          kind: "offline",
          bibliography: { title: { value: title, state: "confirmed" } },
          details: { subtype: "book" },
        }),
      );
    const sa = await source(a, "A");
    const sb = await source(b, "B");
    const sh = await source(b, "Hidden source");
    const quote = (project: string, sourceId: string, text: string) =>
      catalog.library.createItem(
        actor,
        project,
        CreateItemRequestSchema.parse({
          kind: "quote",
          sourceId,
          content: { text },
        }),
      );
    const first = await quote(a, sa.id, "First");
    const existing = await quote(a, sa.id, "Already");
    const changed = await quote(b, sb.id, "Edited");
    const deleted = await quote(b, sb.id, "Deleted");
    const hidden = await quote(b, sb.id, "Hidden item");
    const hiddenSource = await quote(b, sh.id, "Hidden source item");
    const select = (
      item: { id: string; version: number },
      originProjectId: string,
    ) => ({ originProjectId, itemId: item.id, version: item.version });
    const old = await catalog.importLibrary(actor, target, {
      originProjectId: a,
      operationId: randomUUID(),
      items: [{ itemId: existing.id, version: existing.version }],
    });
    const older = await catalog.importLibrary(actor, target, {
      originProjectId: b,
      operationId: randomUUID(),
      items: [{ itemId: changed.id, version: changed.version }],
    });
    await catalog.library.updateItem(actor, b, changed.id, {
      expectedVersion: changed.version,
      notes: "latest",
    });
    await catalog.library.deleteItem(actor, b, deleted.id, deleted.version);
    await catalog.library.setItemHidden(actor, b, hidden.id, true);
    await catalog.library.updateSource(actor, b, sh.id, {
      expectedVersion: sh.version,
      hidden: true,
    });

    // The valid first-origin row is copied before the invalid second-origin
    // row is resolved. Both the new source/record and receipt must roll back.
    const failed = {
      kind: "dialog" as const,
      operationId: randomUUID(),
      items: [
        select(first, a),
        { ...select(changed, b), version: changed.version + 2 },
      ],
    };
    const inventory = async () => {
      const result = [];
      for (const table of [
        "library_sources",
        "library_items",
        "library_import_provenance",
        "library_import_receipts",
      ])
        result.push(
          (
            await db.query(
              "SELECT * FROM " + table + " WHERE project_id=$1 ORDER BY 1,2",
              [target],
            )
          ).rows,
        );
      return result;
    };
    const before = await inventory();
    await expect(
      catalog.importDialog(actor, target, failed),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await inventory()).toEqual(before);
    expect(
      await catalog.dialogImportStatus(actor, target, failed.operationId),
    ).toEqual({ status: "unknown" });

    const request = {
      kind: "dialog" as const,
      operationId: randomUUID(),
      items: [
        select(first, a),
        select(existing, a),
        select(changed, b),
        select(deleted, b),
        select(hidden, b),
        select(hiddenSource, b),
      ],
    };
    let charged = 0;
    const charge = (n: number) => {
      charged += n;
    };
    const receipt = await catalog.importDialog(actor, target, request, charge);
    expect(receipt).toMatchObject({
      imported: 2,
      already: 1,
      deleted: 1,
      unavailable: 2,
      changed: 1,
    });
    expect(charged).toBe(6);
    const outcome = (item: { id: string }) =>
      receipt.items.find((row) => row.originItemId === item.id)!;
    expect(outcome(existing)).toMatchObject({
      status: "already",
      targetItemId: old.items[0]!.targetItemId,
    });
    expect(outcome(changed)).toMatchObject({
      status: "imported",
      requestedVersion: 1,
      originVersion: 2,
    });
    expect(outcome(deleted)).toEqual({
      originProjectId: b,
      originItemId: deleted.id,
      requestedVersion: 1,
      status: "deleted",
    });
    expect(outcome(hidden)).toEqual({
      originProjectId: b,
      originItemId: hidden.id,
      requestedVersion: 1,
      status: "unavailable",
    });
    expect(outcome(hiddenSource)).toMatchObject({ status: "unavailable" });
    const latest = outcome(changed);
    if (latest.status !== "imported") throw new Error("Expected latest copy");
    expect(
      await catalog.library.getItem(actor, target, latest.targetItemId),
    ).toMatchObject({
      notes: "latest",
      importProvenance: {
        originProjectId: b,
        originItemId: changed.id,
        originVersion: 2,
      },
    });
    expect(
      await catalog.library.getItem(
        actor,
        target,
        older.items[0]!.targetItemId,
      ),
    ).toMatchObject({ notes: "" });
    expect(
      await catalog.dialogImportStatus(actor, target, request.operationId),
    ).toEqual({ status: "committed", receipt });

    // Current and older copies coexist; old ticks resolve to the current one.
    const again = await catalog.importDialog(actor, target, {
      ...request,
      operationId: randomUUID(),
      items: [select(changed, b)],
    });
    expect(again).toMatchObject({
      imported: 0,
      already: 1,
      changed: 0,
      items: [{ originVersion: 2, targetItemId: latest.targetItemId }],
    });
    await catalog.library.deleteItem(
      actor,
      target,
      latest.targetItemId,
      latest.targetVersion,
    );
    const recreated = await catalog.importDialog(actor, target, {
      ...request,
      operationId: randomUUID(),
      items: [select(changed, b)],
    });
    expect(recreated).toMatchObject({ imported: 1, already: 0, changed: 1 });
    expect(recreated.items[0]).not.toMatchObject({
      targetItemId: latest.targetItemId,
    });
    const recreatedRow = recreated.items[0]!;
    if (recreatedRow.status !== "imported")
      throw new Error("Expected replacement");
    const reverse = await catalog.importDialog(actor, b, {
      kind: "dialog",
      operationId: randomUUID(),
      items: [
        {
          originProjectId: target,
          itemId: recreatedRow.targetItemId,
          version: recreatedRow.targetVersion,
        },
      ],
    });
    expect(reverse).toMatchObject({ imported: 1, already: 0 });
    await catalog.library.deleteItem(actor, b, changed.id, changed.version + 1);
    expect(
      await catalog.importDialog(
        actor,
        target,
        {
          ...request,
          items: [...request.items].reverse(),
        },
        charge,
      ),
    ).toEqual(receipt);
    expect(charged).toBe(6);
    expect(
      await catalog.dialogImportStatus(actor, target, request.operationId),
    ).toEqual({ status: "committed", receipt });
    await expect(
      catalog.importDialog(actor, target, {
        ...request,
        items: [select(first, a)],
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      catalog.importLibrary(actor, target, {
        originProjectId: a,
        operationId: request.operationId,
        items: [{ itemId: first.id, version: first.version }],
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      catalog.importDialog(actor, target, {
        ...request,
        operationId: old.operationId,
        items: [select(existing, a)],
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      await catalog.dialogImportStatus(actor, target, old.operationId),
    ).toEqual({ status: "unknown" });
  } finally {
    await db.close();
  }
});
