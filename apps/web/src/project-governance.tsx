import { useEffect, useRef, useState } from "react";
import {
  staleRoleMessage,
  type MemberCommand,
} from "./project-settings-command.ts";
import {
  INVITATION_NAMES,
  MANAGED_INVITATION_NAMES,
  invitedName,
  inviterName,
} from "./invitation-names.ts";

import {
  OpenProjectDiscoverySchema,
  ProjectGovernanceEventSchema,
  ProjectInvitationSchema,
  ProjectMemberSummarySchema,
  ProjectSummarySchema,
  type AssignableProjectRole,
  type ProjectRole,
  type OpenProjectDiscovery,
  type ProjectGovernanceEvent,
  type ProjectInvitation,
  type ProjectMemberSummary,
  type ProjectSummary,
} from "@research-video/contracts";

function roleLabel(role: ProjectRole) {
  return role === "owner" || role === "administrator"
    ? "Producer"
    : role.slice(0, 1).toUpperCase() + role.slice(1);
}

type CloudRequest = (path: string, init?: RequestInit) => Promise<unknown>;

export function CollaborationAccessPanel({
  request,
  onProjectsChanged,
  showEmpty = false,
}: {
  request: CloudRequest;
  onProjectsChanged(): Promise<void>;
  showEmpty?: boolean;
}) {
  const [invitations, setInvitations] = useState<ProjectInvitation[]>([]);
  const [openProjects, setOpenProjects] = useState<OpenProjectDiscovery[]>([]);
  const [message, setMessage] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const scope = useRef({ request, operation: false });
  if (scope.current.request !== request)
    scope.current = { request, operation: false };

  async function load() {
    const current = scope.current;
    const [nextInvitations, nextOpen] = await Promise.all([
      request("/api/project-invitations" + INVITATION_NAMES),
      request("/api/projects/discover"),
    ]);
    if (scope.current !== current) return;
    setInvitations(ProjectInvitationSchema.array().parse(nextInvitations));
    setOpenProjects(OpenProjectDiscoverySchema.array().parse(nextOpen));
    setLoaded(true);
  }

  useEffect(() => {
    const current = scope.current;
    setInvitations([]);
    setOpenProjects([]);
    setMessage("");
    setLoaded(false);
    setBusy(false);
    void load().catch(() => {
      if (scope.current === current && showEmpty)
        setMessage("Unable to load project access.");
    });
  }, [request, showEmpty]);

  async function changeAccess(write: () => Promise<unknown>, success: string) {
    const current = scope.current;
    const active = () => scope.current === current;
    if (current.operation) return;
    current.operation = true;
    setBusy(true);
    setMessage("");
    try {
      await write();
      if (!active()) return;
      await onProjectsChanged();
      if (!active()) return;
      await load();
      if (active()) setMessage(success);
    } catch (error) {
      if (!active()) return;
      // Stale discovery is not proof of admission. Refresh after refusal,
      // without replaying the join or hiding the refusal message.
      await load().catch(() => {});
      if (!active()) return;
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to update project access.",
      );
    } finally {
      current.operation = false;
      if (active()) setBusy(false);
    }
  }
  async function decide(
    invitation: ProjectInvitation,
    decision: "accept" | "reject",
  ) {
    await changeAccess(
      () =>
        request(`/api/project-invitations/${invitation.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            idempotencyKey: `vera-invitation:${invitation.id}:${decision}`,
            expectedVersion: invitation.version,
            decision,
          }),
        }),
      decision === "accept" ? "Invitation accepted." : "Invitation rejected.",
    );
  }

  async function join(project: OpenProjectDiscovery) {
    await changeAccess(
      () =>
        request(`/api/projects/${project.id}/join`, {
          method: "POST",
          body: JSON.stringify({
            idempotencyKey: `vera-open-join:${project.id}`,
          }),
        }),
      `Joined ${project.name} as Researcher.`,
    );
  }

  if (
    !showEmpty &&
    !message &&
    !invitations.some((invitation) => invitation.state === "pending") &&
    !openProjects.length
  )
    return null;
  return (
    <article className="queue-card" aria-label="Project access">
      {!showEmpty && <h3>Project access</h3>}
      {showEmpty && !message && !loaded && (
        <p role="status">Loading project access…</p>
      )}
      {showEmpty &&
        loaded &&
        !invitations.some((invitation) => invitation.state === "pending") &&
        !openProjects.length && <p>No pending invitations or open projects.</p>}
      {message ? <p role="status">{message}</p> : null}
      {invitations
        .filter((invitation) => invitation.state === "pending")
        .map((invitation) => (
          <div key={invitation.id} className="action-row">
            <span>
              {invitation.projectName} · {roleLabel(invitation.role)} · invited
              by {inviterName(invitation)}
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() => void decide(invitation, "accept")}
            >
              Accept
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void decide(invitation, "reject")}
            >
              Reject
            </button>
          </div>
        ))}
      {openProjects.map((project) => (
        <div key={project.id} className="action-row">
          <span>
            {project.name} · {project.memberCount} members
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void join(project)}
          >
            Join as Researcher
          </button>
        </div>
      ))}
    </article>
  );
}

export function ProjectGovernanceControls({
  project,
  request,
  onProjectUpdated,
}: {
  project: ProjectSummary | undefined;
  request: CloudRequest;
  onProjectUpdated(project: ProjectSummary): void;
}) {
  const [members, setMembers] = useState<ProjectMemberSummary[]>([]);
  const [invitations, setInvitations] = useState<ProjectInvitation[]>([]);
  const [events, setEvents] = useState<ProjectGovernanceEvent[]>([]);
  const [handle, setHandle] = useState("");
  const [role, setRole] = useState<AssignableProjectRole>("researcher");
  const [message, setMessage] = useState("");
  const scope = useRef({ request, projectId: project?.id });
  if (
    scope.current.request !== request ||
    scope.current.projectId !== project?.id
  )
    scope.current = { request, projectId: project?.id };

  async function load(target = project) {
    if (!target) return;
    const current = scope.current;
    const [memberPayload, invitationPayload, eventPayload] = await Promise.all([
      request(`/api/projects/${target.id}/members`),
      target.currentUserRole === "owner" ||
      target.currentUserRole === "administrator"
        ? request(
            `/api/projects/${target.id}/invitations${MANAGED_INVITATION_NAMES}`,
          )
        : Promise.resolve([]),
      request(`/api/projects/${target.id}/governance-events`),
    ]);
    if (scope.current !== current) return;
    setMembers(ProjectMemberSummarySchema.array().parse(memberPayload));
    setInvitations(ProjectInvitationSchema.array().parse(invitationPayload));
    setEvents(ProjectGovernanceEventSchema.array().parse(eventPayload));
  }

  useEffect(() => {
    const current = scope.current;
    setMembers([]);
    setInvitations([]);
    setEvents([]);
    setMessage("");
    void load().catch((error) => {
      if (scope.current === current)
        setMessage(
          error instanceof Error ? error.message : "Unable to load governance.",
        );
    });
  }, [project?.id, project?.currentUserRole, request]);

  async function updateProject(
    action: unknown,
    command?: MemberCommand,
    name?: string,
  ) {
    if (!project) return;
    const current = scope.current;
    const active = () => scope.current === current;
    setMessage("");
    try {
      const result = ProjectSummarySchema.parse(
        await request(`/api/projects/${project.id}/governance`, {
          method: "PATCH",
          body: JSON.stringify({
            idempotencyKey: `vera-governance:${project.id}:${crypto.randomUUID()}`,
            expectedVersion: project.version,
            action,
          }),
        }),
      );
      if (!active()) return;
      onProjectUpdated(result);
      await load(result);
    } catch (error) {
      if (!active()) return;
      const message =
        (command &&
          staleRoleMessage(
            error,
            project.id,
            command,
            name ?? "This member",
          )) ??
        (error instanceof Error
          ? error.message
          : "Unable to update governance.");
      try {
        const fresh = ProjectSummarySchema.array()
          .parse(await request("/api/projects"))
          .find((row) => row.id === project.id);
        if (!active()) return;
        if (!fresh)
          throw new Error("You no longer have access to this project.");
        onProjectUpdated(fresh);
        await load(fresh);
        if (active()) setMessage(message);
      } catch {
        if (active()) {
          setMembers([]);
          setInvitations([]);
          setEvents([]);
          setMessage(message + " Unable to refresh the project.");
        }
      }
    }
  }

  async function revoke(invitation: ProjectInvitation) {
    if (!project) return;
    await request(`/api/projects/${project.id}/invitations/${invitation.id}`, {
      method: "DELETE",
      body: JSON.stringify({
        idempotencyKey: `vera-revoke:${invitation.id}:${crypto.randomUUID()}`,
        expectedVersion: invitation.version,
      }),
    });
    setMessage(`Invitation for ${invitedName(invitation)} revoked.`);
    await load();
  }

  async function invite() {
    if (!project || !handle.trim()) return;
    await request(`/api/projects/${project.id}/invitations`, {
      method: "POST",
      body: JSON.stringify({
        idempotencyKey: `vera-invite:${project.id}:${crypto.randomUUID()}`,
        handle,
        role,
        expiresInDays: 7,
      }),
    });
    setHandle("");
    setMessage("Invitation created without granting access.");
    await load();
  }

  if (!project) return <p>Choose a project.</p>;
  const owner = project.currentUserRole === "owner";
  const administrator = project.currentUserRole === "administrator";
  return (
    <article className="queue-card" aria-label="Project governance">
      <h3>Members and access</h3>
      <p>
        {project.kind} · {project.visibility} · version {project.version}
      </p>
      {message ? <p role="status">{message}</p> : null}
      {(owner || administrator) && project.kind === "personal" ? (
        <button
          type="button"
          onClick={() =>
            void updateProject({
              type: "convert_to_shared",
              visibility: "invitation_only",
            })
          }
        >
          Convert once to shared
        </button>
      ) : null}
      {(owner || administrator) && project.kind === "shared" ? (
        <label>
          Visibility
          <select
            value={project.visibility}
            onChange={(event) => {
              const visibility = event.target.value;
              if (visibility === "open_to_join") {
                if (
                  !owner ||
                  !window.confirm(
                    "Anyone registered who joins can read this project's script. Enable open to join?",
                  )
                )
                  return;
                void updateProject({
                  type: "set_visibility",
                  visibility,
                  confirmOpenToJoin: true,
                });
              } else {
                void updateProject({ type: "set_visibility", visibility });
              }
            }}
          >
            <option value="invitation_only">Invitation only</option>
            <option value="open_to_join" disabled={!owner}>
              Open to join
            </option>
          </select>
        </label>
      ) : null}
      {owner || administrator ? (
        <div className="clip-filter-grid">
          <label>
            Invite @handle
            <input
              value={handle}
              onChange={(event) => setHandle(event.target.value)}
            />
          </label>
          <label>
            Proposed role
            <select
              value={role}
              onChange={(event) => setRole(event.target.value as typeof role)}
            >
              <option value="administrator">Producer</option>
              <option value="editor">Editor</option>
              <option value="researcher">Researcher</option>
              <option value="viewer">Viewer</option>
            </select>
          </label>
          <button type="button" onClick={() => void invite()}>
            Create invitation
          </button>
        </div>
      ) : null}
      <ul>
        {members.map((member) => (
          <li key={member.userId}>
            @{member.user.handle} · {member.user.displayName} ·{" "}
            {roleLabel(member.role)}
            {member.role === "owner" ? " · Owner" : ""}
            {(owner || administrator) && member.role !== "owner" ? (
              <select
                aria-label={`Role for @${member.user.handle}`}
                value={member.role}
                onChange={(event) =>
                  void updateProject(
                    {
                      type: "set_member_role",
                      userId: member.userId,
                      role: event.target.value,
                      expectedMemberVersion: member.version,
                    },
                    {
                      kind: "role",
                      userId: member.userId,
                      version: member.version,
                      role: event.target.value as AssignableProjectRole,
                    },
                    member.user.displayName,
                  )
                }
              >
                <option value="administrator">Producer</option>
                <option value="editor">Editor</option>
                <option value="researcher">Researcher</option>
                <option value="viewer">Viewer</option>
              </select>
            ) : null}
            {owner && member.role === "administrator" ? (
              <button
                type="button"
                onClick={() => {
                  if (
                    window.confirm(
                      "Transfer ownership to this Producer? You will remain a Producer.",
                    )
                  )
                    void updateProject({
                      type: "transfer_ownership",
                      userId: member.userId,
                    });
                }}
              >
                Transfer ownership
              </button>
            ) : null}
            {(owner || administrator) && member.role !== "owner" ? (
              <button
                type="button"
                onClick={() =>
                  void updateProject({
                    type: "remove_member",
                    userId: member.userId,
                    expectedMemberVersion: member.version,
                  })
                }
              >
                Remove
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {(owner || administrator ? invitations : [])
        .filter((invitation) => invitation.state === "pending")
        .map((invitation) => (
          <div key={invitation.id} className="action-row">
            <span>
              Pending {invitedName(invitation)} · {roleLabel(invitation.role)}
            </span>
            <button type="button" onClick={() => void revoke(invitation)}>
              Revoke
            </button>
          </div>
        ))}
      <h4>Governance history</h4>
      <ul>
        {events.map((event) => (
          <li key={event.id}>
            {event.eventType.replaceAll("_", " ")} ·{" "}
            {new Date(event.createdAt).toLocaleString()}
          </li>
        ))}
      </ul>
    </article>
  );
}
