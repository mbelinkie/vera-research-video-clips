import { describe, expect, it } from "vitest";
import {
  CaptureExpiryDraft,
  type CaptureDraftEvidence,
} from "./capture-expiry-draft.ts";

const identity = {
  projectId: "project",
  sourceId: "source",
  videoId: "video",
  publication: "immutable evidence",
};
const draft: CaptureDraftEvidence = {
  ...identity,
  selection: {
    selectionType: "transcript_range",
    trackId: "track",
    transcriptVersion: 1,
    firstSegmentId: "first",
    lastSegmentId: "last",
    transcriptStartMs: 1000,
    transcriptEndMs: 2000,
    exportStartMs: 1000,
    exportEndMs: 2000,
    text: "fixture",
    timingPrecision: "cue",
  },
  description: "private context",
  topics: "private topics",
};

function expired() {
  const recovery = new CaptureExpiryDraft();
  recovery.record(1, "alice", draft);
  recovery.expire(1, "alice");
  return recovery;
}

describe("Capture Frame tab-local expiry draft", () => {
  it("restores once only after a fresh same-account project admission and exact source evidence", () => {
    const recovery = expired();
    expect(recovery.hasPending).toBe(true);
    expect(recovery.take(2, "alice", identity)).toBeUndefined();
    expect(recovery.projectFor("alice")).toBe("project");
    expect(recovery.admit(2, "alice", "project", true)).toEqual({
      projectId: "project",
      sourceId: "source",
    });
    expect(recovery.take(2, "alice", identity)).toEqual(draft);
    expect(recovery.take(2, "alice", identity)).toBeUndefined();
  });
  it("rejects a different or unregistered account and destroys the quarantined draft", () => {
    for (const user of ["bob", undefined]) {
      const recovery = expired();
      recovery.acceptAccount(user);
      expect(recovery.hasPending).toBe(false);
      expect(recovery.admit(2, "alice", "project", true)).toBeUndefined();
    }
  });
  it("rejects revoked/read-only membership, same generation, and stale current snapshots", () => {
    const recovery = expired();
    expect(recovery.admit(1, "alice", "project", true)).toBeUndefined();
    expect(recovery.admit(2, "alice", "project", false)).toBeUndefined();
    expect(recovery.hasPending).toBe(false);
    recovery.record(1, "alice", draft);
    recovery.expire(2, "alice");
    expect(recovery.hasPending).toBe(false);
  });
  it("drops mismatched source, video, publication, project and generation rather than retrying them", () => {
    for (const change of [
      { sourceId: "other" },
      { videoId: "other" },
      { publication: "changed" },
      { projectId: "other" },
    ]) {
      const recovery = expired();
      recovery.admit(2, "alice", "project", true);
      expect(
        recovery.take(2, "alice", { ...identity, ...change }),
      ).toBeUndefined();
      expect(recovery.take(2, "alice", identity)).toBeUndefined();
    }
    const recovery = expired();
    recovery.admit(2, "alice", "project", true);
    expect(recovery.take(3, "alice", identity)).toBeUndefined();
    expect(recovery.hasPending).toBe(false);
  });
  it("clears on explicit departure or an in-flight save and never resurrects a consumed draft", () => {
    const recovery = expired();
    recovery.clear();
    expect(recovery.hasPending).toBe(false);
    recovery.record(1, "alice", draft);
    recovery.record(1, "alice", undefined);
    recovery.expire(1, "alice");
    expect(recovery.hasPending).toBe(false);
  });
});
