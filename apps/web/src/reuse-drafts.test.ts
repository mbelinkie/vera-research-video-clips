import { describe, expect, it } from "vitest";
import {
  addReuseDraft,
  dismissReuseDraft,
  reuseDraftUrl,
} from "./reuse-drafts.js";

describe("reuse drafts", () => {
  it("keeps the first unsaved URL when a second reused page is added", () => {
    let drafts = addReuseDraft({}, "p1", "s1", "https://a.example/one");
    drafts = addReuseDraft(drafts, "p1", "s2", "https://a.example/two");
    expect(reuseDraftUrl(drafts, "p1", "s1")).toBe("https://a.example/one");
    expect(reuseDraftUrl(drafts, "p1", "s2")).toBe("https://a.example/two");
    drafts = dismissReuseDraft(drafts, "p1", "s2");
    expect(reuseDraftUrl(drafts, "p1", "s1")).toBe("https://a.example/one");
    expect(reuseDraftUrl(drafts, "p1", "s2")).toBeUndefined();
    expect(reuseDraftUrl(drafts, "p2", "s1")).toBeUndefined();
  });
});
