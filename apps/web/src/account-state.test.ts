import { describe, expect, it, vi } from "vitest";
import {
  AccountScope,
  BrowserSessionSchema,
  sessionIdentity,
  signedOutScreen,
  signInValues,
  unavailableStatus,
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
  it("parses only confirmed capability and own methods", () => {
    expect(
      BrowserSessionSchema.parse({
        authenticated: false,
        registered: false,
        discordSignInEnabled: true,
      }),
    ).toEqual({
      authenticated: false,
      registered: false,
      discordSignInEnabled: true,
    });
    expect(
      BrowserSessionSchema.safeParse({
        authenticated: false,
        registered: false,
        discordSignInEnabled: "true",
      }).success,
    ).toBe(false);
    const base = { ...registered("me"), discordSignInEnabled: true };
    expect(
      BrowserSessionSchema.parse({
        ...base,
        ownSignInMethods: { emailPassword: false, discordUsername: "new.name" },
      }),
    ).toMatchObject({
      ownSignInMethods: { emailPassword: false, discordUsername: "new.name" },
    });
    const withEmail = {
      emailPassword: true,
      discordUsername: "new.name",
      verifiedEmail: "alice@example.test",
    };
    expect(
      BrowserSessionSchema.parse({ ...base, ownSignInMethods: withEmail }),
    ).toMatchObject({ ownSignInMethods: withEmail });
    const legacy = { emailPassword: true, discordUsername: null };
    expect(
      BrowserSessionSchema.parse({ ...base, ownSignInMethods: legacy }),
    ).toMatchObject({ ownSignInMethods: legacy });
    for (const methods of [
      { ...withEmail, verifiedEmail: "invalid" },
      { ...withEmail, verifiedEmail: null },
      { ...withEmail, emailPassword: false },
      { ...withEmail, otherEmail: "bob@example.test" },
      { emailPassword: false, discordUsername: null },
      { emailPassword: true, discordUsername: " bad " },
      { emailPassword: true, discordUsername: "new.name", discordId: "123" },
      { emailPassword: "true", discordUsername: null },
    ])
      expect(
        BrowserSessionSchema.safeParse({ ...base, ownSignInMethods: methods })
          .success,
      ).toBe(false);
    expect(
      BrowserSessionSchema.safeParse({
        ...base,
        discordSignInEnabled: false,
        ownSignInMethods: { emailPassword: true, discordUsername: null },
      }).success,
    ).toBe(false);
    expect(
      BrowserSessionSchema.parse({
        authenticated: false,
        registered: false,
        discordSignInEnabled: true,
        ownSignInMethods: { emailPassword: true, discordUsername: "other" },
      }),
    ).not.toHaveProperty("ownSignInMethods");
  });
  it("reads a renamed email-free account without changing its identity", () => {
    const before = BrowserSessionSchema.parse({
      authenticated: true,
      registered: true,
      csrfToken,
      user: { id: "stable", displayName: "jordan.okafor" },
    });
    const after = BrowserSessionSchema.parse({
      ...before,
      user: { id: "stable", displayName: "new.name" },
    });
    expect(after).toMatchObject({
      user: { id: "stable", displayName: "new.name" },
    });
    expect(sessionIdentity(after)).toEqual(sessionIdentity(before));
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

describe("unavailable session check projection", () => {
  const first = {
    lastTriedAt: Date.parse("2026-12-04T15:24:00Z"),
    retried: false,
  };
  it("uses the completed check time and distinguishes actual retries", () => {
    expect(unavailableStatus(first, "America/New_York")).toBe(
      "Last tried 10:24 am · tries again every 30 seconds",
    );
    expect(
      unavailableStatus(
        { lastTriedAt: first.lastTriedAt + 60_000, retried: true },
        "America/New_York",
      ),
    ).toBe(
      "Still unavailable · last tried 10:25 am · tries again every 30 seconds",
    );
    expect(unavailableStatus(first, "UTC")).toBe(
      "Last tried 3:24 pm · tries again every 30 seconds",
    );
  });
  it("says 12 at midnight and noon, never 0", () => {
    for (const [time, clock] of [
      ["00:05", "12:05 am"],
      ["12:05", "12:05 pm"],
      ["09:05", "9:05 am"],
    ])
      expect(
        unavailableStatus(
          { lastTriedAt: Date.parse(`2026-12-04T${time}:00Z`), retried: false },
          "UTC",
        ),
      ).toBe(`Last tried ${clock} · tries again every 30 seconds`);
  });
  it("falls back without inventing a time for missing or invalid metadata", () => {
    expect(unavailableStatus()).toBe("Tries again every 30 seconds");
    for (const lastTriedAt of [NaN, Infinity, 9e15]) {
      expect(unavailableStatus({ lastTriedAt, retried: true })).toBe(
        "Tries again every 30 seconds",
      );
    }
  });
  it("only projects metadata on unavailable, keeping other props and action unchanged", () => {
    const go = vi.fn();
    const baseline = signInValues("unavailable", go);
    expect(signInValues("unavailable", go, first)).toEqual({
      ...baseline,
      siUnavailText: unavailableStatus(first),
    });
    for (const screen of [
      "welcome",
      "checking",
      "refused",
      "expired",
    ] as const) {
      expect(signInValues(screen, go, first)).toEqual(signInValues(screen, go));
    }
  });
});
