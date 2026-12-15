import {
  webPageExtractionMessages,
  type LibrarySource,
} from "@research-video/contracts";

import { webPageQuotes, type WebPageQuote } from "./web-page-article-values.ts";
import { liftedCode } from "./web-page-failed-code.generated.ts";
import type { LiftedWebPageFailedProps } from "./web-page-failed.generated.tsx";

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
  canWrite: boolean;
  userId?: string | undefined;
  memberName?(id: string): string;
  onTypeQuote(): void;
  onEditQuote(quote: WebPageQuote): void;
  onViewInLibrary?(quote: WebPageQuote): void;
};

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
      body: failed
        ? webPageExtractionMessages[extraction.reason]
        : "Clean article text is unavailable for this source.",
      failed,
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
          meta: [content.location, logger].filter(Boolean).join(" · "),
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
    // No extraction retry or duplicate prototype editor is implemented.
    oRetry: undefined,
    oTyped: data.canWrite ? data.onTypeQuote : undefined,
    oRetryNote: "",
    qeWho: "",
    qeRole: "",
    qeSetWho: undefined,
    qeSetRole: undefined,
    qeKey: undefined,
    qeSave: undefined,
    qeCancel: undefined,
  };
}
