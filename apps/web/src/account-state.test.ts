import { describe, expect, it, vi } from "vitest";
import {
  AccountScope,
  BrowserSessionSchema,
  sessionIdentity,
  signedOutScreen,
  signInValues,
} from "./account-state.ts";

const csrfToken = "a".repeat(43);
const registered = (id: string, token = csrfToken) =>
  BrowserSessionSchema.parse({
    authenticated: true,
    registered: true,
    csrfToken: token,
    user: { id, displayName: "Fixture" },
  });
describe("account state and admission generation", () => {
  it("rejects malformed session authority and does not invent a registered user", () => {
    expect(
      BrowserSessionSchema.safeParse({
        authenticated: true,
        registered: true,
        csrfToken,
        user: null,
      }).success,
    ).toBe(false);
    expect(
      BrowserSessionSchema.safeParse({
        authenticated: true,
        registered: false,
        csrfToken: "Bearer forged",
        user: null,
      }).success,
    ).toBe(false);
    expect(
      BrowserSessionSchema.safeParse({ authenticated: false, registered: true })
        .success,
    ).toBe(false);
    expect(
      BrowserSessionSchema.parse({
        authenticated: true,
        registered: false,
        csrfToken,
        user: null,
      }).registered,
    ).toBe(false);
  });
  it("does not mistake a new cookie for the same account or allow a late reply to invalidate it", () => {
    const scope = new AccountScope();
    expect(scope.replace(sessionIdentity(registered("a")))).toBe(true);
    const old = scope.capture();
    expect(scope.replace(sessionIdentity(registered("a")))).toBe(false);
    expect(scope.current(old)).toBe(true);
    expect(
      scope.replace(sessionIdentity(registered("a", "b".repeat(43)))),
    ).toBe(true);
    const replacement = scope.capture();
    expect(scope.current(old)).toBe(false);
    expect(scope.current(replacement)).toBe(true);
    scope.invalidate();
    expect(scope.current(replacement)).toBe(false);
    scope.replace(sessionIdentity(registered("a", "b".repeat(43))));
    expect(scope.current(replacement)).toBe(false);
  });
  it("distinguishes refusal, known expiry and ordinary signed-out state without leaking identity", () => {
    expect(signedOutScreen(false, "checking")).toBe("welcome");
    expect(signedOutScreen(false, "refused")).toBe("refused");
    expect(signedOutScreen(true, "unavailable")).toBe("expired");
    expect(signedOutScreen(false, "expired")).toBe("expired");
    const go = vi.fn();
    expect(signInValues("refused", go)).toMatchObject({
      siTitle: "Sign-in didn’t finish",
      siAdminOut: false,
      siBtn: "Try again",
      siChecking: false,
    });
    expect(signInValues("expired", go).siTitle).toBe("Your session has ended");
    expect(signInValues("unavailable", go)).toMatchObject({
      siUnavail: true,
      siBtn: "Try now",
    });
    expect(signInValues("checking", go)).toMatchObject({
      siChecking: true,
      siBtnOn: false,
    });
    expect(signInValues("unavailable", go).siBody).not.toContain(
      "kept in your browser",
    );
  });
});
