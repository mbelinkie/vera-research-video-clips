import { secret, digestSecret, constantEqual } from "./flow.ts";
import {
  RefreshRefusedError,
  type IdentityProvider,
  type VerifiedTokens,
} from "./provider.ts";
import type { AuthenticatedActor } from "@research-video/contracts";
import type { SessionVault } from "./session-vault.ts";
import { usageLimits } from "../usage-limits.ts";

export const SESSION_COOKIE = "__Host-vera_session";
const LEGACY_LOGIN_COOKIE = "__Host-vera_login";
const LOGIN_COOKIE_PREFIX = `${LEGACY_LOGIN_COOKIE}_`;
/** The state selects the cookie; its independent value still proves browser binding. */
export const loginCookieName = (state: string) =>
  LOGIN_COOKIE_PREFIX + digestSecret(state);

/** Unfinished sign-ins one browser may hold. Each adds about 130 bytes to every
 * request, and readCookie refuses an oversized header, session included. */
export const MAX_PENDING_LOGINS = 8;

/** Names only, in the order the browser sent them, which is oldest first. An
 * oversized header is still read, so that a crowded browser can recover. */
function pendingLoginCookies(header: string | undefined): string[] {
  const names = (header ?? "")
    .split(";")
    .map((part) => part.trim().split("=", 1)[0]!)
    .filter((name) => /^__Host-vera_login_[a-f0-9]{64}$/u.test(name));
  return [...new Set(names)];
}

/** The oldest bindings to drop so that one more sign-in fits the limit. */
export const surplusLoginCookies = (header: string | undefined): string[] =>
  pendingLoginCookies(header).slice(0, 1 - MAX_PENDING_LOGINS);

/** Logout clears all pending browser bindings, including the pre-upgrade name. */
export const loginCookieNames = (header: string | undefined): string[] => [
  LEGACY_LOGIN_COOKIE,
  ...pendingLoginCookies(header),
];
const cookieFlags = "Path=/; Secure; HttpOnly; SameSite=Lax";
export const cookieHeader = (
  name: string,
  value: string,
  maxAgeSeconds?: number,
) =>
  `${name}=${value}; ${cookieFlags}${maxAgeSeconds === undefined ? "" : `; Max-Age=${maxAgeSeconds}`}`;
export const clearCookie = (name: string) => cookieHeader(name, "", 0);

