/**
 * The video source view's rail (RS-DF-13b and 13c, #256), lifted from
 * Capture Frame r13: the player and transport (video-transport.generated.tsx),
 * with the real YouTube player laid over the design's player box once it has
 * loaded, then the video's logged clips and saved moments
 * (video-rail-list.generated.tsx).
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";

import type { YouTubeSourceDetails } from "@research-video/contracts";

import type {
  CaptureBound,
  CaptureMarks,
} from "./lifted/capture-frame-values.ts";
import { LiftedVideoRailList } from "./lifted/video-rail-list.generated.tsx";
import {
  momentTime,
  videoRailListValues,
  type RailClip,
  type RailMoment,
} from "./lifted/video-rail-list-values.ts";
import { LiftedVideoTransport } from "./lifted/video-transport.generated.tsx";
import {
  clampSeek,
  initialTransport,
  transportTotal,
  videoTransportValues,
} from "./lifted/video-transport-values.ts";
import { useCompact } from "./video-source-head.tsx";
import { YouTubeExternalLink } from "./youtube-external-link.tsx";
import {
  YouTubePlayer,
  type YouTubePlayerHandle,
  type YouTubePlayerRefusal,
  type YouTubePlayerStatus,
} from "./youtube-player.tsx";

type Box = { left: number; top: number; width: number; height: number };

/** A clip playing its range: it stops at `endMs`. */
type Range = { id: string; endMs: number; tag: string };

