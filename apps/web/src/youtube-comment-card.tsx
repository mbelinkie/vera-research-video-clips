import { useEffect, useRef, useState } from "react";
import {
  YouTubeCommentCardSchema,
  YouTubeCommentPreferencesSchema,
  type YouTubeCommentCard,
} from "@research-video/contracts";
import { desktopBridge } from "./api-client.ts";
import "./youtube-comment-card.css";

type Request = (path: string, init?: RequestInit) => Promise<unknown>;
const endpoint = "/api/session/youtube-comments";
const HOUR = 3600000;
/** The server checks a video hourly, so asking more often finds nothing new. */
const CLAIM_EVERY = 5 * 60000;
/** Leaves a page's own reads alone while it opens. */
const FIRST_CLAIM_AFTER = 10000;
export function commentIsFresh(card: YouTubeCommentCard, now: number) {
  const age = now - Date.parse(card.comment.publishedAt);
  return age >= 0 && age < HOUR;
}
export function moreCommentsLabel(count: number) {
  return count > 99 ? "99+ more" : `+${count} more`;
}
export function canShowComment(
  lastKey: number,
  now: number,
  playing: boolean,
  windowOpen: boolean,
) {
  return now - lastKey >= 30000 && !playing && !windowOpen;
}
function occupied() {
  const playing =
    Boolean(document.querySelector('[data-youtube-playing="true"]')) ||
    [...document.querySelectorAll<HTMLMediaElement>("video,audio")].some(
      (media) => !media.paused && !media.ended,
    );
  const windowOpen = [
    ...document.querySelectorAll<HTMLElement>(
      'dialog[open], [role="dialog"]:not(dialog):not([hidden]), [role="menu"]:not([hidden])',
    ),
  ].some((element) => element.getClientRects().length > 0);
  return { playing, windowOpen };
}
function Avatar({
  author,
  avatar,
}: {
  author: string;
  avatar?: string | undefined;
}) {
  const [failed, setFailed] = useState(false);
  return avatar && !failed ? (
    <img
      className="yt-comment-avatar"
      src={avatar}
      referrerPolicy="no-referrer"
      alt=""
      onError={() => setFailed(true)}
    />
  ) : (
    <span className="yt-comment-avatar" aria-hidden="true">
      {Array.from(author.trim())[0] ?? "?"}
    </span>
  );
}
export function CommentCard({
  card,
  close,
}: {
  card: YouTubeCommentCard;
  close(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [fading, setFading] = useState(false);
  const remaining = useRef(12000);
  const body = useRef<HTMLDivElement>(null);
  const [truncated, setTruncated] = useState(false);
  useEffect(() => {
    const element = body.current;
    if (!element) return;
    const measure = () =>
      setTruncated(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [card]);
  useEffect(() => {
    if (hovered || focused) {
      setFading(false);
      return;
    }
    const started = performance.now();
    const timer = window.setTimeout(() => setFading(true), remaining.current);
    const closeTimer = window.setTimeout(close, remaining.current + 180);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(closeTimer);
      remaining.current = Math.max(
        0,
        remaining.current - (performance.now() - started),
      );
    };
  }, [hovered, focused, close]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) close();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [close]);
  const href = `https://www.youtube.com/watch?v=${card.videoId}`;
  const minutes = Math.max(
    0,
    Math.floor((Date.now() - Date.parse(card.comment.publishedAt)) / 60000),
  );
  return (
    <aside
      className={`yt-comment-card${fading ? " yt-comment-fading" : ""}`}
      aria-label="New YouTube comment"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setFocused(false);
      }}
    >
      <button
        className="yt-comment-close"
        type="button"
        aria-label="Close YouTube comment"
        onClick={close}
      >
        ×
      </button>
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => {
          const bridge = desktopBridge();
          if (bridge) {
            event.preventDefault();
            void bridge.openYouTubeVideo(href).catch(() => {});
          }
        }}
      >
        <strong className="yt-comment-title" dir="auto">
          {card.title}
        </strong>
        <div className="yt-comment-label">
          New YouTube comment ↗{" "}
          <img
            src={import.meta.env.BASE_URL + "youtube-logo.svg"}
            alt="YouTube"
          />
        </div>
        <div className="yt-comment-author">
          <Avatar {...card.comment} />
          <b dir="auto">{card.comment.author}</b>
          <small>{minutes === 0 ? "Just now" : `${minutes}m ago`}</small>
        </div>
        <div ref={body} className="yt-comment-text" dir="auto">
          {card.comment.text}
        </div>
        {truncated && (
          <small className="yt-comment-read">Read the rest on YouTube</small>
        )}
        {card.more > 0 && (
          <div className="yt-comment-more">
            {card.faces.map((face, index) => (
              <Avatar key={index} {...face} />
            ))}
            <span>
              <b>{moreCommentsLabel(card.more)}</b> in the past hour
            </span>
          </div>
        )}
      </a>
    </aside>
  );
}

