import { act, createRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { AudioAssetManifestSchema } from "@research-video/contracts";
import { AudioPlayer, type AudioRange } from "./audio-player.tsx";
import { SoundWaveform } from "./sound-waveform.tsx";
import { renderPanel } from "./test-support/render-panel.ts";
import type { ResearchRequest } from "./research-library-data.ts";

const manifest = AudioAssetManifestSchema.parse({
  durationMs: 1800000,
  peaks: Array.from({ length: 256 }, () => 0.4),
  origin: { kind: "file", originalSha256: "a".repeat(64) },
  playbackDurationMs: 15000,
  playbackSha256: "b".repeat(64),
  mimeType: "audio/wav",
});
const range = { startMs: 1000, endMs: 2000 };

function event(type: string) {
  return new window.Event(type, { bubbles: true });
}

describe("Sound media transport", () => {
  it("starts at In, stops at Out, and cancels the old stop after manual seeking", async () => {
    const ref = createRef<HTMLAudioElement>();
    const request = vi.fn<ResearchRequest>();
    const savedPlayback = createRef<((range: AudioRange) => void) | null>();
    const panel = await renderPanel(
      <AudioPlayer
        request={request}
        path="/audio/synthetic"
        manifest={manifest}
        player={ref}
        savedPlaybackRef={savedPlayback}
        originalUrl="blob:synthetic-original"
        range={range}
        onRange={vi.fn()}
      />,
    );
    try {
      const audio = panel.find<HTMLAudioElement>("audio");
      let paused = true;
      const pause = vi.fn(() => {
        paused = true;
      });
      const play = vi.fn(async () => {
        paused = false;
      });
      Object.defineProperties(audio, {
        currentTime: { value: 0, writable: true },
        paused: { get: () => paused },
        play: { value: play },
        pause: { value: pause },
      });
      const raf = vi.fn(() => 42);
      const cancel = vi.fn();
      vi.stubGlobal("requestAnimationFrame", raf);
      vi.stubGlobal("cancelAnimationFrame", cancel);
      await act(async () => {
        audio.dispatchEvent(event("loadedmetadata"));
      });
      const button = panel.button("Play selection");
      expect(button.disabled).toBe(false);
      await act(async () => {
        panel.click(button);
      });
      expect(play).toHaveBeenCalledOnce();
      expect(audio.currentTime).toBe(1);
      expect(raf).toHaveBeenCalledOnce();
      await act(async () => {
        audio.dispatchEvent(event("seeking"));
      });
      await act(async () => {
        audio.currentTime = 2.09;
        audio.dispatchEvent(event("timeupdate"));
      });
      expect(audio.currentTime).toBe(2);
      expect(pause).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledWith(42);
      await act(async () => {
        panel.click(button);
      });
      await act(async () => {
        audio.dispatchEvent(event("seeking"));
      });
      // A manual seek within the selected range cancels the range stop too.
      await act(async () => {
        audio.currentTime = 1.5;
        audio.dispatchEvent(event("seeking"));
      });
      await act(async () => {
        audio.currentTime = 2.25;
        audio.dispatchEvent(event("timeupdate"));
      });
      expect(audio.currentTime).toBe(2.25);
      expect(pause).toHaveBeenCalledOnce();
      await act(async () => {
        savedPlayback.current?.({ startMs: 4000, endMs: 5000 });
      });
      expect(audio.currentTime).toBe(4);
      await act(async () => audio.dispatchEvent(event("seeking")));
      await act(async () => {
        audio.currentTime = 5.1;
        audio.dispatchEvent(event("timeupdate"));
      });
      expect(audio.currentTime).toBe(5);
      expect(pause).toHaveBeenCalledTimes(2);
      expect(request).not.toHaveBeenCalled();
    } finally {
      await panel.unmount();
    }
  });
  it("cannot play a full-source selection beyond the kept preview", async () => {
    const ref = createRef<HTMLAudioElement>();
    const request = vi.fn<ResearchRequest>(
      async () => new Response(new Blob(["kept"])),
    );
    const panel = await renderPanel(
      <AudioPlayer
        request={request}
        path="/audio/synthetic"
        manifest={manifest}
        player={ref}
        range={{ startMs: 17000, endMs: 18000 }}
      />,
    );
    try {
      await vi.waitFor(() => expect(ref.current).not.toBeNull());
      await act(async () => {
        ref.current?.dispatchEvent(event("loadedmetadata"));
      });
      expect(panel.button("Play selection").disabled).toBe(true);
      expect(
        panel.button("Play selection").getAttribute("aria-description"),
      ).toContain("goes past");
      expect(panel.host.textContent).toContain("Shared preview");
    } finally {
      await panel.unmount();
    }
  });
  it("draws the fine detail beside an unchanged strict manifest", async () => {
    // The shape installed apps parse: 256 peaks and nothing else.
    for (const changed of [
      { peaks: Array(8192).fill(0) },
      { waveformDetail: "" },
    ])
      expect(
        AudioAssetManifestSchema.safeParse({ ...manifest, ...changed }).success,
      ).toBe(false);
    const props = {
      manifest,
      range: { startMs: 70400, endMs: 77200 },
      position: 0,
      onSeek: vi.fn(),
      onRange: vi.fn(),
    };
    const panel = await renderPanel(<SoundWaveform {...props} />);
    try {
      const heights = () =>
        new Set(
          panel
            .find(".audio-waveform-picture > svg path")
            .getAttribute("d")!
            .split("M")
            .map((bar) => bar.split(" ")[1]),
        ).size;
      expect(
        panel
          .find('[aria-label="Whole sound overview"]')
          .getAttribute("aria-valuetext"),
      ).toBe("0:50.000 to 1:50.000");
      expect(heights()).toBeLessThanOrEqual(2);
      await panel.rerender(
        <SoundWaveform
          {...props}
          peaks={Array.from({ length: 16384 }, (_, i) => (i % 17) / 16)}
        />,
      );
      expect(heights()).toBeGreaterThan(10);
      // The same bars again, in violet, inside the selection only.
      expect(
        panel.find(".audio-waveform-selection svg path").getAttribute("d"),
      ).toBe(
        panel.find(".audio-waveform-picture > svg path").getAttribute("d"),
      );
      expect(panel.host.querySelectorAll(".audio-range-handle")).toHaveLength(
        2,
      );
    } finally {
      await panel.unmount();
    }
  });
  it("zooms and fits the real selection without editing it, then nudges the exact range", async () => {
    const changed = vi.fn();
    function Fixture() {
      const [selection, setSelection] = useState<AudioRange>({
        startMs: 1000000,
        endMs: 1005000,
      });
      return (
        <SoundWaveform
          manifest={manifest}
          range={selection}
          position={0}
          onSeek={vi.fn()}
          onRange={(next) => {
            changed(next);
            setSelection(next);
          }}
        />
      );
    }
    const panel = await renderPanel(<Fixture />);
    try {
      const overview = panel.find('[aria-label="Whole sound overview"]');
      expect(overview.getAttribute("aria-valuetext")).toBe(
        "16:20.000 to 17:20.000",
      );
      await act(async () => panel.click(panel.button("Fit selection")));
      expect(overview.getAttribute("aria-valuetext")).toBe(
        "16:37.000 to 16:48.000",
      );
      expect(changed).not.toHaveBeenCalled();
      const handle = panel.find('[aria-label="In handle"]');
      const keyboard = Object.assign(
        new window.Event("keydown", { bubbles: true, cancelable: true }),
        { key: "ArrowRight", shiftKey: false },
      );
      await act(async () => {
        handle.dispatchEvent(keyboard);
      });
      expect(changed).toHaveBeenCalledWith({
        startMs: 1000100,
        endMs: 1005000,
      });
      await act(async () => panel.click(panel.button("Whole sound")));
      expect(overview.getAttribute("aria-valuetext")).toBe(
        "0:00.000 to 30:00.000",
      );
      expect(
        panel.find('[aria-label="In handle"]').getAttribute("aria-valuenow"),
      ).toBe("1000100");
    } finally {
      await panel.unmount();
    }
  });
});
