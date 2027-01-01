import { describe, expect, it } from "vitest";
import {
  LibrarySourceSchema,
  SourceKeywordHitsPageSchema,
  LibraryItemSchema,
  ItemSnapshotRowSchema,
  SourceSnapshotRowSchema,
  ProjectSummarySchema,
  ProjectMemberSummarySchema,
  OwnProjectMembershipSchema,
  ProjectKeywordCatalogSchema,
  PublishedEnglishTranscriptSchema,
  YouTubeSourceDetailsSchema,
  SourceCountsSchema,
  ItemCountSchema,
  SourceDiscussionPageSchema,
  TranscriptionBatchListResponseSchema,
  ReviewInboxResponseSchema,
} from "@research-video/contracts";
import {
  buildLargeProject,
  filterTerm,
  projectId,
  providerMediaId,
  videoId,
} from "./large-project.ts";
import { createRouteModel } from "./routes.ts";
import { buildKeywordProject, keywordLabels } from "./keyword-project.ts";
import { BrowserSessionSchema } from "../../../apps/web/src/account-state.ts";

const origin = "http://127.0.0.1:43118";
const base = "/cloud-api/api/projects";
const scope = `${base}/${projectId}`;
const fixture = buildLargeProject();
const route = createRouteModel(fixture, origin);
const get = (path: string) => route({ url: origin + path, method: "GET" });
function json(path: string): unknown {
  const result = get(path);
  if (result.kind !== "json")
    throw new Error(`No response for ${path}: ${JSON.stringify(result)}`);
  expect(result.status).toBe(200);
  return result.json;
}
describe("offline production fixture route model", () => {
  it("serves the production signed-in project, roster and whole-project totals", () => {
    expect(
      BrowserSessionSchema.parse(json("/cloud-api/api/session")),
    ).toMatchObject({
      authenticated: true,
      registered: true,
    });
    expect(ProjectSummarySchema.array().parse(json(base))[0]?.id).toBe(
      projectId,
    );
    expect(
      ProjectMemberSummarySchema.array().parse(json(scope + "/members"))[0]
        ?.projectId,
    ).toBe(projectId);
    expect(
      OwnProjectMembershipSchema.parse(
        (json(scope + "/my-membership") as { membership: unknown }).membership,
      ),
    ).toMatchObject({
      projectId,
      userId: expect.any(String),
      admissionEpoch: 1,
    });
    expect(json(scope + "/clips")).toEqual([]);
    expect(SourceCountsSchema.parse(json(scope + "/source-counts"))).toEqual({
      visible: 2000,
      hidden: 0,
    });
    expect(ItemCountSchema.parse(json(scope + "/item-count"))).toEqual({
      total: 300,
    });
    expect(
      TranscriptionBatchListResponseSchema.parse(
        json(scope + "/transcription-batches"),
      ),
    ).toEqual({ batches: [] });
    expect(
      ReviewInboxResponseSchema.parse(json(scope + "/review-inbox")),
    ).toEqual({ items: [] });
    expect(json(scope + "/clip-tags")).toEqual(["Evidence"]);
  });

  it("serves only the disabled registration capability without allowing registration writes", () => {
    const capability = "/cloud-api/auth/registration-capability";
    expect(json(capability)).toEqual({ enabled: false });
    expect(get(capability + "?unexpected=1").kind).toBe("blocked");
    expect(get("/cloud-api/api/account-requests").kind).toBe("blocked");
    for (const path of [capability, "/cloud-api/auth/account-request"])
      expect(route({ url: origin + path, method: "POST" }).kind).toBe(
        "blocked",
      );
  });

  it("paginates the entire project and filters before slicing", () => {
    const page = (q: string) =>
      LibrarySourceSchema.array().parse(json(scope + "/sources?" + q));
    const first = page(
      "limit=30&offset=0&sort=recent&hidden=exclude&includeLoggedCounts=true",
    );
    const second = page("limit=30&offset=30&sort=recent&hidden=exclude");
    expect(first.map((s) => s.id)).toEqual(
      fixture.sources.slice(0, 30).map((s) => s.id),
    );
    expect(second.map((s) => s.id)).toEqual(
      fixture.sources.slice(30, 60).map((s) => s.id),
    );
    expect(first.every((s) => Array.isArray(s.loggedCounts))).toBe(true);
    expect(second.every((s) => s.loggedCounts === undefined)).toBe(true);
    const late = page(
      `limit=30&offset=0&q=${filterTerm}&includeLoggedCounts=true`,
    );
    expect(late.map((s) => s.id)).toEqual(
      fixture.sources.slice(-29).map((s) => s.id),
    );
    expect(page(`limit=10&offset=10&q=${filterTerm}`)).toEqual(
      late.slice(10, 20).map(({ loggedCounts: _, ...s }) => s),
    );
    expect(page("limit=100&offset=1990")).toHaveLength(10);
    expect(page("hidden=only")).toEqual([]);
    expect(page("kind=youtube").map((s) => s.id)).toEqual([videoId]);
    expect(
      page("topic=Evidence&limit=100").every((s) =>
        fixture.quoteCounts.has(s.id),
      ),
    ).toBe(true);
    let total = 0;
    for (let offset = 0; offset < 2000; offset += 100)
      total += page(
        `limit=100&offset=${offset}&includeLoggedCounts=true`,
      ).reduce((sum, s) => sum + (s.loggedCounts?.[0]?.count ?? 0), 0);
    expect(total).toBe(300);
  });

  it("returns scoped quote pages and published transcript reads", () => {
    const items = (q: string) =>
      LibraryItemSchema.array().parse(json(scope + "/items?" + q));
    expect(items("limit=30&offset=30")).toEqual(fixture.quotes.slice(30, 60));
    expect(items(`kind=clip&sourceId=${videoId}&limit=100`)).toEqual([]);
    const sourceId = fixture.quotes[0]!.sourceId;
    expect(items(`sourceId=${sourceId}&kind=quote`)).toEqual(
      fixture.quotes.filter((item) => item.sourceId === sourceId),
    );
    expect(
      LibrarySourceSchema.parse(json(scope + "/sources/" + videoId)),
    ).toEqual(fixture.sources[0]);
    expect(
      YouTubeSourceDetailsSchema.parse(
        json(scope + "/sources/" + videoId + "/youtube-details"),
      ).sourceId,
    ).toBe(videoId);
    expect(json(scope + "/sources/" + videoId + "/reason")).toEqual({
      projectId,
      sourceId: videoId,
      reasonVersion: 0,
      reason: null,
    });
    expect(
      PublishedEnglishTranscriptSchema.parse(
        json(scope + "/transcripts/english/" + providerMediaId),
      ),
    ).toEqual(fixture.published);
    expect(
      ProjectKeywordCatalogSchema.parse(json(scope + "/keywords")).projectId,
    ).toBe(projectId);
    expect(json(scope + "/source-discussion-counts?ids=" + videoId)).toEqual({
      [videoId]: { total: 0, unread: 0 },
    });
    expect(
      SourceDiscussionPageSchema.parse(
        json(scope + "/sources/" + videoId + "/discussion?offset=0"),
      ).comments,
    ).toEqual([]);
    expect(json(scope + "/sources/" + videoId + "/extension-captures")).toEqual(
      [],
    );
    expect(
      json(scope + "/sources/" + videoId + "/extension-captures?role=top"),
    ).toEqual([]);
  });

  it("serves exact, body-free, ordered identity snapshots without pagination", () => {
    const sources = SourceSnapshotRowSchema.array().parse(
      json(scope + "/sources/snapshot"),
    );
    expect(sources).toHaveLength(2000);
    expect(sources.map((row) => row.id)).toEqual(
      fixture.sources.map((row) => row.id).sort(),
    );
    const items = ItemSnapshotRowSchema.array().parse(
      json(scope + "/items/snapshot"),
    );
    expect(items).toHaveLength(300);
    expect(items.map((row) => row.id)).toEqual(
      [...fixture.quotes]
        .sort(
          (a, b) =>
            b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
        )
        .map((row) => row.id),
    );
    expect(items.every((row) => !("content" in row))).toBe(true);
    const sourceId = items[0]!.sourceId;
    expect(
      ItemSnapshotRowSchema.array().parse(
        json(scope + "/items/snapshot?sourceId=" + sourceId),
      ),
    ).toEqual(items.filter((row) => row.sourceId === sourceId));
    for (const path of [
      "/sources/snapshot?limit=100",
      "/items/snapshot?offset=0",
      "/items/snapshot?sourceId=unknown",
      "/items/snapshot?kind=quote&kind=still",
    ])
      expect(get(scope + path).kind).toBe("blocked");
  });

  it("blocks unsupported YouTube poster reads", () => {
    const path =
      scope + "/library-reference-pictures/source/" + videoId + "/thumbnail";
    expect(get(path)).toMatchObject({ kind: "blocked" });
    for (const url of [
      origin + path + "?unexpected=1",
      origin + path.replace(videoId, "unknown"),
      origin + path.replace(videoId, fixture.sources[1]!.id),
      origin + path.replace(projectId, "wrong"),
      origin + path.replace("/thumbnail", "/original"),
      origin + path.replace("/source/", "/quote/"),
      "https://example.invalid" + path,
    ])
      expect(route({ url, method: "GET" }).kind).toBe("blocked");
    expect(route({ url: origin + path, method: "POST" }).kind).toBe("blocked");
  });

  it("answers a person's own home and remembers an opened project, and no more (#306)", () => {
    const home = "/cloud-api/api/home";
    expect(json(home)).toMatchObject({
      projects: [{ projectId, opensIn: "research" }],
    });
    expect(json(home + "/opening-modes")).toEqual({
      authoringGated: true,
      projects: [{ projectId, opensIn: "research" }],
    });
    const opened = (path: string, method = "POST") =>
      route({ url: origin + path, method }).kind;
    expect(opened(scope + "/opened")).toBe("json");
    for (const path of [
      home,
      home + "/opening-modes",
      scope + "/opened?x=1",
      scope.replace(projectId, "wrong") + "/opened",
    ])
      expect(opened(path), path).toBe("blocked");
    expect(opened(scope + "/opened", "GET")).toBe("blocked");
    expect(opened(home + "?x=1", "GET")).toBe("blocked");
    expect(opened(home + "/opening-modes?x=1", "GET")).toBe("blocked");
  });

  it("admits only scoped validated keyword projection POSTs and sorts the whole 500/50 fixture", () => {
    const mixed = buildKeywordProject();
    const model = createRouteModel(mixed, origin, { keywordLabels });
    const url = origin + scope + "/sources/keyword-hits";
    const post = (body: unknown) =>
      model({ url, method: "POST", body: JSON.stringify(body) });
    const page = (body: unknown) => {
      const result = post(body);
      if (result.kind !== "json") throw new Error(JSON.stringify(result));
      return SourceKeywordHitsPageSchema.parse(result.json);
    };
    const first = page({ limit: 30, offset: 0 });
    expect(first.visibleSourceCount).toBe(500);
    expect(first.totals).toHaveLength(50);
    expect(first.rows).toHaveLength(30);
    const [a] = first.totals;
    const selectedIds = first.totals
      .slice(0, 10)
      .map((total) => total.keywordId);
    const selected = page({
      selectedKeywordIds: selectedIds,
      sort: "hits",
      limit: 30,
    });
    expect(selected.matchedSourceCount).toBeGreaterThan(30);
    expect(
      selected.rows.every(
        ({ hits }) => hits.state === "complete" && hits.total > 0,
      ),
    ).toBe(true);
    const next = page({
      selectedKeywordIds: selectedIds,
      sort: "hits",
      limit: 30,
      offset: 30,
    });
    expect(next.rows.length).toBeGreaterThan(0);
    expect(
      next.rows.some((row) =>
        selected.rows.some((previous) => previous.source.id === row.source.id),
      ),
    ).toBe(false);
    expect(next.totals).toEqual(first.totals);
    expect(next.rows[0]!.hits.total).toBeLessThanOrEqual(
      selected.rows.at(-1)!.hits.total!,
    );
    expect(post({ limit: 101 }).kind).toBe("blocked");
    expect(
      post({ selectedKeywordIds: [a!.keywordId, a!.keywordId] }).kind,
    ).toBe("blocked");
    expect(model({ url, method: "POST", body: "not JSON" }).kind).toBe(
      "blocked",
    );
    expect(
      model({ url: url + "?unexpected=1", method: "POST", body: "{}" }).kind,
    ).toBe("blocked");
    expect(
      model({
        url: url.replace(projectId, "wrong"),
        method: "POST",
        body: "{}",
      }).kind,
    ).toBe("blocked");
    expect(model({ url, method: "GET" }).kind).toBe("blocked");
  });

  it("blocks writes, foreign scopes, invalid queries, unknown endpoints and external requests", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"])
      expect(route({ url: origin + scope + "/sources", method }).kind).toBe(
        "blocked",
      );
    for (const url of [
      origin + base + "/wrong/sources",
      origin + scope + "suffix/sources",
      origin + scope + "/sources/unknown",
      origin + scope + "/items?sourceId=unknown",
      origin + scope + "/source-discussion-counts?ids=unknown",
      origin + scope + "/transcripts/english/other",
      origin + scope + "/sources?limit=101",
      origin + scope + "/sources?offset=-1",
      origin + scope + "/sources?limit=10&limit=20",
      origin + scope + "/sources?kind=unknown",
      origin + scope + "/sources?unknown=1",
      origin + "/cloud-api/api/unknown",
      origin + "/local-agent/api/exports",
      "https://www.youtube.com/iframe_api",
      "https://example.invalid/assets/test.js",
      "http://127.0.0.1:9999/assets/test.js",
    ])
      expect(route({ url, method: "GET" }).kind, url).toBe("blocked");
    expect(get("/")).toEqual({ kind: "asset" });
    expect(get("/assets/main.js")).toEqual({ kind: "asset" });
    expect(() =>
      createRouteModel(fixture, "https://example.invalid"),
    ).toThrow();
  });
});
