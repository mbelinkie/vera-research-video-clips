import { useEffect, useRef, useState } from "react";
import {
  EnrollmentInvitationSchema,
  EnrollmentPolicyProjectionSchema,
  type EnrollmentPolicy,
} from "@research-video/contracts";
import { z } from "zod";
import {
  accountRequestSchema,
  askedAt,
  ReviewRequest,
} from "./account-registration-review.tsx";
import {
  enrollmentTarget,
  useEnrollmentCapability,
} from "./project-enrollment-members.tsx";

const discordRequestSchema = accountRequestSchema
  .omit({
    displayName: true,
    email: true,
    note: true,
  })
  .extend({ username: z.string() });
const reviewSchema = z.object({
  projects: z.array(z.object({ id: z.uuid(), name: z.string() })),
  requests: z.array(
    z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("email_request"),
        request: accountRequestSchema,
      }),
      z.object({
        kind: z.literal("discord_request"),
        request: discordRequestSchema,
      }),
      z.object({
        kind: z.literal("invitation"),
        request: EnrollmentInvitationSchema,
        inviterName: z.string(),
        projectName: z.string(),
      }),
    ]),
  ),
});
type Review = z.infer<typeof reviewSchema>;
type Policy = z.infer<typeof EnrollmentPolicyProjectionSchema>;
type Data = Review & { policy: Policy };

async function request(path: string, csrf: string, init: RequestInit = {}) {
  const response = await fetch("/cloud-api/api/enrollment/" + path, {
    ...init,
    credentials: "same-origin",
    cache: "no-store",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "x-vera-csrf": csrf,
    },
  });
  if (!response.ok) throw new Error("Enrollment request failed.");
  return response.json();
}

export function enrollmentReviewInAddress(search: string) {
  const id = new URLSearchParams(search).get("enrollment-review");
  return z.uuid().safeParse(id).data;
}

/** Only the server-authorized VERA account owner gets a projection. A project
 * role, URL, cached account, or public feature flag alone never grants this UI. */
export function useEnrollmentReview(
  csrf: string | undefined,
  scope: string,
  initialId: string | undefined,
) {
  const capability = useEnrollmentCapability(Boolean(csrf));
  const [found, setFound] = useState<{
    scope: string;
    csrf: string;
    data: Data;
  }>();
  const [open, setOpen] = useState<string>();
  const [closedInitial, setClosedInitial] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!capability || !csrf) return;
    const controller = new AbortController();
    let reading = false;
    const read = async () => {
      if (reading || controller.signal.aborted) return;
      reading = true;
      try {
        const policy = EnrollmentPolicyProjectionSchema.parse(
          await request("policy", csrf, { signal: controller.signal }),
        );
        const review = reviewSchema.parse(
          await request("review", csrf, { signal: controller.signal }),
        );
        if (!controller.signal.aborted)
          setFound({ scope, csrf, data: { ...review, policy } });
      } catch {
        if (!controller.signal.aborted) setFound(undefined);
      } finally {
        reading = false;
      }
    };
    void read();
    const refresh = () => {
      if (document.visibilityState !== "hidden") void read();
    };
    window.addEventListener("focus", refresh);
    const timer = setInterval(refresh, 30_000);
    return () => {
      controller.abort();
      window.removeEventListener("focus", refresh);
      clearInterval(timer);
    };
  }, [capability, csrf, scope, revision]);
  const data =
    capability && csrf && found?.scope === scope && found.csrf === csrf
      ? found.data
      : undefined;
  const requests =
    data?.requests.filter(({ request }) => request.state !== "approved") ?? [];
  const waiting = [...requests].sort(
    (a, b) =>
      Number(b.request.id === initialId) - Number(a.request.id === initialId),
  );
  const review = () => setOpen(scope);
  const close = () => {
    setOpen(undefined);
    setClosedInitial(true);
    if (enrollmentReviewInAddress(location.search))
      history.replaceState(null, "", location.pathname);
  };
  return {
    data,
    waiting,
    reviewing: Boolean(
      data && (open === scope || (initialId && !closedInitial)),
    ),
    review,
    close,
    refresh: () => setRevision((current) => current + 1),
  };
}
export type EnrollmentMenu = { count: number; onReview(): void };

