import { keywordPageDelta } from "../../../tests/fixtures/keyword-page-delta.ts";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  LibrarySourceSchema,
  SourceKeywordHitsPageSchema,
  SourceKeywordHitsQuerySchema,
  SourceKeywordHitsReadRequestSchema,
  type SourceKeywordHitsPage,
} from "@research-video/contracts";
import { ResearchCatalog } from "./research-catalog.tsx";
import { renderPanel } from "./test-support/render-panel.ts";
import { keywordId, keywordProject } from "./test-support/keyword-fixtures.ts";

describe("mounted Sources keyword controls", () => {
  it.each([429, 503])(
    "recovers an initial %s after Retry-After with the existing error and Try again",
    async (status) => {
      vi.useFakeTimers();
      let reads = 0;
      const request = async (path: string, init?: RequestInit) => {
        if (path.endsWith("/source-counts"))
          return Response.json({ visible: 1, hidden: 0 });
        if (!path.endsWith("/sources/keyword-hits")) return Response.json([]);
        if (++reads <= 2)
          return Response.json({}, { status, headers: { "retry-after": "9" } });
        const { known, ...query } = SourceKeywordHitsReadRequestSchema.parse(
          JSON.parse(String(init?.body)),
        );
        return Response.json(
          keywordPageDelta(
            SourceKeywordHitsPageSchema.parse({
              projectId: keywordProject,
              keywordSetVersion: 1,
              query,
              revision: "a".repeat(64),
              visibleSourceCount: 1,
              visiblePendingSourceCount: 1,
              visibleErrorSourceCount: 0,
              matchedSourceCount: 1,
              totals: [],
              rows: [
                {
                  source: {
                    id: keywordId(101),
                    projectId: keywordProject,
                    version: 1,
                    kind: "web_page",
                    bibliography: {},
                    details: {},
                    hidden: false,
                    loggedCounts: [],
                  },
                  hits: {
                    state: "pending",
                    total: null,
                    counts: [],
                    identity: null,
                  },
                },
              ],
            }),
            known,
          ),
        );
      };
      const panel = await renderPanel(
        <ResearchCatalog
          request={request}
          projectId={keywordProject}
          tab="sources"
          active
          refresh={0}
          canWrite
          canHide
          onOpenSource={vi.fn()}
        />,
      );
      try {
        expect(
          panel.find(".research-sources-message [role=alert]").textContent,
        ).toContain("Try again");
        await act(async () => vi.advanceTimersByTimeAsync(8999));
        expect(reads).toBe(1);
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(reads).toBe(2);
        // A second refusal still offers recovery. A manual refresh cannot
        // spend another request before the new wait expires.
        await act(async () => panel.click(panel.button("Try again")));
        await act(async () => vi.advanceTimersByTimeAsync(8999));
        expect(reads).toBe(2);
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(reads).toBe(3);
        expect(
          panel.host.querySelector(".research-sources-message [role=alert]"),
        ).toBeNull();
        expect(panel.host.querySelectorAll("[data-srow]")).toHaveLength(1);
      } finally {
        await panel.unmount();
        vi.useRealTimers();
      }
    },
  );

  it("keeps the last list and keyword row through a dropped refresh, and clears them on a refusal", async () => {
    const id = keywordId(10);
    const source = LibrarySourceSchema.parse({
      id: keywordId(101),
      projectId: keywordProject,
      version: 1,
      kind: "web_page",
      bibliography: { title: { value: "Alpha", state: "confirmed" } },
      details: {},
      hidden: false,
      loggedCounts: [],
    });
    let failure: number | "dropped" | undefined;
    let reads = 0;
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/source-counts"))
        return Response.json({ visible: 1, hidden: 0 });
      if (!path.endsWith("/sources/keyword-hits")) return Response.json([]);
      reads++;
      if (failure === "dropped") throw new TypeError("Failed to fetch");
      if (failure) return Response.json({}, { status: failure });
      const { known, ...query } = SourceKeywordHitsReadRequestSchema.parse(
        JSON.parse(String(init?.body)),
      );
      return Response.json(
        keywordPageDelta(
          SourceKeywordHitsPageSchema.parse({
            projectId: keywordProject,
            keywordSetVersion: 1,
            query,
            revision: "a".repeat(64),
            visibleSourceCount: 1,
            visiblePendingSourceCount: 0,
            visibleErrorSourceCount: 0,
            matchedSourceCount: 1,
            totals: [
              {
                keywordId: id,
                label: "Canopy",
                occurrenceCount: 7,
                sourceCount: 1,
              },
            ],
            rows: [
              {
                source,
                hits: {
                  state: "complete",
                  total: 7,
                  counts: [{ keywordId: id, occurrenceCount: 7 }],
                  identity: {
                    kind: "web_page",
                    contentKey: "a".repeat(64),
                    matcherVersion: 1,
                  },
                },
              },
            ],
          }),
          known,
        ),
      );
    });
    let refresh = 0;
    const view = () => (
      <ResearchCatalog
        request={request}
        projectId={keywordProject}
        tab="sources"
        active
        refresh={refresh}
        canWrite
        canHide
        onOpenSource={vi.fn()}
        onEditKeywords={vi.fn()}
      />
    );
    const panel = await renderPanel(view());
    const again = async (next: typeof failure) => {
      failure = next;
      const before = reads;
      refresh++;
      await panel.rerender(view());
      await vi.waitFor(() => expect(reads).toBeGreaterThan(before));
      await act(async () => {});
    };
    const shown = () => ({
      rows: panel.host.querySelectorAll("[data-srow]").length,
      chips: panel.host.querySelectorAll(".source-keyword-chip").length,
      unavailable: panel.host.textContent!.includes("counts unavailable"),
    });
    const kept = { rows: 1, chips: 1, unavailable: false };
    try {
      expect(shown()).toEqual(kept);
      await again(503);
      expect(shown()).toEqual(kept);
      await again("dropped");
      expect(shown()).toEqual(kept);
      await again(undefined);
      expect(shown()).toEqual(kept);
      await again(403);
      expect(shown()).toEqual({ rows: 0, chips: 0, unavailable: true });
    } finally {
      await panel.unmount();
    }
  });

  it("selects OR, counts selected hits only, sorts, clears, hides and undoes, and consumes settings intent", async () => {
    const a = keywordId(10),
      b = keywordId(11),
      z = keywordId(12);
    const sources = [101, 102, 103].map((id, i) =>
      LibrarySourceSchema.parse({
        id: keywordId(id),
        projectId: keywordProject,
        version: 1,
        kind: "web_page",
        bibliography: {
          title: { value: ["Alpha", "Beta", "Gamma"][i], state: "confirmed" },
        },
        details: {},
        hidden: false,
        loggedCounts: [],
      }),
    );
    const occurrences = [
      [7, 2, 0],
      [0, 4, 0],
      [0, 0, 0],
    ];
    const queries: ReturnType<typeof SourceKeywordHitsQuerySchema.parse>[] = [];
    let release: ((response: Response) => void) | undefined;
    let hold = false;
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/source-counts"))
        return Response.json({
          visible: sources.filter((s) => !s.hidden).length,
          hidden: sources.filter((s) => s.hidden).length,
        });
      if (path.endsWith("/sources/keyword-first-hit")) {
        const input = JSON.parse(String(init?.body));
        const response = Response.json({
          target: {
            kind: "web_keyword",
            projectId: keywordProject,
            sourceId: input.sourceId,
            aliasPhrase: input.query.selectedKeywordIds.includes(b)
              ? "Council"
              : "Canopy",
            firstTerm: 3,
            textSha256: "a".repeat(64),
          },
        });
        if (hold)
          return new Promise<Response>((resolve) => {
            release = () => resolve(response);
          });
        return response;
      }
      if (path.endsWith("/sources/keyword-hits")) {
        const { known, ...query } = SourceKeywordHitsReadRequestSchema.parse(
          JSON.parse(String(init?.body)),
        );
        queries.push(query);
        const totals = [a, b, z].map((keywordId, j) => ({
          keywordId,
          label: ["Canopy", "Council", "Zero"][j]!,
          occurrenceCount: sources.reduce(
            (n, s, i) => n + (s.hidden ? 0 : occurrences[i]![j]!),
            0,
          ),
          sourceCount: sources.filter(
            (s, i) => !s.hidden && occurrences[i]![j]! > 0,
          ).length,
        }));
        const rows: SourceKeywordHitsPage["rows"] = sources.flatMap(
          (source, i) => {
            if (source.hidden !== (query.hidden === "only")) return [];
            const counts = [a, b, z].flatMap((keywordId, j) =>
              occurrences[i]![j]! > 0 &&
              (!query.selectedKeywordIds.length ||
                query.selectedKeywordIds.includes(keywordId))
                ? [{ keywordId, occurrenceCount: occurrences[i]![j]! }]
                : [],
            );
            if (query.selectedKeywordIds.length && !counts.length) return [];
            return [
              {
                source,
                hits: {
                  state: "complete" as const,
                  total: counts.reduce((n, c) => n + c.occurrenceCount, 0),
                  counts,
                  identity: {
                    kind: "web_page" as const,
                    contentKey: "a".repeat(64),
                    matcherVersion: 1,
                  },
                },
              },
            ];
          },
        );
        if (query.sort === "hits")
          rows.sort((x, y) => (y.hits.total ?? 0) - (x.hits.total ?? 0));
        if (
          (query.direction === "asc" && query.sort === "hits") ||
          (query.direction === "desc" && query.sort === "title")
        )
          rows.reverse();
        return Response.json(
          keywordPageDelta(
            SourceKeywordHitsPageSchema.parse({
              projectId: keywordProject,
              keywordSetVersion: 1,
              query,
              revision: "a".repeat(64),
              visibleSourceCount: sources.filter((s) => !s.hidden).length,
              visiblePendingSourceCount: 0,
              visibleErrorSourceCount: 0,
              matchedSourceCount: rows.length,
              totals,
              rows: rows.slice(query.offset, query.offset + query.limit),
            }),
            known,
          ),
        );
      }
      if (init?.method === "PATCH") {
        const index = sources.findIndex((s) => path.endsWith("/" + s.id));
        expect(index).toBeGreaterThanOrEqual(0);
        const body = JSON.parse(String(init.body));
        expect(body.expectedVersion).toBe(sources[index]!.version);
        sources[index] = {
          ...sources[index]!,
          hidden: body.hidden,
          version: body.expectedVersion + 1,
        };
        return Response.json(sources[index]);
      }
      return Response.json([]);
    });
    const edit = vi.fn();
    const props = {
      request,
      projectId: keywordProject,
      tab: "sources" as const,
      active: true,
      refresh: 0,
      canWrite: true,
      canHide: true,
      onOpenSource: vi.fn(),
      onEditKeywords: edit,
    };
    const panel = await renderPanel(<ResearchCatalog {...props} />);
    try {
      const rowIds = () =>
        Array.from(panel.host.querySelectorAll("[data-srow]")).map((el) =>
          el.getAttribute("data-srow"),
        );
      const chip = (name: string) =>
        Array.from(
          panel.host.querySelectorAll<HTMLButtonElement>(
            ".source-keyword-chip",
          ),
        ).find((el) => el.textContent?.startsWith(name))!;
      const click = async (el: HTMLElement) => {
        expect(el).toBeTruthy();
        await act(async () => panel.click(el));
      };
      expect(rowIds()).toEqual(sources.map((s) => s.id));
      expect(chip("Canopy").textContent).toContain("7");
      expect(chip("Council").textContent).toContain("6");
      await click(panel.button("+1 no hits"));
      expect(chip("Zero").textContent).toContain("0");
      await click(chip("Canopy"));
      expect(rowIds()).toEqual([sources[0]!.id]);
      expect(panel.find(".source-keyword-hit-link").textContent).toBe("7");
      expect(panel.find(".source-keyword-cell").textContent).not.toContain(
        "Council",
      );
      expect(panel.host.textContent).toContain("1 of 3 sources mention Canopy");
      hold = true;
      await click(panel.find(".source-keyword-hit-link"));
      // The code that opens a hit loads on the first click.
      await vi.waitFor(() => expect(release).toBeDefined());
      await click(chip("Council"));
      await act(async () => release!(Response.json({})));
      expect(props.onOpenSource).not.toHaveBeenCalled();
      hold = false;
      await click(panel.find(".source-keyword-hit-link"));
      expect(props.onOpenSource).toHaveBeenCalledWith(
        sources[0]!.id,
        expect.objectContaining({
          kind: "web_keyword",
          sourceId: sources[0]!.id,
          projectId: keywordProject,
          firstTerm: 3,
          resolution: expect.objectContaining({
            query: expect.objectContaining({ selectedKeywordIds: [a, b] }),
          }),
        }),
      );
      expect(rowIds()).toEqual([sources[0]!.id, sources[1]!.id]);
      expect(panel.find(".source-keyword-hit-link").textContent).toBe("9");
      expect(queries.at(-1)?.selectedKeywordIds).toEqual([a, b]);
      await click(panel.find('[data-sort="hits"]'));
      expect(rowIds()).toEqual([sources[1]!.id, sources[0]!.id]);
      await click(panel.button("Clear"));
      expect(queries.at(-1)).toMatchObject({
        selectedKeywordIds: [],
        sort: "date",
        direction: "desc",
      });
      expect(rowIds()).toHaveLength(3);
      await click(panel.button("Edit keywords"));
      expect(edit).toHaveBeenCalledOnce();
      await click(
        panel.find(`[data-srow="${sources[0]!.id}"] [data-f="hide"]`),
      );
      expect(rowIds()).toEqual([sources[1]!.id, sources[2]!.id]);
      expect(chip("Canopy").textContent).toContain("0");
      await click(panel.find('[data-f="undohide"]'));
      expect(rowIds()).toHaveLength(3);
      expect(chip("Canopy").textContent).toContain("7");
      await panel.rerender(
        <ResearchCatalog
          {...props}
          keywordSources={{ id: b, label: "Council" }}
        />,
      );
      expect(queries.at(-1)).toMatchObject({
        selectedKeywordIds: [b],
        hidden: "exclude",
        sort: "hits",
      });
      expect(panel.find(".source-keyword-hit-link").textContent).toBe("4");
      await panel.rerender(
        <ResearchCatalog {...props} canHide={false} canWrite={false} />,
      );
      expect(panel.host.querySelector(".source-keyword-edit")).toBeNull();
      expect(queries.at(-1)?.selectedKeywordIds).toEqual([]);
    } finally {
      await panel.unmount();
    }
  });
});
