import { describe, expect, it, vi } from "vitest";

import {
  clipRange,
  shortDate,
  videoRailListValues,
  type RailClip,
  type RailData,
  type RailMoment,
} from "./video-rail-list-values.ts";

const expectedDay = (instant: string) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(
    new Date(instant),
  );

const me = "user-me";
const clip = (overrides: Partial<RailClip> = {}): RailClip => ({
  id: "c1",
  startMs: 74_600,
  endMs: 80_700,
  text: "The block with the tree canopy ran eleven degrees cooler",
  notes: "",
  createdBy: me,
  createdAt: "2026-11-19T12:00:00.000Z",
  ...overrides,
});
const moment = (overrides: Partial<RailMoment> = {}): RailMoment => ({
  id: "m1",
  timecodeMs: 103_000,
  note: "Street ambience for the transition",
  authorId: "user-jun",
  authorName: "Jun Park",
  createdAt: "2026-11-17T12:00:00.000Z",
  ...overrides,
});
const names: Record<string, string> = {
  "user-jun": "Jun Park",
  "user-maya": "Maya Chen",
};

function values(data: Partial<RailData> = {}) {
  const actions = {
    playClip: vi.fn(),
    stopClip: vi.fn(),
    cue: vi.fn(),
    start: vi.fn(),
    toggle: vi.fn(),
    listRef: { current: null },
  };
  return {
    actions,
    values: videoRailListValues(
      {
        clips: [],
        moments: [],
        userId: me,
        memberName: (id) => names[id] ?? "",
        expanded: {},
        ...data,
      },
      actions,
    ),
  };
}

