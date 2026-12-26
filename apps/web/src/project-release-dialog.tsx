import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ProjectSummary } from "@research-video/contracts";
import type { ProjectAsk } from "./project-closure.ts";
import {
  findReleaseVideo,
  releaseDateLabel,
  releaseLinkLike,
  type ReleaseSelection,
} from "./project-release.ts";
import "./project-release.css";

export function ProjectReleaseDialog({
  project,
  request,
  onSave,
  onClose,
}: {
  project: ProjectSummary;
  request: ProjectAsk;
  onSave(videoId: string | null): Promise<void>;
  onClose(): void;
}) {
  const mark = !project.release;
  const initial = project.release?.video;
  const [selection, setSelection] = useState<ReleaseSelection | null>(
    initial ?? null,
  );
  const [query, setQuery] = useState(""),
    [results, setResults] = useState<ReleaseSelection[]>([]),
    [notice, setNotice] = useState(""),
    [budget, setBudget] = useState<number | undefined>();
  const [searching, setSearching] = useState(false),
    [saving, setSaving] = useState(false),
    [success, setSuccess] = useState(false);
  const root = useRef<HTMLDivElement>(null),
    input = useRef<HTMLInputElement>(null),
    generation = useRef(0),
    alive = useRef(true),
    pending = useRef(false),
    timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    alive.current = true;
    input.current?.focus();
    return () => {
      alive.current = false;
      generation.current++;
      clearTimeout(timer.current);
    };
  }, []);
  async function search() {
    const q = query.trim();
    if (!q || pending.current) return;
    const seq = ++generation.current;
    setSearching(true);
    setNotice("");
    setResults([]);
    try {
      const found = await findReleaseVideo(request, project.id, q);
      if (seq !== generation.current) return;
      setResults(found.videos);
      setNotice(found.message);
      if (found.budget) setBudget(found.budget.remaining);
      if (found.videos.length === 1 && releaseLinkLike(q))
        setSelection(found.videos[0]!);
    } catch (e) {
      if (seq === generation.current)
        setNotice(
          e instanceof Error && "status" in e && e.status === 400
            ? "Enter a valid YouTube video link."
            : "YouTube could not be reached. You can still release without a video.",
        );
    } finally {
      if (seq === generation.current) setSearching(false);
    }
  }
  async function save() {
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    setNotice("");
    generation.current++;
    setSearching(false);
    try {
      await onSave(selection?.videoId ?? null);
      if (!alive.current) return;
      if (mark) {
        setSuccess(true);
        timer.current = setTimeout(
          onClose,
          window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
            ? 0
            : 900,
        );
      } else onClose();
    } catch (e) {
      if (alive.current) {
        setNotice(
          e instanceof Error
            ? e.message
            : "Could not confirm the change. Try again.",
        );
        setSaving(false);
        pending.current = false;
      }
    }
  }
  const changed =
    mark || (initial?.videoId ?? null) !== (selection?.videoId ?? null);
  return createPortal(
    <div className="release-dialog-backdrop">
      <div
        ref={root}
        role="dialog"
        aria-modal="true"
        aria-labelledby="release-dialog-heading"
        className="release-dialog"
        onKeyDown={(e) => {
          if (e.key === "Escape" && !saving) {
            e.preventDefault();
            onClose();
          }
          if (e.key === "Tab") {
            const items = [
              ...root.current!.querySelectorAll<HTMLElement>(
                "button:not(:disabled),input:not(:disabled),a[href]",
              ),
            ];
            const first = items[0],
              last = items.at(-1);
            if (e.shiftKey && document.activeElement === first) {
              e.preventDefault();
              last?.focus();
            } else if (!e.shiftKey && document.activeElement === last) {
              e.preventDefault();
              first?.focus();
            }
          }
        }}
      >
        <h2 id="release-dialog-heading">
          {mark
            ? "Mark as released"
            : initial
              ? "Change video"
              : "Add YouTube video"}
        </h2>
        <p>{project.name}</p>
        <p>
          Optionally find the video on YouTube. Releasing publishes nothing and
          doesn’t change the project.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void search();
          }}
        >
          <label htmlFor="release-search">
            Search YouTube or paste a video link
          </label>
          <a
            className="release-youtube-brand"
            href="https://www.youtube.com/"
            target="_blank"
            rel="noopener noreferrer"
          >
            <img
              src={import.meta.env.BASE_URL + "youtube-logo.svg"}
              alt="YouTube"
            />
          </a>
          <div className="release-search-row">
            <input
              ref={input}
              id="release-search"
              value={query}
              disabled={saving}
              onChange={(e) => {
                generation.current++;
                setSearching(false);
                setQuery(e.currentTarget.value);
                setResults([]);
                setNotice("");
              }}
            />
            <button disabled={!query.trim() || searching || saving}>
              Search
            </button>
          </div>
        </form>
        <p className="release-provider-terms">
          <a
            href="https://www.youtube.com/t/terms"
            target="_blank"
            rel="noopener noreferrer"
          >
            YouTube Terms of Service
          </a>
          {" · "}
          <a
            href="https://policies.google.com/privacy"
            target="_blank"
            rel="noopener noreferrer"
          >
            Google Privacy Policy
          </a>
        </p>
        {budget !== undefined && (
          <small>{budget} searches left today for all of VERA</small>
        )}
        {searching && <p role="status">Searching…</p>}
        {notice && <p role="status">{notice}</p>}
        {results.length > 0 && (
          <div className="release-results">
            {results.map((v) => (
              <button
                key={v.videoId}
                type="button"
                disabled={saving}
                aria-pressed={selection?.videoId === v.videoId}
                onClick={() => setSelection(v)}
              >
                {v.title}
                <small>{releaseDateLabel(v.publishedAt)}</small>
              </button>
            ))}
          </div>
        )}
        {selection && (
          <div className="release-selected">
            <span>{selection.title}</span>
            <button
              type="button"
              disabled={saving}
              onClick={() => setSelection(null)}
            >
              Remove
            </button>
          </div>
        )}
        <p>
          Release date:{" "}
          <strong>
            {releaseDateLabel(
              selection?.publishedAt ??
                project.release?.markedAt ??
                new Date().toISOString(),
            )}
          </strong>
        </p>
        <div className="release-dialog-actions">
          <button type="button" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            disabled={!changed || saving || searching}
            className={
              mark
                ? "release-theater" + (success ? " release-success" : "")
                : undefined
            }
            onClick={() => void save()}
          >
            {mark ? (
              <>
                {Array.from({ length: 36 }, (_, i) => {
                  const pos =
                    i < 16
                      ? { left: 4 + (i * 92) / 15, top: 10 }
                      : i < 18
                        ? { left: 96, top: 36 + (i - 16) * 28 }
                        : i < 34
                          ? { left: 96 - ((i - 18) * 92) / 15, top: 90 }
                          : { left: 4, top: 64 - (i - 34) * 28 };
                  return (
                    <i
                      key={i}
                      aria-hidden="true"
                      className="release-bulb"
                      style={{
                        left: pos.left + "%",
                        top: pos.top + "%",
                        animationDelay: success
                          ? "0s"
                          : -(0.96 - (i % 4) * 0.24) + "s",
                      }}
                    />
                  );
                })}
                <span>{success ? "✓ RELEASED!" : "RELEASED!"}</span>
              </>
            ) : saving ? (
              "Saving…"
            ) : (
              "Save"
            )}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
