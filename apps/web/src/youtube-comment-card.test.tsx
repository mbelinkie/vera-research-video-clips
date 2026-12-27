import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { YouTubeCommentCard } from "@research-video/contracts";
import {
  canShowComment,
  commentIsFresh,
  CommentCard,
  moreCommentsLabel,
} from "./youtube-comment-card.tsx";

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
