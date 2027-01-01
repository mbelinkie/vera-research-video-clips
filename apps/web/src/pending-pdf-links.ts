import { PdfUrlImportSchema } from "@research-video/contracts";

/** One instance per mounted project/request/account, never shared globally. */
export function createPendingPdfLinks(
  newKey: () => string = () => crypto.randomUUID(),
) {
  const pending = new Map<string, string>();
  return {
    keyFor(submitted: string): string {
      const url = submitted.trim();
      const previous = pending.get(url);
      if (previous !== undefined) return previous;

      // Match intake validation without allocating an intent for invalid input.
      if (!PdfUrlImportSchema.shape.url.safeParse(url).success)
        throw new Error("Enter a public HTTP or HTTPS PDF URL.");
      const key = newKey();
      pending.set(url, key);
      return key;
    },

    /** Only an active, verified receipt may retire its own unanswered key. */
    confirm(submitted: string, key: string): void {
      const url = submitted.trim();
      if (pending.get(url) === key) pending.delete(url);
    },
  };
}

export type PendingPdfLinks = ReturnType<typeof createPendingPdfLinks>;
