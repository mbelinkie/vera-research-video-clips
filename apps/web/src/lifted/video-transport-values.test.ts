import { describe, expect, it, vi } from "vitest";

import {
  clampSeek,
  captureTransportRefusal,
  initialTransport,
  scrubKeyTarget,
  transportTotal,
  transportDurationMs,
  videoTransportValues,
  type TransportActions,
} from "./video-transport-values.ts";

const actions = (): TransportActions => ({
  togglePlay: vi.fn(),
  seek: vi.fn(),
  setVolume: vi.fn(),
  toggleMute: vi.fn(),
  goMoments: vi.fn(),
  timeAt: vi.fn(() => 431),
  scrubRef: { current: null },
});

const values = (
  state = initialTransport,
  data: Partial<Parameters<typeof videoTransportValues>[0]> = {},
  handlers = actions(),
) =>
  videoTransportValues(
    { total: 862, compact: false, moments: 2, ...data },
    state,
    handlers,
  );

describe("video transport model", () => {
  it("takes the total from the player, else the source's length", () => {
    expect(transportTotal(861_520, 862_000)).toBeCloseTo(861.52);
    expect(transportTotal(undefined, 862_000)).toBe(862);
    expect(transportTotal(undefined, undefined)).toBe(0);
    expect(transportTotal(0, 862_000)).toBe(862);
  });

  it("uses the recorded duration immediately until a valid player duration arrives", () => {
    expect(transportDurationMs(undefined, 862_000)).toBe(862_000);
    expect(transportDurationMs(0, 862_000)).toBe(862_000);
    expect(transportDurationMs(Infinity, 862_000)).toBe(862_000);
    expect(transportDurationMs(861_520, 862_000)).toBe(861_520);
    expect(transportDurationMs(undefined, undefined)).toBeUndefined();
    expect(transportTotal(Infinity, 862_000)).toBe(862);
    expect(transportTotal(undefined, NaN)).toBe(0);
  });

  it("keeps a seek inside the video", () => {
    expect(clampSeek(-4, 862)).toBe(0);
    expect(clampSeek(900, 862)).toBe(862);
    expect(clampSeek(61.5, 862)).toBe(61.5);
    // An unknown length bounds only the start.
    expect(clampSeek(900, 0)).toBe(900);
  });

  it("maps the design's scrub keys to a time", () => {
    const at = (key: string, ph = 62) => scrubKeyTarget(key, ph, 862);
    expect(at("ArrowRight")).toBe(67);
    expect(at("ArrowLeft")).toBe(57);
    expect(at("ArrowLeft", 2)).toBe(0);
    expect(at("l")).toBe(72);
    expect(at("j", 5)).toBe(0);
    expect(at("Home")).toBe(0);
    expect(at("End")).toBe(862);
    expect(at("k")).toBeUndefined();
    expect(at("x")).toBeUndefined();
  });

  it("formats elapsed and total from the real video, not the design's 14:22", () => {
    expect(values()).toMatchObject({
      isVideo: true,
      elapsed: "0:00.0",
      phNow: 0,
      phMax: 862,
      phText: "0:00.0 of 14:22",
      playGlyph: "▶",
      playAria: "Play",
    });
    const later = values(
      { ...initialTransport, ph: 3_725.44, playing: true },
      { total: 9_667 },
    );
    expect(later).toMatchObject({
      elapsed: "62:05.4",
      phNow: 3_725,
      phMax: 9_667,
      phText: "62:05.4 of 2:41:07",
      playGlyph: "❚❚",
      playAria: "Pause",
    });
    expect(textOf(later.totalLabel)).toBe(" / 2:41:07");
    // The design's fmt floors the minutes first; just under a minute must
    // not read "0:60.0".
    expect(values({ ...initialTransport, ph: 59.97 }).elapsed).toBe("1:00.0");
    expect(values({ ...initialTransport, ph: 119.951 }).phText).toBe(
      "2:00.0 of 14:22",
    );
    expect(textOf(values().totalLabel)).toBe(" / 14:22");
  });

  it("places the played bar and knob with the design's own style code", () => {
    const at = values({ ...initialTransport, ph: 431 });
    expect(at.scrubPlayed).toContain("width:50%");
    expect(at.scrubKnob).toContain("left:calc(50% - 6px)");
    // Before any length is known the bar stays empty, with no NaN.
    const unknown = values({ ...initialTransport, ph: 30 }, { total: 0 });
    expect(unknown.scrubPlayed).toContain("width:0%");
    expect(unknown.phMax).toBeUndefined();
    expect(unknown.phText).toBe("0:30.0");
    expect(textOf(unknown.totalLabel)).toBe("");
  });

  it("shows mute and volume state as the design does", () => {
    expect(values()).toMatchObject({
      volNum: 70,
      volLabel: "Vol",
      muteAria: "Mute",
    });
    expect(values({ ...initialTransport, muted: true })).toMatchObject({
      volNum: 0,
      volLabel: "Muted",
      muteAria: "Unmute",
    });
    expect(values({ ...initialTransport, vol: 0 })).toMatchObject({
      volNum: 0,
      volLabel: "Muted",
      muteAria: "Mute",
    });
    expect(values().volStyle).toContain("width:64px");
    expect(values(initialTransport, { compact: true }).volStyle).toContain(
      "width:48px",
    );
  });

  it("wires play, volume, mute and the moments link", () => {
    const handlers = actions();
    const v = values(initialTransport, {}, handlers);
    v.togglePlay?.({} as never);
    v.toggleMute?.({} as never);
    v.setVol?.({ target: { value: "35" } } as never);
    v.goMoments?.({} as never);
    expect(handlers.togglePlay).toHaveBeenCalledOnce();
    expect(handlers.toggleMute).toHaveBeenCalledOnce();
    expect(handlers.setVolume).toHaveBeenCalledWith(35);
    expect(handlers.goMoments).toHaveBeenCalledOnce();
    expect(v).toMatchObject({ hasMomLink: true, momLink: "2 moments ↓" });
    expect(values(initialTransport, { moments: 1 }).momLink).toBe("1 moment ↓");
    expect(values(initialTransport, { moments: 0 }).hasMomLink).toBe(false);
  });

  it("seeks from the scrub by pointer and by key", () => {
    const handlers = actions();
    const v = values({ ...initialTransport, ph: 62 }, {}, handlers);
    const focus = vi.fn();
    const down = {
      preventDefault: vi.fn(),
      clientX: 200,
      pointerId: 1,
      currentTarget: { focus, setPointerCapture: vi.fn() },
    };
    v.scrubDown?.(down as never);
    expect(down.preventDefault).toHaveBeenCalled();
    expect(focus).toHaveBeenCalled();
    expect(handlers.seek).toHaveBeenLastCalledWith(431);
    const key = (name: string) => ({
      key: name,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    v.scrubKey?.(key("End") as never);
    expect(handlers.seek).toHaveBeenLastCalledWith(862);
    const k = key("k");
    v.scrubKey?.(k as never);
    expect(handlers.togglePlay).toHaveBeenCalledOnce();
    expect(k.stopPropagation).toHaveBeenCalled();
  });

  it("shows In, Out, caption and range as designed when empty", () => {
    expect(values()).toMatchObject({
      hasPlayTag: false,
      hasCaption: false,
      hasIn: false,
      hasOut: false,
      scrubRange: "display:none",
    });
    expect(values().markInStyle).toContain("border:1px solid #2f3540");
    expect(values().playerStyle).toContain("max-height:200px");
    expect(values(initialTransport, { compact: true }).playerStyle).toContain(
      "max-height:150px",
    );
  });
});

/** The text a fill renders (a string, or a fragment around one). */
function textOf(node: unknown): string {
  if (typeof node === "string") return node;
  const children = (node as { props?: { children?: unknown } })?.props
    ?.children;
  return typeof children === "string" ? children : "";
}

it("shows a zero In, selected Out and range, and calls real mark actions", () => {
  const mark = vi.fn();
  const v = values(
    initialTransport,
    { total: 10, marks: { inMs: 0, outMs: 5000 } },
    { ...actions(), mark },
  );
  expect(v).toMatchObject({ hasIn: true, hasOut: true });
  expect(v.scrubIn).toContain("calc(0% - 1px)");
  expect(v.scrubOut).toContain("calc(50% - 1px)");
  expect(v.scrubRange).toContain("width:50%");
  expect(v.markInStyle).toContain("#c49b50");
  v.markIn?.({} as never);
  v.markOut?.({} as never);
  expect(mark.mock.calls).toEqual([["in"], ["out"]]);
  expect(
    values(initialTransport, { total: 10, marks: { inMs: 0, outMs: 11000 } })
      .scrubRange,
  ).toBe("display:none");
  expect(values(initialTransport, { total: 0, marks: { inMs: 0 } }).hasIn).toBe(
    false,
  );
});

it("refuses unmounted, read-only, frozen and unknown-length capture without disabling playback", () => {
  expect(captureTransportRefusal(false, true, false, 5)).toContain(
    "capture workspace",
  );
  expect(captureTransportRefusal(true, false, false, 5)).toContain("Read-only");
  expect(captureTransportRefusal(true, true, true, 5)).toContain(
    "unchanged clip",
  );
  expect(captureTransportRefusal(true, true, false, 0)).toContain("duration");
  expect(captureTransportRefusal(true, true, false, 5)).toBeUndefined();
  const mark = vi.fn();
  const handlers = { ...actions(), mark };
  values(initialTransport, { total: 0 }, handlers).markIn?.({} as never);
  expect(mark).not.toHaveBeenCalled();
  values(initialTransport, {}, handlers).markIn?.({} as never);
  values({ ...initialTransport, ph: 862 }, {}, handlers).markOut?.({} as never);
  expect(mark.mock.calls).toEqual([["in"], ["out"]]);
  values({ ...initialTransport, ph: 863 }, {}, handlers).markOut?.({} as never);
  expect(mark).toHaveBeenCalledTimes(2);
});
