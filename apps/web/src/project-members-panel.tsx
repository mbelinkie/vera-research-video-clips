import { useEffect, useRef, useState } from "react";

import {
  ApiErrorSchema,
  CreateProjectInvitationByEmailRequestSchema,
  ProjectMemberRosterEntrySchema,
  ProjectMemberSchema,
  ProjectInvitationSchema,
  type AssignableProjectRole,
  type ProjectMember,
  type ProjectInvitation,
} from "@research-video/contracts";

import { cloudFetch, type UnavailableHandler } from "./browser-api.ts";

type ProjectMemberDetails = ReturnType<
  typeof ProjectMemberRosterEntrySchema.parse
>;

type ProjectMembersPanelProps = {
  authorization: string;
  csrfToken?: string | undefined;
  onAuthUnavailable?: UnavailableHandler | undefined;
  projectId: string;
  projectName: string;
};

class MembershipRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "MembershipRequestError";
    this.status = status;
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Membership request failed.";
}

function isProducer(role: ProjectMember["role"] | undefined) {
  return role === "owner" || role === "administrator";
}

function roleLabel(role: ProjectMember["role"]) {
  return isProducer(role)
    ? "Producer"
    : role.slice(0, 1).toUpperCase() + role.slice(1);
}

export function ProjectMembersPanel({
  authorization,
  csrfToken,
  onAuthUnavailable,
  projectId,
  projectName,
}: ProjectMembersPanelProps) {
  const [membership, setMembership] = useState<ProjectMember>();
  const [members, setMembers] = useState<ProjectMemberDetails[]>([]);
  const [invitations, setInvitations] = useState<ProjectInvitation[]>([]);
  const [email, setEmail] = useState("");
  const [grantRole, setGrantRole] = useState<AssignableProjectRole>("editor");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const mountedRef = useRef(false);
  const requestController = useRef<AbortController | undefined>(undefined);

  async function request(path: string, init: RequestInit = {}) {
    const response = await cloudFetch(
      `/cloud-api${path}`,
      {
        ...init,
        headers: {
          accept: "application/json",
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...init.headers,
        },
      },
      {
        authorization,
        csrfToken,
        onUnavailable: onAuthUnavailable
          ? (reason) => {
              if (mountedRef.current) onAuthUnavailable(reason);
            }
          : undefined,
      },
    );
    const payload = await response.json().catch(() => undefined);
    if (!response.ok) {
      const parsed = ApiErrorSchema.safeParse(payload);
      throw new MembershipRequestError(
        parsed.success
          ? parsed.data.error.message
          : "Membership request failed.",
        response.status,
      );
    }
    return payload;
  }

  async function loadMembers() {
    if (!projectId || !authorization) return;
    requestController.current?.abort();
    const controller = new AbortController();
    requestController.current = controller;
    setLoading(true);
    setError("");
    try {
      const ownPayload = await request(
        `/api/projects/${projectId}/my-membership`,
        { signal: controller.signal },
      );
      const ownMembership = ProjectMemberSchema.parse(ownPayload.membership);
      if (controller.signal.aborted) return;
      setMembership(ownMembership);
      const [listed, pending] = await Promise.all([
        request(`/api/projects/${projectId}/members`, {
          signal: controller.signal,
        }),
        isProducer(ownMembership.role)
          ? request(`/api/projects/${projectId}/invitations`, {
              signal: controller.signal,
            })
          : Promise.resolve([]),
      ]);
      if (controller.signal.aborted) return;
      setMembers(ProjectMemberRosterEntrySchema.array().parse(listed));
      setInvitations(ProjectInvitationSchema.array().parse(pending));
    } catch (requestError) {
      if (
        controller.signal.aborted ||
        (requestError instanceof Error && requestError.name === "AbortError")
      )
        return;
      setMembership(undefined);
      setMembers([]);
      setInvitations([]);
      setError(errorMessage(requestError));
    } finally {
      if (requestController.current === controller) {
        requestController.current = undefined;
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestController.current?.abort();
      requestController.current = undefined;
    };
  }, []);

  useEffect(() => {
    setMembership(undefined);
    setMembers([]);
    setInvitations([]);
    setMessage("");
    setError("");
    void loadMembers();
    // Keyed mounting plus aborts keep old project/session responses out of view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authorization, projectId]);

  async function perform(action: () => Promise<void>, success: string) {
    setBusy(true);
    setMessage("");
    setError("");
    try {
      await action();
      await loadMembers();
      setMessage(success);
    } catch (requestError) {
      if (
        requestError instanceof MembershipRequestError &&
        requestError.status === 409
      ) {
        await loadMembers();
        setMessage(
          "This membership changed in another session. Review the refreshed member list and try again.",
        );
      } else {
        setError(errorMessage(requestError));
      }
    } finally {
      setBusy(false);
    }
  }

  function displayName(member: ProjectMemberDetails) {
    return member.displayName || "Registered member";
  }

  function memberContact(member: ProjectMemberDetails) {
    return member.verifiedEmail ?? "Verified email unavailable";
  }

  async function grantMember() {
    const parsed = CreateProjectInvitationByEmailRequestSchema.safeParse({
      email: email.trim(),
      role: grantRole,
      idempotencyKey: crypto.randomUUID(),
      expiresInDays: 7,
    });
    if (!parsed.success) {
      setError("Enter a valid registered email address.");
      return;
    }
    await perform(
      async () => {
        ProjectInvitationSchema.parse(
          await request(`/api/projects/${projectId}/members/by-email`, {
            method: "POST",
            body: JSON.stringify(parsed.data),
          }),
        );
        setEmail("");
      },
      `Invitation sent for ${roleLabel(grantRole)}; access begins only after acceptance.`,
    );
  }

  async function withdraw(invitation: ProjectInvitation) {
    await perform(async () => {
      await request(`/api/projects/${projectId}/invitations/${invitation.id}`, {
        method: "DELETE",
        body: JSON.stringify({
          expectedVersion: invitation.version,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
    }, `Invitation for @${invitation.invitee.handle} withdrawn.`);
  }

  async function changeRole(
    member: ProjectMemberDetails,
    role: AssignableProjectRole,
  ) {
    if (member.role === role) return;
    await perform(
      async () => {
        await request(`/api/projects/${projectId}/members/${member.userId}`, {
          method: "PATCH",
          body: JSON.stringify({ role, expectedVersion: member.version }),
        });
      },
      `Changed ${displayName(member)} to ${roleLabel(role)}.`,
    );
  }

  async function revoke(member: ProjectMemberDetails) {
    if (
      !window.confirm(
        `Remove ${displayName(member)} from “${projectName}”? They will lose access to this project.`,
      )
    )
      return;
    await perform(
      async () => {
        await request(`/api/projects/${projectId}/members/${member.userId}`, {
          method: "DELETE",
          body: JSON.stringify({ expectedVersion: member.version }),
        });
      },
      `Removed ${displayName(member)} from the project.`,
    );
  }

  async function transfer(member: ProjectMemberDetails) {
    if (
      !window.confirm(
        `Transfer ownership of “${projectName}” to ${displayName(member)}? You will remain a Producer and retain member-management access.`,
      )
    )
      return;
    if (!membership) return;
    await perform(
      async () => {
        await request(`/api/projects/${projectId}/members/transfer`, {
          method: "POST",
          body: JSON.stringify({
            targetUserId: member.userId,
            expectedOwnerVersion: membership.version,
            expectedTargetVersion: member.version,
          }),
        });
      },
      `Ownership transferred to ${displayName(member)}.`,
    );
  }

  if (!projectId || !authorization) return null;

  return (
    <section
      className="queue-card members-panel"
      aria-labelledby="members-title"
    >
      <div className="members-heading">
        <div>
          <h3 id="members-title">Project members</h3>
          <p className="muted">Sharing “{projectName}”</p>
        </div>
        <button
          type="button"
          className="quiet-button"
          disabled={loading || busy}
          onClick={() => void loadMembers()}
        >
          Refresh
        </button>
      </div>

      <p className="form-message" role="status" aria-live="polite">
        {loading ? "Loading membership…" : message}
      </p>
      {error ? (
        <p className="form-message error" role="alert">
          {error}
        </p>
      ) : null}

      {membership && !isProducer(membership.role) ? (
        <p className="members-own-role">
          Your access is <strong>{roleLabel(membership.role)}</strong>. Only
          Producers can manage members.
        </p>
      ) : null}

      {membership && isProducer(membership.role) ? (
        <>
          <form
            className="members-grant-form"
            onSubmit={(event) => {
              event.preventDefault();
              void grantMember();
            }}
          >
            <label htmlFor="member-email">Registered user email</label>
            <div className="members-grant-row">
              <input
                id="member-email"
                type="email"
                autoComplete="off"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="friend@example.com"
                maxLength={320}
                disabled={busy}
              />
              <select
                aria-label="New member role"
                value={grantRole}
                onChange={(event) =>
                  setGrantRole(event.target.value as AssignableProjectRole)
                }
                disabled={busy}
              >
                <option value="administrator">Producer</option>
                <option value="editor">Editor</option>
                <option value="researcher">Researcher</option>
                <option value="viewer">Viewer</option>
              </select>
              <button
                type="submit"
                className="primary-action"
                disabled={busy || !email.trim()}
              >
                Invite
              </button>
            </div>
            <p className="members-help">
              This creates a pending invitation for an existing registered
              account.
            </p>
          </form>
          {invitations
            .filter((invitation) => invitation.state === "pending")
            .map((invitation) => (
              <div key={invitation.id} className="action-row">
                <span>
                  Pending @{invitation.invitee.handle} ·{" "}
                  {roleLabel(invitation.role)}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void withdraw(invitation)}
                >
                  Withdraw invitation
                </button>
              </div>
            ))}
        </>
      ) : null}
      {membership ? (
        <>
          {members.length ? (
            <div className="members-list" aria-live="polite">
              {members.map((member) => {
                const isOwner = member.role === "owner";
                const isCurrent = member.userId === membership.userId;
                return (
                  <article className="member-row" key={member.userId}>
                    <div className="member-identity">
                      <strong>
                        {displayName(member)} {isCurrent ? "(you)" : ""}
                      </strong>
                      {isProducer(membership.role) ? (
                        <span>{memberContact(member)}</span>
                      ) : null}
                    </div>
                    <div className="member-role">
                      <span className="member-role-label">
                        {roleLabel(member.role)}
                        {isOwner ? " · Owner" : ""}
                      </span>
                      {isProducer(membership.role) && !isOwner ? (
                        <div className="member-actions">
                          <select
                            aria-label={`Role for ${displayName(member)}`}
                            value={member.role}
                            disabled={busy}
                            onChange={(event) =>
                              void changeRole(
                                member,
                                event.target.value as AssignableProjectRole,
                              )
                            }
                          >
                            <option value="administrator">Producer</option>
                            <option value="editor">Editor</option>
                            <option value="researcher">Researcher</option>
                            <option value="viewer">Viewer</option>
                          </select>
                          {membership.role === "owner" &&
                          member.role === "administrator" ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void transfer(member)}
                            >
                              Transfer ownership
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="danger-action"
                            disabled={busy}
                            onClick={() => void revoke(member)}
                          >
                            Revoke
                          </button>
                        </div>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <p className="muted">No members are currently listed.</p>
          )}
        </>
      ) : null}
    </section>
  );
}
