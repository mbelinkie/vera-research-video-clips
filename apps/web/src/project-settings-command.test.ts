import { describe, expect, it } from "vitest";
import {
  isDuplicateMemberInvite,
  memberCommandRequest,
  memberRequestError,
  staleRoleMessage,
  type MemberCommand,
} from "./project-settings-command.ts";

describe("real Members commands", () => {
  it("creates a pending invitation, not a direct grant", () => {
    expect(
      memberCommandRequest(
        { kind: "invite", email: " PERSON@EXAMPLE.TEST ", role: "editor" },
        "key",
      ),
    ).toEqual({
      path: "/members/by-email",
      method: "POST",
      body: {
        email: "person@example.test",
        role: "editor",
        idempotencyKey: "key",
        expiresInDays: 7,
      },
    });
  });
  it("preserves both ownership versions and mutation versions", () => {
    expect(
      memberCommandRequest(
        { kind: "transfer", userId: "target", version: 4, ownerVersion: 7 },
        "key",
      ).body,
    ).toEqual({
      targetUserId: "target",
      expectedTargetVersion: 4,
      expectedOwnerVersion: 7,
    });
    expect(
      memberCommandRequest(
        { kind: "remove", userId: "a/b", version: 3 },
        "key",
      ),
    ).toEqual({
      path: "/members/a%2Fb",
      method: "DELETE",
      body: { expectedVersion: 3 },
    });
    expect(
      memberCommandRequest(
        { kind: "role", userId: "target", version: 2, role: "researcher" },
        "key",
      ).body,
    ).toEqual({ role: "researcher", expectedVersion: 2 });
    expect(
      memberCommandRequest(
        { kind: "withdraw", id: "pending", version: 8 },
        "key",
      ).body,
    ).toEqual({ expectedVersion: 8, idempotencyKey: "key" });
    expect(
      memberCommandRequest(
        { kind: "visibility", version: 9, open: true },
        "key",
      ).body,
    ).toMatchObject({
      expectedVersion: 9,
      action: {
        type: "set_visibility",
        visibility: "open_to_join",
        confirmOpenToJoin: true,
      },
    });
  });
});

describe("Members invite duplicate reply", () => {
  const invite: MemberCommand = {
    kind: "invite",
    email: "person@example.test",
    role: "editor",
  };
  const role: MemberCommand = {
    kind: "role",
    userId: "target",
    version: 2,
    role: "viewer",
  };
  const duplicate = "This user is already a project member.";
  const envelope = (message = duplicate, code = "conflict") => ({
    error: { message, code, retryable: false },
  });

  it("preserves validated reply metadata and recognizes only a duplicate invite", () => {
    const error = memberRequestError(409, envelope());
    expect(error).toMatchObject({
      status: 409,
      code: "conflict",
      message: duplicate,
    });
    expect(isDuplicateMemberInvite(invite, error)).toBe(true);
    expect(isDuplicateMemberInvite(role, error)).toBe(false);
  });

  it("does not mislabel stale writes, pending invitations or other conflicts", () => {
    for (const message of [
      "Member version has changed.",
      "A pending invitation already proposes another role.",
      "This user is already a project member. Extra detail.",
      "This account is already a project member; the invitation was not changed.",
    ]) {
      const error = memberRequestError(409, envelope(message));
      expect(error.message).toBe(message);
      expect(isDuplicateMemberInvite(invite, error)).toBe(false);
      expect(isDuplicateMemberInvite(role, error)).toBe(false);
    }
  });

  it("does not confuse lost access or other statuses and codes with a duplicate", () => {
    for (const status of [400, 401, 403, 404, 429, 500]) {
      expect(
        isDuplicateMemberInvite(invite, memberRequestError(status, envelope())),
      ).toBe(false);
    }
    expect(
      isDuplicateMemberInvite(
        invite,
        memberRequestError(409, envelope(duplicate, "stale_change")),
      ),
    ).toBe(false);
  });

  it("preserves the generic fallback for malformed replies and excludes local errors", () => {
    for (const payload of [
      undefined,
      null,
      { error: { message: duplicate, code: "conflict" } },
    ]) {
      const error = memberRequestError(409, payload);
      expect(error).toMatchObject({
        status: 409,
        message: "Membership request failed.",
        code: undefined,
      });
      expect(isDuplicateMemberInvite(invite, error)).toBe(false);
    }
    expect(isDuplicateMemberInvite(invite, new Error(duplicate))).toBe(false);
    expect(
      isDuplicateMemberInvite(
        invite,
        new Error("Enter a valid registered email address."),
      ),
    ).toBe(false);
    expect(isDuplicateMemberInvite(invite, undefined)).toBe(false);
  });
});

it("#307 shows only a scoped and typed newer role conflict", () => {
  const projectId = "1d78f47b-d087-4fba-8f6b-32a945d328d5";
  const userId = "8af90887-f514-4f50-8a87-204109ca6411";
  const command = { kind: "role", userId, version: 2, role: "editor" } as const;
  const current = { projectId, userId, role: "viewer", version: 3 };
  const make = (overrides: object = {}, status = 409, code = "stale_change") =>
    memberRequestError(status, {
      error: {
        code,
        message: "Member version has changed.",
        retryable: false,
        current: { ...current, ...overrides },
      },
    });
  expect(staleRoleMessage(make(), projectId, command, "Jonah")).toBe(
    "Jonah’s role changed in another session, so your change wasn’t made. Jonah is now a Viewer. Choose again if you still want to change it.",
  );
  expect(
    staleRoleMessage(
      make({ role: "administrator" }),
      projectId,
      command,
      "Jonah",
    ),
  ).toContain("now a Producer");
  for (const error of [
    make({ projectId: userId }),
    make({ userId: projectId }),
    make({ version: 2 }),
    make({ externalSubject: "hidden" }),
    make({}, 403),
    make({}, 409, "conflict"),
  ])
    expect(
      staleRoleMessage(error, projectId, command, "Jonah"),
    ).toBeUndefined();
  expect(
    staleRoleMessage(
      make(),
      projectId,
      { kind: "remove", userId, version: 2 },
      "Jonah",
    ),
  ).toBeUndefined();
});
