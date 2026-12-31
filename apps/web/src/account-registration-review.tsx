import { useEffect, useId, useRef, useState } from "react";
import { z } from "zod";

const ROLES = {
  researcher: "Researcher",
  editor: "Editor",
  administrator: "Producer",
  viewer: "Viewer",
} as const;
const roleSchema = z.enum(["researcher", "editor", "administrator", "viewer"]);
type Role = z.infer<typeof roleSchema>;
const requestSchema = z.object({
  id: z.uuid(),
  displayName: z.string(),
  email: z.string(),
  note: z.string(),
  createdAt: z.iso.datetime(),
  state: z.enum(["pending", "approving", "approved"]),
  approvalMailProblem: z.enum(["retrying", "unconfirmed"]).optional(),
  approval: z
    .object({
      projects: z.array(z.object({ projectId: z.uuid(), role: roleSchema })),
      canStartProjects: z.boolean(),
    })
    .nullable(),
});
const responseSchema = z.object({
  requests: z.array(requestSchema),
  projects: z.array(z.object({ id: z.uuid(), name: z.string() })),
});
type Request = z.infer<typeof requestSchema>;
type Data = z.infer<typeof responseSchema>;

/** "today at 2:15 pm", or "Dec 28 at 2:15 pm", in the reader's own time. */
export function askedAt(createdAt: string, now = new Date()) {
  const at = new Date(createdAt);
  const time = at
    .toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    .toLowerCase();
  const day =
    at.toDateString() === now.toDateString()
      ? "today"
      : at.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `${day} at ${time}`;
}

/** The requests still waiting for an answer. The server gives them only to the
 * account owner; for everyone else this stays empty. */
export function useAccountRequests(
  enabled: boolean | undefined,
  csrf: string | undefined,
  initialRequestId: string | undefined,
) {
  const [found, setFound] = useState<Data & { csrf: string }>();
  const [open, setOpen] = useState(Boolean(initialRequestId));
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled || !csrf) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (polling = false) => {
      try {
        const response = await fetch("/cloud-api/api/account-requests", {
          credentials: "same-origin",
          cache: "no-store",
          signal: controller.signal,
        });
        if ([401, 403, 404].includes(response.status)) polling = false;
        if (!response.ok || controller.signal.aborted) return;
        const parsed = responseSchema.safeParse(await response.json());
        if (!controller.signal.aborted && parsed.success) {
          setFound({ ...parsed.data, csrf });
          polling = parsed.data.requests.some(
            ({ state, approvalMailProblem }) =>
              state === "approved" && approvalMailProblem !== "unconfirmed",
          );
        }
      } catch {
        // A transient failure during polling leaves the last known status visible.
      } finally {
        if (polling && !controller.signal.aborted)
          timer = setTimeout(() => void read(true), 5_000);
      }
    };
    // An approval response can be lost after the server commits it. Keep
    // reading after a refresh until we get the new list or access is refused.
    void read(revision > 0);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [enabled, csrf, revision]);
  const data = enabled && csrf && found?.csrf === csrf ? found : undefined;
  const requests = [...(data?.requests ?? [])];
  // The email's link only puts its request first; it can't reveal another.
  requests.sort(
    (a, b) =>
      Number(b.id === initialRequestId) - Number(a.id === initialRequestId),
  );
  return {
    requests,
    waitingCount: requests.filter(({ state }) => state !== "approved").length,
    mailProblem: requests.some(
      ({ approvalMailProblem }) => approvalMailProblem,
    ),
    projects: data?.projects ?? [],
    reviewing: open && requests.length > 0,
    review: () => setOpen(true),
    close: () => {
      setOpen(false);
      if (location.search.startsWith("?account-review="))
        history.replaceState(null, "", "/");
    },
    refresh: () => setRevision((current) => current + 1),
  };
}

export function AccountRegistrationNotice({
  count,
  mailProblem,
  onReview,
}: {
  count: number;
  mailProblem?: boolean;
  onReview(): void;
}) {
  if (!count && !mailProblem) return null;
  return (
    <div className="registration-notice" role="status">
      <div>
        {count > 0 && (
          <div>
            {count === 1
              ? "1 person is asking for an account."
              : `${count} people are asking for an account.`}
          </div>
        )}
        {mailProblem && <div>There’s a problem with an approval email.</div>}
      </div>
      <button
        type="button"
        className="registration-button registration-button--main"
        onClick={onReview}
      >
        Review
      </button>
    </div>
  );
}

