import { ProjectDraftContext } from "./project-expiry-drafts.tsx";
import {
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  appendSuggestedTopic,
  readClipExportStatus,
  readClipMetadata,
  saveClipMetadata,
  type LibraryClip,
} from "./library-clip-metadata.ts";
import { type ResearchRequest } from "./research-library-data.ts";
import { researchError, useResearchRead } from "./research-refresh.ts";

type Draft = {
  baseline: LibraryClip;
  notes: string;
  topics: string;
  refused: boolean;
  review?: LibraryClip | undefined;
};

export function LibraryClipMetadataEditor({
  request,
  item,
  canWrite,
  onSaved,
  topicSuggestions,
}: {
  request: ResearchRequest;
  item: LibraryClip;
  canWrite: boolean;
  onSaved(): void;
  topicSuggestions: readonly string[];
}) {
  const scope = useMemo(
    () => ({
      request,
      projectId: item.projectId,
      id: item.id,
      sourceId: item.sourceId,
      canWrite,
    }),
    [request, item.projectId, item.id, item.sourceId, canWrite],
  );
  const registry = useContext(ProjectDraftContext);
  const prefix = `clip-metadata:${item.id}:${item.sourceId}:`;
  const editorKey = prefix + item.version;
  const current = useRef<typeof scope | undefined>(undefined);
  const inFlight = useRef<typeof scope | undefined>(undefined);
  const [editing, setEditing] = useState<{
    scope: typeof scope;
    draft: Draft;
  }>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const notesField = useRef<HTMLTextAreaElement>(null);
  const draft =
    canWrite && editing?.scope === scope ? editing.draft : undefined;
  useLayoutEffect(() => {
    current.current = scope;
    const pendingKey = registry?.pendingVersion(prefix) ?? editorKey;
    const saved = canWrite
      ? registry?.peek<{ notes: string; topics: string; refused: boolean }>(
          pendingKey,
        )?.value
      : undefined;
    if (!canWrite) registry?.consume(pendingKey);
    if (saved && pendingKey !== editorKey) saved.refused = true;
    setEditing(
      saved ? { scope, draft: { baseline: item, ...saved } } : undefined,
    );
    setMessage("");
    setBusy(false);
    return () => {
      if (current.current === scope) current.current = undefined;
    };
  }, [scope]);
  useLayoutEffect(() => {
    if (!registry || !draft || draft.baseline.version !== item.version) return;
    // Used up only once the editor holds it: React may run the effect that
    // restores it twice, and the second run must still find it.
    registry.consume(registry.pendingVersion(prefix) ?? editorKey);
    return registry.bind(
      editorKey,
      { notes: draft.notes, topics: draft.topics, refused: draft.refused },
      draft.notes !== item.notes || draft.topics !== item.topics.join(", ")
        ? "Clip notes and Topics"
        : undefined,
    );
  }, [registry, draft, item, editorKey]);

  const loadStatus = useCallback(
    (signal: AbortSignal) => readClipExportStatus(request, item, signal),
    // Identity, not the mutable metadata, defines the status read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [request, item.projectId, item.id, item.sourceId],
  );
  const status = useResearchRead(loadStatus, true, item.version, true);
  const availableTopics = topicSuggestions.filter(
    (topic) => !/[,\n]/u.test(topic),
  );
  const statusLabel = status.error
    ? "Export status unavailable"
    : status.data
      ? "Export status: " + status.data.replaceAll("_", " ")
      : null;

  function update(patch: Partial<Draft>) {
    setEditing((previous) =>
      previous?.scope === scope
        ? { scope, draft: { ...previous.draft, ...patch } }
        : previous,
    );
  }
  function close() {
    setEditing(undefined);
    requestAnimationFrame(() => editButton.current?.focus());
  }
  useLayoutEffect(() => {
    if (draft) notesField.current?.focus();
    // Focus the field only when opening, not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Boolean(draft)]);

  async function perform(reload: boolean) {
    if (
      !draft ||
      !canWrite ||
      current.current !== scope ||
      inFlight.current === scope
    )
      return;
    if (!reload && draft.refused) return;
    inFlight.current = scope;
    setBusy(true);
    setMessage("");
    try {
      if (reload) {
        const review = await readClipMetadata(request, draft.baseline);
        if (current.current === scope) update({ review });
      } else {
        await saveClipMetadata(
          request,
          draft.baseline,
          draft.notes,
          draft.topics
            .split(/[,\n]/u)
            .map((topic) => topic.trim())
            .filter(Boolean),
        );
        if (current.current !== scope) return;
        close();
        onSaved();
        setMessage("Clip metadata saved.");
      }
    } catch (error) {
      if (current.current !== scope) return;
      update({ refused: true, review: undefined });
      setMessage(
        researchError(error, "Unable to save or reload clip metadata."),
      );
    } finally {
      if (inFlight.current === scope) inFlight.current = undefined;
      if (current.current === scope) setBusy(false);
    }
  }

  if (!canWrite && !statusLabel && !message) return null;
  return (
    <section className="clip-edit-form" aria-label="Clip metadata">
      {canWrite && !draft && (
        <button
          ref={editButton}
          type="button"
          onClick={() => {
            if (current.current !== scope) return;
            setMessage("");
            setEditing({
              scope,
              draft: {
                baseline: item,
                notes: item.notes,
                topics: item.topics.join(", "),
                refused: false,
              },
            });
          }}
        >
          Edit notes and Topics
        </button>
      )}
      {draft && (
        <>
          <label>
            Notes
            <textarea
              ref={notesField}
              rows={3}
              value={draft.notes}
              disabled={busy}
              onChange={(event) => update({ notes: event.target.value })}
            />
          </label>
          <label>
            Topics
            <input
              value={draft.topics}
              disabled={busy}
              onChange={(event) => update({ topics: event.target.value })}
            />
          </label>
          {availableTopics.length > 0 && (
            <label>
              Add existing Topic
              <select
                value=""
                disabled={busy}
                onChange={(event) => {
                  if (availableTopics.includes(event.target.value))
                    update({
                      topics: appendSuggestedTopic(
                        draft.topics,
                        event.target.value,
                      ),
                    });
                }}
              >
                <option value="">Choose a Topic</option>
                {availableTopics.map((topic) => (
                  <option key={topic} value={topic}>
                    {topic}
                  </option>
                ))}
              </select>
            </label>
          )}
          {draft.refused && (
            <div aria-label="Clip conflict review">
              <p>Your notes and Topics are retained.</p>
              <button
                type="button"
                disabled={busy}
                onClick={() => void perform(true)}
              >
                Reload latest clip
              </button>
              {draft.review && (
                <>
                  <p>Saved notes: {draft.review.notes || "(empty)"}</p>
                  <p>
                    Saved Topics: {draft.review.topics.join(", ") || "(empty)"}
                  </p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (!draft.review) return;
                      update({
                        baseline: draft.review,
                        refused: false,
                        review: undefined,
                      });
                      setMessage("");
                    }}
                  >
                    Keep my draft and edit reviewed version
                  </button>
                </>
              )}
            </div>
          )}
          <div className="action-row">
            <button
              type="button"
              disabled={busy || draft.refused}
              onClick={() => void perform(false)}
            >
              Save clip metadata
            </button>
            <button type="button" disabled={busy} onClick={close}>
              Cancel
            </button>
          </div>
        </>
      )}
      {/* A status response can arrive between pressing and releasing Edit. */}
      {statusLabel && <p role="status">{statusLabel}</p>}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
