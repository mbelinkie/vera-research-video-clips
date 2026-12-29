import {
  EnrollmentMembers,
  useEnrollmentCapability,
} from "./project-enrollment-members.tsx";
import { memberContact } from "./discord-account-values.ts";
import { useEffect, useRef, useState } from "react";

import { MANAGED_INVITATION_NAMES, invitedName } from "./invitation-names.ts";
import {
  CreateProjectInvitationByEmailRequestSchema,
  ProjectMemberRosterEntrySchema,
  OwnProjectMembershipSchema,
  ProjectInvitationSchema,
  type AssignableProjectRole,
  type ProjectMember,
  type ProjectInvitation,
} from "@research-video/contracts";

import { cloudFetch, type UnavailableHandler } from "./browser-api.ts";
import {
  memberRequestError,
  staleRoleMessage,
  type MemberCommand,
} from "./project-settings-command.ts";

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
  const enrollmentCapability = useEnrollmentCapability(
    isProducer(membership?.role),
  );
  const [members, setMembers] = useState<
    (ProjectMemberDetails & { discordUsername?: string | undefined })[]
  >([]);
  const [invitations, setInvitations] = useState<ProjectInvitation[]>([]);
  const [email, setEmail] = useState("");
  const [grantRole, setGrantRole] = useState<AssignableProjectRole>("editor");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const mountedRef = useRef(false);
  const mutationScope = useRef({ authorization, csrfToken, projectId });
  if (
    mutationScope.current.authorization !== authorization ||
    mutationScope.current.csrfToken !== csrfToken ||
    mutationScope.current.projectId !== projectId
  )
    mutationScope.current = { authorization, csrfToken, projectId };
  const requestController = useRef<AbortController | undefined>(undefined);

  async function request(path: string, init: RequestInit = {}) {
    const scope = mutationScope.current;
    const active = () => mountedRef.current && mutationScope.current === scope;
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
              if (active()) onAuthUnavailable(reason);
            }
          : undefined,
      },
    );
    const payload = await response.json().catch(() => undefined);
    if (!active()) throw new Error("Membership scope changed.");
    if (!response.ok) {
      throw memberRequestError(response.status, payload);
    }
    return payload;
  }

  async function loadMembers() {
    if (!projectId || !authorization) return;
    requestController.current?.abort();
    const controller = new AbortController();
    const scope = mutationScope.current;
    const active = () =>
      !controller.signal.aborted &&
      mountedRef.current &&
      mutationScope.current === scope;
    requestController.current = controller;
    setLoading(true);
    setError("");
    try {
      const ownPayload = await request(
        `/api/projects/${projectId}/my-membership`,
        { signal: controller.signal },
      );
      const ownMembership = OwnProjectMembershipSchema.parse(
        ownPayload.membership,
      );
      if (!active()) return;
      setMembership(ownMembership);
      const [listed, pending] = await Promise.all([
        request(`/api/projects/${projectId}/members`, {
          signal: controller.signal,
        }),
        isProducer(ownMembership.role)
          ? request(
              `/api/projects/${projectId}/invitations${MANAGED_INVITATION_NAMES}`,
              {
                signal: controller.signal,
              },
            )
          : Promise.resolve([]),
      ]);
      if (!active()) return;
      setMembers(ProjectMemberRosterEntrySchema.array().parse(listed));
      setInvitations(ProjectInvitationSchema.array().parse(pending));
      return true;
    } catch (requestError) {
      if (
        !active() ||
        (requestError instanceof Error && requestError.name === "AbortError")
      )
        return;
      setMembership(undefined);
      setMembers([]);
      setInvitations([]);
      setError(errorMessage(requestError));
    } finally {
      if (requestController.current === controller && active()) {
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
    setBusy(false);
    setMembership(undefined);
    setMembers([]);
    setInvitations([]);
    setMessage("");
    setError("");
    void loadMembers();
    // Keyed mounting plus aborts keep old project/session responses out of view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authorization, csrfToken, projectId]);

  async function perform(
    action: () => Promise<void>,
    success: string,
    command?: MemberCommand,
    name?: string,
  ) {
    const scope = mutationScope.current;
    const active = () => mountedRef.current && mutationScope.current === scope;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      await action();
      if (!active()) return;
      if ((await loadMembers()) && active()) setMessage(success);
    } catch (requestError) {
      if (!active()) return;
      if (
        requestError instanceof Error &&
        "status" in requestError &&
        requestError.status === 409
      ) {
        if ((await loadMembers()) && active())
          setMessage(
            (command &&
              staleRoleMessage(
                requestError,
                projectId,
                command,
                name ?? "This member",
              )) ??
              "This membership changed in another session. Review the refreshed member list and try again.",
          );
      } else {
        setError(errorMessage(requestError));
      }
    } finally {
      if (active()) setBusy(false);
    }
  }

  function displayName(member: ProjectMemberDetails) {
    return member.displayName || "Registered member";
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
    await perform(
      async () => {
        await request(
          `/api/projects/${projectId}/invitations/${invitation.id}`,
          {
            method: "DELETE",
            body: JSON.stringify({
              expectedVersion: invitation.version,
              idempotencyKey: crypto.randomUUID(),
            }),
          },
        );
      },
      `Invitation for ${invitedName(invitation)} withdrawn.`,
    );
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
      { kind: "role", userId: member.userId, role, version: member.version },
      displayName(member),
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
          {enrollmentCapability ? (
            <EnrollmentMembers
              key={JSON.stringify([projectId, authorization, csrfToken])}
              capability={enrollmentCapability}
              projectName={projectName}
              request={(path, init) =>
                request(`/api/projects/${projectId}${path}`, init)
              }
              onChanged={() => void loadMembers()}
              disabled={busy || loading}
            />
          ) : (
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
          )}
          {invitations
            .filter((invitation) => invitation.state === "pending")
            .map((invitation) => (
              <div key={invitation.id} className="action-row">
                <span>
                  Pending {invitedName(invitation)} ·{" "}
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
                        <span>
                          {memberContact(member, isProducer(membership.role))}
                        </span>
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
