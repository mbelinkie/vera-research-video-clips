import { z } from "zod";
import {
  PlannedDowntimeNoticeSchema,
  type PlannedDowntimeProjection,
} from "@research-video/contracts";
import type { LiftedVeraSigninProps } from "./lifted/vera-signin.generated.tsx";

const downtime = z
  .object({
    canManage: z.boolean(),
    notice: PlannedDowntimeNoticeSchema.nullable(),
    unavailable: z.literal(true).optional(),
  })
  .transform(({ unavailable, ...projection }): PlannedDowntimeProjection =>
    unavailable ? { ...projection, unavailable } : projection,
  );
export const BrowserSessionSchema = z.union([
  z.object({ authenticated: z.literal(false), registered: z.literal(false) }),
  z.object({
    authenticated: z.literal(true),
    registered: z.literal(false),
    csrfToken: z.string().regex(/^[\w-]{43}$/u),
    user: z.null(),
  }),
  z.object({
    authenticated: z.literal(true),
    registered: z.literal(true),
    csrfToken: z.string().regex(/^[\w-]{43}$/u),
    user: z.object({ id: z.string().min(1), displayName: z.string() }),
    plannedDowntime: downtime.optional(),
  }),
]);
export type AccountScreen =
  "checking" | "welcome" | "refused" | "expired" | "unavailable";
export type AccountSession = z.infer<typeof BrowserSessionSchema>;
export type AccountFailure = "expired" | "unavailable";

export function sessionIdentity(
  session: AccountSession | undefined,
): string | undefined {
  return session?.authenticated
    ? JSON.stringify([session.csrfToken, session.user?.id ?? null])
    : undefined;
}

export function signedOutScreen(
  knownSession: boolean,
  previous: AccountScreen,
): AccountScreen {
  return knownSession || previous === "expired"
    ? "expired"
    : previous === "refused"
      ? "refused"
      : "welcome";
}

/** A generation belongs to one admission, not just a display name or project. */
export class AccountScope {
  private generation = 0;
  private identity: string | undefined;
  capture() {
    return this.generation;
  }
  current(generation: number) {
    return generation === this.generation;
  }
  replace(next: string | undefined) {
    if (next === this.identity) return false;
    this.identity = next;
    this.generation++;
    return true;
  }
  invalidate() {
    this.identity = undefined;
    this.generation++;
  }
}

export function signInValues(
  screen: AccountScreen,
  go: () => void,
): LiftedVeraSigninProps {
  const welcome = [
    "Sign in to VERA",
    "VERA is where your team researches and writes its videos.",
    "Sign in",
    "Accounts are by invitation. You’ll sign in on Amazon’s secure page, then come straight back here.",
  ];
  const [siTitle, siBody, siBtn, siFoot] =
    screen === "refused"
      ? [
          "Sign-in didn’t finish",
          "Sign-in could not be completed. If you expected access, ask the person who invited you.",
          "Try again",
          "",
        ]
      : screen === "expired"
        ? [
            "Your session has ended",
            "Sign in again to continue.",
            "Sign in again",
            "",
          ]
        : screen === "unavailable"
          ? [
              "VERA is unavailable",
              "The computer VERA runs on may be asleep or offline. This page checks again by itself, so you can leave it open.",
              "Try now",
              "",
            ]
          : welcome;
  return {
    siAdminOut: false,
    siTitle,
    siBody,
    siBtn,
    siFoot,
    siBtnOn: screen !== "checking",
    siGo: go,
    siChecking: screen === "checking",
    siUnavail: screen === "unavailable",
    siUnavailText: "Tries again every 30 seconds",
    siFootOn: Boolean(siFoot),
  };
}
