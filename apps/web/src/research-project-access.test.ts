import { describe, expect, it } from "vitest";

import { projectAccessFrom } from "./research-project-access.ts";

const denied = {
  error: {
    code: "project_access_denied",
    message: "You do not have access to this project.",
    retryable: false,
  },
};

describe("projectAccessFrom (TL1104 r2 Not a member)", () => {
  it("is a member only when the server says so", () => {
    expect(projectAccessFrom(200, { membership: {} })).toBe("member");
  });

  it("is denied only for the server's project_access_denied", () => {
    expect(projectAccessFrom(403, denied)).toBe("denied");
    expect(
      projectAccessFrom(403, {
        error: { ...denied.error, code: "platform_access_denied" },
      }),
    ).toBe("unknown");
    expect(projectAccessFrom(403, "<html>")).toBe("unknown");
  });

  it("does not guess from other failures", () => {
    expect(projectAccessFrom(401, denied)).toBe("unknown");
    expect(projectAccessFrom(404, denied)).toBe("unknown");
    expect(projectAccessFrom(503, undefined)).toBe("unknown");
  });
});
