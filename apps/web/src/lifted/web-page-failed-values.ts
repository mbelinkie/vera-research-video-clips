import {
  webPageExtractionMessages,
  type LibrarySource,
} from "@research-video/contracts";

import { shownLocation } from "../quote-location.ts";
import { webPageQuotes, type WebPageQuote } from "./web-page-article-values.ts";
import { liftedCode } from "./web-page-failed-code.generated.ts";
import type { LiftedWebPageFailedProps } from "./web-page-failed.generated.tsx";
import { liftedCode as failedHeadCode } from "./web-page-failed-head-code.generated.ts";
import type { LiftedWebPageFailedHeadProps } from "./web-page-failed-head.generated.tsx";
import { whyShown } from "./video-source-head-values.ts";

// A Viewer can read the saved original, but cannot retry extraction, submit a
// browser capture or create a quote. Keep the reason without write instructions.
const viewerExtractionMessages = {
  blocked: "This address or page could not be accessed publicly.",
  unavailable: "The page could not be downloaded.",
  not_html: "The address did not return a supported HTML page.",
  too_large: "The page exceeded the extraction size limit.",
  timed_out: "The page took too long to download.",
  no_article: "No readable article text was found.",
} satisfies Record<keyof typeof webPageExtractionMessages, string>;

type FailedDesign = {
  pill: string;
  pillStyle(pill: string): string;
  whoStyle(item: { who?: string | undefined }): string;
  cardStyle(
    state: { mine: Record<string, boolean> },
    item: { id: string },
  ): string;
};

export type FailedValuesData = {
  source: LibrarySource;
  quotes: readonly WebPageQuote[];
  /** The quotes have loaded, so an empty list means none were logged. */
  quotesLoaded?: boolean | undefined;
  canWrite: boolean;
  userId?: string | undefined;
  memberName?(id: string): string;
  onRetry?(): void;
  retryBusy?: boolean;
  retryNote?: string;
  onTypeQuote(): void;
  onEditQuote(quote: WebPageQuote): void;
  onViewInLibrary?(quote: WebPageQuote): void;
};

/** Only a saved, absolute web address is eligible for browser navigation. */
export function safeFailedArticleUrl(
  value: string | undefined,
): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

/** Reasons for currently unavailable actions. */
export function failedArticleControlReason(
  control: "retry" | "original" | "library" | "edit",
  canWrite: boolean,
  hasLibrary: boolean,
  originalUrl?: string,
  desktop = false,
  canRetry = false,
  retryBusy = false,
): string | undefined {
  if (control === "retry") {
    if (!canWrite)
      return "Read-only — you cannot change sources in this project.";
    if (retryBusy) return "Reading this page…";
    if (!canRetry) return "No readable address was saved for this source.";
    return undefined;
  }
  if (control === "original") {
    if (!originalUrl) return "No web address was saved for this source.";
    if (desktop) return "Open the original from the web app.";
    return undefined;
  }
  if (control === "library" && !hasLibrary)
    return "Library navigation is unavailable for this quote.";
  if (control === "edit" && !canWrite)
    return "Read-only — you cannot edit quotes in this project.";
  return undefined;
}

export function webPageFailedValues(
  data: FailedValuesData,
): LiftedWebPageFailedProps {
  const extraction =
    data.source.kind === "web_page" && "extraction" in data.source.details
      ? data.source.details.extraction
      : undefined;
  const failed = extraction?.status === "failed";
  const design = liftedCode([
    "",
    failed ? "err" : "warn",
  ]) as unknown as FailedDesign;
  const quotes = webPageQuotes(data.source, data.quotes);
  const mine = Object.fromEntries(
    quotes.map((quote) => [
      quote.id,
      data.userId !== undefined && quote.createdBy === data.userId,
    ]),
  );
  return {
    other: {
      pill: failed ? "Text not found" : "Text unavailable",
      pillStyle: design.pillStyle(design.pill),
      body:
        (failed
          ? (data.canWrite
              ? webPageExtractionMessages
              : viewerExtractionMessages)[extraction.reason]
          : "Clean article text is unavailable for this source.") +
        // As r14's capOther says it (line 634), once that is known.
        (failed && data.quotesLoaded && !quotes.length
          ? " Nothing was logged from it."
          : ""),
      failed,
      showActions: failed || data.canWrite,
      showRetryNote: failed && data.canWrite,
      canType: data.canWrite,
      typeLabel: "Type a quote instead",
      hasMoments: false,
      momHead: "",
      moments: [],
      hasLogged: quotes.length > 0,
      // The workspace reads pages, not a total count.
      loggedHead: "Logged on this page",
      logged: quotes.map((quote) => {
        const { id, content } = quote;
        const who = content.speaker;
        const logger = mine[id] ? "You" : data.memberName?.(quote.createdBy);
        return {
          id,
          text: content.text,
          meta: [shownLocation(content.location), logger]
            .filter(Boolean)
            .join(" · "),
          aria: "Logged quote " + id + ": " + content.text.slice(0, 80),
          reading: true,
          editing: false,
          whoText:
            [who, content.speakerTitle].filter(Boolean).join(", ") ||
            "No quoted person",
          whoStyle: design.whoStyle({ who: who || content.speakerTitle }),
          editLabel: who ? "Edit quoted person" : "Add quoted person",
          edit: data.canWrite ? () => data.onEditQuote(quote) : undefined,
          lib: data.onViewInLibrary
            ? () => data.onViewInLibrary?.(quote)
            : undefined,
          style: design.cardStyle({ mine }, quote),
        };
      }),
    },
    oRetry: data.canWrite && !data.retryBusy ? data.onRetry : undefined,
    oTyped: data.canWrite ? data.onTypeQuote : undefined,
    oRetryNote: data.retryNote ?? "",
    qeWho: "",
    qeRole: "",
    qeSetWho: undefined,
    qeSetRole: undefined,
    qeKey: undefined,
    qeSave: undefined,
    qeCancel: undefined,
  };
}

/**
 * r14's own head for a page without clean text (capOther, line 187): Back,
 * title, kind and shared Why this? chip.
 */
export function webPageFailedHeadValues(
  title: string,
  kind: string,
  onBack: () => void,
  why?: {
    reason?: { text: string; updatedByName: string } | null | undefined;
    open: boolean;
    readOnly?: boolean;
    needsReload?: boolean;
    toggle(): void;
    popover: LiftedWebPageFailedHeadProps["whyPopover"];
  },
): LiftedWebPageFailedHeadProps {
  const head = failedHeadCode() as unknown as {
    oWhyChip(s: { oWhy: boolean }): string;
  };
  return {
    backLabel: "Sources",
    capBack: onBack,
    other: {
      title,
      kind,
      hasWhy: !!why?.reason,
      who: why?.reason?.updatedByName ?? "",
      why: why?.reason?.text ?? "",
    },
    oWhyLabel: why?.reason || why?.readOnly ? "Why added" : "+ Why this?",
    oWhyToggle: why?.toggle ?? (() => undefined),
    oWhyOpenAttr: why?.open ? "true" : "false",
    oWhyAria: why?.reason
      ? `Why added, by ${why.reason.updatedByName}: ${why.reason.text}`
      : why?.readOnly
        ? "Why added"
        : "Add a Why this? note",
    oWhyChip: whyShown({ ...why, has: !!why?.reason })
      ? head.oWhyChip({ oWhy: !!why?.open })
      : "display:none",
    whyPopover: why?.popover ?? null,
  };
}