describe("video rail list model", () => {
  it("labels a range and a date as the design does", () => {
    expect(clipRange(clip())).toBe("1:14.6 – 1:20.7");
    expect(clipRange(clip({ startMs: 106_650, endMs: 114_650 }))).toBe(
      "1:46.7 – 1:54.7",
    );
    const instant = moment().createdAt;
    expect(shortDate(instant)).toBe(expectedDay(instant));
  });

  it.each([
    [9_960, 14_000, "0:10.0", "0:14.0"],
    [59_970, 65_000, "1:00.0", "1:05.0"],
    [119_980, 125_000, "2:00.0", "2:05.0"],
    [3_599_960, 3_605_000, "60:00.0", "60:05.0"],
    [9_949, 9_950, "0:09.9", "0:10.0"],
    [59_949, 59_950, "0:59.9", "1:00.0"],
    [9_960, 59_970, "0:10.0", "1:00.0"],
    [1_150, 2_000, "0:01.1", "0:02.0"],
    [7_199_960, 7_205_000, "120:00.0", "120:05.0"],
  ] as const)(
    "formats %i–%i in the range and spoken label",
    (startMs, endMs, start, end) => {
      const saved = clip({ startMs, endMs, text: "Boundary" });
      const { values: list, actions } = values({ clips: [saved] });
      const card = list.logged[0];
      expect.soft(clipRange(saved)).toBe(`${start} – ${end}`);
      expect.soft(card?.range).toBe(`${start} – ${end}`);
      expect
        .soft(card?.aria)
        .toBe(
          `Clip ${start} to ${end}, logged by You, ${expectedDay(saved.createdAt)}: “Boundary”. Enter plays it.`,
        );
      card?.open?.({} as never);
      expect(actions.playClip).toHaveBeenCalledWith(saved, "Your clip");
      expect(actions.playClip.mock.calls[0]?.[0]).toMatchObject({
        startMs,
        endMs,
      });
    },
  );

  it("lists logged clips newest first, with who and when", () => {
    const { values: list } = values({
      clips: [
        clip({
          id: "old",
          createdBy: "user-maya",
          createdAt: "2026-11-16T12:00:00.000Z",
          text: "Old",
        }),
        clip({ id: "new" }),
        clip({
          id: "mid",
          createdBy: "user-jun",
          createdAt: "2026-11-18T12:00:00.000Z",
          text: "Mid",
        }),
      ],
    });
    expect(list.listHead).toBe("Logged clips (3)");
    expect(list.orderNote).toBe("Newest first");
    expect(list.logged.map((item) => item.id)).toEqual(["new", "mid", "old"]);
    const [mine, theirs] = list.logged;
    expect(mine?.meta).toBe(`You · ${expectedDay(clip().createdAt)}`);
    expect(mine?.text).toBe(
      "“The block with the tree canopy ran eleven degrees cooler”",
    );
    expect(mine?.swatch).toBe(
      "flex:0 0 14px;height:0;border-bottom:2px solid #c49b50",
    );
    expect(theirs?.meta).toBe(
      `Jun Park · ${expectedDay("2026-11-18T12:00:00.000Z")}`,
    );
    expect(theirs?.swatch).toBe(
      "flex:0 0 14px;height:0;border-bottom:2px dotted #8b929e",
    );
    expect(theirs?.hasRange).toBe(true);
    expect(theirs?.range).toBe("1:14.6 – 1:20.7");
    expect(theirs?.playGlyph).toBe("▶");
    expect(theirs?.aria).toBe(
      `Clip 1:14.6 to 1:20.7, logged by Jun Park, ${expectedDay("2026-11-18T12:00:00.000Z")}: “Mid”. Enter plays it.`,
    );
  });

  it("describes a clip with no speech by its note", () => {
    const { values: list } = values({
      clips: [clip({ text: undefined, notes: "Survey crew, wide shot" })],
    });
    expect(list.logged[0]?.text).toBe("No speech · Survey crew, wide shot");
    expect(
      values({ clips: [clip({ text: undefined })] }).values.logged[0]?.text,
    ).toBe("No speech");
  });

  it("plays a clip's range, and stops it while it plays", () => {
    const { values: idle, actions } = values({ clips: [clip()] });
    const card = idle.logged[0];
    card?.open?.({} as never);
    expect(actions.playClip).toHaveBeenCalledWith(
      expect.objectContaining({ id: "c1", startMs: 74_600, endMs: 80_700 }),
      "Your clip",
    );
    const playing = values({ clips: [clip()], playingId: "c1" });
    expect(playing.values.logged[0]?.playGlyph).toBe("■");
    expect(playing.values.logged[0]?.cardStyle).toContain("#c49b50");
    playing.values.logged[0]?.open?.({} as never);
    expect(playing.actions.stopClip).toHaveBeenCalled();
    expect(playing.actions.playClip).not.toHaveBeenCalled();

    const theirs = values({ clips: [clip({ createdBy: "user-jun" })] });
    theirs.values.logged[0]?.open?.({} as never);
    expect(theirs.actions.playClip).toHaveBeenCalledWith(
      expect.anything(),
      "Jun Park’s clip",
    );
  });

  it("plays a clip from Enter or Space on the card only", () => {
    const { values: list, actions } = values({ clips: [clip()] });
    const press = (key: string, own = true) => {
      const target = {};
      const event = {
        key,
        target,
        currentTarget: own ? target : {},
        preventDefault: vi.fn(),
      };
      list.logged[0]?.key?.(event as never);
      return event;
    };
    expect(press("Enter").preventDefault).toHaveBeenCalled();
    press(" ");
    press("Enter", false);
    press("a");
    expect(actions.playClip).toHaveBeenCalledTimes(2);
  });

  it("folds a long clip behind Show all", () => {
    const long = "word ".repeat(60).trim();
    const folded = values({ clips: [clip({ text: long })] });
    expect(folded.values.logged[0]?.long).toBe(true);
    expect(folded.values.logged[0]?.toggleLabel).toBe("Show all");
    expect(folded.values.logged[0]?.expanded).toBe("false");
    expect(folded.values.logged[0]?.textStyle).toContain("max-height:78px");
    folded.values.logged[0]?.toggle?.({} as never);
    expect(folded.actions.toggle).toHaveBeenCalledWith("c1");
    const open = values({
      clips: [clip({ text: long })],
      expanded: { c1: true },
    });
    expect(open.values.logged[0]?.toggleLabel).toBe("Show less");
    expect(open.values.logged[0]?.textStyle).not.toContain("max-height");
  });

  it("lists moments in video order and cues one", () => {
    const { values: list, actions } = values({
      moments: [
        moment({
          id: "m2",
          timecodeMs: 127_000,
          note: null,
          authorId: "user-maya",
          authorName: "Maya Chen",
          createdAt: "2026-11-18T12:00:00.000Z",
        }),
        moment(),
      ],
    });
    expect(list.hasMoments).toBe(true);
    expect(list.momHead).toBe("Moments (2)");
    expect(list.momSub).toBe(
      "Saved from the Chrome extension. Not in Library. Choosing one cues the player there, paused.",
    );
    expect(list.moments.map((item) => item.id)).toEqual(["m1", "m2"]);
    const [first, second] = list.moments;
    expect(first?.time).toBe("1:43");
    expect(first?.meta).toBe(`Jun Park · ${expectedDay(moment().createdAt)}`);
    expect(first?.cueAria).toBe(
      "Cue the player to 1:43, Street ambience for the transition. Stays paused",
    );
    expect(first?.startAria).toBe(
      "Start a clip at 1:43. Sets In; then set Out and press C",
    );
    expect(first?.hasClip).toBe(false);
    expect(second?.note).toBe("No note");
    expect(second?.noteStyle).toContain("font-style:italic");
    expect(second?.cueAria).toBe(
      "Cue the player to 2:07, no note. Stays paused",
    );
    second?.cue?.({} as never);
    expect(actions.cue).toHaveBeenCalledWith(127_000);
    expect(
      values({ moments: [moment({ authorId: me })] }).values.moments[0]?.meta,
    ).toBe(`You · ${expectedDay(moment().createdAt)}`);
  });

  it("starts the exact moment and highlights only the active draft moment without claiming a linked clip", () => {
    const exact = moment({ timecodeMs: 103123, topics: ["Climate", "Cities"] });
    const { values: list, actions } = values({
      moments: [exact, moment({ id: "m2", timecodeMs: exact.timecodeMs })],
      activeMomentId: exact.id,
    });
    expect(list.moments[0]?.meta).toContain("Climate · Cities");
    list.moments[0]?.start?.({} as never);
    expect(actions.start).toHaveBeenCalledWith(exact);
    expect(actions.cue).not.toHaveBeenCalled();
    expect(list.moments[0]?.rowStyle).toContain("#806a3f");
    expect(list.moments[1]?.rowStyle).not.toContain("#806a3f");
    expect(list.moments[0]?.hasClip).toBe(false);
  });

  it("shows the design's empty states", () => {
    const { values: empty } = values();
    expect(empty.listHead).toBe("Logged clips (0)");
    expect(empty.logged).toEqual([]);
    // The design hides the whole Moments block on a video with none.
    expect(empty.hasMoments).toBe(false);
    expect(empty.hasLast).toBe(false);
    expect(empty.isArticle).toBe(false);
  });

  it("offers View in Library once a clip has been logged (#826)", () => {
    const viewLogged = vi.fn();
    const { values: list } = values({ viewLogged });
    expect(list.hasLast).toBe(true);
    expect(list.viewLibLabel).toBe("View in Library");
    // As the design: the note gives way to the button.
    expect(list.orderNote).toBe("");
    list.viewInLib?.({} as never);
    expect(viewLogged).toHaveBeenCalledOnce();
    expect(values().values.hasLast).toBe(false);
    expect(values().values.orderNote).toBe("Newest first");
  });

  it("gives no count until the clips load, and says why they are missing", () => {
    expect(values({ clips: undefined }).values.listHead).toBe("Logged clips");
    expect(values({ clips: undefined }).values.status).toBe("");
    const failed = values({ clips: undefined, clipsError: "offline" }).values;
    expect(failed.status).toBe(
      "Couldn\u2019t load the logged clips. Reopen the source to try again.",
    );
    expect(failed.logged).toEqual([]);
    expect(failed.orderNote).toBe("");
  });

  it("names nobody until the member list has loaded", () => {
    const { values: list, actions } = values({
      clips: [clip({ createdBy: "user-unknown" })],
    });
    expect(list.logged[0]?.meta).toBe(expectedDay(clip().createdAt));
    expect(list.logged[0]?.aria).toBe(
      `Clip 1:14.6 to 1:20.7, ${expectedDay(clip().createdAt)}: “${clip().text}”. Enter plays it.`,
    );
    list.logged[0]?.open?.({} as never);
    expect(actions.playClip).toHaveBeenCalledWith(
      expect.anything(),
      "Logged clip",
    );
  });
});

it("formats a long rail without a locale lookup for every clip", () => {
  const format = vi.spyOn(Date.prototype, "toLocaleString");
  try {
    const list = values({
      clips: Array.from({ length: 400 }, (_, index) =>
        clip({ id: String(index) }),
      ),
    });
    expect(list.values.logged).toHaveLength(400);
    expect(format.mock.calls.length).toBeLessThan(2);
  } finally {
    format.mockRestore();
  }
});
