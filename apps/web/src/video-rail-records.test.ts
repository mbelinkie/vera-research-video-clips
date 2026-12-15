import { describe, expect, it } from "vitest";
import type {
  LibraryItem,
  ProjectMemberSummary,
} from "@research-video/contracts";
import {
  railClipRecord,
  resolveMemberName,
  verifyMemberRoster,
  recordAuthorDescription,
} from "./video-rail-records.ts";

const clip: Extract<LibraryItem, { kind: "clip" }> = {
  id: "clip",
  projectId: "project",
  sourceId: "video",
  kind: "clip",
  content: { startMs: 10, endMs: 100, text: "new clip" },
  createdBy: "bob",
  version: 1,
  notes: "note",
  topics: [],
  createdAt: "2026-12-15T00:00:00.000Z",
  updatedAt: "2026-12-15T00:00:00.000Z",
};
const bob: ProjectMemberSummary = {
  projectId: "project",
  userId: "bob",
  role: "researcher",
  version: 1,
  user: { id: "bob", handle: "bob", displayName: "Bob" },
  createdAt: clip.createdAt,
  updatedAt: clip.updatedAt,
};
describe("source rail refresh records", () => {
  it("keeps persisted clip identity, timing and actor, excluding other kinds", () => {
    expect(railClipRecord(clip)).toEqual([
      {
        id: "clip",
        startMs: 10,
        endMs: 100,
        text: "new clip",
        notes: "note",
        createdBy: "bob",
        createdAt: clip.createdAt,
      },
    ]);
    expect(railClipRecord({ ...clip, kind: "still", content: {} })).toEqual([]);
  });
  it("resolves a newly loaded member without inventing names before roster arrives", () => {
    expect(resolveMemberName(undefined, clip.createdBy)).toBe("");
    expect(resolveMemberName([bob], clip.createdBy)).toBe("Bob");
    expect(resolveMemberName([bob], "departed")).toBe("Former member");
    expect(
      recordAuthorDescription(clip.createdBy, "alice", (id) =>
        resolveMemberName([bob], id),
      ),
    ).toBe("Saved by Bob");
    expect(recordAuthorDescription(clip.createdBy, "bob", () => "")).toBe(
      "Saved by You",
    );
    expect(
      recordAuthorDescription(clip.createdBy, "alice", () => ""),
    ).toBeUndefined();
  });
  it("rejects out-of-scope roster records and mismatched member identity", () => {
    expect(verifyMemberRoster([bob], "project")).toEqual([bob]);
    expect(() => verifyMemberRoster([bob], "different")).toThrow();
    expect(() =>
      verifyMemberRoster([{ ...bob, userId: "alice" }], "project"),
    ).toThrow();
  });
});
