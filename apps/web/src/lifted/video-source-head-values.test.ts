import { describe, expect, it, vi } from "vitest";

import {
  closedHead,
  videoLength,
  videoSourceHeadValues,
} from "./video-source-head-values.ts";

const reason = {
  text: "Main explainer for the cooling segment.",
  updatedByName: "Jun Park",
  updatedAt: "2026-11-17T15:00:00.000Z",
};

describe("video source head values", () => {
  it("writes lengths as the design does", () => {
    expect(videoLength(862_000)).toBe("14:22");
    expect(videoLength(1_427_000)).toBe("23:47");
    expect(videoLength(9_667_000)).toBe("2:41:07");
  });

  it("shows a filled Why added note and opens it to read", () => {
    const update = vi.fn();
    const values = videoSourceHeadValues(
      { title: "Cooling cities", durationMs: 862_000, reason, compact: false },
      closedHead,
      update,
      () => undefined,
    );
    expect(values).toMatchObject({
      backLabel: "Sources",
      kindLine: "YouTube · 14:22",
      whyLabel: "Why added",
      hasWhy: true,
      why: {
        who: "Jun Park",
        full: reason.text,
        attr: `Last edited by Jun Park · ${new Intl.DateTimeFormat("en-GB", {
          day: "numeric",
          month: "short",
        }).format(new Date(reason.updatedAt))}`,
      },
      whyOpenAttr: "false",
      whyWrap:
        "position:relative;flex:0 1 400px;min-width:120px;max-width:100%;display:flex",
    });
    expect(values.whyChipStyle).toContain("border:1px solid #2f3540");
    (values.toggleWhy as () => void)();
    expect(update).toHaveBeenCalledWith({
      open: true,
      editing: false,
      draft: reason.text,
      over: false,
    });
    const open = videoSourceHeadValues(
      { title: "Cooling cities", reason, compact: true },
      { ...closedHead, open: true, draft: reason.text },
      update,
      () => undefined,
    );
    expect(open).toMatchObject({
      kindLine: "YouTube",
      whyOpenAttr: "true",
      whyReading: true,
      whyEditing: false,
    });
    expect(open.whyChipStyle).toContain("border:1px solid #c49b50");
    expect(open.whyWrap).toContain("flex:0 1 320px");
  });

  it("#836 never offers someone who can only read to add a note", () => {
    const head = (over: object) =>
      videoSourceHeadValues(
        {
          title: "Cooling cities",
          reason: null,
          compact: false,
          readOnly: true,
          ...over,
        },
        closedHead,
        () => undefined,
        () => undefined,
      );
    expect(head({}).whyChipStyle).toBe("display:none");
    // A note that could not be read still says so when opened.
    const failed = head({ needsReload: true });
    expect(failed.whyChipStyle).not.toBe("display:none");
    expect(failed).toMatchObject({
      whyLabel: "Why added",
      whyAria: "Why added",
    });
    expect(head({ readOnly: false }).whyLabel).toBe("+ Why this?");
    expect(head({ readOnly: false }).whyChipStyle).not.toBe("display:none");
  });

  it("offers an empty note and keeps a draft within the limit", () => {
    const update = vi.fn();
    const values = videoSourceHeadValues(
      { title: "Cooling cities", reason: null, compact: false },
      { ...closedHead, open: true },
      update,
      () => undefined,
    );
    expect(values).toMatchObject({
      whyLabel: "+ Why this?",
      hasWhy: false,
      whyAria: "Add a Why this? note for this source",
      whyReading: false,
      whyEditing: true,
      whyCount: "0 / 200",
    });
    const setDraft = values.setWhyDraft as (event: {
      target: { value: string };
    }) => void;
    setDraft({ target: { value: "x".repeat(205) } });
    expect(update).toHaveBeenCalledWith({
      open: true,
      editing: false,
      draft: "x".repeat(200),
      over: true,
    });
    const over = videoSourceHeadValues(
      { title: "Cooling cities", reason: null, compact: false },
      { open: true, editing: false, draft: "x".repeat(200), over: true },
      update,
      () => undefined,
    );
    expect(over.whyCount).toBe(
      "200-character limit. The extra text wasn’t added.",
    );
    expect(over.whyCountStyle).toContain("#efb0ad");
    (over.cancelWhy as () => void)();
    expect(update).toHaveBeenLastCalledWith({
      open: false,
      editing: false,
      draft: "x".repeat(200),
      over: true,
    });
  });
});

it("wires edit and save while guarding viewer and busy state", () => {
  const actions = {
    toggle: vi.fn(),
    edit: vi.fn(),
    change: vi.fn(),
    cancel: vi.fn(),
    save: vi.fn(),
  };
  const open = { ...closedHead, open: true, editing: true, draft: "Draft" };
  const data = {
    title: "Page",
    kindLine: "Web page",
    reason,
    compact: false,
    canEdit: true,
  };
  const values = videoSourceHeadValues(data, open, vi.fn(), vi.fn(), actions);
  values.startWhyEdit?.({} as never);
  values.saveWhy?.({} as never);
  values.setWhyDraft?.({ target: { value: "New" } } as never);
  expect(actions.edit).toHaveBeenCalledOnce();
  expect(actions.save).toHaveBeenCalledOnce();
  expect(actions.change).toHaveBeenCalledWith("New");
  for (const flags of [
    { canEdit: false },
    { busy: true },
    { needsReload: true },
  ]) {
    const guarded = videoSourceHeadValues(
      { ...data, ...flags },
      open,
      vi.fn(),
      vi.fn(),
      actions,
    );
    guarded.startWhyEdit?.({} as never);
    guarded.saveWhy?.({} as never);
  }
  expect(actions.edit).toHaveBeenCalledOnce();
  expect(actions.save).toHaveBeenCalledOnce();
});
