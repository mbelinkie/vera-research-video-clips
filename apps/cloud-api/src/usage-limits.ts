/**
 * Every per-person and per-project usage number for the hosted service (#278).
 * They are abuse ceilings, set far above ordinary research. Change them here.
 *
 * A project always gets more than a person, so no single member can use up a
 * project's share. Counters live in memory and restart with the API. The disk
 * guard (PILOT_DISK_PAUSE_BELOW_MB) stays the final stop.
 */
export const usageLimits = {
  signIn: {
    /** New sign-ins per network (or verified legacy Access identity). */
    perIdentity: 15,
    /** Public sign-ins across all networks, below pending-store capacity. */
    total: 120,
    windowMs: 5 * 60_000,
    /** Browsers one account may keep signed in. The oldest is signed out. */
    sessionsPerAccount: 20,
  },
  pairing: { perNetwork: 12, total: 128, windowMs: 5 * 60_000 },
  /** Separate running places before the shared maintenance lock. */
  ingress: { access: 2, signOut: 2 },
  writes: {
    /** Saves, uploads and other changes started per window. */
    count: { perPerson: 600, perProject: 2_400, windowMs: 5 * 60_000 },
    /** Bytes sent, or stored if that is more: 4 GiB and 10 GiB a day. */
    bytes: {
      perPerson: 4 * 1024 ** 3,
      perProject: 10 * 1024 ** 3,
      windowMs: 24 * 60 * 60_000,
    },
    /**
     * Requests still running at one moment, including shared catalog reads.
     * A full 30-row Research page peaked at 36 concurrent reads (#1052).
     */
    inFlight: { perPerson: 48, perProject: 60 },
    /**
     * Requests that wait for one of those places instead of being
     * refused (#890). A browser sends at most about 100 at once to one address,
     * so opening pages, several tabs included, is never refused.
     */
    waiting: { perPerson: 100 },
    /** Live edits and session-checking messages: 20 a second over all tabs. */
    typing: { perPerson: 40, windowMs: 2_000 },
  },
  /**
   * Costly image, audio, PDF and capture work running at once, for each kind.
   * One person, or one project, always leaves room in the total for another.
   */
  media: { perPerson: 2, perProject: 3, total: 4 },
  /** Long pages from Chrome (#904). Each can hold about 40 MB while saving. */
  savedPages: { perPerson: 1, perProject: 2, total: 3 },
};
export type WriteLimits = typeof usageLimits.writes;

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

/**
 * Admission to both public ceilings is synchronous. Check global first so
 * refused traffic cannot grow the network map or consume another allowance.
 */
export class PublicWindowLimit {
  private readonly global: RollingLimit;
  private readonly networks: RollingLimit;

  constructor(
    perNetwork: number,
    total: number,
    windowMs: number,
    now = Date.now,
  ) {
    this.global = new RollingLimit(total, windowMs, now);
    this.networks = new RollingLimit(perNetwork, windowMs, now);
  }

  take(network: string): number {
    const globalWait = this.global.waitMs("all");
    if (globalWait) return globalWait;
    const wait = this.networks.waitMs(network);
    if (wait) return wait;
    this.global.add("all");
    this.networks.add(network);
    return 0;
  }
}

/** "about 3 minutes", for a refusal someone can act on. */
export function describeWait(waitMs: number): string {
  const minutes = Math.ceil(waitMs / 60_000);
  if (minutes <= 1) return "a minute";
  if (minutes < 90) return `about ${minutes} minutes`;
  return `about ${Math.ceil(minutes / 60)} hours`;
}

/** Counts work that is running now. */
export class InFlightLimit {
  private readonly counts = new Map<string, number>();
  /** Oldest first. Each tries to enter, and says whether it could. */
  private readonly waiting = new Set<{ queue: string; enter(): boolean }>();

  /** Enters every key or none. Returns the release, or the full key. */
  enter(keys: readonly (readonly [string, number])[]): string | (() => void) {
    for (const [key, limit] of keys)
      if ((this.counts.get(key) ?? 0) >= limit) return key;
    for (const [key] of keys)
      this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const [key] of keys) {
        const left = this.counts.get(key)! - 1;
        if (left) this.counts.set(key, left);
        else this.counts.delete(key);
      }
      for (const next of this.waiting)
        if (next.enter()) this.waiting.delete(next);
    };
  }

  /**
   * Enters one key, after waiting for a place if it is full. `queue` may hold
   * `mostWaiting` at once. `onLeave` receives what to call if the asker goes.
   */
  async enterInTurn(
    key: string,
    limit: number,
    queue: string,
    mostWaiting: number,
    onLeave: (leave: () => void) => void,
  ): Promise<"full" | "left" | (() => void)> {
    const now = this.enter([[key, limit]]);
    if (typeof now !== "string") return now;
    let before = 0;
    for (const other of this.waiting) if (other.queue === queue) before++;
    if (before >= mostWaiting) return "full";
    return new Promise((resolve) => {
      const waiter = {
        queue,
        enter: () => {
          const release = this.enter([[key, limit]]);
          if (typeof release === "string") return false;
          resolve(release);
          return true;
        },
      };
      this.waiting.add(waiter);
      onLeave(() => {
        this.waiting.delete(waiter);
        resolve("left");
      });
    });
  }
}

/**
 * Places for one kind of public download. A stuck download keeps its place
 * after its request has timed out, so each person is bounded here as well, or
 * one person could take every place. Returns the release, or false when full.
 */
export function downloadSlots(
  total = usageLimits.media.total,
  perPerson = usageLimits.media.perPerson,
) {
  const running = new InFlightLimit();
  return (person?: string): false | (() => void) => {
    const release = running.enter([
      ["total", total],
      ...(person ? [[`person:${person}`, perPerson] as const] : []),
    ]);
    return typeof release === "string" ? false : release;
  };
}
