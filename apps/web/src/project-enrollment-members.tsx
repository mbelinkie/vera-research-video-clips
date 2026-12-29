import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  EnrollmentInvitationSchema,
  EnrollmentInviteCommandSchema,
  EnrollmentInviteReceiptSchema,
  type AssignableProjectRole,
  type EnrollmentInvitation,
} from "@research-video/contracts";
import { z } from "zod";
import "./project-enrollment.css";

const capabilitySchema = z.object({
  enabled: z.literal(true),
  discordEnabled: z.literal(true).optional(),
});
export type EnrollmentCapability = z.infer<typeof capabilitySchema>;

/** A missing, malformed, or disabled capability is never permission to
 * render or call the new enrollment endpoints. */
export function useEnrollmentCapability(wanted = true) {
  const [capability, setCapability] = useState<EnrollmentCapability>();
  useEffect(() => {
    setCapability(undefined);
    if (!wanted) return;
    const controller = new AbortController();
    void fetch("/cloud-api/auth/enrollment-capability", {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const parsed = capabilitySchema.safeParse(
          response.ok ? await response.json() : undefined,
        );
        if (!controller.signal.aborted && parsed.success)
          setCapability(parsed.data);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [wanted]);
  return wanted ? capability : undefined;
}

const roleLabel: Record<AssignableProjectRole, string> = {
  researcher: "Researcher",
  editor: "Editor",
  administrator: "Producer",
  viewer: "Viewer",
};

export function enrollmentStatus(state: EnrollmentInvitation["state"]) {
  switch (state) {
    case "awaiting_approval":
      return "Waiting for Matthew";
    case "approved":
      return "Approved, hasn’t joined yet";
    default:
      return undefined;
  }
}
export function enrollmentTarget(invitation: EnrollmentInvitation) {
  return invitation.target.kind === "email"
    ? invitation.target.email
    : invitation.target.username + " on Discord";
}

type Request = (path: string, init?: RequestInit) => Promise<unknown>;

/** Mounted only in a current Producer's panel, keyed by the caller's
 * project/account lifetime. A returned token lives only in this component. */
export function EnrollmentMembers({
  capability,
  projectName,
  request,
  onChanged,
  disabled,
}: {
  capability: EnrollmentCapability;
  projectName: string;
  request: Request;
  onChanged(): void;
  disabled?: boolean;
}) {
  const [mode, setMode] = useState<"email" | "discord">("email");
  const [target, setTarget] = useState("");
  const [role, setRole] = useState<AssignableProjectRole>("researcher");
  const [invitations, setInvitations] = useState<EnrollmentInvitation[]>([]);
  const [status, setStatus] = useState("");
  const [problem, setProblem] = useState("");
  const [message, setMessage] = useState<{ id: string; text: string }>();
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const operation = useRef(false);
  const life = useRef<AbortController | undefined>(undefined);
  const current = useRef(request);
  current.current = request;

  async function reload(controller: AbortController) {
    const result = z
      .object({
        invitations: EnrollmentInvitationSchema.array(),
      })
      .parse(
        await current.current("/enrollment", { signal: controller.signal }),
      );
    if (!controller.signal.aborted) setInvitations(result.invitations);
  }

  useEffect(() => {
    const controller = new AbortController();
    life.current = controller;
    void reload(controller).catch(() => {
      if (!controller.signal.aborted)
        setProblem("Couldn’t read invitations. Reopen Members to try again.");
    });
    return () => {
      controller.abort();
      life.current = undefined;
    };
  }, []);

  async function perform(
    action: (controller: AbortController) => Promise<void>,
  ) {
    const controller = life.current;
    if (
      !controller ||
      controller.signal.aborted ||
      operation.current ||
      disabled
    )
      return;
    operation.current = true;
    setBusy(true);
    setProblem("");
    setStatus("");
    try {
      await action(controller);
      if (!controller.signal.aborted) {
        await reload(controller);
        if (!controller.signal.aborted) onChanged();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setProblem(
          error instanceof Error ? error.message : "Invitation request failed.",
        );
        // A stale decision or changed permission must not keep stale rows.
        await reload(controller).catch(() => setInvitations([]));
      }
    } finally {
      operation.current = false;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = target.trim().toLowerCase();
    const parsed = EnrollmentInviteCommandSchema.safeParse({
      target:
        mode === "discord" && capability.discordEnabled
          ? { kind: "discord", username: name.replace(/^@/u, "") }
          : { kind: "email", email: name },
      role,
      idempotencyKey: crypto.randomUUID(),
    });
    if (!parsed.success) {
      setProblem(
        mode === "email"
          ? "Enter a whole email address."
          : "Enter their Discord name, like jordan.okafor.",
      );
      return;
    }
    void perform(async (controller) => {
      const receipt = EnrollmentInviteReceiptSchema.parse(
        await current.current("/enrollment", {
          method: "POST",
          signal: controller.signal,
          body: JSON.stringify(parsed.data),
        }),
      );
      if (controller.signal.aborted) return;
      setTarget("");
      setMessage(undefined);
      setCopied(false);
      if (receipt.kind === "member_granted") {
        setStatus(
          name + " already has an account, so they’re in the project now.",
        );
      } else if (receipt.kind === "email_invitation") {
        setStatus(
          "Invitation sent to " +
            receipt.invitation.target.email +
            ". " +
            (receipt.invitation.state === "awaiting_approval"
              ? "We’ve asked Matthew to approve them."
              : "They’re approved."),
        );
      } else if (receipt.token) {
        const link = new URL("/?enrollment", location.origin);
        link.hash = receipt.token;
        setMessage({
          id: receipt.invitation.id,
          text: "Join me on VERA to work on " + projectName + ": " + link.href,
        });
        setStatus(
          "Send this to " + receipt.invitation.target.username + " on Discord",
        );
      } else {
        setStatus(
          "Invitation already created. Cancel it and invite again if you need a new link.",
        );
      }
    });
  }

  const pending = invitations.filter((item) => enrollmentStatus(item.state));
  return (
    <div className="enrollment-members">
      <form onSubmit={invite}>
        <div className="enrollment-mode">
          <strong>Invite by</strong>
          {(
            [
              "email",
              ...(capability.discordEnabled ? ["discord"] : []),
            ] as const
          ).map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={mode === item}
              disabled={busy || disabled}
              onClick={() => {
                setMode(item === "discord" ? "discord" : "email");
                setTarget("");
                setStatus("");
                setProblem("");
                setMessage(undefined);
              }}
            >
              {item === "email" ? "Email" : "Discord name"}
            </button>
          ))}
        </div>
        <div className="enrollment-invite-row">
          <input
            aria-label={
              mode === "email"
                ? "Email address to invite"
                : "Discord name to invite"
            }
            type={mode === "email" ? "email" : "text"}
            value={target}
            placeholder={
              mode === "email" ? "name@example.com" : "Their Discord name"
            }
            onChange={(event) => setTarget(event.target.value)}
            disabled={busy || disabled}
            required
          />
          <select
            aria-label="Role for the invitation"
            value={role}
            disabled={busy || disabled}
            onChange={(event) =>
              setRole(event.target.value as AssignableProjectRole)
            }
          >
            {Object.entries(roleLabel).map(([key, name]) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
          </select>
          <button
            className="enrollment-primary"
            disabled={busy || disabled || !target.trim()}
          >
            Invite
          </button>
        </div>
        <p className="enrollment-hint">
          {mode === "email"
            ? "People with an account join right away. Anyone else gets an email."
            : "You get a message to send them on Discord."}
        </p>
      </form>
      {problem && (
        <p role="alert" className="enrollment-error">
          {problem}
        </p>
      )}
      {status && <p role="status">{status}</p>}
      {message && (
        <div className="enrollment-message">
          <p>{message.text}</p>
          <p className="enrollment-hint">Works for one person, for 7 days.</p>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(message.text).then(
                () => setCopied(true),
                () => setProblem("Copy the message manually."),
              );
            }}
          >
            {copied ? "Copied" : "Copy message"}
          </button>
        </div>
      )}
      {pending.length > 0 && (
        <section aria-label="Not in yet">
          <h4>Not in yet · {pending.length}</h4>
          {pending.map((item) => (
            <div className="enrollment-pending" key={item.id}>
              <div>
                <strong>{enrollmentTarget(item)}</strong>
                <p>
                  {roleLabel[item.role]} · {enrollmentStatus(item.state)}
                </p>
              </div>
              <button
                type="button"
                disabled={busy || disabled}
                onClick={() =>
                  void perform(async (controller) => {
                    await current.current(
                      "/enrollment/" + encodeURIComponent(item.id) + "/cancel",
                      {
                        method: "POST",
                        signal: controller.signal,
                        body: JSON.stringify({ expectedVersion: item.version }),
                      },
                    );
                    if (!controller.signal.aborted) {
                      setMessage((value) =>
                        value?.id === item.id ? undefined : value,
                      );
                      setStatus("Invitation cancelled.");
                    }
                  })
                }
              >
                Cancel invitation
              </button>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