function ReviewRequest({
  request,
  projects,
  csrf,
  refresh,
}: {
  request: Request;
  projects: Data["projects"];
  csrf: string;
  refresh(): void;
}) {
  const id = useId();
  const [picked, setPicked] = useState<ReadonlySet<string>>(
    () => new Set(request.approval?.projects.map((p) => p.projectId)),
  );
  const [roles, setRoles] = useState<Record<string, Role>>(() =>
    Object.fromEntries(
      (request.approval?.projects ?? []).map((p) => [p.projectId, p.role]),
    ),
  );
  const [canStart, setCanStart] = useState(
    request.approval?.canStartProjects ?? false,
  );
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  if (request.state === "approved")
    return (
      <section className="registration-request" aria-labelledby={id + "title"}>
        <h1 className="registration-title--request" id={id + "title"}>
          {request.displayName}’s account was approved
        </h1>
        {request.approvalMailProblem ? (
          <p role="alert" className="registration-problem">
            {request.approvalMailProblem === "retrying"
              ? "VERA couldn’t send the approval email. It’ll try again automatically."
              : "VERA couldn’t confirm that the approval email was sent. Check with the person you approved."}
          </p>
        ) : (
          <p role="status" className="registration-quiet">
            The approval email is queued.
          </p>
        )}
      </section>
    );
  // Approval began but its outcome is unknown: only the same choices may finish
  // it, so nobody is ever given two accounts or a different set of projects.
  const locked = request.state === "approving";
  const selected = locked
    ? [...picked]
    : projects.filter(({ id }) => picked.has(id)).map(({ id }) => id);
  const ready = canStart || selected.length > 0;
  async function decide(action: "approve" | "decline") {
    if (busy || (action === "approve" && !ready)) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const response = await fetch(
        `/cloud-api/api/account-requests/${request.id}/${action}`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", "x-vera-csrf": csrf },
          body: JSON.stringify(
            action === "approve"
              ? {
                  projects: selected.map((projectId) => ({
                    projectId,
                    role: roles[projectId] ?? "researcher",
                  })),
                  canStartProjects: canStart,
                }
              : {},
          ),
        },
      );
      if (!response.ok)
        setProblem(
          response.status === 409
            ? "VERA couldn’t do that. This email may already have an account."
            : response.status === 403
              ? "You can’t add people to one of these projects anymore. Choose from the projects shown or decline the request."
              : "That didn’t go through. Try again.",
        );
    } catch {
      setProblem("That didn’t go through. Try again.");
    }
    setBusy(false);
    refresh();
  }
  return (
    <section className="registration-request" aria-labelledby={id + "title"}>
      <h1 className="registration-title--request" id={id + "title"}>
        {request.displayName} is asking for an account
      </h1>
      <p className="registration-quiet">
        {request.email} · {askedAt(request.createdAt)}
      </p>
      {request.note && <p>“{request.note}”</p>}
      <fieldset disabled={locked || busy}>
        {projects.length > 0 && <legend>Add to projects</legend>}
        {projects.map((project) => (
          <div className="registration-choice" key={project.id}>
            <label>
              <input
                type="checkbox"
                checked={picked.has(project.id)}
                onChange={(event) => {
                  const next = new Set(picked);
                  if (event.target.checked) next.add(project.id);
                  else next.delete(project.id);
                  setPicked(next);
                }}
              />
              {project.name}
            </label>
            <select
              aria-label={`Role in ${project.name}`}
              value={roles[project.id] ?? "researcher"}
              onChange={(event) =>
                setRoles({
                  ...roles,
                  [project.id]: roleSchema.parse(event.target.value),
                })
              }
            >
              {roleSchema.options.map((role) => (
                <option key={role} value={role}>
                  {ROLES[role]}
                </option>
              ))}
            </select>
          </div>
        ))}
        <div className="registration-choice">
          <label>
            <input
              type="checkbox"
              checked={canStart}
              onChange={(event) => setCanStart(event.target.checked)}
            />
            Can start their own projects
          </label>
        </div>
      </fieldset>
      {problem && (
        <p role="alert" className="registration-problem">
          {problem}
        </p>
      )}
      <div className="registration-actions">
        <span role="status" className="registration-quiet">
          {locked
            ? "This approval didn’t finish. Approve again to finish it."
            : ready
              ? ""
              : "Choose a project, or let them start their own."}
        </span>
        {!locked && (
          <button
            type="button"
            className="registration-button"
            disabled={busy}
            onClick={() => dialog.current?.showModal()}
          >
            Decline…
          </button>
        )}
        <button
          type="button"
          className="registration-button registration-button--main"
          aria-disabled={!ready || busy}
          onClick={() => void decide("approve")}
        >
          {busy ? "Working…" : "Approve"}
        </button>
      </div>
      <dialog
        ref={dialog}
        className="registration-dialog"
        role="alertdialog"
        aria-labelledby={id + "decline"}
        aria-describedby={id + "quiet"}
      >
        <h2 id={id + "decline"}>Decline {request.displayName}?</h2>
        <p id={id + "quiet"}>VERA won’t tell them. They can ask again later.</p>
        <div className="registration-actions">
          <button
            type="button"
            className="registration-button"
            onClick={() => dialog.current?.close()}
          >
            Cancel
          </button>
          <button
            type="button"
            className="registration-button registration-button--decline"
            onClick={() => {
              dialog.current?.close();
              void decide("decline");
            }}
          >
            Decline
          </button>
        </div>
      </dialog>
    </section>
  );
}

export function AccountRequestsReview({
  requests,
  projects,
  csrf,
  onRefresh,
  onClose,
}: {
  requests: readonly Request[];
  projects: Data["projects"];
  csrf: string;
  onRefresh(): void;
  onClose(): void;
}) {
  return (
    <main className="registration registration--top">
      <div className="registration-card registration-card--wide">
        {requests.map((request) => (
          <ReviewRequest
            key={request.id}
            request={request}
            projects={projects}
            csrf={csrf}
            refresh={onRefresh}
          />
        ))}
        <button type="button" className="registration-button" onClick={onClose}>
          Back to your projects
        </button>
      </div>
    </main>
  );
}
