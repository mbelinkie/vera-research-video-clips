/**
 * Backup naming and retention for the off-laptop destination (#53).
 *
 * Policy (all in UTC): always keep the newest 24 backups; additionally keep
 * the newest backup of each of the last 24 hours, 30 days, 8 ISO weeks and 12
 * months that have one (#1237). Hours or days without a backup, because the
 * Mac slept, never use up a place. A manual backup counts as its hour's backup,
 * so one made before that hour's scheduled run can push out the oldest hourly
 * one early (#1256). Only files that match the exact backup name are ever
 * considered, so nothing else in the destination folder can be deleted.
 */
import { randomBytes } from "node:crypto";

// The random suffix keeps two backups in the same second (or two Macs sharing
// one destination) from ever choosing the same name.
export const BACKUP_NAME =
  /^vera-research-(\d{8}T\d{6}Z)-([0-9a-f]{8})\.verabk$/u;

export type RetentionPolicy = {
  keepNewest: number;
  hourly: number;
  daily: number;
  weekly: number;
  monthly: number;
};
export const DEFAULT_RETENTION: RetentionPolicy = {
  keepNewest: 24,
  hourly: 24,
  daily: 30,
  weekly: 8,
  monthly: 12,
};

export function backupName(
  at: Date,
  suffix = randomBytes(4).toString("hex"),
): string {
  if (!/^[0-9a-f]{8}$/u.test(suffix)) throw new Error("Invalid backup suffix");
  const stamp = at
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d{3}Z$/u, "Z");
  return `vera-research-${stamp}-${suffix}.verabk`;
}

export function parseBackupName(name: string): Date | undefined {
  const match = BACKUP_NAME.exec(name);
  if (!match?.[1] || !match[2]) return undefined;
  const s = match[1];
  const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) || backupName(date, match[2]) !== name
    ? undefined
    : date;
}

function isoWeek(date: Date): string {
  const day = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday);
  const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((day.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${day.getUTCFullYear()}-W${week}`;
}

/** Returns the backup file names to delete. Never returns a non-backup name. */
export function backupsToPrune(
  names: readonly string[],
  policy: RetentionPolicy = DEFAULT_RETENTION,
): string[] {
  const backups = names
    .map((name) => ({ name, at: parseBackupName(name) }))
    .filter((entry): entry is { name: string; at: Date } => Boolean(entry.at))
    .sort((a, b) => b.at.getTime() - a.at.getTime());
  const keep = new Set(backups.slice(0, policy.keepNewest).map((b) => b.name));
  const buckets: Array<[number, (d: Date) => string]> = [
    [policy.hourly, (d) => d.toISOString().slice(0, 13)],
    [policy.daily, (d) => d.toISOString().slice(0, 10)],
    [policy.weekly, isoWeek],
    [policy.monthly, (d) => d.toISOString().slice(0, 7)],
  ];
  for (const [count, bucketOf] of buckets) {
    const seen = new Set<string>();
    for (const backup of backups) {
      const bucket = bucketOf(backup.at);
      if (seen.has(bucket)) continue;
      if (seen.size === count) break;
      seen.add(bucket); // newest first, so the first one seen is the newest
      keep.add(backup.name);
    }
  }
  return backups.filter((b) => !keep.has(b.name)).map((b) => b.name);
}
