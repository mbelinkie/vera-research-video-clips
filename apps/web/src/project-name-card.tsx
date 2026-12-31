import { offReason, waitReason } from "./off-reason.ts";
/** Project settings, General: the project's one name (#286). Only the catalog's
 * rename command changes it, and the project list says what it is now. */
import { ProjectDraftContext } from "./project-expiry-drafts.tsx";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import {
  ProjectNameSchema,
  ProjectSummarySchema,
  type ProjectRole,
  type ProjectSummary,
  type RenameProjectRequest,
} from "@research-video/contracts";
import { canEditSourceCaptions } from "./project-source-captions-settings.ts";
import { requestProjectSettings } from "./project-settings-request.ts";
import type { ProjectSettingsSource } from "./research-project-settings.tsx";

const longest = 160;
const quoted = (name: string) => `“${name}”`;
const field = (error: unknown, key: "status" | "code") =>
  error instanceof Error && key in error
    ? (error as unknown as Record<string, unknown>)[key]
    : undefined;

export function ProjectNameCard({
  source,
  role,
  onSaved,
}: {
  source: ProjectSettingsSource;
  role: ProjectRole | undefined;
  onSaved?: (summary: ProjectSummary) => void;
}) {
  const latest = useRef({ source, role });
  latest.current = { source, role };
  const input = useRef<HTMLInputElement>(null);
  // Keep the version the Producer started editing, even when the list refreshes.
  const [draft, setDraft] = useState<{ text: string; version: number }>();
  // Sent, and not yet answered for certain: asked again with the same key.
  const [sent, setSent] = useState<RenameProjectRequest>();
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [answered, setAnswered] = useState<{ name: string; version: number }>();

  // An answer is newer than the list until the list has been read again.
  const listed = { name: source.projectName, version: source.projectVersion };
  const current =
    answered && answered.version > (listed.version ?? 0) ? answered : listed;
  const producer = canEditSourceCaptions(role);
  const writable = producer && current.version !== undefined;
  const typed = draft?.text ?? current.name;
  const name = typed.trim();
  const changed = name !== current.name;

  const registry = useContext(ProjectDraftContext);
  const key = "settings:name";
  useLayoutEffect(() => {
    if (!writable) return;
    const saved = registry?.peek<NonNullable<typeof draft>>(key);
    if (saved) setDraft(saved.value);
  }, [registry, writable]);
  useLayoutEffect(() => {
    if (!writable || !draft || !registry) return;
    registry.consume(key);
    if (changed) return registry.bind(key, draft, "Project name");
  }, [registry, writable, draft, changed]);

  async function send(request: RenameProjectRequest) {
    if (busy || !canEditSourceCaptions(latest.current.role)) return;
    // Closing the panel does not stop a save: it ends, and the list follows it.
    const active = () =>
      latest.current.source.projectId === source.projectId &&
      latest.current.source.selfUserId === source.selfUserId &&
      (latest.current.source.isCurrent?.() ?? true);
    setBusy(true);
    setSent(request);
    setConflict(false);
    setError(undefined);
    setSaved(false);
    try {
      const answer = ProjectSummarySchema.parse(
        await requestProjectSettings(
          source.projectId,
          "",
          { method: "PATCH", body: JSON.stringify(request) },
          {
            ...source.auth,
            onUnavailable: (reason) =>
              latest.current.source.auth.onUnavailable?.(reason),
          },
          new AbortController().signal,
          active,
        ),
      );
      if (answer.id !== source.projectId || answer.name !== request.name)
        throw new Error("The answer was about another change.");
      registry?.consume(key);
      setSent(undefined);
      setDraft(undefined);
      setSaved(true);
      setAnswered({ name: answer.name, version: answer.version });
      onSaved?.(answer);
      latest.current.source.onChanged?.();
    } catch (cause) {
      if (!active()) return;
      const status = field(cause, "status");
      if (status === 409 && field(cause, "code") === "conflict") {
        // Nothing was changed. Show what the project is called now.
        setSent(undefined);
        setConflict(true);
        latest.current.source.onChanged?.();
      } else if (typeof status === "number" && status < 500) {
        setSent(undefined);
        setError(
          `The name wasn’t changed. ${cause instanceof Error ? cause.message : ""}`.trim(),
        );
      } else
        setError(
          "VERA didn’t confirm the new name. It may or may not be saved. Try again to find out.",
        );
    } finally {
      if (active()) setBusy(false);
    }
  }
  function save(expectedVersion: number | undefined) {
    if (!writable || busy || sent || !draft || expectedVersion === undefined)
      return;
    if (!ProjectNameSchema.safeParse(name).success) {
      setError("Enter a name for the project.");
      input.current?.focus();
      return;
    }
    if (!changed) {
      setDraft(undefined);
      setConflict(false);
      return;
    }
    // Only an explicit Apply again can advance the draft's baseline.
    setDraft({ text: draft.text, version: expectedVersion });
    void send({
      name,
      expectedVersion,
      idempotencyKey: crypto.randomUUID(),
    });
  }
  function cancel() {
    setDraft(undefined);
    setConflict(false);
    setError(undefined);
    input.current?.focus();
  }

  const refusal = role
    ? "Only Producers can change the project name."
    : "Unavailable until project membership is verified.";
  return (
    <section className="ps-card" data-sub="name" tabIndex={-1}>
      <div className="ps-head">
        <span className="ps-title">Project name</span>
      </div>
      <input
        ref={input}
        type="text"
        className="ps-text"
        aria-label="Project name"
        maxLength={longest}
        value={typed}
        disabled={!writable}
        aria-description={offReason(
          [!producer, refusal],
          [!writable, "The project is still loading."],
        )}
        readOnly={busy || sent !== undefined}
        onChange={(event) => {
          if (!writable || current.version === undefined || busy || sent)
            return;
          const text = event.currentTarget.value;
          const version = current.version;
          setDraft((previous) =>
            text === current.name && !conflict
              ? undefined
              : { text, version: previous?.version ?? version },
          );
          setError(undefined);
          setSaved(false);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (!conflict) save(draft?.version);
        }}
      />
      {writable && !conflict && !sent && draft !== undefined && changed && (
        <div className="ps-actions">
          <button
            type="button"
            className="ps-btn ps-btn-gold"
            onClick={() => save(draft?.version)}
          >
            Save name
          </button>
          <button type="button" className="ps-btn" onClick={cancel}>
            Cancel
          </button>
        </div>
      )}
      {busy && (
        <span role="status" className="ps-note">
          Saving…
        </span>
      )}
      {saved && answered && answered.name === current.name && (
        <span role="status" className="ps-saved">
          Saved · {quoted(answered.name)}
        </span>
      )}
      {error && (
        <div role="alert" className="ps-failed">
          <span>{error}</span>
          {sent && (
            <button
              type="button"
              className="ps-btn ps-start"
              disabled={busy}
              aria-description={offReason([busy, waitReason])}
              onClick={() => void send(sent)}
            >
              Try again
            </button>
          )}
        </div>
      )}
      {conflict && (
        <div role="alert" className="ps-conflict">
          <span className="ps-conflict-title">
            The project changed meanwhile
          </span>
          <span>
            Current: {quoted(current.name)}. Your change: {quoted(name)}.
          </span>
          <div className="ps-actions">
            <button type="button" className="ps-btn" onClick={cancel}>
              Keep current
            </button>
            <button
              type="button"
              className="ps-btn ps-btn-gold"
              onClick={() => save(current.version)}
            >
              Apply again
            </button>
          </div>
        </div>
      )}
      <span className="ps-note">
        {producer ? "Everyone in the project sees this name." : refusal}
      </span>
    </section>
  );
}
