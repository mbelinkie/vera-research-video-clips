import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ChangeEnrollmentPolicySchema,
  EnrollmentClaimCommandSchema,
  EnrollmentClaimProjectionSchema,
  EnrollmentInviteCommandSchema,
  EnrollmentInviteReceiptSchema,
  EnrollmentInvitationDecisionSchema,
  EnrollmentInvitationSchema,
  EnrollmentPolicyProjectionSchema,
  EnrollmentTokenSchema,
} from "./index.ts";

describe("new enrollment contracts", () => {
  const command = {
    target: { kind: "email", email: " New@EXAMPLE.test " },
    role: "researcher",
    idempotencyKey: "invite-1",
  };
  it("normalizes only the target and excludes privileged roles and injected authority", () => {
    expect(EnrollmentInviteCommandSchema.parse(command)).toEqual({
      ...command,
      target: { kind: "email", email: "new@example.test" },
    });
    for (const invalid of [
      { ...command, role: "owner" },
      { ...command, projectId: randomUUID() },
      { ...command, approved: true },
      { ...command, expiresInDays: 30 },
      { ...command, target: { ...command.target, userId: randomUUID() } },
      { ...command, target: { kind: "discord", username: "Jordan Okafor" } },
      { ...command, target: { kind: "discord", username: "jordan..okafor" } },
      {
        ...command,
        target: {
          kind: "discord",
          username: "jordan.okafor",
          subject: "discord:123",
        },
      },
    ])
      expect(EnrollmentInviteCommandSchema.safeParse(invalid).success).toBe(
        false,
      );
    expect(
      EnrollmentInviteCommandSchema.safeParse({
        ...command,
        target: { kind: "discord", username: "jordan.okafor" },
      }).success,
    ).toBe(true);
  });

  it("does not allow client authority, identity or project disclosure in the claim or policy", () => {
    const token = "a".repeat(43);
    expect(EnrollmentTokenSchema.safeParse(token).success).toBe(true);
    expect(
      EnrollmentClaimCommandSchema.safeParse({ token, subject: "discord:123" })
        .success,
    ).toBe(false);
    expect(
      EnrollmentClaimProjectionSchema.parse({ state: "unavailable" }),
    ).toEqual({ state: "unavailable" });
    expect(
      EnrollmentClaimProjectionSchema.safeParse({
        state: "unavailable",
        projectId: randomUUID(),
      }).success,
    ).toBe(false);
    expect(
      EnrollmentClaimProjectionSchema.safeParse({
        state: "waiting",
        role: "researcher",
      }).success,
    ).toBe(false);
    expect(
      EnrollmentPolicyProjectionSchema.parse({ policy: "owner", version: 1 }),
    ).toEqual({ policy: "owner", version: 1 });
    expect(
      ChangeEnrollmentPolicySchema.safeParse({
        policy: "producer",
        expectedVersion: 0,
      }).success,
    ).toBe(false);
    expect(
      ChangeEnrollmentPolicySchema.safeParse({
        policy: "producer",
        expectedVersion: 1,
        owner: true,
      }).success,
    ).toBe(false);
    expect(
      EnrollmentInvitationDecisionSchema.safeParse({
        expectedVersion: 1,
        role: "editor",
      }).success,
    ).toBe(false);
  });

  it("separates registered grants, email invites and one-time Discord link receipts", () => {
    const invitation = {
      id: randomUUID(),
      projectId: randomUUID(),
      inviterUserId: randomUUID(),
      role: "researcher",
      state: "awaiting_approval",
      version: 1,
      target: { kind: "email", email: "new@example.test" },
      createdAt: "2026-12-29T00:00:00Z",
      expiresAt: "2027-01-05T00:00:00Z",
    };
    expect(
      EnrollmentInvitationSchema.safeParse({
        ...invitation,
        tokenHash: "a".repeat(64),
      }).success,
    ).toBe(false);
    expect(
      EnrollmentInviteReceiptSchema.safeParse({
        kind: "email_invitation",
        invitation,
      }).success,
    ).toBe(true);
    expect(
      EnrollmentInviteReceiptSchema.safeParse({
        kind: "discord_invitation",
        invitation,
      }).success,
    ).toBe(false);
    expect(
      EnrollmentInviteReceiptSchema.safeParse({
        kind: "email_invitation",
        invitation,
        token: "a".repeat(43),
      }).success,
    ).toBe(false);
    const discord = {
      ...invitation,
      target: { kind: "discord", username: "jordan.okafor" },
    };
    expect(
      EnrollmentInviteReceiptSchema.safeParse({
        kind: "discord_invitation",
        invitation: discord,
        token: "a".repeat(43),
      }).success,
    ).toBe(true);
    expect(
      EnrollmentInviteReceiptSchema.safeParse({
        kind: "discord_invitation",
        invitation: discord,
      }).success,
    ).toBe(true);
    expect(
      EnrollmentInviteReceiptSchema.safeParse({
        kind: "member_granted",
        userId: randomUUID(),
        role: "owner",
      }).success,
    ).toBe(false);
  });
});