export function VideoTransport({
  videoId,
  durationMs,
  moments,
  clips,
  clipsError,
  userId,
  memberName,
  playerRef,
  onReady,
  onCue,
  tools,
  onPlayhead,
  seekRef,
  resetRangeRef,
  onUserNavigation,
  onViewLogged,
  capture,
}: {
  videoId: string;
  /** The source's recorded length, until the player reports its own. */
  durationMs?: number | undefined;
  moments: YouTubeSourceDetails["moments"];
  /** The video's logged clips (undefined until they have loaded). */
  clips: readonly RailClip[] | undefined;
  clipsError?: string | undefined;
  /** The signed-in member, whom the rail calls "You". */
  userId?: string | undefined;
  memberName(id: string): string;
  playerRef: RefObject<YouTubePlayerHandle | null>;
  onReady?: () => void;
  /** Seek to a moment (it waits for the player if it is not ready yet). */
  onCue(timecodeMs: number, reason: "moment" | "start"): void;
  /** Where Capture Frame's tools mount (RS#257), below the transport. */
  tools?: ReactNode;
  /** The playhead in seconds and whether it plays (the transcript, 13d), and
   * how many times someone has asked to go somewhere: a short clip's replay
   * moves the playhead no further than playback can. */
  onPlayhead?(ph: number, playing: boolean, sought: number): void;
  /** Set to the transport's seek, in milliseconds (the transcript, 13d). */
  seekRef?: RefObject<((ms: number) => boolean) | undefined>;
  /** Clear the rail's stop-at-Out preview before an externally opened loop. */
  resetRangeRef?: RefObject<(() => void) | undefined>;
  onUserNavigation?(): void;
  /** Open the clip just logged here in Library, once there is one. */
  onViewLogged?: (() => void) | undefined;
  capture?:
    | {
        marks: CaptureMarks;
        refusal?: string | undefined;
        refuse(reason: string): void;
        activeMomentId?: string | undefined;
        startMoment(moment: RailMoment): boolean;
        mark(bound: CaptureBound, ms: number): void;
        duration(ms: number | undefined): void;
        previewing(active: boolean): void;
        previewRef: RefObject<
          ((range?: { startMs: number; endMs: number }) => boolean) | undefined
        >;
      }
    | undefined;
}) {
  const compact = useCompact();
  const rail = useRef<HTMLElement>(null);
  const scrubRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState(initialTransport);
  const [sought, setSought] = useState(0);
  const [range, setRangeState] = useState<Range>();
  const rangeRef = useRef<Range | undefined>(undefined);
  const setRange = useCallback((next: Range | undefined) => {
    rangeRef.current = next;
    setRangeState(next);
  }, []);
  useEffect(() => {
    if (!resetRangeRef) return;
    resetRangeRef.current = () => setRange(undefined);
    return () => {
      resetRangeRef.current = undefined;
    };
  }, [resetRangeRef, setRange]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [said, say] = useState("");
  const [playerMs, setPlayerMs] = useState<number>();
  const [status, setStatus] = useState<YouTubePlayerStatus>("loading");
  const [refused, setRefused] = useState(false);
  const onStatusChange = useCallback(
    (next: YouTubePlayerStatus, refusal?: YouTubePlayerRefusal) => {
      setStatus(next);
      setRefused(refusal === "refused");
    },
    [],
  );
  // Each try is a new player. It goes back to where the last one stopped.
  const [attempt, setAttempt] = useState(0);
  const resumeMs = useRef(0);
  const retryPlayer = () => {
    resumeMs.current = Math.round(state.ph * 1_000);
    setStatus("loading");
    setAttempt((current) => current + 1);
  };
  const onPlayerReady = useCallback(() => {
    if (resumeMs.current > 0) playerRef.current?.seekTo(resumeMs.current);
    resumeMs.current = 0;
    onReady?.();
  }, [onReady, playerRef]);
  const [box, setBox] = useState<Box>();
  const [tip, setTip] = useState<{
    left?: number;
    right?: number;
    top: number;
  }>();
  const total = transportTotal(playerMs, durationMs);
  const refusal =
    capture?.refusal ??
    (!capture
      ? "Open a ready transcript to mark a clip."
      : total <= 0
        ? "Choose a known video duration."
        : undefined);
  const captureSelector =
    '[data-f="startclip"], [data-f="markin"], [data-f="markout"]';
  useLayoutEffect(() => {
    for (const control of rail.current?.querySelectorAll(captureSelector) ??
      []) {
      if (refusal) {
        control.setAttribute("aria-disabled", "true");
        control.setAttribute("aria-description", refusal);
      } else {
        control.removeAttribute("aria-disabled");
        control.removeAttribute("aria-description");
      }
    }
  });

  const onTimeChange = useCallback(
    (ms: number) => {
      setState((current) => ({ ...current, ph: ms / 1_000 }));
      // A clip stops at its Out, as the design's tick does.
      const playing = rangeRef.current;
      if (!playing || ms < playing.endMs) return;
      setRange(undefined);
      playerRef.current?.pause();
      playerRef.current?.seekTo(playing.endMs);
    },
    [playerRef, setRange],
  );
  const onPlayingChange = useCallback(
    (playing: boolean) => setState((current) => ({ ...current, playing })),
    [],
  );

  // The player starts at the transport's volume and sound.
  const sound = useRef(state);
  sound.current = state;
  useEffect(() => {
    if (status !== "ready") return;
    playerRef.current?.setVolume(sound.current.vol);
    playerRef.current?.setMuted(sound.current.muted);
  }, [playerRef, status]);

  // The embed sits exactly over the design's player box.
  useLayoutEffect(() => {
    const player =
      rail.current?.querySelector<HTMLElement>('[data-f="player"]');
    if (!player) return;
    const measure = () =>
      setBox({
        left: player.offsetLeft,
        top: player.offsetTop,
        width: player.offsetWidth,
        height: player.offsetHeight,
      });
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(player);
    return () => observer.disconnect();
  }, [compact]);

  useEffect(
    () => onPlayhead?.(state.ph, state.playing, sought),
    [onPlayhead, state.ph, state.playing, sought],
  );
  // As the design's seek: a seek ends a clip playing its range.
  const seekMs = useCallback(
    (ms: number) => {
      setRange(undefined);
      if (!playerRef.current?.seekTo(ms)) return false;
      setState((current) => ({ ...current, ph: ms / 1_000 }));
      setSought((count) => count + 1);
      return true;
    },
    [playerRef, setRange],
  );
  useEffect(() => {
    if (!seekRef) return;
    seekRef.current = seekMs;
    return () => {
      seekRef.current = undefined;
    };
  }, [seekMs, seekRef]);

  const onCaptureDuration = capture?.duration;
  const onCapturePreview = capture?.previewing;
  const previewRef = capture?.previewRef;
  useEffect(() => onCaptureDuration?.(playerMs), [onCaptureDuration, playerMs]);
  useEffect(
    () => onCapturePreview?.(range?.id === "capture-draft"),
    [onCapturePreview, range],
  );
  useEffect(() => {
    if (!previewRef) return;
    previewRef.current = (bounds) => {
      if (!bounds) {
        if (rangeRef.current?.id === "capture-draft") {
          setRange(undefined);
          playerRef.current?.pause();
        }
        return true;
      }
      setRange(undefined);
      const player = playerRef.current;
      if (!player?.seekTo(bounds.startMs) || !player.play()) {
        say("The YouTube player is unavailable.");
        return false;
      }
      setSought((count) => count + 1);
      setRange({ id: "capture-draft", endMs: bounds.endMs, tag: "Preview" });
      return true;
    };
    return () => {
      previewRef.current = undefined;
    };
  }, [previewRef, playerRef, setRange]);
  const pause = () => {
    onUserNavigation?.();
    setRange(undefined);
    playerRef.current?.pause();
  };
  const values = videoTransportValues(
    {
      total,
      compact,
      moments: moments.length,
      marks: capture?.marks,
      ...(range ? { playTag: range.tag } : {}),
    },
    state,
    {
      ...(capture
        ? {
            mark: (bound: CaptureBound) => {
              if (refusal) {
                capture.refuse(refusal);
                return;
              }
              pause();
              capture.mark(bound, Math.round(state.ph * 1000));
            },
          }
        : {}),
      togglePlay: () => {
        onUserNavigation?.();
        if (state.playing) pause();
        else playerRef.current?.play();
      },
      seek: (seconds) => {
        onUserNavigation?.();
        seekMs(Math.round(clampSeek(seconds, total) * 1_000));
      },
      setVolume: (vol) => {
        setState((current) => ({ ...current, vol, muted: false }));
        playerRef.current?.setVolume(vol);
        playerRef.current?.setMuted(false);
      },
      toggleMute: () => {
        setState((current) => ({ ...current, muted: !current.muted }));
        playerRef.current?.setMuted(!state.muted);
      },
      // As the design's goMoments: scroll the list to the moments, focus their
      // heading.
      goMoments: () => {
        const list = listRef.current;
        const block = list?.querySelector<HTMLElement>('[data-f="moments"]');
        if (!list || !block) return;
        list.scrollTop = Math.max(0, block.offsetTop - 8);
        list
          .querySelector<HTMLElement>('[data-f="momhead"]')
          ?.focus({ preventScroll: true });
        say(`Moments, ${moments.length}. Below the logged clips.`);
      },
      timeAt: (clientX) => {
        const scrub = scrubRef.current?.getBoundingClientRect();
        if (!scrub?.width) return 0;
        return (
          Math.max(0, Math.min(1, (clientX - scrub.left) / scrub.width)) * total
        );
      },
      scrubRef,
    },
  );

  const list = videoRailListValues(
    {
      clips,
      clipsError,
      moments,
      userId,
      memberName,
      playingId: state.playing ? range?.id : undefined,
      expanded,
      activeMomentId: capture?.activeMomentId,
      viewLogged: onViewLogged,
    },
    {
      playClip: (clip, tag) => {
        onUserNavigation?.();
        // End the playing range first: the seek reports the new In at once,
        // which may lie past the old Out.
        setRange(undefined);
        const player = playerRef.current;
        if (!player?.seekTo(clip.startMs) || !player.play()) {
          say("The YouTube player is unavailable.");
          return;
        }
        setSought((count) => count + 1);
        setRange({ id: clip.id, endMs: clip.endMs, tag });
        say(`Playing ${tag}.`);
      },
      stopClip: pause,
      cue: (timecodeMs) => {
        pause();
        onCue(timecodeMs, "moment");
        say(`Cued to ${momentTime(timecodeMs)}, paused.`);
      },
      ...(capture
        ? {
            start: (moment: RailMoment) => {
              if (refusal) {
                capture.refuse(refusal);
                return;
              }
              if (!capture.startMoment(moment)) return;
              pause();
              onCue(moment.timecodeMs, "start");
              say(
                `In set at ${momentTime(moment.timecodeMs)} from the moment. Set Out, then log the clip.`,
              );
            },
          }
        : {}),
      toggle: (id) =>
        setExpanded((current) => ({ ...current, [id]: !current[id] })),
      listRef,
    },
  );

  // Explain the actual capture prerequisite on hover or focus.
  const pointTo = (event: SyntheticEvent) => {
    if (!refusal) return setTip(undefined);
    const control = (event.target as Element).closest?.(
      '[data-f="startclip"], [data-f="markin"], [data-f="markout"]',
    );
    const frame = rail.current?.getBoundingClientRect();
    if (!control || !frame) return setTip(undefined);
    const at = control.getBoundingClientRect();
    // The rail scrolls when its blocks cannot fit: the tip moves with them.
    const scrolled = rail.current?.scrollTop ?? 0;
    // It opens toward the rail's middle, or its end would be cut off (#794).
    const nearRight = at.left + at.right > frame.left + frame.right;
    setTip({
      ...(nearRight
        ? { right: frame.right - at.right }
        : { left: at.left - frame.left }),
      top: at.bottom - frame.top + scrolled + 6,
    });
  };

  return (
    <aside
      ref={rail}
      className="video-source-frame video-rail"
      aria-label="Player"
      onPointerOver={pointTo}
      onPointerLeave={() => setTip(undefined)}
      onFocus={pointTo}
      onBlur={() => setTip(undefined)}
    >
      <LiftedVideoTransport {...values} />
      <div
        className="video-rail-embed"
        data-player-state={status}
        style={box}
        hidden={!box}
      >
        <YouTubePlayer
          key={attempt}
          ref={playerRef}
          videoId={videoId}
          bare
          onTimeChange={onTimeChange}
          onDurationChange={setPlayerMs}
          onPlayingChange={onPlayingChange}
          onStatusChange={onStatusChange}
          onReady={onPlayerReady}
        />
      </div>
      {status === "error" && box && (
        <div className="video-rail-failure" style={box}>
          <p>
            {refused
              ? "YouTube doesn’t allow this video to play here."
              : "The video didn’t load."}
          </p>
          {refused ? (
            <YouTubeExternalLink videoId={videoId} />
          ) : (
            <button type="button" onClick={retryPlayer}>
              Try again
            </button>
          )}
        </div>
      )}
      {/* One live message: the player's state, else what the rail last did. */}
      <p role="status" className="visually-hidden">
        {status === "error"
          ? "The YouTube player is unavailable."
          : status === "loading"
            ? "Loading YouTube player…"
            : said}
      </p>
      {tools}
      <LiftedVideoRailList {...list} />
      {tip && (
        <span role="tooltip" className="not-available-tip" style={tip}>
          {refusal}
        </span>
      )}
    </aside>
  );
}
