import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { DisplayPage } from "../page-workspace-data.ts";
import { LiftedPageWorkspace } from "./page-workspace.generated.tsx";
import {
  type PageReviewView,
  type PageBoxDraft,
  pageBoxEdit,
  canConfirmPageBox,
  groupSummary,
  pagePictureSubtitle,
  pageWorkspaceValues,
  rasterSize,
  regionRects,
  regionTag,
} from "./page-workspace-values.ts";

const box = { x: 10, y: 20, width: 30, height: 40 };
const drawn = { id: "b", kind: "box", shape: "box", box } as const;
const text = {
  id: "t",
  kind: "text",
  shape: "lines",
  box,
  lineBoxes: [
    { ...box, height: 10 },
    { ...box, y: 35, height: 10 },
  ],
} as const;
function saved(revision = 2, digest = "a"): DisplayPage {
  const head = { revision, revisionHash: "sha256:" + digest.repeat(64) };
  return {
    kind: "page",
    id: "page",
    projectId: "project",
    sourceId: "source",
    head,
    revision: {
      schema: "vera.page-revision.v1",
      pageId: "page",
      sourceId: "source",
      ...head,
      capture: {
        captureId: "capture",
        rasterDigest: "sha256:" + "c".repeat(64),
        width: 1200,
        height: 2400,
      },
      groups: [
        {
          id: "real-group",
          name: "Actual highlight",
          regions: [drawn, { ...text, lineBoxes: [...text.lineBoxes] }],
        },
      ],
    },
  };
}
const picture = createElement("img", { alt: "Actual raster" });

