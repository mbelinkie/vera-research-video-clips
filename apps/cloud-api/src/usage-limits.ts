/**
 * Every per-person and per-project usage number for the hosted service (#278).
 * They are abuse ceilings, set far above ordinary research. Change them here.
 */
export const usageLimits = {
  signIn: {
    /** New sign-ins one Cloudflare Access identity may start per window. */
    perIdentity: 15,
    windowMs: 5 * 60_000,
    /** Browsers one account may keep signed in. The oldest is signed out. */
    sessionsPerAccount: 20,
  },
};

type Entry = { startedAt: number; at: number; amount: number };

/**
 * Bounded rolling window kept in memory. Only admitted amounts are recorded,
 * so retrying while refused never extends the wait, and a key never holds
 * more than `buckets` entries.
 */
export class RollingLimit {
  private readonly keys = new Map<string, Entry[]>();
  private nextSweep = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
    private readonly buckets = 60,
  ) {}

  private live(key: string, at: number): Entry[] {
    const entries = (this.keys.get(key) ?? []).filter(
      (entry) => entry.at + this.windowMs > at,
    );
    if (entries.length) this.keys.set(key, entries);
    else this.keys.delete(key);
    return entries;
  }

  /** Milliseconds until `amount` would fit, or 0 when it fits now. */
  waitMs(key: string, amount = 1): number {
    const at = this.now();
    if (at >= this.nextSweep) {
      this.nextSweep = at + this.windowMs;
      for (const known of [...this.keys.keys()]) this.live(known, at);
    }
    const entries = this.live(key, at);
    let used = entries.reduce((sum, entry) => sum + entry.amount, 0);
    if (used + amount <= this.limit) return 0;
    for (const entry of entries) {
      used -= entry.amount;
      if (used + amount <= this.limit) return entry.at + this.windowMs - at;
    }
    return this.windowMs;
  }

  /** Records without checking. Callers check every limit first, then add. */
  add(key: string, amount = 1): void {
    if (amount <= 0) return;
    const at = this.now();
    const entries = this.live(key, at);
    const last = entries.at(-1);
    // A slice expires with its newest amount: slightly late, never early.
    if (last && at - last.startedAt < this.windowMs / this.buckets) {
      last.at = at;
      last.amount += amount;
      return;
    }
    entries.push({ startedAt: at, at, amount });
    this.keys.set(key, entries);
  }

  /** Checks and records together. Returns the wait when refused, else 0. */
  take(key: string, amount = 1): number {
    const wait = this.waitMs(key, amount);
    if (wait === 0) this.add(key, amount);
    return wait;
  }
}

/** "about 3 minutes", for a refusal someone can act on. */
export function describeWait(waitMs: number): string {
  const minutes = Math.ceil(waitMs / 60_000);
  if (minutes <= 1) return "a minute";
  if (minutes < 90) return `about ${minutes} minutes`;
  return `about ${Math.ceil(minutes / 60)} hours`;
}
