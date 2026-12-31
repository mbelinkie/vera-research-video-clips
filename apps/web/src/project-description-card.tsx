import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  ProjectSummarySchema,
  UpdateProjectDescriptionRequestSchema,
  type ProjectRole,
  type ProjectSummary,
  type UpdateProjectDescriptionRequest,
} from "@research-video/contracts";
import { offReason } from "./off-reason.ts";
import {
  DESCRIPTION_SAVE_DRAFT,
  ProjectDraftContext,
} from "./project-expiry-drafts.tsx";
import { requestProjectSettings } from "./project-settings-request.ts";
import { canEditSourceCaptions } from "./project-source-captions-settings.ts";
import type { ProjectSettingsSource } from "./research-project-settings.tsx";

type SaveStatus =
  | { kind: "saving" | "saved" | "too-long" | "refused" | "failed" }
  | { kind: "retry"; request: UpdateProjectDescriptionRequest }
  | { kind: "conflict"; version: number };

type DescriptionDraft = { text: string; version: number };
type PendingDescription = {
  draft: DescriptionDraft;
  request?: UpdateProjectDescriptionRequest;
};

const descriptionNote =
  "A few lines on what the video is for. Shown under the name on the home page.";

export function ProjectDescriptionCard({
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
  const input = useRef<HTMLTextAreaElement>(null);
  const registry = useContext(ProjectDraftContext);
  const operation = useRef(false);
  const mounted = useRef(false);
  const release = useRef<() => void>(undefined);
  const canEdit = canEditSourceCaptions(role) && !source.archived;
  const [draft, setDraft] = useState<DescriptionDraft>();
  const [status, setStatus] = useState<SaveStatus>();
  const [receipt, setReceipt] = useState<{
    description: string;
    version: number;
  }>();
  useLayoutEffect(() => {
    if (!canEdit) return;
    const recovered = registry?.peek<PendingDescription>(
      DESCRIPTION_SAVE_DRAFT,
    )?.value;
    if (recovered) {
      setDraft(recovered.draft);
      if (recovered.request)
        setStatus({ kind: "retry", request: recovered.request });
    }
  }, [registry, canEdit]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (!operation.current) release.current?.();
    };
  }, []);
  // Absent until the page has confirmed membership, which can come later.
  const canRefresh = Boolean(source.onDescriptionOpen);
  useEffect(() => {
    latest.current.source.onDescriptionOpen?.();
  }, [source.projectId, source.selfUserId, canRefresh]);

  const listed = {
    description: source.projectDescription ?? "",
    version: source.projectVersion,
  };
  const current =
    receipt && receipt.version > (listed.version ?? 0) ? receipt : listed;
  const refusal = role
    ? "Only Producers can change the description."
    : "Unavailable until project membership is verified.";
  const blocked = offReason(
    [source.archived, "This project is archived."],
    [!canEdit, refusal],
    [current.version === undefined, "The project is still loading."],
    [
      status?.kind === "refused",
      "Your access changed. Reopen Project settings to try again.",
    ],
  );
  const busy = status?.kind === "saving";
  const changed = draft && draft.text.trim() !== current.description;
  const conflict = status?.kind === "conflict" ? status : undefined;
  const refreshed =
    conflict &&
    current.version !== undefined &&
    current.version > conflict.version;

  useLayoutEffect(() => {
    if (
      !canEdit ||
      !draft ||
      busy ||
      operation.current ||
      status?.kind === "retry"
    )
      return;
    registry?.consume(DESCRIPTION_SAVE_DRAFT);
    if (changed)
      return registry?.bind(
        DESCRIPTION_SAVE_DRAFT,
        { draft },
        "Project description",
      );
  }, [canEdit, registry, draft, changed, busy, status]);

  async function send(request: UpdateProjectDescriptionRequest) {
    const active = () =>
      latest.current.source.projectId === source.projectId &&
      latest.current.source.selfUserId === source.selfUserId &&
      (latest.current.source.isCurrent?.() ?? true);
    if (
      !draft ||
      operation.current ||
      !active() ||
      latest.current.source.archived ||
      !canEditSourceCaptions(latest.current.role)
    )
      return;
    operation.current = true;
    // Session recovery can snapshot and unmount the card inside fetch, before
    // its rejection reaches this handler. Bind the exact command first.
    release.current?.();
    registry?.consume(DESCRIPTION_SAVE_DRAFT);
    release.current = registry?.bind(
      DESCRIPTION_SAVE_DRAFT,
      { draft, request } satisfies PendingDescription,
      "Project description",
    );
    let needsRetry = false;
    setStatus({ kind: "saving" });
    try {
      // Like the name card, let a save finish if only the gear closes.
      const answer = ProjectSummarySchema.parse(
        await requestProjectSettings(
          source.projectId,
          "/description",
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
      if (
        answer.id !== source.projectId ||
        answer.description !== request.description ||
        answer.version < request.expectedVersion
      )
        throw new Error("The answer was about another change.");
      registry?.consume(DESCRIPTION_SAVE_DRAFT);
      setReceipt({ description: answer.description, version: answer.version });
      setDraft(undefined);
      setStatus({ kind: "saved" });
      onSaved?.(answer);
      latest.current.source.onChanged?.();
    } catch (error) {
      if (!active()) return;
      if (
        error instanceof Error &&
        "status" in error &&
        typeof error.status === "number" &&
        error.status < 500
      ) {
        if (
          error.status === 409 &&
          "code" in error &&
          error.code === "conflict"
        ) {
          setStatus({ kind: "conflict", version: request.expectedVersion });
          latest.current.source.onChanged?.();
        } else {
          setStatus({ kind: error.status === 403 ? "refused" : "failed" });
        }
      } else {
        needsRetry = true;
        setStatus({ kind: "retry", request });
      }
    } finally {
      operation.current = false;
      if (!needsRetry || !mounted.current) release.current?.();
    }
  }

  function cancel() {
    setDraft(undefined);
    setStatus(undefined);
    input.current?.focus();
  }

  function save(version: number | undefined) {
    if (blocked || busy || !draft || version === undefined) return;
    if (!changed) {
      cancel();
      return;
    }
    const request = UpdateProjectDescriptionRequestSchema.safeParse({
      description: draft.text,
      expectedVersion: version,
      idempotencyKey: crypto.randomUUID(),
    });
    if (!request.success) {
      setStatus({ kind: "too-long" });
      input.current?.focus();
      return;
    }
    void send(request.data);
  }

  const failure =
    status?.kind === "too-long"
      ? "Use 2,000 characters or fewer."
      : status?.kind === "refused"
        ? "The description wasn’t changed. Your access changed. Reopen Project settings to try again."
        : status?.kind === "failed"
          ? "The description wasn’t changed. Your text is kept. Try again."
          : status?.kind === "retry"
            ? "VERA didn’t confirm the new description. It may or may not be saved. Try again to find out."
            : undefined;

  return (
    <section className="ps-card" data-sub="desc" tabIndex={-1}>
      <div className="ps-head">
        <span className="ps-title">Description</span>
      </div>
      <textarea
        ref={input}
        className="ps-textarea"
        aria-label="Description"
        aria-description={blocked}
        aria-invalid={status?.kind === "too-long" || undefined}
        rows={3}
        value={(canEdit ? draft?.text : undefined) ?? current.description}
        disabled={current.version === undefined}
        readOnly={Boolean(
          blocked || busy || conflict || status?.kind === "retry",
        )}
        onChange={(event) => {
          if (
            blocked ||
            busy ||
            conflict ||
            status?.kind === "retry" ||
            current.version === undefined
          )
            return;
          const text = event.currentTarget.value;
          setDraft(
            text.trim() === current.description
              ? undefined
              : { text, version: draft?.version ?? current.version },
          );
          setStatus(undefined);
        }}
      />
      <span className="ps-note">{!canEdit ? blocked : descriptionNote}</span>
      {!blocked &&
        changed &&
        !busy &&
        !conflict &&
        status?.kind !== "retry" && (
          <div className="ps-actions">
            <button
              type="button"
              className="ps-btn ps-btn-gold"
              onClick={() => save(draft.version)}
            >
              Save description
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
      {status?.kind === "saved" && receipt?.version === current.version && (
        <span role="status" className="ps-saved">
          Saved
        </span>
      )}
      {failure && (
        <div role="alert" className="ps-failed">
          <span>{failure}</span>
          {(status?.kind === "failed" || status?.kind === "refused") && (
            <span style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
              Still in effect: {current.description || "No description"}.
            </span>
          )}
          {!blocked && status?.kind === "retry" && (
            <button
              type="button"
              className="ps-btn ps-start"
              onClick={() => void send(status.request)}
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
          <span style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
            {refreshed ? (
              <>
                Current description: {current.description || "No description"}.
                Your change is kept here.
              </>
            ) : (
              "Your change is kept here. Wait for the current description or reopen Project settings."
            )}
          </span>
          {!blocked && refreshed && (
            <div className="ps-actions">
              <button
                type="button"
                className="ps-btn ps-btn-gold"
                onClick={() => save(current.version)}
              >
                Apply again
              </button>
              <button type="button" className="ps-btn" onClick={cancel}>
                Keep current
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
