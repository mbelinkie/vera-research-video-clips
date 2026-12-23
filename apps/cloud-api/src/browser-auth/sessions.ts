import { secret, digestSecret, constantEqual } from "./flow.ts";
import type { IdentityProvider, VerifiedTokens } from "./provider.ts";

export const SESSION_COOKIE = "__Host-vera_session";
export const LOGIN_COOKIE = "__Host-vera_login";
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
  admissionGeneration: number;
  tokens: VerifiedTokens;
  memberEmail: { email: string | null; observedAt: Date };
  csrf: string;
  createdAtMs: number;
  lastSeenMs: number;
  revoked: boolean;
};
export class MemorySessionStore {
  private sessions = new Map<string, ServerSession>();
  private refreshes = new Map<string, Promise<void>>();
  private endListeners = new Set<(sessionKey: string) => void>();
  constructor(
    private readonly provider: IdentityProvider,
    private readonly now: () => number = Date.now,
    private readonly idleMs = 1_800_000,
    private readonly absoluteMs = 28_800_000,
    private readonly cap = 1000,
  ) {}
  /** Called once for every session that stops being usable, however it ends. */
  onEnd(listener: (sessionKey: string) => void): void {
    this.endListeners.add(listener);
  }
  /** Every removal goes through here, so nothing can end silently. */
  private end(key: string, session: ServerSession) {
    session.revoked = true;
    if (this.sessions.get(key) !== session) return;
    this.sessions.delete(key);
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
    const key = id && digestSecret(id);
    const session = key ? this.sessions.get(key) : undefined;
    return key && session && !this.expired(session, this.now())
      ? { key, lastMomentMs: this.lastMomentMs(session) }
      : undefined;
  }
  /** An edit on an open live connection is activity, like any request (#287). */
  touch(session: ServerSession): void {
    if (!this.expired(session, this.now())) session.lastSeenMs = this.now();
  }
  /** The last moment this session could be used, even if it stays active. */
  lastMomentMs(session: ServerSession): number {
    return session.createdAtMs + this.absoluteMs;
  }
  create(
    tokens: VerifiedTokens,
    observedAtMs = this.now(),
    admissionGeneration = 0,
  ): { id: string; session: ServerSession } {
    const time = this.now();
    for (const [key, session] of this.sessions)
      if (session.revoked || this.expired(session, time))
        this.end(key, session);
    if (this.sessions.size >= this.cap)
      throw new Error("Too many active sessions");
    const id = secret();
    let memberEmail = {
      email: tokens.verifiedEmail ?? null,
      observedAt: new Date(observedAtMs),
    };
    const sameSubject = [...this.sessions.values()].filter(
      (session) =>
        session.subject === tokens.subject &&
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
      subject: tokens.subject,
      admissionGeneration,
      tokens,
      memberEmail,
      csrf: secret(),
      createdAtMs: time,
      lastSeenMs: time,
      revoked: false,
    };
    this.sessions.set(digestSecret(id), session);
    return { id, session };
  }
  private expired(session: ServerSession, nowMs: number) {
    return (
      session.revoked ||
      nowMs >= session.createdAtMs + this.absoluteMs ||
      nowMs >= session.lastSeenMs + this.idleMs
    );
  }
  async get(
    id: string | undefined,
    touch = true,
    admitted?: (session: ServerSession) => Promise<boolean>,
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
    if (session.tokens.expiresAtMs <= this.now() + 30_000) {
      let ongoing = this.refreshes.get(key);
      if (!ongoing) {
        ongoing = (async () => {
          const updated = await this.provider.refresh(
            session.tokens.refreshToken,
            session.subject,
          );
          if (
            updated.subject !== session.subject ||
            updated.expiresAtMs <= this.now()
          )
            throw new Error("Invalid refreshed identity");
          if (this.sessions.get(key) !== session || session.revoked)
            throw new Error("Session revoked");
          session.tokens = updated;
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
      } catch {
        this.end(key, session);
        return undefined;
      }
    }
    if (admitted && !(await admitted(session))) return undefined;
    if (this.sessions.get(key) !== session || this.expired(session, this.now()))
      return undefined;
    if (touch) session.lastSeenMs = this.now();
    return session;
  }
  /** Local revocation is synchronous. Provider-wide sign-out is a separate
   * operator step, and must never delay or be mistaken for local refusal. */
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
    try {
      await this.provider.revoke(session.tokens.refreshToken);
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
