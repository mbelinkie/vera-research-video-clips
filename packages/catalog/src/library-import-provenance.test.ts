import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  CreateClipCandidateRequestSchema,
  CreateSourceRequestSchema,
  CreateItemRequestSchema,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { SharedProjectCatalog } from "./index.ts";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import {
  readLibraryItemChanges,
  readLibraryItemRow,
  listLibraryItems,
  searchMemberResearch,
} from "./library-queries.ts";

it("returns historical provenance for copied items after origin deletion and omits it on ordinary items", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
    );
    const user = randomUUID();
    const actor = {
      userId: user,
      externalSubject: "fixture:import-provenance",
    };
    await catalog.registerUser(actor, "Import Fixture");
    const origin = (
      await catalog.createProject(actor, { name: "Old name", kind: "shared" })
    ).id;
    const target = (
      await catalog.createProject(actor, { name: "Target", kind: "shared" })
    ).id;
    const source = (
      await catalog.library.createSource(
        actor,
        target,
        CreateSourceRequestSchema.parse({
          kind: "offline",
          bibliography: { title: { value: "Book", state: "confirmed" } },
          details: { subtype: "book" },
        }),
      )
    ).id;
    const makeQuote = () =>
      catalog.library.createItem(
        actor,
        target,
        CreateItemRequestSchema.parse({
          kind: "quote",
          sourceId: source,
          content: { text: "Selected passage" },
        }),
      );
    const copied = (await makeQuote()).id;
    const ordinary = (await makeQuote()).id;
    const legacy = await catalog.createClipCandidate(
      actor,
      target,
      CreateClipCandidateRequestSchema.parse({
        idempotencyKey: "import-provenance-legacy",
        video: {
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "Legacy archive",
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
        notes: "Legacy clip notes",
        tags: ["Archive"],
      }),
    );
    const originItemId = randomUUID();
    const originLegacyId = randomUUID();
    const operationId = randomUUID();
    const importedAt = "2026-12-25T16:00:00.000Z";
    for (const [original, copy] of [
      [originItemId, copied],
      [originLegacyId, legacy.id],
    ]) {
      await db.query(
        "INSERT INTO library_import_provenance(project_id,origin_project_id,origin_project_name,origin_item_id,origin_version,target_item_id,imported_by,imported_at,operation_id) VALUES($1,$2,'Old name',$3,2,$4,$5,$6,$7)",
        [target, origin, original, copy, user, importedAt, operationId],
      );
    }
    await db.query("DELETE FROM projects WHERE id=$1", [origin]);
    const expected = {
      originProjectId: origin,
      originProjectName: "Old name",
      originItemId,
      originVersion: 2,
      importedBy: user,
      operationId,
    };
    const result = await readLibraryItemRow(db, target, copied);
    expect(result.item.importProvenance).toMatchObject(expected);
    expect(
      new Date(result.item.importProvenance!.importedAt).toISOString(),
    ).toBe(importedAt);
    expect(
      (await readLibraryItemRow(db, target, ordinary)).item.importProvenance,
    ).toBeUndefined();
    const items = await listLibraryItems(db, target, {
      limit: 10,
      offset: 0,
      sort: "new",
    });
    expect(
      items.find((item) => item.id === copied)?.importProvenance,
    ).toMatchObject(expected);
    const legacyRow = await readLibraryItemRow(db, target, legacy.id);
    expect(legacyRow.legacy).toBe(true);
    expect(legacyRow.item.importProvenance).toMatchObject({
      ...expected,
      originItemId: originLegacyId,
    });
    const search = await searchMemberResearch(db, user, {
      projectId: target,
      limit: 10,
      offset: 0,
    });
    expect(
      search.results.find((entry) => entry.item.id === copied)?.item
        .importProvenance,
    ).toMatchObject(expected);
    const changes = await readLibraryItemChanges(
      db,
      target,
      { limit: 10, offset: 0, sort: "new" },
      [],
    );
    expect(
      changes.find((item) => item.id === copied)?.row?.importProvenance,
    ).toMatchObject(expected);
  } finally {
    await db.close();
  }
});

it("marks an imported clip in Authoring's list only for the project it was imported into", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
    );
    const actor = {
      userId: randomUUID(),
      externalSubject: "fixture:authoring-import-mark",
    };
    await catalog.registerUser(actor, "Import Fixture");
    const project = async (name: string) =>
      (await catalog.createProject(actor, { name, kind: "shared" })).id;
    const origin = await project("Harbor archive");
    const target = await project("Target");
    const other = await project("Other");
    const clip = (projectId: string, key: string) =>
      catalog.createClipCandidate(
        actor,
        projectId,
        CreateClipCandidateRequestSchema.parse({
          idempotencyKey: key,
          video: {
            youtubeVideoId: "M7lc1UVf-VE",
            canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
            title: "Logged video",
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
          notes: "Boats",
          tags: [],
        }),
      );
    const original = await clip(origin, "original");
    const own = await clip(target, "own");
    const receipt = await catalog.importLibrary(actor, target, {
      originProjectId: origin,
      operationId: randomUUID(),
      items: [{ itemId: original.id, version: original.version }],
    });
    const copy = receipt.items[0]!.targetItemId;
    // Another project's records name the same clips. They are not this one's.
    for (const id of [own.id, copy])
      await db.query(
        "INSERT INTO library_import_provenance(project_id,origin_project_id,origin_project_name,origin_item_id,origin_version,target_item_id,imported_by,imported_at,operation_id) VALUES($1,$2,'Private name',$3,1,$4,$5,now(),$6)",
        [other, origin, randomUUID(), id, actor.userId, randomUUID()],
      );
    for (const query of [
      { limit: 50 },
      { limit: 50, includeLibraryClips: "true" as const },
    ]) {
      const page = await catalog.listAuthoringClipCatalog(actor, target, query);
      expect(page.clips).toHaveLength(2);
      const listed = (id: string) => page.clips.find((row) => row.id === id);
      expect(listed(copy)).toMatchObject({
        importProvenance: {
          originProjectId: origin,
          originProjectName: "Harbor archive",
          originItemId: original.id,
          originVersion: original.version,
          importedBy: actor.userId,
          operationId: receipt.operationId,
        },
      });
      expect(listed(own.id)).not.toHaveProperty("importProvenance");
      expect(JSON.stringify(page)).not.toContain("Private name");
      const source = await catalog.listAuthoringClipCatalog(
        actor,
        origin,
        query,
      );
      expect(source.clips[0]).not.toHaveProperty("importProvenance");
    }
  } finally {
    await db.close();
  }
});
