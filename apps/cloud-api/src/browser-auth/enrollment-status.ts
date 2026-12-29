import { randomUUID } from "node:crypto";
import { digestSecret, secret } from "./flow.ts";

export const ENROLLMENT_STATUS_COOKIE = "__Host-vera_enrollment_status";
export const ENROLLMENT_STATUS_SECONDS = 7 * 24 * 60 * 60;

export type EnrollmentStatusSource = Readonly<{
  kind: "invitation" | "discord_request";
  id: string;
  subject: string;
}>;

type Entry = Readonly<{
  selector: string;
  source: EnrollmentStatusSource;
  expires: number;
}>;

/** A status-only credential, never a browser session or a capture key.
 * Issuance is restricted to the verified OAuth continuation. The public
 * selector is useless without the separate HttpOnly browser credential.
 * A process restart invalidates these credentials; fresh sign-in remains
 * the recovery path. */
export class MemoryEnrollmentStatusStore {
  private readonly entries = new Map<string, Entry>();
  constructor(
    private readonly now = Date.now,
    private readonly cap = 1000,
  ) {}

  revoke(credential: string | undefined) {
    if (credential) this.entries.delete(digestSecret(credential));
  }

  issue(source: EnrollmentStatusSource, previous: string | undefined) {
    this.revoke(previous);
    const now = this.now();
    for (const [digest, entry] of this.entries)
      if (entry.expires <= now) this.entries.delete(digest);
    // An exhausted status cache must not undo successful admission.
    if (this.entries.size >= this.cap) return undefined;
    const credential = secret();
    const selector = randomUUID();
    this.entries.set(digestSecret(credential), {
      selector,
      source: { ...source },
      expires: now + ENROLLMENT_STATUS_SECONDS * 1000,
    });
    return { credential, selector };
  }

  lookup(credential: string | undefined, selector: string) {
    if (!credential) return undefined;
    const digest = digestSecret(credential);
    const entry = this.entries.get(digest);
    if (!entry) return undefined;
    if (entry.expires <= this.now()) {
      this.entries.delete(digest);
      return undefined;
    }
    return entry.selector === selector ? entry.source : undefined;
  }
}
