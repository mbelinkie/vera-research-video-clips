import { z } from "zod";
import {
  PlannedDowntimeNoticeSchema,
  OwnSignInMethodsSchema,
  type PlannedDowntimeProjection,
} from "@research-video/contracts";
import {
  discordFailureMessage,
  type DiscordFailure,
} from "./discord-account-values.ts";
import type { LiftedVeraSigninProps } from "./lifted/vera-signin.generated.tsx";

const downtime = z
  .object({
    canManage: z.boolean(),
    notice: PlannedDowntimeNoticeSchema.nullable(),
    unavailable: z.literal(true).optional(),
    dismissedRevision: z.string().optional(),
  })
  .transform(
    ({
      unavailable,
      dismissedRevision,
      ...projection
    }): PlannedDowntimeProjection => ({
      ...projection,
      ...(unavailable ? { unavailable } : {}),
      ...(dismissedRevision ? { dismissedRevision } : {}),
    }),
  );
export const BrowserSessionSchema = z
  .union([
    z.object({
      authenticated: z.literal(false),
      registered: z.literal(false),
      discordSignInEnabled: z.boolean().optional(),
    }),
    z.object({
      authenticated: z.literal(true),
      registered: z.literal(false),
      discordSignInEnabled: z.boolean().optional(),
      csrfToken: z.string().regex(/^[\w-]{43}$/u),
      user: z.null(),
    }),
    z.object({
      authenticated: z.literal(true),
      registered: z.literal(true),
      discordSignInEnabled: z.boolean().optional(),
      ownSignInMethods: OwnSignInMethodsSchema.optional(),
      csrfToken: z.string().regex(/^[\w-]{43}$/u),
      user: z.object({ id: z.string().min(1), displayName: z.string() }),
      canStartProjects: z.boolean().optional(),
      plannedDowntime: downtime.optional(),
      authoringAvailable: z.boolean().optional(),
      /** Verified named outside access, not an owner session or a project grant. */
      namedAuthoringAccess: z.literal(true).optional(),
      /** Authoring is closed to this person for now (#306). */
      authoringGated: z.boolean().optional(),
      /** This server checks released videos for new YouTube comments (#981). */
      youtubeComments: z.literal(true).optional(),
    }),
  ])
  .refine(
    (session) =>
      !session.authenticated ||
      !session.registered ||
      session.ownSignInMethods === undefined ||
      session.discordSignInEnabled === true,
  );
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

export function formatClockTime(
  time: Date | number,
  timeZone?: string,
): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    ...(timeZone ? { timeZone } : {}),
  }).formatToParts(time);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("hour")}:${part("minute")} ${part("dayPeriod").toLowerCase()}`;
}

/** Metadata from a completed, active session read that failed. */
export type UnavailableCheck = { lastTriedAt: number; retried: boolean };

export function unavailableStatus(
  check?: UnavailableCheck,
  timeZone?: string,
): string {
  if (!check || !Number.isFinite(new Date(check.lastTriedAt).getTime()))
    return "Tries again every 30 seconds";
  const clock = formatClockTime(check.lastTriedAt, timeZone);
  return check.retried
    ? `Still unavailable · last tried ${clock} · tries again every 30 seconds`
    : `Last tried ${clock} · tries again every 30 seconds`;
}

export function signInValues(
  screen: AccountScreen,
  go: () => void,
  check?: UnavailableCheck,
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
    siUnavailText: unavailableStatus(
      screen === "unavailable" ? check : undefined,
    ),
    siFootOn: Boolean(siFoot),
  };
}

/** A provider result is presentation only and belongs to the session read
 * that accepted it, never another cookie/account. */
export type DiscordResultNotice = {
  identity: string | undefined;
  message: string;
  linked: boolean;
};

export function discordSignInAvailable(
  session: AccountSession | undefined,
  ownerEntry: boolean,
): boolean {
  return !ownerEntry && session?.discordSignInEnabled === true;
}

export function discordResultNotice(
  session: AccountSession,
  ownerEntry: boolean,
  incoming: DiscordFailure | "discord_linked" | undefined,
  previous: DiscordResultNotice | undefined,
): DiscordResultNotice | undefined {
  if (!discordSignInAvailable(session, ownerEntry)) return;
  if (session.authenticated && !session.registered) return;
  const identity = sessionIdentity(session);
  const connected =
    session.authenticated &&
    session.registered &&
    Boolean(session.ownSignInMethods?.discordUsername);
  if (incoming === "discord_linked") {
    // A URL cannot establish a connection, nor prove a new link took place.
    if (!connected) return;
    return { identity, message: "Discord is connected.", linked: true };
  }
  if (incoming)
    return {
      identity,
      message: discordFailureMessage(incoming),
      linked: false,
    };
  if (
    previous?.identity === identity &&
    previous &&
    (!previous.linked || connected)
  )
    return previous;
}

/** Use only on the hosted sign-in screen after a successful server read. */
export function showDiscordChoice(
  enabled: boolean,
  screen: AccountScreen,
  ownerEntry: boolean,
): boolean {
  return (
    enabled && !ownerEntry && screen !== "checking" && screen !== "unavailable"
  );
}

export function hostedLoginUrl(
  provider: "email" | "discord",
  returnTo: string,
) {
  return (
    "/cloud-api/auth/" +
    (provider === "discord" ? "discord/login" : "login") +
    "?returnTo=" +
    encodeURIComponent(returnTo)
  );
}
