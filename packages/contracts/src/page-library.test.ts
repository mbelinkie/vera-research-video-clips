import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LibraryItemSchema } from "./library.ts";
import {
  CreatePageRequestSchema,
  DiscardPendingPageCaptureSchema,
  SetPendingPageCaptureSchema,
  EditPageRequestSchema,
  PageLibraryItemSchema,
  PageRevisionSchema,
  RefreshPageRequestSchema,
} from "./page-library.ts";
import {
  applyPageEdit,
  commitRefresh,
  createPage,
  pageHead,
  readPageHistory,
  type RefreshCommit,
  type RefreshReview,
} from "./page-revision.ts";
import { trustedEvidence } from "../test/fixtures/page-revision/trusted-refresh.ts";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../test/fixtures/page-revision/${name}.json`, import.meta.url),
      "utf8",
    ),
  );
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const time = "2026-12-09T10:00:00.000Z";
const capture = {
  captureId: id(3),
  rasterDigest: `sha256:${"a".repeat(64)}`,
  width: 1200,
  height: 5000,
};
const create = { expectedSourceVersion: 1, capture, idempotencyKey: "create" };

describe("Research Page wire boundary", () => {
  it("creates an empty Page and edits below the fold without changing historical hashes", () => {
    const parsed = CreatePageRequestSchema.parse(create);
    const history = createPage({
      pageId: id(1),
      sourceId: id(2),
      capture: parsed.capture,
      savedAt: time,
    });
    const expected = pageHead(history);
    expect(history.revisions[0]?.groups).toEqual([]);
    const request = EditPageRequestSchema.parse({
      expected,
      idempotencyKey: "edit",
      edit: {
        kind: "add_group",
        groupId: id(4),
        name: "Below fold",
        region: {
          id: id(5),
          kind: "box",
          shape: "box",
          box: { x: 10, y: 4000, width: 100, height: 50 },
        },
      },
    });
    const added = applyPageEdit(history, request.expected, request.edit, time);
    expect(added.ok).toBe(true);
    if (!added.ok) throw Error(added.reason);
    expect(added.revision.groups[0]?.regions[0]?.box.y).toBe(4000);
    expect(added.history.revisions[0]?.revisionHash).toBe(
      expected.revisionHash,
    );
    expect(
      applyPageEdit(added.history, expected, request.edit, time),
    ).toMatchObject({ ok: false, reason: "stale_head" });
    const wrongHash = { revision: 2, revisionHash: expected.revisionHash };
    expect(
      applyPageEdit(added.history, wrongHash, request.edit, time),
    ).toMatchObject({ ok: false, reason: "stale_head" });
    const undo = EditPageRequestSchema.parse({
      expected: pageHead(added.history),
      idempotencyKey: "undo",
      edit: { kind: "restore_revision", ...expected },
    });
    const restored = applyPageEdit(
      added.history,
      undo.expected,
      undo.edit,
      time,
    );
    expect(restored).toMatchObject({
      ok: true,
      revision: { revision: 3, groups: [] },
    });
    expect(added.revision.groups).toHaveLength(1);
    const item = {
      kind: "page",
      id: id(1),
      sourceId: id(2),
      projectId: id(9),
      head: pageHead(added.history),
      revision: added.revision,
    };
    expect(PageLibraryItemSchema.parse(item)).toEqual(item);
    expect(
      PageLibraryItemSchema.safeParse({ ...item, sourceId: id(8) }).success,
    ).toBe(false);
    expect(
      PageRevisionSchema.safeParse({
        ...added.revision,
        revisionHash: expected.revisionHash,
      }).success,
    ).toBe(false);
    expect(LibraryItemSchema.safeParse(item).success).toBe(false);
  });

  it("preserves the committed revision and optional pending metadata without changing the old envelope", () => {
    const history = createPage({
      pageId: id(1),
      sourceId: id(2),
      capture,
      savedAt: time,
    });
    const item = {
      kind: "page",
      id: id(1),
      sourceId: id(2),
      projectId: id(9),
      head: pageHead(history),
      revision: history.revisions[0],
    };
    const pendingCapture = {
      capture: { ...capture, captureId: id(6) },
      capturedAt: time,
      baseHead: item.head,
      sourceVersion: 2,
    };
    const absent = PageLibraryItemSchema.parse(item);
    expect(absent).toStrictEqual(item);
    expect(absent).not.toHaveProperty("pendingCapture");
    expect(
      PageLibraryItemSchema.parse({ ...item, pendingCapture }),
    ).toStrictEqual({
      ...item,
      pendingCapture,
    });
    const edited = applyPageEdit(
      history,
      item.head,
      {
        kind: "add_group",
        groupId: id(4),
        name: "New group",
      },
      time,
    );
    if (!edited.ok) throw Error(edited.reason);
    const newer = {
      ...item,
      head: pageHead(edited.history),
      revision: edited.revision,
    };
    expect(
      PageLibraryItemSchema.parse({ ...newer, pendingCapture }),
    ).toStrictEqual({
      ...newer,
      pendingCapture,
    });
    for (const invalid of [
      null,
      { ...pendingCapture, capturedAt: "yesterday" },
      { ...pendingCapture, capturedAt: "2026-12-09T10:00:00" },
      { ...pendingCapture, sourceVersion: 0 },
      { ...pendingCapture, sourceVersion: 1.5 },
      {
        ...pendingCapture,
        capture: { ...pendingCapture.capture, objectKey: "secret" },
      },
      { ...pendingCapture, confirmedBy: id(7) },
      { ...pendingCapture, baseHead: { ...item.head, revision: 2 } },
      {
        ...pendingCapture,
        baseHead: { ...item.head, revisionHash: capture.rasterDigest },
      },
      { ...pendingCapture, capture },
    ]) {
      expect(
        PageLibraryItemSchema.safeParse({ ...item, pendingCapture: invalid })
          .success,
      ).toBe(false);
    }
  });

  it("requires exact head and capture reference for attach, and exact pending ID for discard", () => {
    const expected = { revision: 1, revisionHash: capture.rasterDigest };
    const attach = { expectedSourceVersion: 1, expected, capture };
    const discard = { expected, captureId: capture.captureId };
    expect(SetPendingPageCaptureSchema.parse(attach)).toStrictEqual(attach);
    expect(DiscardPendingPageCaptureSchema.parse(discard)).toStrictEqual(
      discard,
    );
    for (const invalid of [
      { ...attach, capturedAt: time },
      { ...attach, sourceVersion: 1 },
      { ...attach, expectedSourceVersion: 0 },
      { ...attach, expectedSourceVersion: Number.MAX_SAFE_INTEGER + 1 },
      { ...attach, expected: { revision: 1 } },
      { ...attach, expected: { ...expected, extra: true } },
      { ...attach, capture: { ...capture, rasterDigest: "unverified" } },
      { ...attach, capture: { ...capture, objectKey: "secret" } },
    ]) {
      expect(SetPendingPageCaptureSchema.safeParse(invalid).success).toBe(
        false,
      );
    }
    for (const invalid of [
      { expected },
      { ...discard, captureId: "not-a-uuid" },
      { ...discard, expected: { revision: 1 } },
      { ...discard, expected: { ...expected, revision: 0 } },
      { ...discard, expectedSourceVersion: 1 },
      { ...discard, capturedAt: time },
    ]) {
      expect(DiscardPendingPageCaptureSchema.safeParse(invalid).success).toBe(
        false,
      );
    }
  });

  it("rejects invalid envelopes, authority fields and forged evidence markers", () => {
    for (const invalid of [
      { ...create, savedAt: time },
      { ...create, expectedSourceVersion: Number.MAX_SAFE_INTEGER + 1 },
      { ...create, capture: { ...capture, width: 1.5 } },
      { ...create, capture: { ...capture, objectKey: "untrusted" } },
      { ...create, capture: { ...capture, rasterDigest: "a".repeat(64) } },
    ])
      expect(CreatePageRequestSchema.safeParse(invalid).success).toBe(false);
    const expected = { revision: 1, revisionHash: capture.rasterDigest };
    const request = { expected, idempotencyKey: "edit" };
    for (const edit of [
      { kind: "restore_revision", revision: 1 },
      { kind: "move_region", groupId: id(1), regionId: id(2) },
      {
        kind: "set_region_geometry",
        groupId: id(1),
        regionId: id(2),
        box: { x: 0, y: 0, width: -1, height: 1 },
      },
      {
        kind: "add_region",
        groupId: id(1),
        region: {
          id: id(2),
          kind: "box",
          shape: "box",
          box: { x: 0, y: 0, width: 1, height: 1 },
          remap: { evidenceId: id(3) },
        },
      },
    ])
      expect(
        EditPageRequestSchema.safeParse({ ...request, edit }).success,
      ).toBe(false);
    const refresh = {
      action: "save",
      expectedSourceVersion: 1,
      expected,
      capture,
      reviewId: id(7),
      confirmationDigest: capture.rasterDigest,
      idempotencyKey: "refresh",
      decisions: [{ regionId: id(2), decision: "accept" }],
    };
    expect(RefreshPageRequestSchema.safeParse(refresh).success).toBe(true);
    expect(
      RefreshPageRequestSchema.safeParse({ ...refresh, trustedEvidence: {} })
        .success,
    ).toBe(false);
    expect(
      RefreshPageRequestSchema.safeParse({
        ...refresh,
        decisions: [...refresh.decisions, ...refresh.decisions],
      }).success,
    ).toBe(false);
    expect(
      RefreshPageRequestSchema.safeParse({ action: "cancel", reviewId: id(7) })
        .success,
    ).toBe(true);
  });

  it("consumes upstream histories and real Spotlight confirmation fixtures unchanged", () => {
    const saved = fixture("saved-build");
    expect(readPageHistory(saved.history)).toEqual(saved.history);
    for (const name of ["normal-refresh", "conflicting-refresh"]) {
      const f = fixture(name);
      const history = readPageHistory(f.history);
      const review: RefreshReview = f.review;
      const commit: RefreshCommit = f.commit;
      const result = commitRefresh(
        history,
        review,
        commit,
        time,
        trustedEvidence(history, review.capture),
      );
      expect(result.ok).toBe(f.expect.ok);
      if (result.ok) expect(result.revision.revision).toBe(f.expect.revision);
      else expect(result.reason).toBe(f.expect.reason);
      if (name === "normal-refresh") {
        const evidence = trustedEvidence(history, review.capture);
        const remapped = review.regions.find((r) => r.outcome === "remapped")!;
        const wrongOld = {
          ...evidence,
          oldConfirmationByRegion: {
            ...evidence.oldConfirmationByRegion,
            [remapped.regionId]: id(99),
          },
        };
        expect(
          commitRefresh(history, review, commit, time, wrongOld),
        ).toMatchObject({ ok: false, reason: "invalid_review" });
      }
    }
  });
});