/** Duplicate cookie values (including an empty first cookie) always fail closed. */
export function readCookie(
  header: string | undefined,
  name: string,
): string | undefined {
  if (!header || header.length > 8192) return undefined;
  const values = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`));
  if (values.length !== 1) return undefined;
  const value = values[0]!.slice(name.length + 1);
  return /^[A-Za-z0-9_-]{43}$/u.test(value) ? value : undefined;
}
export type ServerSession = {
  subject: string;
  canonicalUserId?: string;
  discordObservationPendingAtMs?: number;
  admissionGeneration: number;
  tokens: VerifiedTokens;
  memberEmail: { email: string | null; observedAt: Date };
  csrf: string;
  createdAtMs: number;
  lastSeenMs: number;
  revoked: boolean;
};
/** How long a browser stays signed in, matching the Cognito refresh token. */
export const SIGNED_IN_MS = 30 * 86_400_000;
const unavailable = () =>
  Object.assign(
    new Error("VERA could not check your sign-in. Try again in a moment."),
    { statusCode: 503, code: "signin_unavailable" },
  );
/** Sessions are answered from memory. A vault, when given, only carries them
 * over a restart. */
export class MemorySessionStore {
  private sessions = new Map<string, ServerSession>();
  private refreshes = new Map<string, Promise<void>>();
  private endListeners = new Set<(sessionKey: string) => void>();
  constructor(
    private readonly provider: IdentityProvider,
    private readonly now: () => number = Date.now,
    private readonly idleMs = SIGNED_IN_MS,
    private readonly absoluteMs = SIGNED_IN_MS,
    private readonly cap = 1000,
    private readonly vault?: SessionVault,
    private readonly perAccount = usageLimits.signIn.sessionsPerAccount,
    private readonly discordProvider?: IdentityProvider,
  ) {
    let discardedDiscord = false;
    for (const { key, memberEmail, ...stored } of vault?.load() ?? []) {
      const session: ServerSession = {
        ...stored,
        memberEmail: {
          email: memberEmail.email,
          observedAt: new Date(memberEmail.observedAtMs),
        },
        revoked: false,
      };
      if (this.validIdentity(session) && !this.expired(session, this.now()))
        this.sessions.set(key, session);
      else if (session.tokens.provider === "discord") discardedDiscord = true;
    }
    if (discardedDiscord) this.changed();
  }
  private providerFor(tokens: VerifiedTokens) {
    return tokens.provider === "discord" ? this.discordProvider : this.provider;
  }
  private validIdentity(session: ServerSession) {
    return session.tokens.provider === "discord"
      ? Boolean(
          this.discordProvider &&
          session.canonicalUserId &&
          session.tokens.subject.startsWith("discord:") &&
          (session.subject === session.tokens.subject ||
            session.subject.startsWith("cognito:")) &&
          session.memberEmail.email === null,
        )
      : session.tokens.subject.startsWith("cognito:") &&
          session.tokens.subject === session.subject &&
          !session.canonicalUserId &&
          session.discordObservationPendingAtMs === undefined;
  }
  private unsaved = false;
  private saving: Promise<void> | undefined;
  private savedAtMs = 0;
  private changed() {
    if (!this.vault) return;
    this.unsaved = true;
    this.saving ??= this.saveAll(this.vault);
  }
  private async saveAll(vault: SessionVault) {
    while (this.unsaved) {
      this.unsaved = false;
      this.savedAtMs = this.now();
      await vault.save(
        [...this.sessions].map(([key, session]) => ({
          key,
          subject: session.subject,
          ...(session.canonicalUserId
            ? { canonicalUserId: session.canonicalUserId }
            : {}),
          ...(session.discordObservationPendingAtMs !== undefined
            ? {
                discordObservationPendingAtMs:
                  session.discordObservationPendingAtMs,
              }
            : {}),
          admissionGeneration: session.admissionGeneration,
          tokens: session.tokens,
          memberEmail: {
            email: session.memberEmail.email,
            observedAtMs: session.memberEmail.observedAt.getTime(),
          },
          csrf: session.csrf,
          createdAtMs: session.createdAtMs,
          lastSeenMs: session.lastSeenMs,
        })),
      );
    }
    this.saving = undefined;
  }
  /** Resolves once every change so far would survive a restart. */
  async flush(): Promise<void> {
    await this.saving;
  }
  /** Called once for every session that stops being usable, however it ends. */
  onEnd(listener: (sessionKey: string) => void): void {
    this.endListeners.add(listener);
  }
  /** Every removal goes through here, so nothing can end silently. */
  private end(key: string, session: ServerSession) {
    session.revoked = true;
    if (this.sessions.get(key) !== session) return;
    this.sessions.delete(key);
    this.changed();
    for (const listener of this.endListeners) {
      try {
        listener(key);
      } catch {
        // Ending a session can never fail because of who is listening.
      }
    }
  }
  /** Memory only: no account check, token refresh or activity (#287). */
  known(id: string | undefined) {
    const session = this.held(id);
    return id && session
      ? {
          key: digestSecret(id),
          subject: session.subject,
          csrf: session.csrf,
          lastMomentMs: this.lastMomentMs(session),
        }
      : undefined;
  }
  /** An edit on an open live connection is activity, like any request (#287). */
  touch(session: ServerSession): void {
    if (this.expired(session, this.now())) return;
    session.lastSeenMs = this.now();
    // Activity alone is saved rarely. An older saved time can only end a
    // sign-in sooner, never later.
    if (session.lastSeenMs - this.savedAtMs >= this.idleMs / 24) this.changed();
  }
  /** The last moment this session could be used, even if it stays active. */
  lastMomentMs(session: ServerSession): number {
    return session.createdAtMs + this.absoluteMs;
  }
  create(
    tokens: VerifiedTokens,
    observedAtMs = this.now(),
    admissionGeneration = 0,
    actor?: AuthenticatedActor,
  ): { id: string; session: ServerSession } {
    const time = this.now();
    const discord = tokens.provider === "discord";
    if (
      discord
        ? !actor ||
          !this.discordProvider ||
          !tokens.subject.startsWith("discord:") ||
          (actor.externalSubject !== tokens.subject &&
            !actor.externalSubject.startsWith("cognito:"))
        : actor !== undefined || !tokens.subject.startsWith("cognito:")
    )
      throw new Error("Invalid session identity");
    const subject = actor?.externalSubject ?? tokens.subject;
    for (const [key, session] of this.sessions)
      if (session.revoked || this.expired(session, time))
        this.end(key, session);
    // One account signing in repeatedly replaces its own oldest browsers. It
    // must not fill the capacity that everyone shares.
    const own = [...this.sessions]
      .filter(([, session]) => session.subject === subject)
      .sort(([, a], [, b]) => a.lastSeenMs - b.lastSeenMs);
    for (const [key, session] of own.slice(
      0,
      Math.max(0, own.length - this.perAccount + 1),
    )) {
      this.end(key, session);
      void this.providerFor(session.tokens)
        ?.revoke(session.tokens.refreshToken)
        .catch(() => undefined);
    }
    if (this.sessions.size >= this.cap)
      throw new Error("Too many active sessions");
    const id = secret();
    let memberEmail = {
      email: discord ? null : (tokens.verifiedEmail ?? null),
      observedAt: new Date(observedAtMs),
    };
    const sameSubject = [...this.sessions.values()].filter(
      (session) =>
        !discord &&
        session.tokens.provider !== "discord" &&
        session.subject === subject &&
        session.admissionGeneration === admissionGeneration,
    );
    // A new login may supersede evidence held by another browser that has
    // signed in but hasn't created a profile yet.
    for (const session of sameSubject) {
      const prior = session.memberEmail;
      if (prior.observedAt > memberEmail.observedAt) memberEmail = prior;
      else if (
        prior.observedAt.getTime() === memberEmail.observedAt.getTime() &&
        prior.email !== memberEmail.email
      ) {
        memberEmail = { email: null, observedAt: memberEmail.observedAt };
      }
    }
    for (const session of sameSubject) session.memberEmail = memberEmail;
    const session: ServerSession = {
      subject,
      ...(actor ? { canonicalUserId: actor.userId } : {}),
      admissionGeneration,
      tokens,
      memberEmail,
      csrf: secret(),
      createdAtMs: time,
      lastSeenMs: time,
      revoked: false,
    };
    this.sessions.set(digestSecret(id), session);
    this.changed();
    return { id, session };
  }
  private expired(session: ServerSession, nowMs: number) {
    return (
      session.revoked ||
      nowMs >= session.createdAtMs + this.absoluteMs ||
      nowMs >= session.lastSeenMs + this.idleMs
    );
  }
  /** The session a cookie names, without asking anyone whether it may still be
   * used. It proves which browser is signing out and must never grant access. */
  held(id: string | undefined): ServerSession | undefined {
    const session = id ? this.sessions.get(digestSecret(id)) : undefined;
    return session && !this.expired(session, this.now()) ? session : undefined;
  }
  async get(
    id: string | undefined,
    touch = true,
    admitted?: (session: ServerSession) => Promise<boolean>,
    observeRefresh?: (
      session: ServerSession,
      tokens: VerifiedTokens,
      observedAtMs: number,
    ) => Promise<void>,
  ): Promise<ServerSession | undefined> {
    if (!id || !/^[\w-]{43}$/u.test(id)) return undefined;
    const key = digestSecret(id);
    const session = this.sessions.get(key);
    if (!session) return undefined;
    if (this.expired(session, this.now())) {
      this.end(key, session);
      return undefined;
    }
    if (admitted && !(await admitted(session))) return undefined;
    if (this.sessions.get(key) !== session || this.expired(session, this.now()))
      return undefined;
    if (
      this.refreshes.has(key) ||
      session.tokens.expiresAtMs <= this.now() + 30_000
    ) {
      let ongoing = this.refreshes.get(key);
      if (!ongoing) {
        ongoing = (async () => {
          const provider = this.providerFor(session.tokens);
          if (!provider) throw new RefreshRefusedError();
          const observedAtMs = this.now();
          const updated = await provider.refresh(
            session.tokens.refreshToken,
            session.tokens.subject,
          );
          if (
            updated.subject !== session.tokens.subject ||
            (updated.provider ?? "cognito") !==
              (session.tokens.provider ?? "cognito") ||
            updated.expiresAtMs <= this.now()
          )
            throw new RefreshRefusedError("Invalid refreshed identity");
          if (this.sessions.get(key) !== session || session.revoked) {
            // A rotating Discord refresh may have completed after local
            // logout. Never keep that credential or revive the session.
            if (updated.provider === "discord")
              void provider.revoke(updated.refreshToken).catch(() => undefined);
            throw new RefreshRefusedError("Session revoked");
          }
          session.tokens = updated;
          if (updated.provider === "discord")
            session.discordObservationPendingAtMs = observedAtMs;
          this.changed();
          if (updated.provider === "discord") await this.flush();
        })();
        this.refreshes.set(key, ongoing);
        void ongoing
          .finally(() => {
            if (this.refreshes.get(key) === ongoing) this.refreshes.delete(key);
          })
          .catch(() => undefined);
      }
      try {
        await ongoing;
      } catch (error) {
        if (this.sessions.get(key) !== session || session.revoked)
          return undefined;
        // A dropped connection must not sign anyone out. Nothing is granted
        // either: this request fails and the next one asks again.
        if (!(error instanceof RefreshRefusedError)) throw unavailable();
        this.end(key, session);
        return undefined;
      }
    }
    if (admitted && !(await admitted(session))) return undefined;
    if (this.sessions.get(key) !== session || this.expired(session, this.now()))
      return undefined;
    if (observeRefresh && session.discordObservationPendingAtMs !== undefined) {
      const at = session.discordObservationPendingAtMs;
      const tokens = session.tokens;
      await observeRefresh(session, tokens, at);
      if (
        session.tokens === tokens &&
        session.discordObservationPendingAtMs === at
      ) {
        delete session.discordObservationPendingAtMs;
        this.changed();
      }
      if (admitted && !(await admitted(session))) return undefined;
      if (
        this.sessions.get(key) !== session ||
        this.expired(session, this.now())
      )
        return undefined;
    }
    if (touch) this.touch(session);
    return session;
  }
  /** Local revocation is synchronous. Provider-wide sign-out is a separate
   * operator step, and must never delay or be mistaken for local refusal.
   * A crash before the save cannot undo it: the catalog's newer admission
   * generation refuses the old session too. */
  invalidateSubject(subject: string, beforeGeneration: number) {
    for (const [key, session] of this.sessions) {
      if (
        session.subject === subject &&
        session.admissionGeneration < beforeGeneration
      ) {
        this.end(key, session);
      }
    }
  }
  async invalidate(id: string | undefined) {
    if (!id) return;
    const session = this.sessions.get(digestSecret(id));
    if (!session) return;
    this.end(digestSecret(id), session);
    await this.flush();
    try {
      await this.providerFor(session.tokens)?.revoke(
        session.tokens.refreshToken,
      );
    } catch {
      /* Local logout is final even if remote revocation fails. */
    }
  }
  verifyCsrf(session: ServerSession, supplied: unknown): boolean {
    return (
      typeof supplied === "string" &&
      constantEqual(digestSecret(session.csrf), digestSecret(supplied))
    );
  }
}
