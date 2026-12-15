import { describe, expect, it } from "vitest";
import type { LibraryItem } from "@research-video/contracts";
import {
  acceptsStillWrite,
  canCropStill,
  canCropCapture,
  captureCropKey,
  captureCropPath,
  captureCropTarget,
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

describe("pinned capture crop", () => {
  const receipt = {
    captureId: "capture",
    sourceId: "source",
    itemId: "quote",
    assets: [
      {
        role: "top" as const,
        revisionId: "top-revision",
        width: 100,
        height: 300,
        normalizedRectangles: [],
      },
      {
        role: "passage" as const,
        revisionId: "passage-revision",
        width: 100,
        height: 300,
        normalizedRectangles: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.1 }],
      },
    ],
  };
  const target = captureCropTarget("project", "source", receipt, "top")!;
  const scope = { projectId: "project", sourceId: "source" };
  const preview = {
    key: captureCropKey(target),
    url: "blob:picture",
    width: 100,
    height: 300,
    loading: false,
    unavailable: false,
  };

  it("selects only an unambiguous role from the exact source receipt", () => {
    expect(target).toEqual({
      ...scope,
      captureId: "capture",
      role: "top",
      revisionId: "top-revision",
      width: 100,
      height: 300,
    });
    const passage = captureCropTarget("project", "source", receipt, "passage")!;
    expect(passage.revisionId).toBe("passage-revision");
    expect(captureCropPath(passage)).toBe(
      "/cloud-api/api/projects/project/extension-captures/capture/assets/passage?revisionId=passage-revision",
    );
    expect(
      captureCropTarget("project", "other", receipt, "top"),
    ).toBeUndefined();
    expect(
      captureCropTarget("project", "source", { ...receipt, assets: [] }, "top"),
    ).toBeUndefined();
    expect(
      captureCropTarget(
        "project",
        "source",
        { ...receipt, assets: [receipt.assets[0]!, receipt.assets[0]!] },
        "top",
      ),
    ).toBeUndefined();
    expect(
      captureCropTarget(
        "project",
        "source",
        { ...receipt, assets: [{ ...receipt.assets[0]!, width: 1.5 }] },
        "top",
      ),
    ).toBeUndefined();
  });

  it("requires writer, matching scope and exact decoded image identity", () => {
    expect(canCropCapture(true, target, scope, preview)).toBe(true);
    expect(canCropCapture(false, target, scope, preview)).toBe(false);
    expect(
      canCropCapture(true, target, { ...scope, projectId: "other" }, preview),
    ).toBe(false);
    expect(
      canCropCapture(true, target, { ...scope, sourceId: "other" }, preview),
    ).toBe(false);
    for (const different of [
      { ...target, captureId: "other" },
      { ...target, role: "passage" as const },
      { ...target, revisionId: "older" },
      { ...target, width: 99 },
      { ...target, height: 299 },
    ]) {
      expect(captureCropKey(different)).not.toBe(preview.key);
      expect(canCropCapture(true, different, scope, preview)).toBe(false);
    }
    for (const invalid of [
      { ...preview, width: 99 },
      { ...preview, height: 299 },
      { ...preview, loading: true },
      { ...preview, unavailable: true },
      { ...preview, url: "" },
    ])
      expect(canCropCapture(true, target, scope, invalid)).toBe(false);
  });
});
