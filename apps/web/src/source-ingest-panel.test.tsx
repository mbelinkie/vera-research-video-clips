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

  type Search = ReturnType<typeof useYouTubeSearch>;
  async function mounted(
    capabilities: () => Response | Promise<Response>,
    run: (
      document: Document,
      search: () => Search,
      refresh: () => Promise<void>,
      sent: SourceSearchRequest[],
    ) => Promise<void>,
    onClose = vi.fn(),
  ) {
    const { window, document } = parseHTML(
      "<html><body><div id='root'></div></body></html>",
    );
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const sent: SourceSearchRequest[] = [];
    const request: ResearchRequest = async (path, init) => {
      if (path.endsWith("/source-capabilities")) return capabilities();
      sent.push(JSON.parse(String(init?.body)) as SourceSearchRequest);
      return sent.at(-1)!.query === "failure"
        ? new Response("{}", { status: 500 })
        : Response.json(page([a], 40));
    };
    let current!: Search;
    function Harness() {
      current = useYouTubeSearch({
        projectId: project,
        request,
        authorization: "fixture",
        canWrite: true,
        active: true,
        autoSearch: undefined,
      });
      return (
        <div
          // The Add window closes on any Escape its panels let through.
          onKeyDown={(event) => event.key === "Escape" && onClose()}
        >
          <SourceIngestPanel
            search={current}
            onLink={() => {}}
            onClose={onClose}
            onContinue={() => {}}
            leaving={false}
            onStay={() => {}}
            onDiscard={() => {}}
            error=""
          />
        </div>
      );
    }
    const root = createRoot(
      document.getElementById("root")! as unknown as HTMLElement,
    );
    try {
      await act(async () => root.render(<Harness />));
      await run(
        document as unknown as Document,
        () => current,
        () =>
          act(async () => {
            window.dispatchEvent(new window.Event("focus"));
          }),
        sent,
      );
    } finally {
      await act(async () => root.unmount());
    }
  }
  const field = (document: Document, name: string) =>
    document.querySelector<HTMLElement>(`[data-f="${name}"]`);

  it("gives the word tip on an empty tab, and drops it after a search", async () => {
    await mounted(
      () => Response.json(caps(40)),
      async (document, search) => {
        const tip =
          "a minus leaves a word out, as in heat -basketball. A bar finds either word, as in heat|drought.";
        expect(document.body.textContent).toContain(tip);
        expect(field(document, "yt-left")?.textContent).toBe(
          "40 of 100 team searches left today",
        );
        expect(field(document, "yt-left")?.className ?? "").toBe("");
        await act(async () => search().setQuery("heat"));
        await act(async () => search().submit());
        expect(document.body.textContent).not.toContain(tip);
      },
    );
  });

  it("counts More filters on the button, and Escape closes only that panel", async () => {
    const onClose = vi.fn();
    await mounted(
      () => Response.json(caps(40)),
      async (document, search) => {
        const button = field(document, "yt-morefilters")!;
        expect(button.textContent).toBe("More filters");
        await act(async () => {
          search().edit("language", "es");
          search().edit("pastLive", true);
          // Not in this panel, so not counted.
          search().edit("hd", true);
        });
        expect(button.textContent).toBe("More filters: 2");
        await act(async () => button.click());
        expect(button.getAttribute("aria-expanded")).toBe("true");
        const escape = async () =>
          act(async () => {
            const event = new (
              document.defaultView as Window & typeof globalThis
            ).Event("keydown", { bubbles: true, cancelable: true });
            Object.assign(event, { key: "Escape" });
            (field(document, "yt-cc") ?? button).dispatchEvent(event);
          });
        await escape();
        expect(button.getAttribute("aria-expanded")).toBe("false");
        expect(field(document, "yt-cc")).toBeNull();
        expect(onClose).not.toHaveBeenCalled();
        await escape();
        expect(onClose).toHaveBeenCalledTimes(1);
        await act(async () => button.click());
        await act(async () => field(document, "yt-mfclear")!.click());
        expect(button.textContent).toBe("More filters");
        expect(search().draft.hd).toBe(true);
      },
      onClose,
    );
  });

  it("turns Search off with a message while From is after To", async () => {
    await mounted(
      () => Response.json(caps(40)),
      async (document, search, _refresh, sent) => {
        await act(async () => {
          search().setQuery("heat");
          search().edit("date", "range");
          search().edit("from", "2024-05-15");
          search().edit("to", "2024-05-14");
        });
        const go = field(document, "yt-go")!;
        expect(document.querySelector('[role="alert"]')?.textContent).toBe(
          "From must be on or before To.",
        );
        expect(go.hasAttribute("disabled")).toBe(true);
        await act(async () => search().submit());
        expect(sent).toEqual([]);
        await act(async () => search().edit("from", "2024-05-14"));
        expect(document.querySelector('[role="alert"]')).toBeNull();
        expect(go.hasAttribute("disabled")).toBe(false);
      },
    );
  });

  it("hides the counter when search isn't set up", async () => {
    const off = caps(40);
    off.providers[0]!.operations[0]!.state = "unavailable";
    off.providers[0]!.operations[0]!.configured = false;
    await mounted(
      () => Response.json({ ...off, youtubeSearchBudget: undefined }),
      async (document) => {
        expect(document.body.textContent).toContain(
          "YouTube search isn’t set up yet",
        );
        expect(field(document, "yt-left")).toBeNull();
        expect(document.body.textContent).not.toContain("searches left");
        expect(field(document, "yt-go")!.hasAttribute("disabled")).toBe(true);
      },
    );
  });

  it("clears a failed check once a later one works, but keeps a failed search's message", async () => {
    let down = true;
    await mounted(
      () =>
        down ? new Response("{}", { status: 503 }) : Response.json(caps(40)),
      async (document, search, refresh) => {
        const failed = "The search didn’t go through";
        expect(document.body.textContent).toContain(failed);
        down = false;
        await refresh();
        expect(document.body.textContent).not.toContain(failed);
        expect(document.body.textContent).toContain(
          "Find videos without leaving VERA",
        );
        await act(async () => search().setQuery("failure"));
        await act(async () => search().submit());
        expect(document.body.textContent).toContain(failed);
        await refresh();
        expect(document.body.textContent).toContain(failed);
      },
    );
  });
});
