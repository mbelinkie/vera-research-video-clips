import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  CreateClipCandidateRequestSchema,
  CreateItemRequestSchema,
  CreateSourceRequestSchema,
  ResearchSearchQuerySchema,
  DialogImportSearchQuerySchema,
} from "@research-video/contracts";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import { SharedProjectCatalog } from "./index.ts";

it("searches current member projects including legacy clips and returns complete cards", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
    );
    const owner = {
      userId: randomUUID(),
      externalSubject: "fixture:search-owner",
    };
    const reader = {
      userId: randomUUID(),
      externalSubject: "fixture:search-reader",
    };
    await catalog.registerUser(owner, "Search owner");
    await catalog.registerUser(reader, "Search reader");
    const a = await catalog.createProject(owner, { name: "Archive A" });
    const b = await catalog.createProject(owner, { name: "Archive B" });
    const c = await catalog.createProject(owner, { name: "Archive C" });
    for (const project of [a, b])
      await inviteAndAcceptFixtureMember(
        catalog,
        owner,
        project.id,
        reader.userId,
        "viewer",
      );

    const makeQuote = async (projectId: string) => {
      const source = await catalog.library.createSource(
        owner,
        projectId,
        CreateSourceRequestSchema.parse({
          kind: "offline",
          bibliography: {
            title: { value: "Archive book", state: "confirmed" },
          },
          details: { subtype: "book" },
        }),
      );
      return catalog.library.createItem(
        owner,
        projectId,
        CreateItemRequestSchema.parse({
          kind: "quote",
          sourceId: source.id,
          content: { text: "Archive excerpt" },
        }),
      );
    };
    const first = await makeQuote(a.id);
    const second = await makeQuote(b.id);
    await makeQuote(c.id);
    const legacy = await catalog.createClipCandidate(
      owner,
      b.id,
      CreateClipCandidateRequestSchema.parse({
        idempotencyKey: "search-legacy",
        video: {
          youtubeVideoId: "M7lc1UVf-VE",
          canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
          title: "Archive film",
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
    const search = (query: Record<string, unknown> = {}) =>
      catalog.searchResearch(reader, ResearchSearchQuerySchema.parse(query));
    const all = await search({ q: "Archive" });
    expect(all.results.map(({ item }) => item.id).sort()).toEqual(
      [first.id, second.id, legacy.id].sort(),
    );
    expect(all.hasMore).toBe(false);
    const clip = all.results.find(({ item }) => item.id === legacy.id)!;
    expect(clip.project).toEqual({ id: b.id, name: "Archive B" });
    expect(clip.item).toEqual(
      await catalog.library.getItem(reader, b.id, legacy.id),
    );
    expect(clip.source).toEqual(
      await catalog.library.getSource(reader, b.id, clip.item.sourceId),
    );
    const one = await search({ limit: 1 });
    const rest = await search({ limit: 2, offset: 1 });
    expect(one.hasMore).toBe(true);
    expect(rest.hasMore).toBe(false);
    expect([...one.results, ...rest.results]).toEqual(all.results);
    expect(await search({ projectId: c.id })).toEqual({
      results: [],
      hasMore: false,
    });
    const stranger = {
      userId: randomUUID(),
      externalSubject: "fixture:search-stranger",
    };
    await catalog.registerUser(stranger, "Search stranger");
    for (const query of [{}, { q: "Archive" }, { projectId: a.id }])
      expect(
        await catalog.searchResearch(
          stranger,
          ResearchSearchQuerySchema.parse(query),
        ),
      ).toEqual({ results: [], hasMore: false });
    await expect(
      catalog.searchResearch(
        { ...reader, externalSubject: "fixture:not-the-reader" },
        ResearchSearchQuerySchema.parse({}),
      ),
    ).rejects.toThrow("User is not registered.");
    const membership = (await catalog.listMembers(owner, a.id)).find(
      ({ userId }) => userId === reader.userId,
    )!;
    await catalog.removeMember(owner, a.id, reader.userId, membership.version);
    expect((await search()).results.map(({ item }) => item.id).sort()).toEqual(
      [second.id, legacy.id].sort(),
    );
    // An archived project is off the project list, so it is off search too,
    // until it is restored. A deleted one never comes back (#286).
    const move = async (command: "archive" | "restore" | "delete") =>
      catalog.changeProjectState(owner, b.id, command, {
        expectedVersion: (await catalog.getProject(owner, b.id)).version,
        idempotencyKey: randomUUID(),
      });
    const nothing = { results: [], hasMore: false };
    await move("archive");
    expect(await search()).toEqual(nothing);
    expect(await search({ projectId: b.id })).toEqual(nothing);
    await move("restore");
    expect((await search()).results).toHaveLength(2);
    await move("delete");
    expect(await search()).toEqual(nothing);
    expect(
      (
        await catalog.searchResearch(
          owner,
          ResearchSearchQuerySchema.parse({ projectId: b.id }),
        )
      ).results,
    ).toEqual([]);
  } finally {
    await db.close();
  }
});

it("RS#292 scopes dialog search to an active readable target and visible other-project records with live copy status", async () => {
  const db = await createMigratedCloudTestDatabase();
  try {
    const catalog = new SharedProjectCatalog(
      db,
      new MemoryTranscriptObjectStore(),
    );
    const actor = (label: string) => ({
      userId: randomUUID(),
      externalSubject: "fixture:dialog-" + label,
    });
    const owner = actor("owner");
    const reader = actor("reader");
    const outsider = actor("unrelated");
    await catalog.registerUser(owner, "Dialog Owner");
    await catalog.registerUser(reader, "Dialog Reader");
    await catalog.registerUser(outsider, "Unrelated Logger");
    const a = await catalog.createProject(owner, { name: "Target A" });
    const b = await catalog.createProject(owner, { name: "Z origin B" });
    const c = await catalog.createProject(outsider, { name: "Unrelated C" });
    const d = await catalog.createProject(owner, { name: "A origin D" });
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      a.id,
      reader.userId,
      "editor",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      b.id,
      reader.userId,
      "viewer",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      owner,
      d.id,
      reader.userId,
      "editor",
    );
    await inviteAndAcceptFixtureMember(
      catalog,
      outsider,
      c.id,
      owner.userId,
      "editor",
    );
    const makeSource = (who: typeof owner, project: string, title: string) =>
      catalog.library.createSource(
        who,
        project,
        CreateSourceRequestSchema.parse({
          kind: "offline",
          bibliography: { title: { value: title, state: "confirmed" } },
          details: { subtype: "book" },
        }),
      );
    const makeQuote = (
      who: typeof owner,
      project: string,
      sourceId: string,
      text: string,
    ) =>
      catalog.library.createItem(
        who,
        project,
        CreateItemRequestSchema.parse({
          kind: "quote",
          sourceId,
          content: { text },
          topics: ["Unique topic"],
        }),
      );
    const as = await makeSource(owner, a.id, "Target source");
    const bs = await makeSource(owner, b.id, "Origin source");
    const cs = await makeSource(outsider, c.id, "Shared source");
    const ds = await makeSource(owner, d.id, "Another source");
    const targetOwn = await makeQuote(owner, a.id, as.id, "Target own");
    const current = await makeQuote(owner, b.id, bs.id, "Current copy");
    const earlier = await makeQuote(owner, b.id, bs.id, "Earlier copy");
    const deleted = await makeQuote(owner, b.id, bs.id, "Deleted copy");
    const outside = await makeQuote(outsider, c.id, cs.id, "Unrelated excerpt");
    const other = await makeQuote(reader, d.id, ds.id, "Other writable");
    const hidden = await makeQuote(owner, b.id, bs.id, "Hidden only item");
    await catalog.library.setItemHidden(owner, b.id, hidden.id, true);
    const hiddenSource = await makeSource(owner, b.id, "Hidden source");
    const onHiddenSource = await makeQuote(
      owner,
      b.id,
      hiddenSource.id,
      "Hidden source item",
    );
    await catalog.library.updateSource(owner, b.id, hiddenSource.id, {
      expectedVersion: hiddenSource.version,
      hidden: true,
    });
    const copy = (
      originProjectId: string,
      targetProjectId: string,
      items: { id: string; version: number }[],
    ) =>
      catalog.importLibrary(owner, targetProjectId, {
        originProjectId,
        operationId: randomUUID(),
        items: items.map(({ id, version }) => ({ itemId: id, version })),
      });
    const historical = (await copy(c.id, b.id, [outside])).items[0]!;
    const receipt = await copy(b.id, a.id, [current, earlier, deleted]);
    const currentCopy = receipt.items.find(
      (x) => x.originItemId === current.id,
    )!;
    const deletedCopy = receipt.items.find(
      (x) => x.originItemId === deleted.id,
    )!;
    // Hidden target copies are still real records, while deleted copies are not.
    await catalog.library.setItemHidden(
      owner,
      a.id,
      currentCopy.targetItemId,
      true,
    );
    await catalog.library.deleteItem(
      owner,
      a.id,
      deletedCopy.targetItemId,
      deletedCopy.targetVersion,
    );
    await catalog.library.updateItem(owner, b.id, earlier.id, {
      expectedVersion: earlier.version,
      notes: "Edited",
    });
    const search = (query: Record<string, unknown> = {}, target = a.id) =>
      catalog.searchDialogImport(
        reader,
        target,
        DialogImportSearchQuerySchema.parse(query),
      );
    const all = await search({ sort: "proj" });
    expect(all.targetRole).toBe("editor");
    expect(all.targetProjectId).toBe(a.id);
    expect(all.projects).toEqual([
      { id: d.id, name: d.name, role: "editor" },
      { id: b.id, name: b.name, role: "viewer" },
    ]);
    expect(all.loggers.map((x) => x.id).sort()).toEqual(
      [owner.userId, reader.userId].sort(),
    );
    expect(all.hasMoreLoggers).toBe(false);
    expect(all.results.map((x) => x.item.id).sort()).toEqual(
      [
        current.id,
        earlier.id,
        deleted.id,
        historical.targetItemId,
        other.id,
      ].sort(),
    );
    expect(all.results[0]).toMatchObject({
      project: { id: d.id, role: "editor" },
      item: { id: other.id },
      canImport: true,
      loggerName: "Dialog Reader",
    });
    const get = (id: string) => all.results.find((x) => x.item.id === id)!;
    expect(get(current.id)).toMatchObject({
      copyStatus: "already",
      canImport: false,
      project: { role: "viewer" },
    });
    expect(get(earlier.id)).toMatchObject({
      copyStatus: "earlier",
      canImport: false,
    });
    expect(get(deleted.id)).toMatchObject({
      copyStatus: "new",
      canImport: false,
    });
    expect(get(historical.targetItemId).item.importProvenance).toBeUndefined();
    expect(JSON.stringify(all)).not.toContain(c.id);
    expect(JSON.stringify(all)).not.toContain(outsider.userId);
    for (const excluded of [
      targetOwn.id,
      hidden.id,
      onHiddenSource.id,
      outside.id,
    ])
      expect(all.results.some((x) => x.item.id === excluded)).toBe(false);
    for (const sort of ["new", "old", "src", "proj"]) {
      const whole = await search({ sort });
      const one = await search({ sort, limit: 2 });
      const two = await search({ sort, limit: 2, offset: 2 });
      const three = await search({ sort, limit: 2, offset: 4 });
      expect([one.hasMore, two.hasMore, three.hasMore]).toEqual([
        true,
        true,
        false,
      ]);
      expect([...one.results, ...two.results, ...three.results]).toEqual(
        whole.results,
      );
    }
    expect((await search({ originProjectId: c.id })).results).toEqual([]);
    expect((await search({ originProjectId: a.id })).results).toEqual([]);
    expect((await search({ logger: outsider.userId })).results).toEqual([]);
    expect(
      (await search({ logger: reader.userId })).results.map((x) => x.item.id),
    ).toEqual([other.id]);
    expect(
      (await search({ q: "unique TOPIC", kind: "quote" })).results,
    ).toHaveLength(5);
    expect(
      (await search({ q: other.id })).results.map((x) => x.item.id),
    ).toEqual([other.id]);
    // Legacy/provisioned users may have blank display names; neither filter
    // choices nor result rows may invalidate the entire dialog.
    for (const displayName of ["", "   "]) {
      await db.query("UPDATE users SET display_name=$1 WHERE id=$2", [
        displayName,
        reader.userId,
      ]);
      const blank = await search({ logger: reader.userId });
      expect(blank.loggers).toContainEqual({
        id: reader.userId,
        name: "Registered member",
      });
      expect(blank.results).toMatchObject([
        { item: { id: other.id }, loggerName: "Registered member" },
      ]);
    }
    expect((await search({ loggerOffset: 100 })).loggers).toEqual([]);
    const bMember = (await catalog.listMembers(owner, b.id)).find(
      (x) => x.userId === reader.userId,
    )!;
    await catalog.changeMemberRole(
      owner,
      b.id,
      reader.userId,
      "researcher",
      bMember.version,
    );
    const writableOrigin = await search({ originProjectId: b.id });
    expect(
      writableOrigin.results.find((x) => x.item.id === current.id),
    ).toMatchObject({ copyStatus: "already", canImport: false });
    expect(
      writableOrigin.results.find((x) => x.item.id === earlier.id),
    ).toMatchObject({ copyStatus: "earlier", canImport: true });
    expect(
      writableOrigin.results.find((x) => x.item.id === deleted.id),
    ).toMatchObject({ copyStatus: "new", canImport: true });
    const changedMember = (await catalog.listMembers(owner, b.id)).find(
      (x) => x.userId === reader.userId,
    )!;
    await catalog.changeMemberRole(
      owner,
      b.id,
      reader.userId,
      "viewer",
      changedMember.version,
    );
    const viewerTarget = await search({}, b.id);
    expect(viewerTarget.targetRole).toBe("viewer");
    expect(viewerTarget.results.length).toBeGreaterThan(0);
    expect(viewerTarget.results.every((x) => !x.canImport)).toBe(true);
    // An unauthorized target must fail even when there would be zero results.
    for (const target of [c.id, randomUUID()])
      await expect(search({ q: "no match" }, target)).rejects.toMatchObject({
        statusCode: 403,
      });
    await expect(
      catalog.searchDialogImport(
        { ...reader, externalSubject: "fixture:forged" },
        a.id,
        DialogImportSearchQuerySchema.parse({}),
      ),
    ).rejects.toThrow("User is not registered");
    // Current version may have changed on invitations; read it immediately.
    await catalog.changeProjectState(owner, d.id, "archive", {
      expectedVersion: (await catalog.getProject(owner, d.id)).version,
      idempotencyKey: randomUUID(),
    });
    expect((await search()).projects.map((x) => x.id)).toEqual([b.id]);
    expect((await search({ originProjectId: d.id })).results).toEqual([]);
    await expect(search({}, d.id)).rejects.toMatchObject({ statusCode: 409 });
    const membership = (await catalog.listMembers(owner, b.id)).find(
      (x) => x.userId === reader.userId,
    )!;
    await catalog.removeMember(owner, b.id, reader.userId, membership.version);
    expect(await search()).toMatchObject({
      projects: [],
      loggers: [],
      results: [],
      hasMore: false,
    });
    // The legacy global search still includes the target and its hidden items.
    const original = await catalog.searchResearch(
      reader,
      ResearchSearchQuerySchema.parse({}),
    );
    expect(original.results.some((x) => x.item.id === targetOwn.id)).toBe(true);
    expect(
      original.results.some((x) => x.item.id === currentCopy.targetItemId),
    ).toBe(true);
  } finally {
    await db.close();
  }
});
