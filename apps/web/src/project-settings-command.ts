import {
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
