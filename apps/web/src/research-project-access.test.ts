import { describe, expect, it } from "vitest";

import {
  linkedProjectAccess,
  admittedLibraryAddress,
  projectAccessFrom,
  scopedProjectAccess,
  type ProjectAccessScope,
} from "./research-project-access.ts";

const scope: ProjectAccessScope = {
  projectId: "4d2b4e52-7514-4ad1-9946-7bac9dc16c63",
  userId: "39a784c7-de2d-48d4-bce2-7a5db490ab6e",
};
const membership = {
  ...scope,
  role: "owner",
  version: 1,
  createdAt: "2026-12-14T00:00:00.000Z",
  updatedAt: "2026-12-14T00:00:00.000Z",
};
const denied = {
  error: {
    code: "project_access_denied",
    message: "You do not have access to this project.",
    retryable: false,
  },
};

describe("projectAccessFrom (TL1104 r2 Not a member)", () => {
  it("requires a valid membership for the requested project and user", () => {
    expect(projectAccessFrom(200, { membership }, scope)).toBe("member");
    expect(projectAccessFrom(200, { membership: {} }, scope)).toBe("unknown");
    expect(projectAccessFrom(204, undefined, scope)).toBe("unknown");
    expect(
      projectAccessFrom(
        200,
        { membership: { ...membership, projectId: scope.userId } },
        scope,
      ),
    ).toBe("unknown");
    expect(
      projectAccessFrom(
        200,
        { membership: { ...membership, userId: scope.projectId } },
        scope,
      ),
    ).toBe("unknown");
  });

  it("is denied only for the server's project_access_denied", () => {
    expect(projectAccessFrom(403, denied, scope)).toBe("denied");
    expect(
      projectAccessFrom(
        403,
        {
          error: { ...denied.error, code: "platform_access_denied" },
        },
        scope,
      ),
    ).toBe("unknown");
    expect(projectAccessFrom(403, "<html>", scope)).toBe("unknown");
  });

  it("does not guess from other failures", () => {
    expect(projectAccessFrom(401, denied, scope)).toBe("unknown");
    expect(projectAccessFrom(404, denied, scope)).toBe("unknown");
    expect(projectAccessFrom(503, undefined, scope)).toBe("unknown");
  });

  it("rejects old answers, even for a new visit with the same IDs", () => {
    const answer = { scope, access: "member" as const };
    expect(scopedProjectAccess(undefined, answer)).toBe("unknown");
    expect(scopedProjectAccess(scope, undefined)).toBe("pending");
    expect(scopedProjectAccess(scope, answer)).toBe("member");
    expect(scopedProjectAccess({ ...scope }, answer)).toBe("pending");
    expect(scopedProjectAccess({ ...scope, userId: "other" }, answer)).toBe(
      "pending",
    );
  });

  it("requires both a membership answer and a loaded list before showing a workspace or refusal", () => {
    expect(linkedProjectAccess("pending", "loaded", true)).toBe("pending");
    expect(linkedProjectAccess("member", "pending", false)).toBe("pending");
    expect(linkedProjectAccess("denied", "pending", false)).toBe("pending");
    expect(linkedProjectAccess("member", "loaded", true)).toBe("member");
    expect(linkedProjectAccess("member", "loaded", false)).toBe("unknown");
    expect(linkedProjectAccess("denied", "loaded", false)).toBe("denied");
    expect(linkedProjectAccess("denied", "loaded", true)).toBe("denied");
    expect(linkedProjectAccess("unknown", "loaded", true)).toBe("unknown");
    expect(linkedProjectAccess("member", "unknown", true)).toBe("unknown");
    expect(linkedProjectAccess("denied", "unknown", false)).toBe("unknown");
  });
});

it("admits Library intent only with the exact current active account/project grant (#293)", () => {
  const address = { projectId: scope.projectId, itemId: scope.userId };
  const project = { id: scope.projectId };
  const admission = { ...scope, admissionEpoch: 1 };
  expect(
    admittedLibraryAddress(address, project, admission, scope.userId, true),
  ).toBe(address);
  expect(
    admittedLibraryAddress(address, project, undefined, scope.userId, true),
  ).toBeUndefined();
  expect(
    admittedLibraryAddress(address, project, admission, scope.userId, false),
  ).toBeUndefined();
  expect(
    admittedLibraryAddress(address, project, admission, undefined, true),
  ).toBeUndefined();
  expect(
    admittedLibraryAddress(address, project, admission, "other-account", true),
  ).toBeUndefined();
  expect(
    admittedLibraryAddress(
      address,
      { ...project, state: "archived" },
      admission,
      scope.userId,
      true,
    ),
  ).toBeUndefined();
  expect(
    admittedLibraryAddress(
      address,
      project,
      { ...admission, projectId: "wrong" },
      scope.userId,
      true,
    ),
  ).toBeUndefined();
  expect(
    admittedLibraryAddress(
      { ...address, projectId: "wrong" },
      project,
      admission,
      scope.userId,
      true,
    ),
  ).toBeUndefined();
});
