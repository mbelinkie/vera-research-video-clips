import { useEffect, useState } from "react";
import { z } from "zod";
import { useAccountRegistrationEnabled } from "./account-registration.tsx";

const roleSchema = z.enum(["researcher", "editor", "viewer"]);
type Role = z.infer<typeof roleSchema>;
const choiceSchema = z.object({ projectId: z.uuid(), role: roleSchema });
const requestSchema = z.object({
  id: z.uuid(),
  displayName: z.string(),
  email: z.string(),
  note: z.string(),
  state: z.enum(["pending", "approving", "approved"]),
  approval: z
    .object({ projects: z.array(choiceSchema), canStartProjects: z.boolean() })
    .nullable(),
});
const responseSchema = z.object({
  requests: z.array(requestSchema),
  projects: z.array(z.object({ id: z.uuid(), name: z.string() })),
});
type Request = z.infer<typeof requestSchema>;
type Data = z.infer<typeof responseSchema>;

function Review({
  request,
  projects,
  csrf,
  refresh,
}: {
  request: Request;
  projects: Data["projects"];
  csrf: string;
  refresh: () => void;
}) {
  const [choices, setChoices] = useState<Record<string, Role>>(
    Object.fromEntries(
      (request.approval?.projects ?? []).map((item) => [
        item.projectId,
        item.role,
      ]),
    ),
  );
  const [canStart, setCanStart] = useState(
    request.approval?.canStartProjects ?? false,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [confirmDecline, setConfirmDecline] = useState(false);
  const locked = request.state !== "pending";
  async function decide(action: "approve" | "decline") {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      const response = await fetch(
        "/cloud-api/api/account-requests/" + request.id + "/" + action,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", "x-vera-csrf": csrf },
          body: JSON.stringify(
            action === "approve"
              ? {
                  projects: Object.entries(choices).map(
                    ([projectId, role]) => ({ projectId, role }),
                  ),
                  canStartProjects: canStart,
                }
              : {},
          ),
        },
      );
      if (!response.ok) throw new Error("Review failed");
      refresh();
    } catch {
      setError(true);
      // The provider may have begun approval: reload its frozen choices.
      refresh();
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <h3>{request.displayName}</h3>
      <p>{request.email}</p>
      {request.note && <p>{request.note}</p>}
      {request.state === "approved" ? (
        <p>Account approved. Email delivery is pending.</p>
      ) : (
        <>
          <fieldset disabled={locked || busy}>
            <legend>Projects</legend>
            {projects.map((project) => (
              <div key={project.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(choices[project.id])}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setChoices((current) => {
                        const next = { ...current };
                        if (checked) next[project.id] = "researcher";
                        else delete next[project.id];
                        return next;
                      });
                    }}
                  />
                  {project.name}
                </label>
                {choices[project.id] && (
                  <select
                    aria-label={"Role in " + project.name}
                    value={choices[project.id]}
                    onChange={(event) => {
                      const role = roleSchema.parse(event.target.value);
                      setChoices((current) => ({
                        ...current,
                        [project.id]: role,
                      }));
                    }}
                  >
                    <option value="researcher">Researcher</option>
                    <option value="editor">Editor</option>
                    <option value="viewer">Viewer</option>
                  </select>
                )}
              </div>
            ))}
            <label>
              <input
                type="checkbox"
                checked={canStart}
                onChange={(event) => setCanStart(event.target.checked)}
              />
              Can start projects
            </label>
          </fieldset>
          <button
            type="button"
            disabled={busy || (!canStart && !Object.keys(choices).length)}
            onClick={() => void decide("approve")}
          >
            {locked ? "Retry approval" : "Approve"}
          </button>
          {!locked && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmDecline(true)}
            >
              Decline…
            </button>
          )}
          {confirmDecline && !locked && (
            <div role="group" aria-label="Confirm decline">
              <p>VERA won't tell them. They can ask again later.</p>
              <button
                type="button"
                disabled={busy}
                onClick={() => void decide("decline")}
              >
                Decline
              </button>
              <button type="button" onClick={() => setConfirmDecline(false)}>
                Cancel
              </button>
            </div>
          )}
          {error && (
            <p role="alert">Couldn't complete the request. Please try again.</p>
          )}
        </>
      )}
    </section>
  );
}

export function AccountRegistrationNotice({
  csrf,
  initialRequestId,
}: {
  csrf: string;
  initialRequestId?: string | undefined;
}) {
  const enabled = useAccountRegistrationEnabled();
  const [data, setData] = useState<Data>();
  const [expanded, setExpanded] = useState(Boolean(initialRequestId));
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled || !csrf) return;
    const controller = new AbortController();
    void fetch("/cloud-api/api/account-requests", {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) return;
        const parsed = responseSchema.safeParse(await response.json());
        if (!controller.signal.aborted && parsed.success) setData(parsed.data);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [enabled, csrf, revision]);
  if (!enabled || !data?.requests.length) return null;
  const count = data.requests.length;
  // The list was authorized by the server. A link only orders the existing
  // rows; it cannot fetch or reveal a request belonging to anyone else.
  const ordered = initialRequestId
    ? [...data.requests].sort(
        (a, b) =>
          Number(b.id === initialRequestId) - Number(a.id === initialRequestId),
      )
    : data.requests;
  return (
    <aside className="session-panel">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        {count === 1
          ? "1 person is asking for an account."
          : count + " people are asking for an account."}
      </button>
      {expanded &&
        ordered.map((request) => (
          <Review
            key={request.id + ":" + request.state}
            request={request}
            projects={data.projects}
            csrf={csrf}
            refresh={() => setRevision((current) => current + 1)}
          />
        ))}
    </aside>
  );
}
