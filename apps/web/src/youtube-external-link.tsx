import { useState } from "react";
import { desktopBridge } from "./api-client.ts";

/** Explicit user navigation only: web retains its native new-tab behavior,
 * desktop delegates to the narrow main-process watch-address handler. */
export function YouTubeExternalLink({ videoId }: { videoId: string }) {
  const [failed, setFailed] = useState(false);
  const href = `https://www.youtube.com/watch?v=${videoId}`;
  if (!/^[A-Za-z0-9_-]{11}$/u.test(videoId) || videoId.length !== 11)
    return null;
  return (
    <>
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(event) => {
          const bridge = desktopBridge();
          if (!bridge) return;
          event.preventDefault();
          setFailed(false);
          void Promise.resolve()
            .then(() => bridge.openYouTubeVideo(href))
            .catch(() => setFailed(true));
        }}
      >
        Open in YouTube
      </a>
      {failed && (
        <span role="status">Could not open YouTube in your browser.</span>
      )}
    </>
  );
}
