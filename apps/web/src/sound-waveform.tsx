import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
} from "react";
import type { AudioAssetManifest } from "@research-video/contracts";
import {
  audioBarsPath,
  audioPointerTime,
  audioRangeView,
  audioWindow,
  moveAudioBound,
  type AudioBound,
  type AudioRange,
} from "./audio-range.ts";
import { audioTime, clockTenths } from "./audio-player.tsx";

function useWidth(ref: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState(388);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth || 388);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

function Bars({
  d,
  width,
  height,
}: {
  d: string;
  width: number;
  height: number;
}) {
  return (
    <svg aria-hidden="true" width={width} height={height}>
      <path d={d} fill="none" />
    </svg>
  );
}

const overviewHeight = 26;
const waveformHeight = 96;

export function SoundWaveform({
  manifest,
  peaks = manifest.peaks,
  range,
  position,
  onRange,
  onSeek,
  previewOnly = false,
}: {
  manifest: AudioAssetManifest;
  /** Fine detail when the sound has it, else the manifest's 256 peaks. */
  peaks?: readonly number[] | undefined;
  range: AudioRange | undefined;
  position: number;
  onRange(range: AudioRange): void;
  onSeek(ms: number): void;
  /** Without the original, open on the part that can still play. */
  previewOnly?: boolean;
}) {
  const duration = manifest.durationMs;
  const whole = { startMs: 0, endMs: duration };
  const opening = () =>
    previewOnly
      ? { startMs: 0, endMs: Math.min(duration, manifest.playbackDurationMs) }
      : range
        ? audioRangeView(range, duration)
        : whole;
  const [view, setView] = useState(opening);
  const moved = useRef(false);
  const show = (next: AudioRange) => {
    moved.current = true;
    setView(next);
  };
  // Bring a new selection into view at a useful zoom. Moving one bound keeps
  // the view the person chose while any of the selection still shows in it.
  const shown = useRef(range);
  useEffect(() => {
    if (!range) return;
    const previous = shown.current;
    shown.current = range;
    const replaced =
      previous &&
      previous.startMs !== range.startMs &&
      previous.endMs !== range.endMs;
    const length = range.endMs - range.startMs;
    setView((current) => {
      const span = current.endMs - current.startMs;
      const legible = span <= 60_000 || length >= span / 20;
      const keep = replaced
        ? range.startMs >= current.startMs &&
          range.endMs <= current.endMs &&
          legible
        : range.startMs < current.endMs &&
          range.endMs > current.startMs &&
          (moved.current || legible);
      return keep ? current : audioRangeView(range, duration);
    });
  }, [range?.startMs, range?.endMs, duration]);
  const span = view.endMs - view.startMs;
  const [preview, setPreview] = useState<AudioRange>();
  const drag = useRef<
    | {
        bound: AudioBound;
        range: AudioRange;
        pointer: number;
        offset: number;
      }
    | undefined
  >(undefined);
  const waveform = useRef<HTMLDivElement>(null);
  const width = useWidth(waveform);
  const selection = preview ?? range;
  const overviewBars = useMemo(
    () => audioBarsPath(peaks, duration, whole, width, overviewHeight),
    [peaks, duration, width],
  );
  const bars = useMemo(
    () => audioBarsPath(peaks, duration, view, width, waveformHeight),
    [peaks, duration, view.startMs, view.endMs, width],
  );
  // Each bracket is 12 px wide. When the selection is narrower than that, set
  // them side by side so both can still be seen and grabbed.
  function handleLeft(bound: AudioBound, range: AudioRange) {
    const x = (ms: number) => (pct(ms) / 100) * width;
    const from = x(range.startMs);
    const to = x(range.endMs);
    const close =
      Math.min(width - 6, Math.max(6, to)) -
        Math.min(width - 6, Math.max(6, from)) <
      12;
    if (!close || from < 0 || to > width)
      return Math.min(width - 6, Math.max(6, bound === "startMs" ? from : to));
    const middle = Math.min(width - 12, Math.max(12, (from + to) / 2));
    return bound === "startMs" ? middle - 6 : middle + 6;
  }
  const pct = (ms: number) => ((ms - view.startMs) / span) * 100;
  const pan = (ms: number) => show(audioWindow(duration, span, ms));
  const zoom = (next: number) =>
    show(
      audioWindow(
        duration,
        next,
        range && range.startMs < view.endMs && range.endMs > view.startMs
          ? (range.startMs + range.endMs) / 2
          : (view.startMs + view.endMs) / 2,
      ),
    );
  function pointerTime(event: PointerEvent, window: AudioRange) {
    const box = event.currentTarget.getBoundingClientRect();
    return audioPointerTime(window, event.clientX, box.left, box.width);
  }
  function updateDrag(event: PointerEvent<HTMLButtonElement>, commit: boolean) {
    const active = drag.current,
      box = waveform.current?.getBoundingClientRect();
    if (!active || active.pointer !== event.pointerId || !box) return;
    const next = moveAudioBound(
      active.range,
      active.bound,
      audioPointerTime(
        view,
        event.clientX - active.offset,
        box.left,
        box.width,
      ),
      duration,
    );
    if (commit) {
      drag.current = undefined;
      setPreview(undefined);
      if (next[active.bound] !== active.range[active.bound]) onRange(next);
    } else setPreview(next);
  }
  function cancelDrag() {
    drag.current = undefined;
    setPreview(undefined);
  }
  return (
    <div className="audio-sound-waveform">
      <div
        className="audio-overview"
        aria-label="Whole sound overview"
        title="The whole sound"
        role="slider"
        tabIndex={0}
        aria-valuemin={0}
        aria-valuemax={duration}
        aria-valuenow={Math.round((view.startMs + view.endMs) / 2)}
        aria-valuetext={
          audioTime(view.startMs) + " to " + audioTime(view.endMs)
        }
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          pan(pointerTime(event, whole));
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            pan(pointerTime(event, whole));
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            pan(
              (view.startMs + view.endMs) / 2 +
                ((event.key === "ArrowLeft" ? -1 : 1) * span) / 4,
            );
          }
        }}
      >
        <Bars d={overviewBars} width={width} height={overviewHeight} />
        <div
          className="audio-overview-window"
          style={{
            left: `min(${(view.startMs / duration) * 100}%, 100% - 5px)`,
            width: (span / duration) * 100 + "%",
          }}
        />
      </div>
      <div
        className="audio-editable-waveform"
        ref={waveform}
        tabIndex={0}
        role="group"
        aria-label="Sound waveform"
        onPointerDown={(event) => {
          if (
            event.target instanceof window.HTMLElement &&
            event.target.closest("button")
          )
            return;
          event.currentTarget.focus();
          onSeek(pointerTime(event, view));
        }}
      >
        <div
          className="audio-waveform-picture"
          role="img"
          aria-label={`Waveform, ${audioTime(duration)}`}
        >
          <Bars d={bars} width={width} height={waveformHeight} />
          {selection &&
            selection.endMs > view.startMs &&
            selection.startMs < view.endMs && (
              <div
                className="audio-waveform-selection"
                style={{
                  left: Math.max(0, pct(selection.startMs)) + "%",
                  right: Math.max(0, 100 - pct(selection.endMs)) + "%",
                }}
              >
                <div
                  style={{
                    marginLeft: `${(-Math.max(0, pct(selection.startMs)) / 100) * width}px`,
                  }}
                >
                  <Bars d={bars} width={width} height={waveformHeight} />
                </div>
              </div>
            )}
        </div>
        {/* Under the brackets, so it never takes their place to grab. */}
        {position >= view.startMs && position <= view.endMs && (
          <div
            className="audio-waveform-position"
            style={{ left: pct(position) + "%" }}
          />
        )}
        {selection &&
          (["startMs", "endMs"] as const).map(
            (bound) =>
              selection[bound] >= view.startMs &&
              selection[bound] <= view.endMs && (
                <button
                  key={bound}
                  type="button"
                  className={`audio-range-handle audio-range-${bound}`}
                  role="slider"
                  aria-label={bound === "startMs" ? "In handle" : "Out handle"}
                  aria-valuemin={
                    bound === "startMs" ? 0 : selection.startMs + 1
                  }
                  aria-valuemax={
                    bound === "startMs" ? selection.endMs - 1 : duration
                  }
                  aria-valuenow={selection[bound]}
                  aria-valuetext={audioTime(selection[bound])}
                  style={{
                    left: handleLeft(bound, selection),
                  }}
                  onPointerDown={(event) => {
                    event.stopPropagation();
                    const box = waveform.current?.getBoundingClientRect();
                    if (!box) return;
                    event.currentTarget.setPointerCapture(event.pointerId);
                    moved.current = true;
                    drag.current = {
                      bound,
                      range: selection,
                      pointer: event.pointerId,
                      // The fully visible handle can be inset at the edge.
                      // Preserve the exact time at the point where it was grabbed.
                      offset:
                        event.clientX -
                        (box.left + (pct(selection[bound]) / 100) * box.width),
                    };
                  }}
                  onPointerMove={(event) => updateDrag(event, false)}
                  onPointerUp={(event) => updateDrag(event, true)}
                  onPointerCancel={cancelDrag}
                  onLostPointerCapture={cancelDrag}
                  onKeyDown={(event) => {
                    if (
                      event.key === "ArrowLeft" ||
                      event.key === "ArrowRight"
                    ) {
                      event.preventDefault();
                      onRange(
                        moveAudioBound(
                          selection,
                          bound,
                          selection[bound] +
                            (event.key === "ArrowLeft" ? -1 : 1) *
                              (event.shiftKey ? 1000 : 100),
                          duration,
                        ),
                      );
                    }
                  }}
                />
              ),
          )}
      </div>
      <div className="audio-zoom">
        <span className="audio-window-start">{clockTenths(view.startMs)}</span>
        <span className="audio-window-end">{clockTenths(view.endMs)}</span>
        <button
          type="button"
          aria-label="Zoom out"
          disabled={span >= duration}
          onClick={() => zoom(span * 2)}
        >
          −
        </button>
        <button
          type="button"
          aria-label="Zoom in"
          disabled={span <= Math.min(1000, duration)}
          onClick={() => zoom(Math.max(1000, span / 2))}
        >
          +
        </button>
        {!previewOnly && (
          <>
            <button
              type="button"
              disabled={!range}
              onClick={() => {
                if (!range) return;
                const room = Math.max(
                  2000,
                  (range.endMs - range.startMs) * 0.6,
                );
                show({
                  startMs: Math.round(Math.max(0, range.startMs - room)),
                  endMs: Math.round(Math.min(duration, range.endMs + room)),
                });
              }}
            >
              Fit selection
            </button>
            <button type="button" onClick={() => show(whole)}>
              Whole sound
            </button>
          </>
        )}
      </div>
    </div>
  );
}