export function EnrollmentNotice({ count, onReview }: EnrollmentMenu) {
  if (!count) return null;
  return (
    <div className="registration-notice" role="status">
      <span>
        {count === 1
          ? "1 person is waiting for your approval."
          : count + " people are waiting for your approval."}
      </span>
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
const roles = {
  researcher: "Researcher",
  editor: "Editor",
  administrator: "Producer",
  viewer: "Viewer",
};

function InviteReview({
  item,
  csrf,
  refresh,
}: {
  item: Extract<Review["requests"][number], { kind: "invitation" }>;
  csrf: string;
  refresh(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const { request: invitation } = item;
  async function decide(decision: "approve" | "decline") {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      await request(
        "review/" + encodeURIComponent(invitation.id) + "/" + decision,
        csrf,
        {
          method: "POST",
          body: JSON.stringify({ expectedVersion: invitation.version }),
        },
      );
      refresh();
    } catch {
      setProblem("That didn’t go through. Review the refreshed request.");
      refresh();
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="registration-request">
      <h1 className="registration-title--request">
        {item.inviterName || "A Producer"} wants to add someone new
      </h1>
      <p className="registration-quiet">
        {enrollmentTarget(invitation)} · invited {askedAt(invitation.createdAt)}
      </p>
      <p>
        They haven’t joined yet. Approve now and they’re in as soon as they set
        up VERA.
      </p>
      <fieldset disabled>
        <legend>Add to projects</legend>
        <div className="registration-choice">
          <label>
            <input type="checkbox" checked readOnly />
            {item.projectName}
          </label>
          <span className="enrollment-role">{roles[invitation.role]}</span>
        </div>
      </fieldset>
      {problem && (
        <p role="alert" className="registration-problem">
          {problem}
        </p>
      )}
      <div className="registration-actions">
        <button
          type="button"
          className="registration-button"
          disabled={busy}
          onClick={() => {
            if (
              window.confirm(
                "Decline this invitation? The invitation stops working.",
              )
            )
              void decide("decline");
          }}
        >
          Decline…
        </button>
        <button
          type="button"
          className="registration-button registration-button--main"
          disabled={busy}
          onClick={() => void decide("approve")}
        >
          Approve
        </button>
      </div>
    </section>
  );
}

export function EnrollmentReview({
  data,
  waiting,
  csrf,
  refresh,
  close,
}: {
  data: Data;
  waiting: Review["requests"];
  csrf: string;
  refresh(): void;
  close(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  async function change(policy: EnrollmentPolicy) {
    if (busy || policy === data.policy.policy) return;
    setBusy(true);
    setProblem("");
    try {
      await request("policy", csrf, {
        method: "PUT",
        body: JSON.stringify({ policy, expectedVersion: data.policy.version }),
      });
    } catch {
      setProblem("That didn’t go through. Try again.");
    } finally {
      setBusy(false);
      refresh();
    }
  }
  return (
    <main className="registration registration--top">
      <div className="registration-card registration-card--wide">
        <h1>New people</h1>
        {waiting.map((item) =>
          item.kind === "invitation" ? (
            <InviteReview
              key={item.request.id}
              item={item}
              csrf={csrf}
              refresh={refresh}
            />
          ) : item.kind === "email_request" ? (
            <ReviewRequest
              key={item.request.id}
              request={item.request}
              projects={data.projects}
              csrf={csrf}
              refresh={refresh}
            />
          ) : (
            <ReviewRequest
              key={item.request.id}
              request={{
                ...item.request,
                displayName: item.request.username,
                note: "",
              }}
              discordUsername={item.request.username}
              projects={data.projects}
              csrf={csrf}
              refresh={refresh}
            />
          ),
        )}
        {!waiting.length && <p>No one is waiting for your approval.</p>}
        <section className="registration-request">
          <h2 className="enrollment-policy-title">
            Who can add new people to VERA
          </h2>
          <p>
            {data.policy.policy === "owner"
              ? "Producers ask you first, like this."
              : "Every invitation is approved already. You get an email each time."}
          </p>
          <label className="registration-choice">
            <span className="registration-quiet">Who can add new people</span>
            <select
              aria-label="Who can add new people to VERA"
              disabled={busy}
              value={data.policy.policy}
              onChange={(event) => {
                const policy = event.target.value;
                if (policy === "owner" || policy === "producer")
                  void change(policy);
              }}
            >
              <option value="owner">Only me</option>
              <option value="producer">Any Producer</option>
            </select>
          </label>
          {problem && (
            <p role="alert" className="registration-problem">
              {problem}
            </p>
          )}
        </section>
        <button type="button" className="registration-button" onClick={close}>
          Back to your projects
        </button>
      </div>
    </main>
  );
}

export function EnrollmentReviewDialog({
  children,
  onClose,
}: {
  children: React.ReactNode;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="enrollment-review-dialog research-frame-page"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      aria-label="New people"
    >
      {children}
    </dialog>
  );
}
