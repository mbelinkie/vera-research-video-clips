import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { LiftedCaptureFrameTools } from "./capture-frame-tools.generated.tsx";
import {
  captureExcerpt,
  captureFrameValues,
  captureTopics,
  captureWordHint,
  completeCaptureRange,
  formatCaptureTime,
  formatCaptureTopics,
  parseCaptureTime,
  type CaptureFrameData,
} from "./capture-frame-values.ts";

function actions() {
  return {
    clear: vi.fn(),
    change: vi.fn(),
    commit: vi.fn(),
    nudge: vi.fn(),
    describe: vi.fn(),
    preview: vi.fn(),
    log: vi.fn(),
    copy: vi.fn(),
  };
}

const selected: CaptureFrameData = {
  marks: { inMs: 0, outMs: 5125 },
  durationMs: 10_000,
  compact: false,
  inText: "0:00.0",
  outText: "0:05.125",
  excerpt: "“Actual selected words”",
  inHint: "starts at “Actual”",
  outHint: "ends after “words”",
  needsDescription: false,
  description: "",
  canLog: true,
  saving: false,
  previewing: false,
};

describe("capture frame canonical values", () => {
  it("accepts exact nonnegative seconds or minutes and rejects coercion", () => {
    expect(parseCaptureTime("0")).toBe(0);
    expect(parseCaptureTime(" 1:14.6 ")).toBe(74_600);
    expect(parseCaptureTime("3.125")).toBe(3125);
    expect(parseCaptureTime("60")).toBe(60_000);
    expect(parseCaptureTime("0:59.999")).toBe(59_999);
    for (const value of [
      "",
      " ",
      "-1",
      "NaN",
      "Infinity",
      "1:60",
      "1e2",
      "1.1234",
      "1:",
      "1:1.2.3",
      "9007199254740992",
      "2:00060",
    ]) {
      expect(parseCaptureTime(value), value).toBeUndefined();
    }
    for (const ms of [
      0,
      1,
      10,
      100,
      59_999,
      60_000,
      60_001,
      74_625,
      Number.MAX_SAFE_INTEGER,
    ]) {
      expect(parseCaptureTime(formatCaptureTime(ms))).toBe(ms);
    }
    expect(formatCaptureTime(60_000)).toBe("1:00.0");
    expect(formatCaptureTime(undefined)).toBe("");
  });

  it("requires both ordered integer marks and known positive duration", () => {
    expect(completeCaptureRange({ inMs: 0, outMs: 1000 }, 1000)).toEqual({
      startMs: 0,
      endMs: 1000,
    });
    for (const marks of [
      {},
      { inMs: 0 },
      { outMs: 1000 },
      { inMs: 5, outMs: 5 },
      { inMs: 6, outMs: 5 },
      { inMs: -1, outMs: 5 },
      { inMs: 0, outMs: 1001 },
      { inMs: 0.5, outMs: 5 },
      { inMs: 0, outMs: Infinity },
      { inMs: NaN, outMs: 5 },
    ]) {
      expect(completeCaptureRange(marks, 1000)).toBeUndefined();
    }
    for (const duration of [undefined, 0, -1, 1000.5, Infinity, NaN]) {
      expect(
        completeCaptureRange({ inMs: 0, outMs: 1000 }, duration),
      ).toBeUndefined();
    }
  });

  it("uses the same topic parsing as ordinary logging", () => {
    expect(captureTopics(" climate, , cities\nheat ")).toEqual([
      "climate",
      "cities",
      "heat",
    ]);
    expect(captureTopics(" ,\n ")).toEqual([]);
    const saved = ["Climate, cities", "Path\\name", "Heat"];
    expect(captureTopics(formatCaptureTopics(saved))).toEqual(saved);
  });
});