function CommentSetting({
  enabled,
  busy,
  read,
  onChange,
}: {
  enabled: boolean | undefined;
  busy: boolean;
  read(): Promise<void>;
  onChange(next: boolean): void;
}) {
  useEffect(() => void read(), [read]);
  return (
    <label className="yt-comment-setting">
      YouTube comments{" "}
      <input
        type="checkbox"
        role="switch"
        checked={enabled ?? true}
        disabled={enabled === undefined || busy}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}

// One account-scoped controller, mounted at the app root (not per project).
export function useYouTubeComments(
  userId: string | undefined,
  request: Request,
) {
  const currentRequest = useRef(request);
  currentRequest.current = request;
  const activeUser = useRef(userId);
  activeUser.current = userId;
  // Known once Your settings has read or changed it. Until then the server
  // alone decides, so opening a page costs no extra read.
  const [state, setState] = useState<{ userId: string; enabled: boolean }>();
  const [shown, setShown] = useState<{
    userId: string;
    card: YouTubeCommentCard;
  }>();
  const [guidance, setGuidance] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<YouTubeCommentCard>();
  const lastKey = useRef(0);
  const lastAttempt = useRef(0);
  const inFlight = useRef(false);
  const enabled = state?.userId === userId ? state?.enabled : undefined;
  const visible = shown?.userId === userId ? shown : undefined;
  const showGuidance = guidance === userId;
  const guideTimer = useRef<number | undefined>(undefined);
  const close = useRef(() => {});
  close.current = () => {
    setShown(undefined);
    if (visible?.card.showGuidance && userId) {
      window.clearTimeout(guideTimer.current);
      guideTimer.current = window.setTimeout(() => {
        if (activeUser.current !== userId) return;
        void currentRequest
          .current(endpoint + "/guidance", { method: "POST", body: "{}" })
          .then((result) => {
            if (
              activeUser.current === userId &&
              (result as { show?: unknown } | null)?.show === true
            )
              setGuidance(userId);
          })
          .catch(() => {});
      }, 1000);
    }
  };
  const closeStable = useRef(() => close.current()).current;
  useEffect(() => {
    setState(undefined);
    setShown(undefined);
    setPending(undefined);
    setGuidance(undefined);
    setBusy(false);
    lastKey.current = 0;
    lastAttempt.current = Date.now() - CLAIM_EVERY + FIRST_CLAIM_AFTER;
    if (!userId) return;
    const key = () => {
      lastKey.current = Date.now();
    };
    document.addEventListener("keydown", key, true);
    return () => {
      window.clearTimeout(guideTimer.current);
      document.removeEventListener("keydown", key, true);
    };
  }, [userId]);
  useEffect(() => {
    if (!userId || enabled === false) {
      setPending(undefined);
      setShown(undefined);
      return;
    }
    let active = true;
    let waiting = false;
    const tick = async () => {
      const now = Date.now();
      const { playing, windowOpen } = occupied();
      const idle =
        document.visibilityState === "visible" &&
        canShowComment(lastKey.current, now, playing, windowOpen);
      if (pending) {
        if (!commentIsFresh(pending, now)) setPending(undefined);
        else if (idle && !visible && !showGuidance && !inFlight.current) {
          inFlight.current = true;
          try {
            const result = await currentRequest.current(endpoint + "/present", {
              method: "POST",
              body: JSON.stringify({ reservationId: pending.reservationId }),
            });
            const activity = occupied();
            const presented = YouTubeCommentCardSchema.safeParse(
              (result as { card?: unknown } | null)?.card,
            );
            if (
              active &&
              activeUser.current === userId &&
              document.visibilityState === "visible" &&
              canShowComment(
                lastKey.current,
                Date.now(),
                activity.playing,
                activity.windowOpen,
              ) &&
              presented.success &&
              commentIsFresh(presented.data, Date.now())
            )
              setShown({ userId, card: presented.data });
          } catch {
            /* no presentation without server admission */
          } finally {
            inFlight.current = false;
            if (active && activeUser.current === userId) setPending(undefined);
          }
        }
        return;
      }
      if (
        !idle ||
        visible ||
        showGuidance ||
        waiting ||
        inFlight.current ||
        now - lastAttempt.current < CLAIM_EVERY
      )
        return;
      lastAttempt.current = now;
      waiting = true;
      inFlight.current = true;
      try {
        const result = await currentRequest.current(endpoint + "/claim", {
          method: "POST",
          body: "{}",
        });
        if (!active || activeUser.current !== userId) return;
        const card = YouTubeCommentCardSchema.safeParse(
          (result as { card?: unknown } | null)?.card,
        );
        if (card.success && commentIsFresh(card.data, Date.now()))
          setPending(card.data);
      } catch {
        /* no notification on failure */
      } finally {
        waiting = false;
        inFlight.current = false;
      }
    };
    const timer = window.setInterval(() => void tick(), 1000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [userId, enabled, pending, visible, showGuidance]);
  const readSetting = useRef(async () => {
    if (!activeUser.current) return;
    const reader = activeUser.current;
    try {
      const value = YouTubeCommentPreferencesSchema.parse(
        await currentRequest.current(endpoint),
      );
      if (activeUser.current === reader)
        setState({ userId: reader, enabled: value.enabled });
    } catch {
      /* the switch stays disabled */
    }
  }).current;
  const update = async (next: boolean) => {
    if (!userId || busy) return;
    setBusy(true);
    try {
      const value = YouTubeCommentPreferencesSchema.parse(
        await currentRequest.current(endpoint, {
          method: "PATCH",
          body: JSON.stringify({ enabled: next }),
        }),
      );
      if (activeUser.current === userId) {
        setState({ userId, enabled: value.enabled });
        if (!value.enabled) {
          setShown(undefined);
          setPending(undefined);
          setGuidance(undefined);
          window.clearTimeout(guideTimer.current);
        }
      }
    } catch {
      /* retain confirmed preference */
    } finally {
      if (activeUser.current === userId) setBusy(false);
    }
  };
  return {
    settings: userId ? (
      <CommentSetting
        key={userId}
        enabled={enabled}
        busy={busy}
        read={readSetting}
        onChange={(next) => void update(next)}
      />
    ) : null,
    overlay:
      userId && enabled !== false ? (
        <>
          {visible && (
            <CommentCard
              key={visible.card.comment.id}
              card={visible.card}
              close={closeStable}
            />
          )}
          {showGuidance && (
            <aside
              className="yt-comment-card yt-comment-guidance"
              aria-label="YouTube comments settings"
            >
              <strong>YouTube comments</strong>
              <p>You can turn these off in Your settings, under your name.</p>
              <button type="button" onClick={() => setGuidance(undefined)}>
                Close
              </button>
            </aside>
          )}
        </>
      ) : null,
  };
}