describe("Page picture values", () => {
  it("uses the r5 empty writer rail, real confirmation and Sources back label", () => {
    const page = {
      ...saved(1),
      captureMetadata: {
        captureId: "capture",
        confirmedAt: "2026-11-20T14:05:00.000Z",
      },
    };
    page.revision.groups = [];
    const values = pageWorkspaceValues({
      title: "Article",
      page,
      pictureState: "ready",
      canWrite: true,
    });
    expect(values).toMatchObject({
      backLabel: "Sources",
      idleHead: "Add a region",
      addPageOn: true,
      savedOn: false,
      listOn: true,
      picLine: "Page picture · Picture confirmed, 20 Nov 2026, 2:05 pm UTC",
    });
    const markup = renderToStaticMarkup(
      createElement(LiftedPageWorkspace, values),
    );
    expect(markup).toContain("Add Page to Library");
    expect(markup).toContain(
      "Logs this picture as one Page, with or without highlights. Confirming a first region also adds it.",
    );
    expect(values.addPage).toBeUndefined();
    expect(values.idleHint).toBe(
      "Draw a box on the page picture, then choose a group and confirm. The page stays fully visible.",
    );
    expect(markup).not.toContain("Page · all changes saved");
    expect(
      pageWorkspaceValues({
        title: "Article",
        page,
        pictureState: "ready",
        canWrite: false,
      }),
    ).toMatchObject({
      idleHead: "Highlight groups",
      addPageOn: false,
      savedOn: false,
    });
  });

  it("keeps legacy and mismatched confirmation metadata truthful", () => {
    const page = saved();
    expect(pagePictureSubtitle(page, "ready")).toBe(
      "Page picture · revision 2",
    );
    page.captureMetadata = {
      captureId: "different",
      confirmedAt: "2026-11-20T14:05:00Z",
    };
    expect(pagePictureSubtitle(page, "ready")).toBe(
      "Page picture · revision 2",
    );
    page.captureMetadata = { captureId: "capture", confirmedAt: "invalid" };
    expect(pagePictureSubtitle(page, "ready")).toBe(
      "Page picture · revision 2",
    );
    page.captureMetadata.confirmedAt = "2026-11-21T00:05:00.000Z";
    expect(pagePictureSubtitle(page, "ready")).toBe(
      "Page picture · Picture confirmed, 21 Nov 2026, 12:05 am UTC",
    );
    expect(pagePictureSubtitle(page, "unavailable")).toBe(
      "Page picture unavailable · revision 2",
    );
    expect(pagePictureSubtitle(page, "loading")).toBe(
      "Loading saved page picture…",
    );
    expect(pagePictureSubtitle(null, undefined)).toBe("No page picture");
  });

  it("keeps the conflict warning in a saved empty Page", () => {
    const page = saved();
    page.revision.groups = [];
    const values = pageWorkspaceValues({
      title: "Article",
      page,
      latestPage: saved(2, "b"),
      pictureState: "ready",
    });
    expect(values).toMatchObject({
      addPageOn: false,
      savedOn: true,
      listOn: true,
    });
    expect(values.saveNote).toContain("Conflicting saved revision identity");
    const markup = renderToStaticMarkup(
      createElement(LiftedPageWorkspace, values),
    );
    expect(markup).toContain("Conflicting saved revision identity");
  });

  it("renders real catalog groups and the saved revision, not prototype content", () => {
    const values = pageWorkspaceValues({
      title: "Actual source",
      page: saved(3),
      pictureState: "ready",
      picture,
      openGroups: ["real-group"],
    });
    const markup = renderToStaticMarkup(
      createElement(LiftedPageWorkspace, values),
    );
    expect(markup).toContain("Actual highlight");
    expect(markup).toContain("revision 3");
    expect(markup).toContain("Actual raster");
    expect(markup).toContain("2 regions · 1 text, 1 box");
    expect(markup).toContain("Text · 2 lines");
    expect(markup).toContain("Drawn box · 30 × 40 px");
    expect(markup).not.toContain("Fairmount");
    expect(markup).not.toContain("Desktop capture");
    expect(markup).not.toContain("P-0412");
    expect(values).toMatchObject({
      idleHead: "Add a region",
      listOn: true,
      addPageOn: false,
      savedOn: true,
      picLine: "Page picture · revision 3",
    });
    expect(values.usesOn).toBe(false);
    expect(values.spotPressed).toBe(false);
    expect(values.wordsPressed).toBe(false);
    expect(values.boxPressed).toBe(true);
  });

  it("distinguishes absence, loading, and raster failure from saved metadata", () => {
    const absent = pageWorkspaceValues({ title: "Article" });
    const markup = renderToStaticMarkup(
      createElement(LiftedPageWorkspace, absent),
    );
    expect(markup).toContain("No page picture for this source");
    expect(markup).not.toContain("HTTP 403");
    expect(markup).not.toContain("all changes saved");
    const loading = pageWorkspaceValues({
      title: "Article",
      page: saved(),
      pictureState: "loading",
    });
    expect(absent).toMatchObject({
      idleOn: false,
      addPageOn: false,
      savedOn: false,
    });
    expect(loading).toMatchObject({
      idleHead: "Highlight groups",
      addPageOn: false,
      prepOn: true,
      hasPic: false,
      noPic: false,
      spotOff: true,
      listOn: true,
    });
    const failed = pageWorkspaceValues({
      title: "Article",
      page: saved(),
      pictureState: "unavailable",
      selectedGroup: "real-group",
      spotlight: true,
    });
    expect(failed).toMatchObject({
      idleHead: "Highlight groups",
      addPageOn: false,
      prepOn: false,
      hasPic: false,
      noPic: true,
      spotPressed: false,
      spotOff: true,
      listOn: true,
    });
    expect(failed.picLine).toContain("unavailable");
    expect(failed.captureMessage).toContain(
      "revision and groups are unchanged",
    );
    expect(failed.saveStateText).toContain("revision 2");
  });

  it("keeps displayed revision and geometry separate from a newer saved head", () => {
    const onLatest = () => {};
    const page = saved();
    const latestPage = saved(3, "b");
    page.captureMetadata = {
      captureId: "capture",
      confirmedAt: "2026-11-20T14:05:00.000Z",
    };
    latestPage.revision.capture.captureId = "latest-capture";
    latestPage.captureMetadata = {
      captureId: "latest-capture",
      confirmedAt: "2026-12-17T08:10:00.000Z",
    };
    latestPage.revision.capture.width = 200;
    latestPage.revision.groups = [];
    const values = pageWorkspaceValues({
      title: "Article",
      page,
      latestPage,
      pictureState: "ready",
      paneWidth: 634,
      onLatest,
    });
    expect(values).toMatchObject({
      recapBanner: true,
      szW: 600,
      szH: 1200,
      zoomLabel: "50%",
      startReview: onLatest,
      reviewing: false,
    });
    expect(values.picLine).toBe(
      "Page picture · Picture confirmed, 20 Nov 2026, 2:05 pm UTC",
    );
    expect(
      pageWorkspaceValues({
        title: "Article",
        page: latestPage,
        pictureState: "ready",
      }).picLine,
    ).toBe("Page picture · Picture confirmed, 17 Dec 2026, 8:10 am UTC");
    expect(values.recaptureMessage).toContain("Saved revision 3");
    expect(values.saveStateText).toContain("revision 2");
    expect(values.cards).toHaveLength(1);
    for (const other of [
      saved(),
      saved(1, "b"),
      { ...latestPage, sourceId: "other" },
      { ...latestPage, projectId: "other" },
      { ...latestPage, id: "other" },
      saved(2, "b"),
      saved(3),
    ]) {
      const result = pageWorkspaceValues({
        title: "Article",
        page,
        latestPage: other,
        pictureState: "ready",
        onLatest,
      });
      expect(result.recapBanner).toBe(false);
      expect(result.startReview).toBeUndefined();
    }
    expect(
      pageWorkspaceValues({
        title: "Article",
        page,
        latestPage: saved(2, "b"),
        pictureState: "ready",
      }).saveNote,
    ).toContain("Conflicting saved revision identity");
  });

  it("allows read-only region navigation only with a decoded raster", () => {
    const onRegion = vi.fn();
    const data = { title: "Article", page: saved(), canWrite: false, onRegion };
    const values = pageWorkspaceValues({ ...data, pictureState: "ready" });
    values.cards[0]!.regions[0]!.pick?.({} as never);
    expect(onRegion).toHaveBeenCalledWith("real-group", "b");
    expect(values).toMatchObject({
      canEdit: false,
      idleHead: "Highlight groups",
      addPageOn: false,
      savedOn: false,
      listOn: true,
    });
    expect(
      pageWorkspaceValues({ ...data, pictureState: "unavailable" }).cards[0]!
        .regions[0]!.pick,
    ).toBeUndefined();
  });

  it("uses r5 summaries and shapes without inventing OCR text", () => {
    const lines = { ...text, lineBoxes: [...text.lineBoxes] };
    expect(groupSummary([])).toBe("0 regions");
    expect(groupSummary([drawn])).toBe("1 region · 1 box");
    expect(groupSummary([drawn, lines])).toBe("2 regions · 1 text, 1 box");
    expect(groupSummary([drawn, { ...drawn, id: "b2" }])).toBe(
      "2 regions · 2 boxes",
    );
    expect(regionTag(drawn)).toBe("Box");
    expect(regionTag(lines)).toBe("Text · 2 lines");
    expect(regionTag({ ...lines, lineBoxes: [lines.lineBoxes[0]!] })).toBe(
      "Text · 1 line",
    );
    expect(regionTag({ ...lines, shape: "box" })).toBe("Text · one box");
    expect(regionRects(lines)).toEqual(lines.lineBoxes);
    expect(regionRects({ ...lines, shape: "box" })).toEqual([box]);
  });

  it("renders the Draw box hint without enabling Select words", () => {
    const values = pageWorkspaceValues({
      title: "Article",
      page: saved(),
      pictureState: "ready",
      picture,
    });
    const hint =
      "Draw a box on the page picture, or choose Draw box to enter pixel coordinates. Choose a group to see its outlines.";
    expect(values.toolHint).toBe(hint);
    expect(
      renderToStaticMarkup(createElement(LiftedPageWorkspace, values)),
    ).toContain(hint);
    expect(values).toMatchObject({
      pageDown: undefined,
      pageKey: undefined,
      setWords: undefined,
      setBox: undefined,
      pageAria: "Saved page picture",
    });
  });

  it("renders distinct read-only, missing picture and Spotlight hints", () => {
    const base = {
      title: "Article",
      page: saved(),
      pictureState: "ready" as const,
      picture,
    };
    const cases = [
      {
        values: pageWorkspaceValues({ ...base, canWrite: false }),
        hint: "Viewing only. Choose a group to see its outlines on the page.",
      },
      {
        values: pageWorkspaceValues({
          ...base,
          pictureState: "unavailable",
          selectedGroup: "real-group",
          spotlight: true,
        }),
        hint: "Highlights need a picture of the page.",
      },
      {
        values: pageWorkspaceValues({
          ...base,
          selectedGroup: "real-group",
          spotlight: true,
        }),
        hint: "Spotlight preview of Actual highlight: what the video will show. Click elsewhere or press Escape to return to outlines.",
      },
    ];
    for (const { values, hint } of cases) {
      expect(values.toolHint).toBe(hint);
      expect(
        renderToStaticMarkup(createElement(LiftedPageWorkspace, values)),
      ).toContain(hint);
    }
    expect(cases[0]!.values.toolsOn).toBe(false);
    expect(cases[1]!.values.spotPressed).toBe(false);
    expect(cases[2]!.values.spotPressed).toBe(true);
  });

  it("fits both axes at one scale, respects native size and a consistent desktop rail", () => {
    const capture = { width: 1200, height: 2400 };
    expect(rasterSize(capture, true, 634)).toEqual({
      width: 600,
      height: 1200,
      zoomLabel: "50%",
    });
    expect(rasterSize(capture, false, 634)).toEqual({
      width: 1200,
      height: 2400,
      zoomLabel: "100%",
    });
    expect(rasterSize(capture, true, 34)).toEqual({
      width: 180,
      height: 360,
      zoomLabel: "15%",
    });
    expect(rasterSize({ width: 40, height: 80 }, true, 634)).toEqual({
      width: 40,
      height: 80,
      zoomLabel: "100%",
    });
    const base = {
      title: "Article",
      page: saved(),
      pictureState: "ready" as const,
    };
    for (const compact of [false, true]) {
      const values = pageWorkspaceValues({ ...base, compact });
      expect(values.bodyGrid).toContain(
        "grid-template-columns:minmax(0,1fr) min(380px,45%)",
      );
      expect(
        renderToStaticMarkup(createElement(LiftedPageWorkspace, values)),
      ).toContain("grid-template-columns:minmax(0,1fr) min(380px,45%)");
    }
    const viewer = pageWorkspaceValues({
      ...base,
      canWrite: false,
      selectedGroup: "real-group",
      spotlight: true,
    });
    expect(viewer).toMatchObject({
      viewOnly: true,
      canEdit: false,
      toolsOn: false,
      savedOn: false,
      spotPressed: true,
      spotOff: false,
    });
  });
});

