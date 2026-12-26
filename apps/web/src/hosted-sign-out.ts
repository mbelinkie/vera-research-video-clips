import type { AccountFailure } from "./account-state.ts";

/** Only a fresh, validated session reply can settle an uncertain logout. */
export function confirmsPendingSignOut(
  pending: boolean,
  session: { authenticated: boolean },
): boolean {
  return pending && !session.authenticated;
}

type SignOutAttempt = {
  request(onUnavailable: (reason?: AccountFailure) => void): Promise<Response>;
  isCurrent(): boolean;
  loseSession(reason?: AccountFailure): void;
  failAccount(
    reason: AccountFailure,
    failedSessionCheckAt?: number,
    keepDraft?: boolean,
  ): void;
  discardDrafts(): void;
  confirmed(logoutUrl: string): void;
};

/** Handle the logout request without allowing a stale response to end a new session. */
export async function requestHostedSignOut({
  request,
  isCurrent,
  loseSession,
  failAccount,
  discardDrafts,
  confirmed,
}: SignOutAttempt) {
  try {
    const response = await request((reason) => {
      if (isCurrent()) loseSession(reason);
    });
    const result = (await response.json()) as { logoutUrl?: string };
    if (!isCurrent()) return;
    if (
      !response.ok ||
      typeof result?.logoutUrl !== "string" ||
      !result.logoutUrl
    )
      throw new Error();
    discardDrafts();
    confirmed(result.logoutUrl);
  } catch {
    // No confirmed sign-out: quarantine exactly as for any other outage.
    if (isCurrent()) failAccount("unavailable");
  }
}
