/**
 * The video source view's player and transport (RS-DF-13b, #256), lifted
 * from Capture Frame r13 (video-transport.generated.tsx), with the real
 * YouTube player laid over the design's player box once it has loaded.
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

import { LiftedVideoTransport } from "./lifted/video-transport.generated.tsx";
import {
  clampSeek,
  initialTransport,
  transportTotal,
  videoTransportValues,
} from "./lifted/video-transport-values.ts";
import { useCompact } from "./video-source-head.tsx";
import {
  YouTubePlayer,
  type YouTubePlayerHandle,
  type YouTubePlayerStatus,
} from "./youtube-player.tsx";

/** Controls the design shows that need a later slice (In and Out: RS#257). */
const NOT_WIRED = '[data-f="markin"], [data-f="markout"]';

type Box = { left: number; top: number; width: number; height: number };

export function VideoTransport({
  videoId,
  durationMs,
  moments,
  playerRef,
  onReady,
  onMoments,
  tools,
}: {
  videoId: string;
  /** The source's recorded length, until the player reports its own. */
  durationMs?: number | undefined;
  moments: number;
  playerRef: RefObject<YouTubePlayerHandle | null>;
  onReady?: () => void;
  onMoments(): void;
  /** Where Capture Frame's tools mount (RS#257), below the transport. */
  tools?: ReactNode;
}) {
  const compact = useCompact();
  const rail = useRef<HTMLElement>(null);
  const scrubRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState(initialTransport);
  const [playerMs, setPlayerMs] = useState<number>();
  const [status, setStatus] = useState<YouTubePlayerStatus>("loading");
  const [box, setBox] = useState<Box>();
  const [tip, setTip] = useState<{ left: number; top: number }>();
  const total = transportTotal(playerMs, durationMs);

  const onTimeChange = useCallback(
    (ms: number) => setState((current) => ({ ...current, ph: ms / 1_000 })),
    [],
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

  const values = videoTransportValues({ total, compact, moments }, state, {
    togglePlay: () => {
      if (state.playing) playerRef.current?.pause();
      else playerRef.current?.play();
    },
    seek: (seconds) => {
      const time = clampSeek(seconds, total);
      if (playerRef.current?.seekTo(Math.round(time * 1_000)))
        setState((current) => ({ ...current, ph: time }));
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
    goMoments: onMoments,
    timeAt: (clientX) => {
      const scrub = scrubRef.current?.getBoundingClientRect();
      if (!scrub?.width) return 0;
      return (
        Math.max(0, Math.min(1, (clientX - scrub.left) / scrub.width)) * total
      );
    },
    scrubRef,
  });

  // "Not available yet" shows only while a control that is not wired yet is
  // hovered or focused.
  const pointTo = (event: SyntheticEvent) => {
    const control = (event.target as Element).closest?.(NOT_WIRED);
    const frame = rail.current?.getBoundingClientRect();
    if (!control || !frame) return setTip(undefined);
    const at = control.getBoundingClientRect();
    setTip({ left: at.left - frame.left, top: at.bottom - frame.top + 6 });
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
          ref={playerRef}
          videoId={videoId}
          bare
          onTimeChange={onTimeChange}
          onDurationChange={setPlayerMs}
          onPlayingChange={onPlayingChange}
          onStatusChange={setStatus}
          {...(onReady ? { onReady } : {})}
        />
      </div>
      {status === "error" && (
        <p role="status" className="visually-hidden">
          The YouTube player is unavailable.
        </p>
      )}
      {tools}
      {tip && (
        <span
          role="tooltip"
          className="not-available-tip"
          style={{ left: tip.left, top: tip.top }}
        >
          Not available yet
        </span>
      )}
    </aside>
  );
}