describe("real scoped recapture review values", () => {
  // Use wire UUIDs for decisions (the older display-only fixtures use short ids).
  function fixture() {
    const page = saved();
    const a = "10000000-0000-4000-8000-000000000000";
    const b = "20000000-0000-4000-8000-000000000000";
    page.revision.groups[0]!.regions[0] = { ...drawn, id: a };
    page.revision.groups[0]!.regions[1] = {
      ...text,
      id: b,
      lineBoxes: [...text.lineBoxes],
    };
    const review: PageReviewView = {
      own: {
        projectId: page.projectId,
        sourceId: page.sourceId,
        pageId: page.id,
        reviewId: "review",
        expectedSourceVersion: 1,
        review: {
          baseHead: page.head,
          capture: {
            ...page.revision.capture,
            captureId: "replacement",
            width: 400,
            height: 600,
          },
          regions: [
            { regionId: b, outcome: "ambiguous" },
            { regionId: a, outcome: "missing" },
          ],
        },
      },
      entered: false,
      verified: true,
      replacementState: "ready",
      busy: false,
      decisions: new Map(),
      onStart: vi.fn(),
      onRemove: vi.fn(),
      onRedraw: vi.fn(),
      onSave: vi.fn(),
      onDiscard: vi.fn(),
      onConfirmDraft: vi.fn(),
    };
    return {
      page,
      a,
      b,
      review,
      data: {
        title: "Article",
        page,
        latestPage: page,
        pictureState: "ready" as const,
        paneWidth: 634,
      },
    };
  }
  it("keeps the old pin until review entry and prioritizes newer or conflicting saved heads", () => {
    const { data, review } = fixture();
    const values = pageWorkspaceValues({ ...data, review });
    expect(values).toMatchObject({
      recapBanner: true,
      reviewLabel: "Review recapture",
      reviewing: false,
      szW: 600,
      szH: 1200,
      startReview: review.onStart,
    });
    expect(
      pageWorkspaceValues({ ...data, review, latestPage: saved(3, "b") }),
    ).toMatchObject({
      recapBanner: true,
      reviewLabel: "View latest saved revision",
      reviewing: false,
    });
    for (const options of [
      { latestPage: saved(2, "b") },
      { latestPage: null },
      { canWrite: false },
      { review: { ...review, own: { ...review.own, sourceId: "foreign" } } },
    ]) {
      expect(
        pageWorkspaceValues({ ...data, review, ...options }),
      ).toMatchObject({ recapBanner: false, reviewing: false });
    }
  });
  it("uses replacement sizing, stable row order, explicit choices and next unresolved navigation", () => {
    const { data, a, b, review } = fixture();
    const entered = { ...review, entered: true };
    const values = pageWorkspaceValues({ ...data, review: entered });
    expect(values).toMatchObject({
      reviewing: true,
      recapBanner: false,
      szW: 400,
      szH: 600,
      rvDone: 0,
      rvTotal: 2,
      useRevOff: true,
      useRevLabel: "Use as revision 3",
      keepRevLabel: "Discard recapture",
      listOn: false,
      toolsOn: false,
      spotOff: true,
      canEdit: false,
    });
    expect(values.rvItems.map((r) => r.id)).toEqual([a, b]);
    expect(values.rvItems[0]!.acts.map((act) => act.label)).toEqual([
      "Redraw as box",
      "Remove",
    ]);
    values.rvItems[0]!.acts[1]!.go?.({} as never);
    expect(review.onRemove).toHaveBeenCalledWith(a, b);
    values.rvItems[1]!.acts[0]!.go?.({} as never);
    expect(review.onRedraw).toHaveBeenCalledWith(b);
    const draft = pageWorkspaceValues({
      ...data,
      review: { ...entered, draft: { regionId: b } },
    });
    expect(draft).toMatchObject({
      rvDone: 0,
      hasDraft: true,
      confirmOff: true,
      useRevOff: true,
    });
    const decisions = new Map([
      [a, { regionId: a, decision: "remove" as const }],
      [b, { regionId: b, decision: "remove" as const }],
    ]);
    const complete = { ...entered, decisions };
    expect(pageWorkspaceValues({ ...data, review: complete })).toMatchObject({
      rvDone: 2,
      useRevOff: false,
      useRev: review.onSave,
      keepRev: review.onDiscard,
    });
    expect(
      pageWorkspaceValues({
        ...data,
        review: {
          ...complete,
          draft: { regionId: b, box: { x: 1, y: 2, width: 3, height: 4 } },
        },
      }),
    ).toMatchObject({
      rvDone: 2,
      useRevOff: true,
      confirmOff: false,
      confirmDraft: review.onConfirmDraft,
    });
    for (const disabled of [
      { busy: true },
      { verified: false },
      { replacementState: "unavailable" as const },
    ]) {
      const blocked = pageWorkspaceValues({
        ...data,
        review: { ...complete, ...disabled },
      });
      expect(blocked.useRevOff).toBe(true);
      expect(
        blocked.rvItems.every((row) =>
          row.acts.every((act) => act.go === undefined),
        ),
      ).toBe(true);
    }
    expect(
      renderToStaticMarkup(createElement(LiftedPageWorkspace, values)),
    ).toContain("Discard recapture");
  });
  it("permits an explicitly entered empty review but blocks stale drafts", () => {
    const { page, data, review } = fixture();
    page.revision.groups = [];
    const empty = {
      ...review,
      entered: true,
      own: { ...review.own, review: { ...review.own.review, regions: [] } },
    };
    expect(pageWorkspaceValues({ ...data, review: empty })).toMatchObject({
      rvDone: 0,
      rvTotal: 0,
      useRevOff: false,
    });
    expect(
      pageWorkspaceValues({
        ...data,
        review: { ...empty, draft: { regionId: "foreign" } },
      }).useRevOff,
    ).toBe(true);
  });
});

