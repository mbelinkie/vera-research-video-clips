/**
 * What one Sources row shows, from real catalog data (RS-DF-03, #251). The
 * r14 design ("Research App r14.dc.html") fills its rows from a fixture; this
 * derives the same fields from a LibrarySource and its logged items.
 */
import type {
  ItemKind,
  LibraryItem,
  LibrarySource,
  ProjectMemberSummary,
  SourceKind,
} from "@research-video/contracts";

/** The design's thumbnail families (its `thumb(fam, …)`). */
export type SourceFamily = "foot" | "img" | "page" | "book" | "audio";

export type SourceRowData = {
  id: string;
  title: string;
  kindLabel: string;
  family: SourceFamily;
  sub: string;
  /** Duration text beside the title, empty when there is none. */
  length: string;
  /** "none" hides the status cell, as the design does. */
  status: { text: string; tone: "none" | "ok" | "pend" | "err" };
  /** "13 Nov", or empty when the added date is unknown. */
  date: string;
  /** "1 quote", "2 clips, 1 still" or "None yet". */
  logged: string;
};

const kindLabels: Record<SourceKind, string> = {
  youtube: "YouTube",
  web_page: "Web page",
  image: "Image",
  audio: "Audio",
  local_video: "File",
  provider_video: "Video",
  offline: "Offline",
  pdf: "PDF",
};

const offlineLabels = {
  book: "Book",
  print_article: "Article",
  interview: "Interview",
  letter: "Letter",
  document: "Document",
  other: "Offline",
} as const;

const families: Record<SourceKind, SourceFamily> = {
  youtube: "foot",
  provider_video: "foot",
  local_video: "foot",
  image: "img",
  audio: "audio",
  web_page: "page",
  pdf: "page",
  offline: "page",
};

// The design's KNAME / KPLURAL, lower-cased as its loggedText() prints them.
const itemNames: Record<ItemKind, [string, string]> = {
  clip: ["clip", "clips"],
  quote: ["quote", "quotes"],
  still: ["still", "stills"],
  audio: ["audio", "audio"],
};

function kindLabel(source: LibrarySource) {
  if (source.kind === "offline" && "subtype" in source.details)
    return offlineLabels[source.details.subtype ?? "other"];
  return kindLabels[source.kind];
}

function family(source: LibrarySource): SourceFamily {
  if (
    source.kind === "offline" &&
    "subtype" in source.details &&
    source.details.subtype === "book"
  )
    return "book";
  return families[source.kind];
}

/** Only the persisted creator may resolve to a member name. A missing or
 * unreadable roster is not evidence that a known creator has left. */
export function sourceCreatorName(
  source: LibrarySource,
  userId: string | undefined,
  members: readonly ProjectMemberSummary[] | undefined,
): string | undefined {
  if (!source.addedBy) return undefined;
  if (source.addedBy === userId) return "you";
  if (
    !members ||
    members.some((member) => member.projectId !== source.projectId)
  )
    return undefined;
  return (
    members.find(({ user }) => user.id === source.addedBy)?.user.displayName ??
    "Former member"
  );
}

function sourceHost(source: LibrarySource) {
  const url =
    source.sourceIdentity?.canonicalUrl ?? source.bibliography.url?.value;
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./u, "");
  } catch {
    return undefined;
  }
}

function sub(source: LibrarySource, creatorName?: string) {
  const { authors, publication, publisher, date } = source.bibliography;
  const names = authors?.value.join(", ");
  const house = publication?.value ?? publisher?.value;
  const year = date?.value;
  // A book reads author first, then "Press, year"; anything else leads with
  // where it was published.
  const parts =
    source.kind === "offline"
      ? [names, house && year ? `${house}, ${year}` : (house ?? year)]
      : [house ?? sourceHost(source), names];
  const name = creatorName?.trim();
  // Offline bibliography (including the locked book) has no attribution in
  // r14; do not invent typed or upload provenance from creator identity.
  if (source.kind !== "offline" && source.addedBy && name)
    // r14 words uploaded files "Uploaded by", and links "added by".
    parts.push(
      source.kind === "image" || source.kind === "audio"
        ? `Uploaded by ${name}`
        : `added by ${name}`,
    );
  return parts.filter(Boolean).join(" · ");
}

function length(source: LibrarySource) {
  const durationMs =
    "durationMs" in source.details ? source.details.durationMs : undefined;
  if (typeof durationMs !== "number") return "";
  const seconds = Math.round(durationMs / 1000);
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  const tail = String(seconds % 60).padStart(2, "0");
  return parts[0]
    ? `${parts[0]}:${String(parts[1]).padStart(2, "0")}:${tail}`
    : `${parts[1]}:${tail}`;
}

/** The design's day(t): the local day and short month, "13 Nov". */
export function addedDay(addedAt: string | null | undefined) {
  if (!addedAt) return "";
  const date = new Date(addedAt);
  return `${date.getDate()} ${date.toLocaleString("en-GB", { month: "short" })}`;
}

/** The design's loggedText(): counts by kind in first-logged order. */
export function loggedText(items: readonly LibraryItem[]) {
  if (!items.length) return "None yet";
  const counts = new Map<ItemKind, number>();
  for (const item of items)
    counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  return [...counts]
    .map(([kind, count]) => `${count} ${itemNames[kind][count === 1 ? 0 : 1]}`)
    .join(", ");
}

export function sourceRowData(
  source: LibrarySource,
  title: string,
  items: readonly LibraryItem[],
  creatorName?: string,
): SourceRowData {
  return {
    id: source.id,
    title,
    kindLabel: kindLabel(source),
    family: family(source),
    sub: sub(source, creatorName),
    length: length(source),
    status: { text: "", tone: "none" },
    date: addedDay(source.addedAt),
    logged: loggedText(items),
  };
}