describe("capture tools real draft props", () => {
  it("renders nothing before selection and disables incomplete ranges", () => {
    const act = actions();
    const empty = captureFrameValues(
      { ...selected, marks: {}, inText: "", outText: "" },
      act,
    );
    expect(
      renderToStaticMarkup(createElement(LiftedCaptureFrameTools, empty)),
    ).toBe("");
    const partial = captureFrameValues(
      { ...selected, marks: { inMs: 0 }, outText: "" },
      act,
    );
    expect(partial.showForm).toBe(true);
    expect(partial.hasExcerpt).toBe(false);
    expect(partial.notValid).toBe(true);
    expect(partial.cantLog).toBe(true);
    expect(partial.fields.map((f) => f.off)).toEqual([false, true]);
    expect(partial.fields[1]?.nudgeStyle).toContain("opacity:0.4");
  });

  it("renders the real video form, not article fields or the existing list", () => {
    const props = captureFrameValues(selected, actions());
    const markup = renderToStaticMarkup(
      createElement(LiftedCaptureFrameTools, props),
    );
    expect(markup).toContain('data-f="tools"');
    expect(markup).toContain("Actual selected words");
    expect(markup).toContain('aria-label="In time. Up and down arrows nudge"');
    expect(markup).toContain('value="0:05.125"');
    expect(markup).toContain('aria-keyshortcuts="C"');
    expect(markup).not.toContain('data-f="qp"');
    expect(markup).not.toContain('data-f="list"');
    expect(markup).not.toContain('data-f="desc"');
    expect(props.excerptBox).toContain("max-height:210px");
    expect(
      captureFrameValues({ ...selected, compact: true }, actions()).excerptBox,
    ).toContain("max-height:132px");
    expect(props.cantLog).toBe(false);
  });

  it("refuses logging for invalid, uncommitted, read-only, busy or missing description states", () => {
    const act = actions();
    for (const data of [
      { ...selected, canLog: false },
      { ...selected, saving: true },
      { ...selected, outText: "invalid" },
      { ...selected, outText: "6" },
      { ...selected, fieldError: "Out must follow In" },
      { ...selected, needsDescription: true, description: " " },
      { ...selected, durationMs: undefined },
    ]) {
      const props = captureFrameValues(data, act);
      expect(props.cantLog).toBe(true);
      props.log?.({} as never);
    }
    expect(act.log).not.toHaveBeenCalled();
    const noSpeech = captureFrameValues(
      { ...selected, needsDescription: true, description: "A street view" },
      act,
    );
    expect(noSpeech.needsDesc).toBe(true);
    expect(noSpeech.cantLog).toBe(false);
    noSpeech.log?.({} as never);
    expect(act.log).toHaveBeenCalledOnce();
    const error = captureFrameValues(
      { ...selected, fieldError: "Out must follow In" },
      act,
    );
    expect(error.fields[1]?.inputStyle).toContain("#c2584f");
    expect(error.notValid).toBe(true);
    error.previewDraft?.({} as never);
    error.copy?.({} as never);
    expect(act.preview).not.toHaveBeenCalled();
    expect(act.copy).not.toHaveBeenCalled();
  });

  it("dispatches field edits, commit, nudges and valid actions with their exact bound", () => {
    const act = actions();
    const props = captureFrameValues(selected, act);
    const [inField, outField] = props.fields;
    const preventDefault = vi.fn();
    inField?.change?.({ currentTarget: { value: "1" } } as never);
    outField?.commit?.({} as never);
    inField?.keyd?.({ key: "ArrowUp", preventDefault } as never);
    outField?.keyd?.({ key: "Enter", preventDefault } as never);
    outField?.minus?.({} as never);
    props.previewDraft?.({} as never);
    props.copy?.({} as never);
    props.clearDraft?.({} as never);
    expect(act.change).toHaveBeenCalledWith("in", "1");
    expect(act.commit.mock.calls).toEqual([["out"], ["out"]]);
    expect(act.nudge.mock.calls).toEqual([
      ["in", 1],
      ["out", -1],
    ]);
    expect(preventDefault).toHaveBeenCalledTimes(2);
    expect(act.preview).toHaveBeenCalledOnce();
    expect(act.copy).toHaveBeenCalledOnce();
    expect(act.clear).toHaveBeenCalledOnce();
  });
});

describe("capture tools word hints and excerpt (r13 wordHint, exText)", () => {
  const W = [
    { t: "We", n: "we", s: 14, e: 14.3 },
    { t: "started", n: "started", s: 14.3, e: 14.8 },
    { t: "No speech · 6 s", n: "", s: 14.8, e: 21, gap: true as const },
    { t: "Then", n: "then", s: 21, e: 21.4 },
  ];
  const text = { W, VSENT: [], WC: [], wordTimed: true };

  it("names the word a bound starts at, ends after or falls inside", () => {
    expect(captureWordHint(text, undefined, "in")).toBe("\u00a0");
    expect(captureWordHint(text, 14_000, "in")).toBe("starts at “We”");
    expect(captureWordHint(text, 14_300, "out")).toBe("ends after “We”");
    expect(captureWordHint(text, 14_340, "out")).toBe("ends after “We”");
    expect(captureWordHint(text, 14_500, "in")).toBe("inside “started”");
    expect(captureWordHint(text, 18_000, "out")).toBe(
      "in the no-speech stretch",
    );
    expect(captureWordHint(text, 30_000, "out")).toBe("between words");
  });

  it("never claims a word for caption-timed text", () => {
    expect(captureWordHint({ ...text, wordTimed: false }, 14_000, "in")).toBe(
      "\u00a0",
    );
  });

  it("quotes the selected words as the design's excerpt", () => {
    expect(captureExcerpt("We")).toBe("“We”");
    expect(captureExcerpt("  We started ")).toBe("“We started”");
    expect(captureExcerpt("")).toBe("");
    expect(captureExcerpt(undefined)).toBe("");
  });
});
