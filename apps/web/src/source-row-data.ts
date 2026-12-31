/**
 * What one Sources row shows, from real catalog data (RS-DF-03, #251). The
 * r14 design ("Research App r14.dc.html") fills its rows from a fixture; this
 * derives the same fields from a LibrarySource and its ordered logged counts.
 */
import type {
  ItemKind,
  SourceLoggedCounts,
  LibrarySource,
  ProjectMemberSummary,
  VeraAdministrator,
  SourceKind,
  PdfPreparationStatus,
} from "@research-video/contracts";

/** The design's thumbnail families (its `thumb(fam, …)`). */
export type SourceFamily = "foot" | "img" | "page" | "book" | "audio";

export type SourceRowStatus = {
  text: string;
  tone: "none" | "ok" | "pend" | "err" | "warn";
};

/** Positive evidence from separately authorized, exact-source reads. */
export type SourceRowEvidence = {
  transcriptReady?: boolean;
  imageReady?: boolean;
  pdfPreparation?: PdfPreparationStatus | undefined;
};

export type SourceRowData = {
  id: string;
  title: string;
  kindLabel: string;
  family: SourceFamily;
  sub: string;
  /** Ordinary Sources rows may add saved metadata to the shared subtitle. */
  listSub?: string;
  /** Duration text beside the title, empty when there is none. */
  length: string;
  /** "none" hides the status cell, as the design does. */
  status: SourceRowStatus;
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

export function kindLabel(source: LibrarySource) {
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
  administrator?: VeraAdministrator,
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
    (administrator?.userId === source.addedBy
      ? administrator.displayName
      : "Former member")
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

function dimensions(source: LibrarySource): string | undefined {
  if (source.kind !== "image" && source.kind !== "local_video")
    return undefined;
  const { details } = source;
  if (
    "width" in details &&
    "height" in details &&
    typeof details.width === "number" &&
    typeof details.height === "number"
  )
    return `${details.width} × ${details.height}`;
  return undefined;
}

function captionLanguage(source: LibrarySource): string | undefined {
  if (
    (source.kind !== "youtube" && source.kind !== "provider_video") ||
    !("sourceLanguage" in source.details) ||
    !source.details.sourceLanguage
  )
    return undefined;
  // The existing video catalog carries a source-language tag, not a caption
  // readiness state. Use the saved language for the design's subtitle only.
  try {
    const locale = new Intl.Locale(source.details.sourceLanguage);
    if (["und", "mul", "zxx"].includes(locale.language)) return undefined;
    const label = new Intl.DisplayNames(["en"], {
      type: "language",
      fallback: "none",
    }).of(locale.toString());
    return label ? `${label} captions` : undefined;
  } catch {
    // Historical details need not contain a valid language tag.
    return undefined;
  }
}

function sub(
  source: LibrarySource,
  creatorName?: string,
  includeListMetadata = false,
) {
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
  if (includeListMetadata) {
    parts.push(captionLanguage(source));
    // Blocked access does not establish a paywall or subscription requirement.
    if (
      source.kind === "web_page" &&
      "extraction" in source.details &&
      source.details.extraction?.status === "failed" &&
      source.details.extraction.reason === "blocked"
    )
      parts.push("access blocked");
  }
  const name = creatorName?.trim();
  // Only affirmative entry evidence permits the r14 typed Article/Book
  // ending. Historical bibliography (including the locked book) stays bare.
  if (
    includeListMetadata &&
    source.kind === "offline" &&
    "entry" in source.details &&
    source.details.entry === "typed" &&
    "subtype" in source.details &&
    (source.details.subtype === "print_article" ||
      source.details.subtype === "book") &&
    source.addedBy &&
    name
  )
    parts.push(`typed by ${name}`);
  else if (source.kind !== "offline" && source.addedBy && name)
    // r14 words uploaded files "Uploaded by", and links "added by".
    parts.push(
      source.kind === "image" || source.kind === "audio"
        ? `Uploaded by ${name}`
        : `added by ${name}`,
    );
  if (includeListMetadata) parts.push(dimensions(source));
  return parts.filter(Boolean).join(" · ");
}

function length(source: LibrarySource) {
  if (source.kind === "pdf") {
    const pages = "pageCount" in source.details ? source.details.pageCount : 0;
    return pages ? `${pages} pp.` : "";
  }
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

/** British short months, written out: the first one the browser is asked for
 * holds up the whole Sources list (#777). */
const months = "Jan Feb Mar Apr May Jun Jul Aug Sept Oct Nov Dec".split(" ");

/** The design's day(t): the local day and short month, "13 Nov". */
export function addedDay(addedAt: string | null | undefined) {
  if (!addedAt) return "";
  const date = new Date(addedAt);
  return `${date.getDate()} ${months[date.getMonth()]}`;
}

/** The server supplies counts in the design's first-occurrence order. */
export function loggedText(counts: readonly SourceLoggedCounts[number][]) {
  if (!counts.length) return "None yet";
  return counts
    .map(
      ({ kind, count }) => `${count} ${itemNames[kind][count === 1 ? 0 : 1]}`,
    )
    .join(", ");
}

function sourceStatus(
  source: LibrarySource,
  evidence: SourceRowEvidence,
): SourceRowStatus {
  if (source.kind === "pdf" && evidence.pdfPreparation) {
    const p = evidence.pdfPreparation;
    if (p.failed) return { text: "Couldn’t prepare", tone: "err" };
    if (!p.open)
      return {
        text: `Preparing pages… ${p.ready} of ${p.pages.length}`,
        tone: "pend",
      };
    if (p.skipped)
      return {
        text: `Ready · ${p.skipped} page${p.skipped === 1 ? "" : "s"} unavailable`,
        tone: "warn",
      };
    if (p.pages.every((page) => page.state === "ready-no-text"))
      return { text: "Scanned · no text", tone: "warn" };
    return { text: "Ready", tone: "ok" };
  }
  if (source.kind === "web_page") {
    const extraction =
      "extraction" in source.details ? source.details.extraction : undefined;
    switch (extraction?.status) {
      case "ready":
        return { text: "Text ready", tone: "ok" };
      case "failed":
        return { text: "Text not found", tone: "err" };
      default:
        return { text: "Text pending", tone: "pend" };
    }
  }
  if (
    (source.kind === "youtube" ||
      source.kind === "provider_video" ||
      source.kind === "audio") &&
    evidence.transcriptReady === true
  )
    return { text: "Transcript ready", tone: "ok" };
  if (source.kind === "image" && evidence.imageReady === true)
    return { text: "Ready", tone: "ok" };
  return { text: "", tone: "none" };
}

export function sourceRowData(
  source: LibrarySource,
  title: string,
  counts: readonly SourceLoggedCounts[number][],
  creatorName?: string,
  evidence: SourceRowEvidence = {},
): SourceRowData {
  const subtitle = sub(source, creatorName);
  const listSubtitle = sub(source, creatorName, true);
  return {
    id: source.id,
    title,
    kindLabel: kindLabel(source),
    family: family(source),
    sub: subtitle,
    ...(listSubtitle !== subtitle ? { listSub: listSubtitle } : {}),
    length: length(source),
    status: sourceStatus(source, evidence),
    date: addedDay(source.addedAt),
    logged: loggedText(counts),
  };
}
