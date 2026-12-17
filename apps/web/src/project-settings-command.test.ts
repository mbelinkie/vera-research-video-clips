import { describe, expect, it } from "vitest";
import { memberCommandRequest } from "./project-settings-command.ts";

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
