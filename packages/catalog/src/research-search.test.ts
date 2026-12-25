import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  CreateClipCandidateRequestSchema,
  CreateItemRequestSchema,
  CreateSourceRequestSchema,
  ResearchSearchQuerySchema,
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
