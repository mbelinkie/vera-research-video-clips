import {
  PdfQuoteContentSchema,
  type PdfQuoteRequest,
} from "@research-video/contracts";

type Content = PdfQuoteRequest["content"];

/** Only the currently authorized document and a writer may restore a staged
 * anchor. A read-only reader may still select and copy original text. */
export function restorePdfQuoteDraft(
  canWrite: boolean,
  digest: string | undefined,
  draft: unknown,
): Content | undefined {
  if (
    !canWrite ||
    !digest ||
    !draft ||
    typeof draft !== "object" ||
    !("digest" in draft) ||
    draft.digest !== digest ||
    !("selection" in draft)
  )
    return;
  const parsed = PdfQuoteContentSchema.safeParse(draft.selection);
  return parsed.success ? parsed.data : undefined;
}

export function pdfQuoteRailSelection({
  readable,
  canWrite,
  pending,
  selected,
}: {
  readable: boolean;
  canWrite: boolean;
  pending: Content | undefined;
  selected: Content | undefined;
}): Content | undefined {
  if (!readable) return;
  return (canWrite ? pending : undefined) ?? selected;
}

export type PdfCrossPageIntent = {
  action: "log" | "copy";
  content: Content;
  lastPage: number;
  scope: string;
  anchor: Node;
  focus: Node;
  anchorOffset: number;
  focusOffset: number;
};

export function pdfCrossPageIntentIsCurrent(
  intent: PdfCrossPageIntent,
  scope: string,
  canWrite: boolean,
  actual: import("./pdf-selection.ts").PdfSelectionOutcome | undefined,
  native:
    | Pick<
        Selection,
        "anchorNode" | "focusNode" | "anchorOffset" | "focusOffset"
      >
    | null
    | undefined,
) {
  return (
    intent.scope === scope &&
    (intent.action === "copy" || canWrite) &&
    actual?.kind === "cross-page" &&
    actual.lastPage === intent.lastPage &&
    JSON.stringify(actual.content) === JSON.stringify(intent.content) &&
    native?.anchorNode === intent.anchor &&
    native.focusNode === intent.focus &&
    native.anchorOffset === intent.anchorOffset &&
    native.focusOffset === intent.focusOffset
  );
}