describe("Page picture saved group commands", () => {
  it("dispatches scoped rename, move, remove and group removal only for a current writable picture", () => {
    const page = saved();
    page.revision.groups.push({ id: "other", name: "Other", regions: [] });
    const onEdit = vi.fn();
    const onRename = vi.fn();
    const onRenameChange = vi.fn();
    const onRenameCancel = vi.fn();
    const data = {
      title: "Article",
      page,
      pictureState: "ready" as const,
      onEdit,
      onRename,
      onRenameChange,
      onRenameCancel,
      onMoveNew: vi.fn(),
      rename: { groupId: "real-group", name: "New name" },
    };
    const card = pageWorkspaceValues(data).cards[0]!;
    const click = {} as never;
    card.renameOpen?.(click);
    card.renameSet?.({ target: { value: "Next" } } as never);
    card.renameSave?.(click);
    card.regions[0]!.move?.({ target: { value: "other" } } as never);
    card.regions[0]!.move?.({ target: { value: "__new" } } as never);
    expect(data.onMoveNew).toHaveBeenCalledWith("real-group", "b");
    card.regions[0]!.remove?.(click);
    card.removeGroup?.(click);
    expect(onRename).toHaveBeenCalledWith("real-group", "Actual highlight");
    expect(onRenameChange).toHaveBeenCalledWith("Next");
    expect(onEdit.mock.calls).toEqual([
      [{ kind: "rename_group", groupId: "real-group", name: "New name" }],
      [
        {
          kind: "move_region",
          groupId: "real-group",
          regionId: "b",
          toGroupId: "other",
        },
      ],
      [{ kind: "remove_region", groupId: "real-group", regionId: "b" }],
      [{ kind: "remove_group", groupId: "real-group" }],
    ]);
    onEdit.mockClear();
    for (const override of [
      { canWrite: false },
      { pictureState: "loading" as const },
      { latestPage: saved(3, "b") },
      { latestPage: saved(2, "b") },
      { editBusy: true },
    ]) {
      const disabled = pageWorkspaceValues({ ...data, ...override }).cards[0]!;
      disabled.renameOpen?.(click);
      disabled.renameSave?.(click);
      disabled.regions[0]!.move?.({ target: { value: "other" } } as never);
      disabled.regions[0]!.remove?.(click);
      disabled.removeGroup?.(click);
    }
    expect(onEdit).not.toHaveBeenCalled();
  });
});

