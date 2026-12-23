import { act } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  SourceSearchCandidate,
  SourceSearchRequest,
} from "@research-video/contracts";
import type { ResearchRequest } from "./research-library-data.ts";
import { SourceIngestPanel, useYouTubeSearch } from "./source-ingest-panel.tsx";

const project = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const candidate = (
  id: string,
  title: string,
  extra: Partial<SourceSearchCandidate> = {},
): SourceSearchCandidate => ({
  sourceIdentity: {
    schemaVersion: 1,
    provider: "youtube",
    providerMediaId: id,
    canonicalUrl: "https://www.youtube.com/watch?v=" + id,
  },
  title,
  creator: "Fixture channel",
  availability: "available",
  provenance: { provider: "youtube", resultPosition: 0 },
  ...extra,
});
const a = candidate("AAAAAAAAAAA", "First clip", {
  // A Tuesday evening where the person is: already May 15 in UTC for New York.
  publishedAt: new Date(2024, 4, 14, 21).toISOString(),
  durationMs: 372000,
  viewCount: 1240000,
  hasCaptions: true,
  channelId: "UCabcdefghijklmnopqrstuv",
});
const b = candidate("BBBBBBBBBBB", "Existing clip", { inProject: true });
const c = candidate("CCCCCCCCCCC", "Second clip", { viewCount: 0 });
const d = candidate("DDDDDDDDDDD", "Third clip");
function budget(remaining: number) {
  return { day: "2026-12-22", limit: 100, remaining };
}
function caps(remaining: number) {
  return {
    providers: ["youtube", "tiktok", "instagram", "facebook"].map(
      (provider) => ({
        provider,
        operations: [
          {
            operation: "search",
            configured: provider === "youtube",
            state: provider === "youtube" ? "available" : "unsupported",
          },
        ],
      }),
    ),
    youtubeSearchBudget: budget(remaining),
  };
}
function page(
  candidates: SourceSearchCandidate[],
  remaining: number,
  cursor?: string,
) {
  return {
    outcomes: [
      {
        provider: "youtube",
        state: "success",
        candidates,
        ...(cursor ? { nextCursor: cursor } : {}),
      },
    ],
    youtubeSearchBudget: budget(remaining),
  };
}
afterEach(() => vi.unstubAllGlobals());

describe("Add source YouTube search controller and scoped panel", () => {
  it("submits Link once, retains off-page picks, uses applied filters, and preserves them across quota and scope changes", async () => {
    const { window, document } = parseHTML(
      "<html><body><div id='root'></div></body></html>",
    );
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const sent: SourceSearchRequest[] = [];
    let remaining = 12;
    const request = vi
      .fn<ResearchRequest>()
      .mockImplementation(async (path, init) => {
        if (path.endsWith("/source-capabilities"))
          return Response.json(caps(remaining));
        const payload = JSON.parse(String(init?.body)) as SourceSearchRequest;
        sent.push(payload);
        remaining--;
        if (payload.query === "failure")
          return Response.json({
            outcomes: [
              {
                provider: "youtube",
                state: "failed",
                candidates: [],
                explanation: "Fixture unavailable",
              },
            ],
            youtubeSearchBudget: budget(remaining),
          });
        if (payload.query === "exhausted") {
          remaining = 0;
          return Response.json({
            outcomes: [
              { provider: "youtube", state: "quota-limited", candidates: [] },
            ],
            youtubeSearchBudget: budget(0),
          });
        }
        if (payload.cursors?.youtube)
          return Response.json(page([c, d], remaining));
        if (payload.query === "second")
          return Response.json(page([c], remaining, "next"));
        return Response.json(page([a, b], remaining));
      });
    let current!: ReturnType<typeof useYouTubeSearch>;
    const root = createRoot(
      document.getElementById("root")! as unknown as HTMLElement,
    );
    const onContinue = vi.fn();
    const auto = { query: "heat -basketball|drought" };
    function Harness({
      active,
      projectId = project,
      autoSearch = auto,
    }: {
      active: boolean;
      projectId?: string;
      autoSearch?: { query: string };
    }) {
      current = useYouTubeSearch({
        projectId,
        request,
        authorization: "fixture",
        canWrite: true,
        active,
        autoSearch,
      });
      return active ? (
        <SourceIngestPanel
          search={current}
          onLink={() => {}}
          onClose={() => {}}
          onContinue={onContinue}
          leaving={false}
          onStay={() => {}}
          onDiscard={() => {}}
          error=""
        />
      ) : null;
    }
    try {
      await act(async () => root.render(<Harness active />));
      expect(sent.map((p) => p.query)).toEqual([auto.query]);
      expect(document.body.textContent).toContain("May 14, 2024");
      expect(document.body.textContent).toContain(
        "6:12 · 1.2M views · Captions",
      );
      expect(document.body.textContent).toContain("In this project");
      expect(
        document
          .querySelector('[aria-label="Pick Existing clip"]')
          ?.hasAttribute("disabled"),
      ).toBe(true);
      expect(document.body.textContent).not.toContain("No captions");
      await act(async () => {
        current.toggle(a);
        current.toggle(b);
        current.setQuery("second");
        current.edit("hd", true);
        current.edit("channel", { id: a.channelId!, label: a.creator! });
      });
      expect(sent).toHaveLength(1);
      expect(document.body.textContent).toContain(
        "Press Search to apply your changes.",
      );
      await act(async () => current.submit());
      expect(sent[1]).toMatchObject({
        query: "second",
        youtubeFilters: { videoDefinition: "high", channelId: a.channelId },
      });
      await act(async () => current.toggle(c));
      expect([...current.picks.values()]).toEqual([a, c]);
      expect(document.body.textContent).toContain("0 views");
      expect(document.querySelector('[data-f="yt-left"]')?.className).toBe(
        "yt-low",
      );
      await act(async () => current.edit("captions", true));
      await act(async () => current.more());
      expect(sent).toHaveLength(2);
      await act(async () => current.edit("captions", false));
      await act(async () => current.more());
      expect(sent[2]).toMatchObject({
        query: "second",
        cursors: { youtube: "next" },
        youtubeFilters: sent[1]?.youtubeFilters,
      });
      expect(current.results).toEqual([c, d]);
      await act(async () => current.setQuery("failure"));
      await act(async () => current.submit());
      expect(current.message).toBe("Fixture unavailable");
      expect([...current.picks.values()]).toEqual([a, c]);
      await act(async () => current.setQuery("exhausted"));
      await act(async () => current.submit());
      expect(current.budget?.remaining).toBe(0);
      expect(current.blocked).toBe(true);
      expect([...current.picks.values()]).toEqual([a, c]);
      await act(async () => root.render(<Harness active={false} />));
      await act(async () => root.render(<Harness active />));
      expect(sent).toHaveLength(5);
      expect([...current.picks.values()]).toEqual([a, c]);
      await act(async () => current.toggle(a));
      expect([...current.picks.values()]).toEqual([c]);
      await act(async () =>
        root.render(<Harness active projectId="other-project" />),
      );
      expect(current.picks.size).toBe(0);
      expect(current.results).toEqual([]);
      expect(sent).toHaveLength(5);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
