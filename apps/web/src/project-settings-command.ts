import {
  ApiErrorSchema,
  ProjectMemberConflictCurrentSchema,
  CreateProjectInvitationByEmailRequestSchema,
  type AssignableProjectRole,
} from "@research-video/contracts";

export type MemberCommand =
  | { kind: "invite"; email: string; role: AssignableProjectRole }
  | {
      kind: "role";
      userId: string;
      version: number;
      role: AssignableProjectRole;
    }
  | { kind: "remove"; userId: string; version: number }
  | { kind: "withdraw"; id: string; version: number }
  | { kind: "transfer"; userId: string; version: number; ownerVersion: number }
  | { kind: "visibility"; version: number; open: boolean };

// The existing catalog uses the same conflict code for stale membership
// versions and already-pending invitations. Match the exact duplicate reply.
const DUPLICATE_MEMBER_API_MESSAGE = "This user is already a project member.";

export const DUPLICATE_MEMBER_INVITE_MESSAGE =
  "This person is already a project member. To change their access, use their role in the Members list.";

export function memberRequestError(status: number, payload: unknown) {
  const parsed = ApiErrorSchema.safeParse(payload);
  return Object.assign(
    new Error(
      parsed.success ? parsed.data.error.message : "Membership request failed.",
    ),
    {
      status,
      code: parsed.success ? parsed.data.error.code : undefined,
      current:
        parsed.success &&
        status === 409 &&
        parsed.data.error.code === "stale_change"
          ? ProjectMemberConflictCurrentSchema.safeParse(
              parsed.data.error.current,
            ).data
          : undefined,
    },
  );
}

/** Never interpret another operation, project or user as this role conflict. */
export function staleRoleMessage(
  error: unknown,
  projectId: string,
  command: MemberCommand,
  name: string,
): string | undefined {
  if (
    command.kind !== "role" ||
    !(error instanceof Error) ||
    !("status" in error) ||
    error.status !== 409 ||
    !("code" in error) ||
    error.code !== "stale_change" ||
    !("current" in error)
  )
    return;
  const parsed = ProjectMemberConflictCurrentSchema.safeParse(error.current);
  if (!parsed.success) return;
  const current = parsed.data;
  if (
    current.projectId !== projectId ||
    current.userId !== command.userId ||
    current.version <= command.version
  )
    return;
  const role =
    current.role === "owner" || current.role === "administrator"
      ? "Producer"
      : current.role[0]!.toUpperCase() + current.role.slice(1);
  return `${name}’s role changed in another session, so your change wasn’t made. ${name} is now ${role === "Editor" ? "an" : "a"} ${role}. Choose again if you still want to change it.`;
}

export function isDuplicateMemberInvite(
  command: MemberCommand,
  error: unknown,
): boolean {
  return (
    command.kind === "invite" &&
    error instanceof Error &&
    "status" in error &&
    error.status === 409 &&
    "code" in error &&
    error.code === "conflict" &&
    error.message === DUPLICATE_MEMBER_API_MESSAGE
  );
}

export function memberCommandRequest(command: MemberCommand, key: string) {
  switch (command.kind) {
    case "invite": {
      const parsed = CreateProjectInvitationByEmailRequestSchema.safeParse({
        email: command.email,
        role: command.role,
        idempotencyKey: key,
        expiresInDays: 7,
      });
      if (!parsed.success)
        throw new Error("Enter a valid registered email address.");
      return {
        path: "/members/by-email",
        method: "POST",
        body: parsed.data,
      };
    }
    case "role":
      return {
        path: "/members/" + encodeURIComponent(command.userId),
        method: "PATCH",
        body: { role: command.role, expectedVersion: command.version },
      };
    case "remove":
      return {
        path: "/members/" + encodeURIComponent(command.userId),
        method: "DELETE",
        body: { expectedVersion: command.version },
      };
    case "withdraw":
      return {
        path: "/invitations/" + encodeURIComponent(command.id),
        method: "DELETE",
        body: { expectedVersion: command.version, idempotencyKey: key },
      };
    case "transfer":
      return {
        path: "/members/transfer",
        method: "POST",
        body: {
          targetUserId: command.userId,
          expectedTargetVersion: command.version,
          expectedOwnerVersion: command.ownerVersion,
        },
      };
    case "visibility":
      return {
        path: "/governance",
        method: "PATCH",
        body: {
          expectedVersion: command.version,
          idempotencyKey: key,
          action: {
            type: "set_visibility",
            visibility: command.open ? "open_to_join" : "invitation_only",
            ...(command.open ? { confirmOpenToJoin: true } : {}),
          },
        },
      };
  }
}
