import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { DisplayPage } from "../page-workspace-data.ts";
import { LiftedPageWorkspace } from "./page-workspace.generated.tsx";
import {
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
      picLine: "Page picture · Picture confirmed, 20 Nov 2026, 14:05 UTC",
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
      "Select words or draw a box on the page picture, then choose a group and confirm. The page stays fully visible.",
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
      "Page picture · Picture confirmed, 21 Nov 2026, 00:05 UTC",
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
    expect(values.wordsPressed).toBe(true);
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
      "Page picture · Picture confirmed, 20 Nov 2026, 14:05 UTC",
    );
    expect(
      pageWorkspaceValues({
        title: "Article",
        page: latestPage,
        pictureState: "ready",
      }).picLine,
    ).toBe("Page picture · Picture confirmed, 17 Dec 2026, 08:10 UTC");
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

  it("renders Text-view shortcuts without enabling Page picture editing", () => {
    const values = pageWorkspaceValues({
      title: "Article",
      page: saved(),
      pictureState: "ready",
      picture,
    });
    const hint =
      "Drag across words, or use arrows and Shift+arrows in Text view to select a quote. On the page picture, choose a group to see its outlines.";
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
