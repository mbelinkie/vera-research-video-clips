import { describe, expect, it } from "vitest";
import type { AccountSession } from "./account-state.ts";
import type { AdmissionRead } from "./membership-admission.ts";
import {
  recoveryDisposition,
  type RetainedProjectScope,
} from "./project-expiry-state.ts";

const scope: RetainedProjectScope = {
  userId: "a",
  projectId: "p",
  admissionEpoch: 7,
  hadWritableRole: true,
};
const account = (id: string): AccountSession => ({
  authenticated: true,
  registered: true,
  csrfToken: "x".repeat(43),
  user: { id, displayName: "Same name" },
});
const admitted = (epoch = 7): AdmissionRead => ({
  status: "admitted",
  role: "editor",
  membership: { userId: "a", projectId: "p", admissionEpoch: epoch },
});

describe("expired project recovery", () => {
  it("waits without authenticated identity or fresh agreeing admission", () => {
    expect(recoveryDisposition(scope, undefined, undefined, undefined)).toBe(
      "wait-account",
    );
    expect(
      recoveryDisposition(scope, account("a"), undefined, admitted()),
    ).toBe("wait-admission");
    expect(recoveryDisposition(scope, account("a"), "editor", undefined)).toBe(
      "wait-admission",
    );
    expect(
      recoveryDisposition(scope, account("a"), "editor", {
        status: "unavailable",
      }),
    ).toBe("wait-admission");
    expect(recoveryDisposition(scope, account("a"), "owner", admitted())).toBe(
      "wait-admission",
    );
  });
  it("discards a different registered or unregistered account", () => {
    expect(recoveryDisposition(scope, account("b"), "editor", admitted())).toBe(
      "discard",
    );
    expect(
      recoveryDisposition(
        scope,
        {
          authenticated: true,
          registered: false,
          csrfToken: "x".repeat(43),
          user: null,
        },
        "editor",
        admitted(),
      ),
    ).toBe("discard");
  });
  it("discards explicit denial, missing project and changed membership", () => {
    expect(recoveryDisposition(scope, account("a"), false, admitted())).toBe(
      "discard",
    );
    expect(
      recoveryDisposition(scope, account("a"), "editor", { status: "denied" }),
    ).toBe("discard");
    expect(
      recoveryDisposition(scope, account("a"), "editor", admitted(8)),
    ).toBe("discard");
    for (const membership of [
      { ...scope, userId: "b" },
      { ...scope, projectId: "q" },
    ])
      expect(
        recoveryDisposition(scope, account("a"), "editor", {
          status: "admitted",
          role: "editor",
          membership,
        }),
      ).toBe("discard");
  });
  it("does not restore writable state to a viewer", () => {
    expect(
      recoveryDisposition(scope, account("a"), "viewer", {
        status: "admitted",
        role: "viewer",
        membership: scope,
      }),
    ).toBe("read-only");
  });
  it("restores only matching verified admission", () => {
    expect(recoveryDisposition(scope, account("a"), "editor", admitted())).toBe(
      "restore",
    );
  });
});