describe("saved Page drawn box drafts", () => {
  const page = saved();
  const draft: PageBoxDraft = {
    id: "new-region",
    box,
    groupId: "real-group",
    newName: "",
    editing: false,
  };
  const base = {
    title: "Article",
    page,
    pictureState: "ready" as const,
    onEdit: vi.fn(),
    onBoxStart: vi.fn(),
    onBoxEdit: vi.fn(),
    onBoxConfirm: vi.fn(),
    onBoxCancel: vi.fn(),
    onBoxName: vi.fn(),
    onBoxDestination: vi.fn(),
  };
  it("offers only Draw box and edit for drawn boxes, and exposes the destination and confirmation", () => {
    const values = pageWorkspaceValues({ ...base, boxDraft: draft });
    expect(values).toMatchObject({
      wordsPressed: false,
      boxPressed: true,
      hasDraft: true,
      showDest: true,
      confirmOff: false,
      destNew: false,
    });
    const click = {} as never;
    values.setBox?.(click);
    values.cards[0]!.regions[0]!.edit?.(click);
    expect(values.cards[0]!.regions[1]!.edit).toBeUndefined();
    values.destOpts.find((o) => o.id === "__new")?.pick?.({} as never);
    values.confirmDraft?.(click);
    values.cancelBtn?.(click);
    expect(base.onBoxStart).toHaveBeenCalled();
    expect(base.onBoxEdit).toHaveBeenCalledWith("real-group", "b");
    expect(base.onBoxDestination).toHaveBeenCalledWith("__new");
    expect(base.onBoxConfirm).toHaveBeenCalled();
    expect(base.onBoxCancel).toHaveBeenCalled();
  });
  it("constructs exactly the three approved edit commands and preserves the edited identity", () => {
    const id = () => "new-group";
    const region = { id: draft.id, kind: "box", shape: "box", box };
    expect(pageBoxEdit(page, draft, id)).toEqual({
      kind: "add_region",
      groupId: "real-group",
      region,
    });
    const newDraft = { ...draft, groupId: "__new", newName: "  New  " };
    expect(pageBoxEdit(page, newDraft, id)).toEqual({
      kind: "add_group",
      groupId: "new-group",
      name: "New",
      region,
    });
    const edit = { ...draft, id: "b", editing: true };
    expect(pageBoxEdit(page, edit, id)).toEqual({
      kind: "set_region_geometry",
      groupId: "real-group",
      regionId: "b",
      box,
    });
    expect(pageWorkspaceValues({ ...base, boxDraft: edit }).showDest).toBe(
      false,
    );
    for (const invalid of [
      { ...draft, box: undefined },
      { ...draft, box: { ...box, x: 1200 } },
      { ...draft, groupId: "unknown" },
      { ...newDraft, newName: " " },
      { ...edit, id: "t" },
    ]) {
      expect(canConfirmPageBox(page, invalid)).toBe(false);
      expect(pageBoxEdit(page, invalid, id)).toBeUndefined();
      expect(
        pageWorkspaceValues({ ...base, boxDraft: invalid }).confirmOff,
      ).toBe(true);
    }
  });
  it("retains a stale draft without allowing a write and hides a viewer's draft and tools", () => {
    const stale = pageWorkspaceValues({
      ...base,
      boxDraft: draft,
      latestPage: saved(3, "b"),
    });
    expect(stale).toMatchObject({
      hasDraft: true,
      confirmOff: true,
      confirmDraft: undefined,
      setBox: undefined,
    });
    const viewer = pageWorkspaceValues({
      ...base,
      boxDraft: draft,
      canWrite: false,
    });
    expect(viewer).toMatchObject({
      hasDraft: false,
      toolsOn: false,
      confirmOff: true,
      setBox: undefined,
    });
    expect(viewer.cards[0]!.regions[0]!.edit).toBeUndefined();
  });
});
