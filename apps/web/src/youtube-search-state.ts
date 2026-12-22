import type { SourceSearchCandidate } from "@research-video/contracts";

function parseLocalDay(value: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match || match[0] !== value) return undefined;
  const y = Number(match[1]),
    m = Number(match[2]),
    d = Number(match[3]);
  if (y < 1) return undefined;
  const date = new Date(0);
  date.setHours(0, 0, 0, 0);
  date.setFullYear(y, m - 1, d);
  return date.getFullYear() === y &&
    date.getMonth() === m - 1 &&
    date.getDate() === d
    ? date
    : undefined;
}

export function customUploadBounds(
  from: string,
  to: string,
):
  | { ok: true; publishedAfter?: string; publishedBefore?: string }
  | { ok: false; message: string } {
  const first = from ? parseLocalDay(from) : undefined;
  const last = to ? parseLocalDay(to) : undefined;
  if ((from && !first) || (to && !last))
    return { ok: false, message: "Enter a valid date." };
  if (first && last && first.getTime() > last.getTime())
    return { ok: false, message: "From must be on or before To." };
  if (last) {
    last.setDate(last.getDate() + 1);
    last.setHours(0, 0, 0, 0);
  }
  return {
    ok: true,
    ...(first ? { publishedAfter: first.toISOString() } : {}),
    ...(last
      ? { publishedBefore: new Date(last.getTime() - 1).toISOString() }
      : {}),
  };
}

export const candidateKey = (candidate: SourceSearchCandidate) =>
  candidate.sourceIdentity.provider +
  ":" +
  candidate.sourceIdentity.providerMediaId;

/** Basket order is independent of the active result page. */
export function togglePick(
  picks: ReadonlyMap<string, SourceSearchCandidate>,
  candidate: SourceSearchCandidate,
): Map<string, SourceSearchCandidate> {
  const next = new Map(picks);
  const key = candidateKey(candidate);
  if (next.has(key)) next.delete(key);
  else if (
    !candidate.inProject &&
    candidate.availability === "available" &&
    candidate.sourceIdentity.provider === "youtube"
  )
    next.set(key, candidate);
  return next;
}

export function appendPage(
  previous: readonly SourceSearchCandidate[],
  page: readonly SourceSearchCandidate[],
): SourceSearchCandidate[] {
  const byId = new Map<string, SourceSearchCandidate>();
  for (const candidate of [...previous, ...page]) {
    const key = candidateKey(candidate);
    if (!byId.has(key)) byId.set(key, candidate);
  }
  return [...byId.values()];
}
