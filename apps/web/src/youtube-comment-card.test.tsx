import { act, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { YouTubeCommentCard } from "@research-video/contracts";
import {
  canShowComment,
  commentIsFresh,
  CommentCard,
  moreCommentsLabel,
  useYouTubeComments,
} from "./youtube-comment-card.tsx";

import { renderPanel } from "./test-support/render-panel.ts";

const now = Date.parse("2026-12-25T12:00:00Z");
const card: YouTubeCommentCard = {
  reservationId: "d23fd326-40e5-4220-8450-4bc5509a7e2e",
  videoId: "M7lc1UVf-VE",
  title: "Long title ".repeat(90),
  comment: {
    id: "comment",
    author: "مريم",
    text: "שלום 😊 <img src=x onerror=alert(1)> " + "long ".repeat(250),
    publishedAt: new Date(now - 59 * 60000).toISOString(),
  },
  more: 8,
  faces: [{ author: "أمل" }, { author: "Other" }, { author: "Third" }],
  showGuidance: true,
};
describe("YouTube comment card", () => {
  it("defers while typing, playing or windows are open and drops expired waiting comments", () => {
    expect(canShowComment(now - 29999, now, false, false)).toBe(false);
    expect(canShowComment(now - 30000, now, true, false)).toBe(false);
    expect(canShowComment(now - 30000, now, false, true)).toBe(false);
    expect(canShowComment(now - 30000, now, false, false)).toBe(true);
    expect(commentIsFresh(card, now)).toBe(true);
    expect(commentIsFresh(card, now + 60000)).toBe(false);
  });
  it("uses plain directional text, official logo, initials, one link and bounded count labels", () => {
    const html = renderToStaticMarkup(
      <CommentCard card={card} close={() => {}} />,
    );
    expect(html).toContain('dir="auto"');
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain('<img src="x"');
    expect(html).toContain("שלום 😊");
    expect(html).toContain("مريم");
    expect(html).toContain("youtube-logo.svg");
    expect(html).toContain("https://www.youtube.com/watch?v=M7lc1UVf-VE");
    expect(html).toContain("+8 more");
    expect(moreCommentsLabel(1)).toBe("+1 more");
    expect(moreCommentsLabel(8)).toBe("+8 more");
    expect(moreCommentsLabel(100)).toBe("99+ more");
    expect(
      renderToStaticMarkup(
        <CommentCard card={{ ...card, more: 0 }} close={() => {}} />,
      ),
    ).not.toContain("in the past hour");
  });
});

describe("YouTube comments controller", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  function Host({
    request,
    settingsOpen = false,
    userId = "alex",
  }: {
    request: (path: string, init?: RequestInit) => Promise<unknown>;
    settingsOpen?: boolean;
    userId?: string | undefined;
  }): ReactNode {
    const comments = useYouTubeComments(userId, request);
    return (
      <>
        {comments.overlay}
        {settingsOpen && comments.settings}
      </>
    );
  }
  const endpoint = "/api/session/youtube-comments";
  function server(enabled = true) {
    const calls: string[] = [];
    const request = async (path: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${path.slice(endpoint.length)}`);
      if (init?.method === "PATCH") {
        enabled = JSON.parse(String(init.body)).enabled;
        return { enabled };
      }
      if (!init?.method) return { enabled };
      return { card: enabled ? card : null };
    };
    return { calls, request };
  }
  async function open(element: ReactNode) {
    vi.useFakeTimers({ now });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    return renderPanel(element);
  }
  // One second at a time, as React renders between the controller's ticks.
  const wait = async (ms: number) => {
    for (let left = ms; left >= 0; left -= 1000)
      await act(
        async () =>
          void (await vi.advanceTimersByTimeAsync(Math.min(left, 1000))),
      );
  };

  it("adds no read to a page that is opening, then asks once and shows the card", async () => {
    const { calls, request } = server();
    const panel = await open(<Host request={request} />);
    try {
      await wait(9000);
      expect(calls).toEqual([]);
      await wait(4000);
      expect(calls).toEqual(["POST /claim", "POST /present"]);
      expect(panel.find(".yt-comment-title").textContent).toContain(
        "Long title",
      );
    } finally {
      await panel.unmount();
    }
  });

  it("waits for a playing video and an open window on the page", async () => {
    const { calls, request } = server();
    const panel = await open(<Host request={request} />);
    try {
      const player = document.createElement("div");
      player.setAttribute("data-youtube-playing", "true");
      document.body.append(player);
      await wait(15000);
      expect(calls).toEqual([]);
      player.setAttribute("data-youtube-playing", "false");
      const dialog = document.createElement("dialog");
      dialog.setAttribute("open", "");
      // The test page has no layout, so say the window is on screen.
      dialog.getClientRects = () => [{}] as unknown as DOMRectList;
      document.body.append(dialog);
      await wait(15000);
      expect(calls).toEqual([]);
      expect(panel.host.querySelector(".yt-comment-card")).toBeNull();
      dialog.remove();
      await wait(4000);
      expect(calls).toEqual(["POST /claim", "POST /present"]);
      expect(panel.find(".yt-comment-title")).toBeTruthy();
    } finally {
      await panel.unmount();
    }
  });

  it("asks again only every five minutes", async () => {
    const { calls, request } = server(false);
    const panel = await open(<Host request={request} />);
    try {
      await wait(12000);
      expect(calls).toEqual(["POST /claim"]);
      await wait(4 * 60000);
      expect(calls).toHaveLength(1);
      await wait(60000);
      expect(calls).toEqual(["POST /claim", "POST /claim"]);
    } finally {
      await panel.unmount();
    }
  });

  it("reads the switch only when Your settings opens, and turning it off stops asking", async () => {
    const { calls, request } = server();
    const panel = await open(<Host request={request} settingsOpen />);
    try {
      await wait(0);
      expect(calls).toEqual(["GET "]);
      const box = panel.find<HTMLInputElement>('input[role="switch"]');
      expect(box.disabled).toBe(false);
      await act(async () => {
        box.checked = false;
        panel.click(box);
      });
      expect(calls).toEqual(["GET ", "PATCH "]);
      await wait(20 * 60000);
      expect(calls).toHaveLength(2);
      expect(panel.host.querySelector(".yt-comment-card")).toBeNull();
    } finally {
      await panel.unmount();
    }
  });

  it("does nothing where VERA doesn't check comments", async () => {
    const { calls, request } = server();
    const panel = await open(<Host request={request} userId="" settingsOpen />);
    try {
      await wait(20 * 60000);
      expect(calls).toEqual([]);
      expect(panel.host.textContent).toBe("");
    } finally {
      await panel.unmount();
    }
  });
});
