import type { LibrarySource, PdfQuoteRequest } from "@research-video/contracts";

export function pdfCitationText(
  source: Pick<LibrarySource, "bibliography">,
  selection: PdfQuoteRequest["content"],
  printed?: string,
): string {
  const b = source.bibliography;
  const page = selection.highlight.page;
  const label = printed?.trim();
  const place =
    label && label !== String(page)
      ? `p. ${label} (PDF page ${page})`
      : `p. ${page}`;
  return `${selection.text}\n\n— ${[
    b.authors?.value.join(", "),
    b.title?.value ?? "PDF",
    b.publication?.value,
    b.publisher?.value,
    b.date?.value,
    place,
    b.url?.value,
  ]
    .filter(Boolean)
    .join(", ")}`;
}

export async function copyPdfCitation(
  text: string,
  write?: (text: string) => Promise<void>,
): Promise<{ copied: true } | { copied: false; text: string }> {
  try {
    if (!write) return { copied: false, text };
    await write(text);
    return { copied: true };
  } catch {
    return { copied: false, text };
  }
}

/** Only intercept an actual cross-page PDF copy shortcut. Editable text,
 * compositions and unrelated selections retain their native behavior. */
export function isPdfCopyShortcut(
  event: Pick<
    KeyboardEvent,
    "key" | "ctrlKey" | "metaKey" | "altKey" | "isComposing" | "repeat"
  >,
  editable: boolean,
) {
  return (
    !editable &&
    !event.isComposing &&
    !event.repeat &&
    !event.altKey &&
    (event.ctrlKey || event.metaKey) &&
    event.key.toLowerCase() === "c"
  );
}
