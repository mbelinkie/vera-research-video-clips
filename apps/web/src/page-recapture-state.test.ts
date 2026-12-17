import { describe, expect, it } from "vitest";
import type { DisplayPage } from "./page-workspace-data.ts";
import {
  selectPageRecaptureState,
  type PendingPageRecapture,
} from "./page-recapture-state.ts";

const pageId = "10000000-0000-4000-8000-000000000000";
const projectId = "20000000-0000-4000-8000-000000000000";
const sourceId = "30000000-0000-4000-8000-000000000000";
const captureId = "40000000-0000-4000-8000-000000000000";
const otherId = "50000000-0000-4000-8000-000000000000";
const hash = (c: string) => "sha256:" + c.repeat(64);

function saved(revision = 2, digest = "a"): DisplayPage {
  const head = { revision, revisionHash: hash(digest) };
  return {
    kind: "page",
    id: pageId,
    projectId,
    sourceId,
    head,
    revision: {
      schema: "vera.page-revision.v1",
      pageId,
      sourceId,
      ...head,
      capture: {
        captureId,
        rasterDigest: hash("c"),
        width: 800,
        height: 1200,
      },
      groups: [],
    },
  };
}

function pendingFor(page: DisplayPage): PendingPageRecapture {
  return {
    projectId: page.projectId,
    sourceId: page.sourceId,
    pageId: page.id,
    baseRevision: page.head.revision,
    baseRevisionHash: page.head.revisionHash,
  };
}

describe("Page recapture state", () => {
  it("returns neutral without a pending capture on the exact same saved head", () => {
    const opened = saved();
    expect(selectPageRecaptureState(opened, saved())).toBe("neutral");
    expect(selectPageRecaptureState(opened, saved(), null)).toBe("neutral");
  });

  it("offers review only on the exact latest saved revision", () => {
    const opened = saved();
    expect(selectPageRecaptureState(opened, saved(), pendingFor(opened))).toBe(
      "review-recapture",
    );
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["opened base", pendingFor(saved())],
    ["latest base", pendingFor(saved(3, "b"))],
    ["wrong scope", { ...pendingFor(saved(3, "b")), sourceId: otherId }],
  ] as const)(
    "prioritizes the newer saved head with %s pending metadata",
    (_, pending) => {
      expect(selectPageRecaptureState(saved(), saved(3, "b"), pending)).toBe(
        "view-latest-saved-revision",
      );
    },
  );

  it("recognizes a newer saved head across skipped revisions", () => {
    expect(selectPageRecaptureState(saved(), saved(5, "d"))).toBe(
      "view-latest-saved-revision",
    );
  });

  it.each([
    ["base number", { baseRevision: 1 }],
    ["future base number", { baseRevision: 3 }],
    ["base digest", { baseRevisionHash: hash("b") }],
    ["project", { projectId: otherId }],
    ["source", { sourceId: otherId }],
    ["Page", { pageId: otherId }],
  ] as const)("refuses pending metadata with wrong %s", (_, change) => {
    const opened = saved();
    expect(
      selectPageRecaptureState(opened, saved(), {
        ...pendingFor(opened),
        ...change,
      }),
    ).toBe("neutral");
  });

  it("does not advertise either action for absent, older or conflicting latest heads", () => {
    const opened = saved();
    for (const latest of [
      null,
      undefined,
      saved(1, "b"),
      saved(2, "b"),
      saved(3, "a"),
      saved(1, "a"),
    ]) {
      expect(selectPageRecaptureState(opened, latest, pendingFor(opened))).toBe(
        "neutral",
      );
      expect(selectPageRecaptureState(opened, latest)).toBe("neutral");
      if (latest)
        expect(
          selectPageRecaptureState(opened, latest, pendingFor(latest)),
        ).toBe("neutral");
    }
    for (const absent of [null, undefined]) {
      expect(selectPageRecaptureState(absent, opened, pendingFor(opened))).toBe(
        "neutral",
      );
    }
  });

  it("refuses both actions across each saved receipt scope boundary", () => {
    const opened = saved();
    for (const latest of [saved(), saved(3, "b")]) {
      // These are valid internally consistent receipts for different scopes.
      const others = [
        { ...latest, projectId: otherId },
        {
          ...latest,
          sourceId: otherId,
          revision: { ...latest.revision, sourceId: otherId },
        },
        {
          ...latest,
          id: otherId,
          revision: { ...latest.revision, pageId: otherId },
        },
      ];
      for (const other of others) {
        expect(selectPageRecaptureState(opened, other)).toBe("neutral");
        expect(
          selectPageRecaptureState(opened, other, pendingFor(opened)),
        ).toBe("neutral");
        expect(selectPageRecaptureState(opened, other, pendingFor(other))).toBe(
          "neutral",
        );
      }
    }
  });

  it("recomputes from supplied heads and pending metadata without changing them", () => {
    const opened = saved();
    Object.freeze(opened.head);
    Object.freeze(opened.revision.capture);
    Object.freeze(opened.revision.groups);
    Object.freeze(opened.revision);
    Object.freeze(opened);
    const latest = saved();
    Object.freeze(latest.head);
    Object.freeze(latest.revision.capture);
    Object.freeze(latest.revision.groups);
    Object.freeze(latest.revision);
    Object.freeze(latest);
    const pending = Object.freeze(pendingFor(opened));
    const before = structuredClone({ opened, latest, pending });
    expect(selectPageRecaptureState(opened, latest, pending)).toBe(
      "review-recapture",
    );
    expect(selectPageRecaptureState(opened, opened)).toBe("neutral");
    const committed = saved(3, "b");
    expect(selectPageRecaptureState(opened, committed, pending)).toBe(
      "view-latest-saved-revision",
    );
    expect(selectPageRecaptureState(committed, committed, pending)).toBe(
      "neutral",
    );
    expect(
      selectPageRecaptureState(committed, committed, pendingFor(committed)),
    ).toBe("review-recapture");
    expect({ opened, latest, pending }).toEqual(before);
  });
});
