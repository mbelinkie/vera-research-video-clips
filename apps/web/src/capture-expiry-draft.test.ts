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
  recovery.record(1, "alice", draft, 7);
  recovery.expire(1, "alice");
  return recovery;
}

describe("Capture Frame tab-local expiry draft", () => {
  it("restores once only after a fresh same-account project admission and exact source evidence", () => {
    const recovery = expired();
    expect(recovery.hasPending).toBe(true);
    expect(recovery.take(2, "alice", identity, 7)).toBeUndefined();
    expect(recovery.projectFor("alice")).toBe("project");
    expect(recovery.admit(2, "alice", "project", true, 7)).toEqual({
      projectId: "project",
      sourceId: "source",
    });
    expect(recovery.take(2, "alice", identity, 7)).toEqual({
      kind: "exact",
      draft,
    });
    expect(recovery.take(2, "alice", identity, 7)).toBeUndefined();
  });
  it("rejects a different or unregistered account and destroys the quarantined draft", () => {
    for (const user of ["bob", undefined]) {
      const recovery = expired();
      recovery.acceptAccount(user);
      expect(recovery.hasPending).toBe(false);
      expect(recovery.admit(2, "alice", "project", true, 7)).toBeUndefined();
    }
  });
  it("rejects revoked/read-only membership, same generation, and stale current snapshots", () => {
    const recovery = expired();
    expect(recovery.admit(1, "alice", "project", true, 7)).toBeUndefined();
    expect(recovery.admit(2, "alice", "project", false, 7)).toBeUndefined();
    expect(recovery.hasPending).toBe(false);
    recovery.record(1, "alice", draft, 7);
    recovery.expire(2, "alice");
    expect(recovery.hasPending).toBe(false);
  });
  it("independently binds quarantine, project admission and consumption to the account", () => {
    const wrongExpiry = new CaptureExpiryDraft();
    wrongExpiry.record(1, "alice", draft, 7);
    wrongExpiry.expire(1, "bob");
    expect(wrongExpiry.hasPending).toBe(false);
    const wrongAdmission = expired();
    expect(wrongAdmission.projectFor("bob")).toBeUndefined();
    expect(wrongAdmission.admit(2, "bob", "project", true, 7)).toBeUndefined();
    expect(wrongAdmission.hasPending).toBe(false);
    const wrongTake = expired();
    wrongTake.admit(2, "alice", "project", true, 7);
    expect(wrongTake.take(2, "bob", identity, 7)).toBeUndefined();
    expect(wrongTake.take(2, "alice", identity, 7)).toBeUndefined();
  });
  it("rejects wrong project admission and repeated admission after another generation", () => {
    const wrongProject = expired();
    expect(wrongProject.admit(2, "alice", "other", true, 7)).toBeUndefined();
    expect(wrongProject.hasPending).toBe(false);
    const changedGeneration = expired();
    changedGeneration.admit(2, "alice", "project", true, 7);
    expect(
      changedGeneration.admit(3, "alice", "project", true, 7),
    ).toBeUndefined();
    expect(changedGeneration.hasPending).toBe(false);
  });
  it("drops mismatched source, video, project and generation rather than retrying them", () => {
    for (const change of [
      { sourceId: "other" },
      { videoId: "other" },
      { projectId: "other" },
    ]) {
      const recovery = expired();
      recovery.admit(2, "alice", "project", true, 7);
      expect(
        recovery.take(2, "alice", { ...identity, ...change }, 7),
      ).toBeUndefined();
      expect(recovery.take(2, "alice", identity, 7)).toBeUndefined();
    }
    const recovery = expired();
    recovery.admit(2, "alice", "project", true, 7);
    expect(recovery.take(3, "alice", identity, 7)).toBeUndefined();
    expect(recovery.hasPending).toBe(false);
  });
  it("preserves authorized metadata on a changed publication exactly once", () => {
    const recovery = expired();
    const changed = { ...identity, publication: "changed" };
    expect(recovery.take(2, "alice", changed, 7)).toBeUndefined();
    recovery.admit(2, "alice", "project", true, 7);
    expect(recovery.take(2, "alice", changed, 7)).toEqual({
      kind: "changed",
      draft,
    });
    expect(recovery.take(2, "alice", changed, 7)).toBeUndefined();
  });
  it.each([
    [3, "alice", {}, 7],
    [2, "bob", {}, 7],
    [2, "alice", { projectId: "other" }, 7],
    [2, "alice", { sourceId: "other" }, 7],
    [2, "alice", { videoId: "other" }, 7],
    [2, "alice", {}, 8],
  ] as const)(
    "refuses changed-publication metadata outside scope (%s, %s, %j, %s)",
    (generation, user, change, epoch) => {
      const recovery = expired();
      recovery.admit(2, "alice", "project", true, 7);
      expect(
        recovery.take(
          generation,
          user,
          { ...identity, ...change, publication: "changed" },
          epoch,
        ),
      ).toBeUndefined();
      expect(recovery.take(2, "alice", identity, 7)).toBeUndefined();
    },
  );
  it("retains only recovered text across another expiry, never historical selection", () => {
    const metadata = {
      ...identity,
      description: "  private\ncontext ",
      topics: "a, b",
    };
    const recovery = new CaptureExpiryDraft();
    recovery.record(2, "alice", metadata, 7);
    recovery.expire(2, "alice");
    expect(recovery.take(3, "alice", identity, 7)).toBeUndefined();
    recovery.admit(3, "alice", "project", true, 7);
    expect(
      recovery.take(3, "alice", { ...identity, publication: "new" }, 7),
    ).toEqual({ kind: "metadata", draft: metadata });
    expect(recovery.take(3, "alice", identity, 7)).toBeUndefined();
    for (const [user, epoch] of [
      ["bob", 7],
      ["alice", 8],
    ] as const) {
      recovery.record(3, "alice", metadata, 7);
      recovery.expire(3, "alice");
      recovery.admit(4, user, "project", true, epoch);
      expect(recovery.take(4, user, identity, epoch)).toBeUndefined();
    }
  });
  it("#307 refuses a new admission even when account, project and publication are identical", () => {
    const recovery = expired();
    expect(recovery.admit(2, "alice", "project", true, 8)).toBeUndefined();
    expect(recovery.hasPending).toBe(false);
    expect(recovery.take(2, "alice", identity, 8)).toBeUndefined();
    const changedAfterAdmission = expired();
    changedAfterAdmission.admit(2, "alice", "project", true, 7);
    expect(changedAfterAdmission.take(2, "alice", identity, 8)).toBeUndefined();
    expect(changedAfterAdmission.hasPending).toBe(false);
  });
  it("#307 quarantines unavailable reads and restores only after verification of the same epoch", () => {
    const recovery = expired();
    recovery.admit(2, "alice", "project", true, 7);
    recovery.quarantine(2, "alice");
    expect(recovery.hasPending).toBe(true);
    expect(recovery.take(2, "alice", identity, 7)).toBeUndefined();
    recovery.admit(2, "alice", "project", true, 7);
    expect(recovery.take(2, "alice", identity, 7)).toEqual({
      kind: "exact",
      draft,
    });
    const live = new CaptureExpiryDraft();
    live.record(1, "alice", draft, 7);
    live.quarantine(1, "alice");
    expect(live.take(1, "alice", identity, 7)).toBeUndefined();
    expect(live.admit(1, "alice", "project", true, 7)).toEqual({
      projectId: "project",
      sourceId: "source",
    });
    expect(live.take(1, "alice", identity, 7)).toEqual({
      kind: "exact",
      draft,
    });
  });
  it("rejects absent/invalid epochs at record time", () => {
    const recovery = new CaptureExpiryDraft();
    for (const epoch of [0, -1, NaN]) {
      recovery.record(1, "alice", draft, epoch);
      recovery.expire(1, "alice");
      expect(recovery.hasPending).toBe(false);
    }
  });
  it("clears on explicit departure or an in-flight save and never resurrects a consumed draft", () => {
    const recovery = expired();
    recovery.clear();
    expect(recovery.hasPending).toBe(false);
    recovery.record(1, "alice", draft, 7);
    recovery.record(1, "alice", undefined, 7);
    recovery.expire(1, "alice");
    expect(recovery.hasPending).toBe(false);
  });
});
