import { describe, expect, it } from "vitest";
import type { LibraryItem } from "@research-video/contracts";
import {
  acceptsStillWrite,
  canCropStill,
  verifyStillReceipt,
  reconcileStillRecords,
  refreshedStillSelection,
} from "./still-workspace-values.ts";

const still: Extract<LibraryItem, { kind: "still" }> = {
  id: "still",
  projectId: "project",
  sourceId: "source",
  createdBy: "member",
  kind: "still",
  content: { title: "Synthetic still" },
  version: 1,
  notes: "",
  topics: [],
  createdAt: "2026-11-20T12:00:00.000Z",
  updatedAt: "2026-11-20T12:00:00.000Z",
};
describe("still receipts", () => {
  it("accepts only a still from the exact requested project and source", () => {
    const scope = { projectId: "project", sourceId: "source" };
    expect(verifyStillReceipt(still, scope)).toBe(still);
    expect(verifyStillReceipt({ ...still, id: "new crop" }, scope).id).toBe(
      "new crop",
    );
    expect(() =>
      verifyStillReceipt({ ...still, projectId: "other" }, scope),
    ).toThrow();
    expect(() =>
      verifyStillReceipt({ ...still, sourceId: "other" }, scope),
    ).toThrow();
    expect(() =>
      verifyStillReceipt(
        { ...still, kind: "quote", content: { text: "Not a still" } },
        scope,
      ),
    ).toThrow();
    expect(() =>
      verifyStillReceipt(
        { ...still, id: "wrong" },
        { ...scope, itemId: still.id },
      ),
    ).toThrow();
  });
  it("drops receipts after abort or replacement", () => {
    const started = new AbortController();
    expect(acceptsStillWrite(started, started)).toBe(true);
    expect(acceptsStillWrite(null, started)).toBe(false);
    expect(acceptsStillWrite(new AbortController(), started)).toBe(false);
    started.abort();
    expect(acceptsStillWrite(started, started)).toBe(false);
  });
});
describe("retained crop eligibility", () => {
  it("requires writer access, exact asset identity and ready retained raster", () => {
    const asset = {
      itemId: still.id,
      displayUrl: "blob:kept",
      loading: false,
      unavailable: false,
    };
    expect(canCropStill(true, still.id, asset)).toBe(true);
    expect(canCropStill(false, still.id, asset)).toBe(false);
    expect(canCropStill(true, "other", asset)).toBe(false);
    expect(canCropStill(true, still.id, { ...asset, byReference: true })).toBe(
      false,
    );
    expect(canCropStill(true, still.id, { ...asset, loading: true })).toBe(
      false,
    );
    expect(canCropStill(true, still.id, { ...asset, unavailable: true })).toBe(
      false,
    );
    expect(canCropStill(true, still.id, { ...asset, displayUrl: "" })).toBe(
      false,
    );
  });
});

describe("passive still-list refresh", () => {
  const newer = { ...still, id: "new", createdBy: "bob" };
  it("retains the selected identity when another member inserts ahead", () => {
    const rows = reconcileStillRecords([still], [newer, { ...still }]);
    expect(rows[1]).toBe(still);
    expect(refreshedStillSelection(still.id, rows, false)).toBe(still.id);
    expect(refreshedStillSelection("", rows, true)).toBe(newer.id);
    expect(refreshedStillSelection("", rows, false)).toBe("");
    expect(refreshedStillSelection(still.id, [newer], false)).toBe("");
  });
  it("keeps acknowledged metadata against a stale read and accepts a newer version", () => {
    const accepted = {
      ...still,
      version: 2,
      content: { title: "Saved draft" },
    };
    expect(reconcileStillRecords([accepted], [still])[0]).toBe(accepted);
    const remote = { ...still, version: 3 };
    expect(reconcileStillRecords([accepted], [remote])[0]).toBe(remote);
    expect(reconcileStillRecords([accepted], [])).toEqual([]);
  });
});
