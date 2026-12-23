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

export type YouTubeFilterDraft = {
  date: "any" | "30" | "365" | "1825" | "range";
  from: string;
  to: string;
  length: "any" | "short" | "medium" | "long";
  order: "relevance" | "date" | "viewCount";
  captions: boolean;
  hd: boolean;
  language: string;
  creativeCommons: boolean;
  pastLive: boolean;
  channel: { id: string; label: string } | null;
};

export function defaultYouTubeFilters(): YouTubeFilterDraft {
  return {
    date: "any",
    from: "",
    to: "",
    length: "any",
    order: "relevance",
    captions: false,
    hd: false,
    language: "",
    creativeCommons: false,
    pastLive: false,
    channel: null,
  };
}

export function searchFilterParameters(
  draft: YouTubeFilterDraft,
  now = new Date(),
):
  | {
      ok: true;
      filters: import("@research-video/contracts").YouTubeSearchFilters;
    }
  | { ok: false; message: string } {
  const dates =
    draft.date === "range"
      ? customUploadBounds(draft.from, draft.to)
      : { ok: true as const };
  if (!dates.ok) return dates;
  const { ok: _, ...bounds } = dates;
  const first = new Date(now);
  if (draft.date !== "any" && draft.date !== "range") {
    first.setDate(first.getDate() - Number(draft.date));
    first.setHours(0, 0, 0, 0);
  }
  return {
    ok: true,
    filters: {
      ...bounds,
      ...(draft.date !== "any" && draft.date !== "range"
        ? { publishedAfter: first.toISOString() }
        : {}),
      ...(draft.length !== "any" ? { videoDuration: draft.length } : {}),
      order: draft.order,
      ...(draft.captions ? { videoCaption: "closedCaption" as const } : {}),
      ...(draft.hd ? { videoDefinition: "high" as const } : {}),
      ...(draft.language ? { relevanceLanguage: draft.language } : {}),
      ...(draft.creativeCommons
        ? { videoLicense: "creativeCommon" as const }
        : {}),
      ...(draft.pastLive ? { eventType: "completed" as const } : {}),
      ...(draft.channel ? { channelId: draft.channel.id } : {}),
    },
  };
}

export type AppliedYouTubeSearch = {
  query: string;
  draft: YouTubeFilterDraft;
  filters: import("@research-video/contracts").YouTubeSearchFilters;
  cursor?: string;
};

export function searchDraftChanged(
  query: string,
  draft: YouTubeFilterDraft,
  applied?: AppliedYouTubeSearch,
) {
  return (
    !!applied &&
    (query.trim() !== applied.query ||
      JSON.stringify(draft) !== JSON.stringify(applied.draft))
  );
}

/** Results, picks and Check and add all write a length this way: 2:14:33. */
export function videoLength(durationMs: number) {
  const seconds = Math.floor(durationMs / 1000);
  const minutes = Math.floor(seconds / 60);
  const two = (value: number) => String(value).padStart(2, "0");
  return (
    (minutes >= 60
      ? Math.floor(minutes / 60) + ":" + two(minutes % 60)
      : minutes) +
    ":" +
    two(seconds % 60)
  );
}

export function resultMetadata(candidate: SourceSearchCandidate) {
  const length =
    candidate.durationMs === undefined
      ? undefined
      : videoLength(candidate.durationMs);
  const views = candidate.viewCount;
  const viewText =
    views === undefined
      ? undefined
      : (views >= 1e6
          ? (views / 1e6).toFixed(1) + "M"
          : views >= 1e4
            ? Math.round(views / 1e3) + "K"
            : views >= 1e3
              ? (views / 1e3).toFixed(1) + "K"
              : String(views)) + " views";
  return {
    length,
    viewText,
    date: candidate.publishedAt
      ? new Intl.DateTimeFormat("en-US", {
          year: "numeric",
          month: "short",
          day: "numeric",
        }).format(new Date(candidate.publishedAt))
      : undefined,
  };
}
