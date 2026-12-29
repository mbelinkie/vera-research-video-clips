import { useExpiryField } from "./project-expiry-drafts.tsx";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { z } from "zod";
import {
  SourceDiscussionCountSchema,
  SourceDiscussionPageSchema,
} from "@research-video/contracts";
import {
  commentLabel,
  researchError,
  useResearchMutation,
  useResearchRead,
} from "./research-catalog.tsx";
import {
  jsonWrite,
  projectPath,
  readResearch,
  type ResearchRequest,
} from "./research-library-data.ts";
import { verifyDiscussionReceipt } from "./source-action-guards.ts";

const countMapSchema = z.record(z.uuid(), SourceDiscussionCountSchema);
const emptyCount = { total: 0, unread: 0 };

export function getDiscussionCounts(
  request: ResearchRequest,
  projectId: string,
  ids: string[],
  signal: AbortSignal,
) {
  const query = new URLSearchParams({ ids: ids.join(",") });
  return readResearch(
    request,
    `${projectPath(projectId)}/source-discussion-counts?${query}`,
    countMapSchema,
    { signal },
  );
}

export function SourceDiscussion({
  request,
  projectId,
  sourceId,
  refresh,
  canWrite,
  personalMarkers = true,
  onChanged,
  onOpen,
}: {
  request: ResearchRequest;
  projectId: string;
  sourceId: string;
  refresh: number;
  canWrite: boolean;
  personalMarkers?: boolean;
  onChanged(): void;
  onOpen?(): void;
}) {
  const [open, setOpen] = useExpiryField(
    `discussion:${sourceId}:open`,
    false,
    canWrite,
  );
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [draft, setDraft] = useExpiryField(
    `discussion:${sourceId}:draft`,
    "",
    canWrite,
    "Source comment",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [readError, setReadError] = useState<string>();
  const [savedCount, setSavedCount] =
    useState<z.infer<typeof SourceDiscussionCountSchema>>();
  const write = useResearchMutation();
  useLayoutEffect(() => {
    setBusy(false);
    return () => {
      write.current?.abort();
      write.current = null;
    };
  }, [request, projectId, sourceId, canWrite, write]);
  const [draftId, setDraftId] = useExpiryField(
    `discussion:${sourceId}:intent`,
    () => crypto.randomUUID(),
    canWrite && Boolean(draft.trim()),
    undefined,
    true,
  );
  const draftKey = useRef(draftId);
  // Capture the same comment intention, even if its response was interrupted.
  useLayoutEffect(() => {
    draftKey.current = draftId;
  }, [draftId]);
  const loadedUnread = useRef(new Set<string>());
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const base = `${projectPath(projectId)}/sources/${sourceId}/discussion`;
  const loadCounts = useCallback(
    async (signal: AbortSignal) => {
      const counts = await getDiscussionCounts(
        request,
        projectId,
        [sourceId],
        signal,
      );
      return counts[sourceId] ?? emptyCount;
    },
    [projectId, request, sourceId],
  );
  const loadPage = useCallback(
    (signal: AbortSignal) =>
      readResearch(
        request,
        `${base}?offset=${offset}`,
        SourceDiscussionPageSchema,
        { signal },
      ),
    [base, offset, request],
  );
  const count = useResearchRead(loadCounts, true, refresh, true);
  const page = useResearchRead(loadPage, open, retry, true);

  useEffect(() => {
    if (count.data) setSavedCount(count.data);
  }, [count.data]);
  useEffect(() => {
    if (!open || !personalMarkers) return;
    for (const comment of page.data?.comments ?? []) {
      if (comment.unread) loadedUnread.current.add(comment.id);
    }
  }, [open, page.data, personalMarkers]);
  useEffect(() => {
    if (open && !dialog.current?.open) dialog.current?.showModal();
  }, [open]);

  function start() {
    onOpen?.();
    setOffset(0);
    setError(undefined);
    setOpen(true);
  }

  async function close() {
    if (write.current) return;
    const unread = personalMarkers ? [...loadedUnread.current] : [];
    if (unread.length) {
      const controller = new AbortController();
      write.current = controller;
      setBusy(true);
      let acknowledged = false;
      try {
        for (let index = 0; index < unread.length; index += 50) {
          const batch = unread.slice(index, index + 50);
          const counts = await readResearch(
            request,
            `${base}/read`,
            countMapSchema,
            {
              ...jsonWrite("POST", batch),
              signal: controller.signal,
            },
          );
          if (controller.signal.aborted) return;
          const saved = counts[sourceId];
          if (!saved) throw new Error("Read receipt did not match the source.");
          for (const id of batch) loadedUnread.current.delete(id);
          acknowledged = true;
          setSavedCount(saved);
        }
        setReadError(undefined);
      } catch {
        if (controller.signal.aborted) return;
        setReadError(
          "Unable to mark comments as read. Close the thread again to retry.",
        );
      } finally {
        if (write.current === controller) write.current = null;
        if (!controller.signal.aborted) {
          setBusy(false);
          if (acknowledged) onChanged();
        }
      }
    }
    dialog.current?.close();
    setOpen(false);
    trigger.current?.focus();
  }

  async function reply(event: FormEvent) {
    event.preventDefault();
    if (!draft.trim() || !canWrite || !page.data?.canReply || write.current)
      return;
    const expectedId = draftKey.current;
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const receipt = await readResearch(
        request,
        base,
        z.object({ id: z.uuid() }),
        {
          ...jsonWrite("POST", { id: expectedId, body: draft }),
          signal: controller.signal,
        },
      );
      if (controller.signal.aborted) return;
      verifyDiscussionReceipt(expectedId, receipt);
      setDraft("");
      draftKey.current = crypto.randomUUID();
      setDraftId(draftKey.current);
      setRetry((value) => value + 1);
      onChanged();
    } catch (caught) {
      if (!controller.signal.aborted)
        setError(researchError(caught, "Unable to post your reply."));
    } finally {
      if (write.current === controller) write.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        ref={trigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={start}
      >
        {savedCount?.total ? commentLabel(savedCount) : "Comments"}
      </button>
      {!open && readError && <p role="alert">{readError}</p>}
      {open && (
        <dialog
          ref={dialog}
          className="research-discussion"
          aria-labelledby={heading}
          onCancel={(event) => {
            event.preventDefault();
            void close();
          }}
        >
          <div className="section-heading">
            <h3 id={heading}>Source comments</h3>
            <button type="button" disabled={busy} onClick={() => void close()}>
              Close comments
            </button>
          </div>
          {page.error && (
            <p role="alert">
              {page.error}{" "}
              <button
                type="button"
                onClick={() => setRetry((value) => value + 1)}
              >
                Try again
              </button>
            </p>
          )}
          {!page.data && !page.error && <p role="status">Loading comments…</p>}
          {page.data?.comments.length === 0 && <p>No comments yet.</p>}
          <ul className="research-rows">
            {page.data?.comments.map((comment) => (
              <li key={comment.id} className="research-comment">
                <div>
                  <strong>{comment.authorName}</strong>{" "}
                  {comment.unread && <span className="research-new">New</span>}
                  <time dateTime={comment.createdAt}>
                    {new Date(comment.createdAt).toLocaleDateString()}
                  </time>
                </div>
                <p>{comment.body}</p>
              </li>
            ))}
          </ul>
          {!!(offset || page.data?.more) && (
            <div className="research-pagination">
              <button
                type="button"
                disabled={!offset}
                onClick={() => setOffset((value) => value - 50)}
              >
                Previous comments
              </button>
              <button
                type="button"
                disabled={!page.data?.more || offset >= 100000}
                onClick={() => setOffset((value) => value + 50)}
              >
                More comments
              </button>
            </div>
          )}
          {canWrite && page.data?.canReply && (
            <form onSubmit={(event) => void reply(event)}>
              <label>
                Reply{" "}
                <textarea
                  maxLength={2000}
                  value={draft}
                  disabled={busy}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    draftKey.current = crypto.randomUUID();
                    setDraftId(draftKey.current);
                  }}
                />
              </label>
              <button type="submit" disabled={busy || !draft.trim()}>
                Post reply
              </button>
            </form>
          )}
          {error && <p role="alert">{error}</p>}
          {readError && <p role="alert">{readError}</p>}
        </dialog>
      )}
    </>
  );
}
