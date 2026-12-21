import { describe, expect, it } from "vitest";
import {
  pendingReasonFor,
  rememberPendingReason,
  resolvePendingReason,
  scopePendingReasons,
} from "./pending-source-reasons.ts";

const request = async () => Response.json({});
const replacementRequest = async () => Response.json({});
const project = "project-a";
const a = { draft: "Replacement A", error: "Existing A" };
const b = { draft: "Replacement B", error: "Existing B" };

describe("pending Why notes", () => {
  it("retains each refused draft and resolves only the selected source", () => {
    const empty = scopePendingReasons(undefined, request, project);
    const first = rememberPendingReason(empty, request, project, "a", a);
    const both = rememberPendingReason(first, request, project, "b", b);
    expect(pendingReasonFor(both, request, project, "a")).toBe(a);
    expect(pendingReasonFor(both, request, project, "b")).toBe(b);
    expect(pendingReasonFor(first, request, project, "b")).toBeUndefined();
    expect(scopePendingReasons(both, request, project)).toBe(both);

    for (const [resolved, retained, note] of [
      ["a", "b", b],
      ["b", "a", a],
    ] as const) {
      const remaining = resolvePendingReason(both, request, project, resolved);
      expect(
        pendingReasonFor(remaining, request, project, resolved),
      ).toBeUndefined();
      expect(pendingReasonFor(remaining, request, project, retained)).toBe(
        note,
      );
    }
  });

  it("drops old scope and ignores late callbacks from another request or project", () => {
    const initial = scopePendingReasons(undefined, request, project);
    const old = rememberPendingReason(initial, request, project, "a", a);
    for (const [nextRequest, nextProject] of [
      [replacementRequest, project],
      [request, "project-b"],
    ] as const) {
      expect(
        pendingReasonFor(old, nextRequest, nextProject, "a"),
      ).toBeUndefined();
      const next = scopePendingReasons(old, nextRequest, nextProject);
      expect(
        pendingReasonFor(next, nextRequest, nextProject, "a"),
      ).toBeUndefined();
      const newDraft = rememberPendingReason(
        next,
        nextRequest,
        nextProject,
        "a",
        b,
      );
      expect(rememberPendingReason(newDraft, request, project, "a", a)).toBe(
        newDraft,
      );
      expect(resolvePendingReason(newDraft, request, project, "a")).toBe(
        newDraft,
      );
      expect(pendingReasonFor(newDraft, nextRequest, nextProject, "a")).toBe(b);
      const returned = scopePendingReasons(newDraft, request, project);
      expect(pendingReasonFor(returned, request, project, "a")).toBeUndefined();
    }
  });
});
