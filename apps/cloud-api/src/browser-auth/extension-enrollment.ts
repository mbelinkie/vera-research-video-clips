import { digestSecret, secret } from "./flow.ts";
import {
  ENROLLMENT_STATUS_SECONDS,
  type EnrollmentStatusSource,
} from "./enrollment-status.ts";

export type ExtensionEnrollmentSource =
  | EnrollmentStatusSource
  | Readonly<{
      kind: "email_invitation";
      id: string;
      email: string;
    }>;

type Entry = {
  origin: string;
  expires: number;
  handoffDigest?: string;
  source?: ExtensionEnrollmentSource;
};

/** Independent of browser sessions and capture credentials. The extension
 * generates its own key; only its digest and one-use handoff reach the page.
 * No entry is bound until the trusted enrollment route verifies a receipt.
 * Restart, expiry and explicit cancellation invalidate the whole scope. */
export class MemoryExtensionEnrollmentStore {
  private readonly entries = new Map<string, Entry>();
  constructor(
    private readonly now = Date.now,
    private readonly cap = 1000,
  ) {}

  start(origin: string, digest: string) {
    const now = this.now();
    for (const [key, entry] of this.entries)
      if (entry.expires <= now) this.entries.delete(key);
    if (this.entries.has(digest) || this.entries.size >= this.cap)
      return undefined;
    const handoff = secret();
    this.entries.set(digest, {
      origin,
      handoffDigest: digestSecret(handoff),
      expires: now + 5 * 60_000,
    });
    return handoff;
  }

  bind(handoff: string, source: ExtensionEnrollmentSource) {
    const digest = digestSecret(handoff);
    const now = this.now();
    for (const entry of this.entries.values()) {
      if (
        entry.handoffDigest !== digest ||
        entry.expires <= now ||
        entry.source
      )
        continue;
      delete entry.handoffDigest;
      entry.source = { ...source };
      entry.expires = now + ENROLLMENT_STATUS_SECONDS * 1000;
      return true;
    }
    return false;
  }

  lookup(
    origin: string,
    digest: string,
  ): ExtensionEnrollmentSource | "pending" | undefined {
    const entry = this.entries.get(digest);
    if (!entry) return undefined;
    if (entry.expires <= this.now()) {
      this.entries.delete(digest);
      return undefined;
    }
    if (entry.origin !== origin) return undefined;
    return entry.source ?? "pending";
  }

  revoke(origin: string, digest: string) {
    if (this.entries.get(digest)?.origin === origin)
      this.entries.delete(digest);
  }

  consume(origin: string, digest: string, source: ExtensionEnrollmentSource) {
    if (this.lookup(origin, digest) !== source) return false;
    this.revoke(origin, digest);
    return true;
  }
}
