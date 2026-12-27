import type { PdfPreparationStatus } from "@research-video/contracts";

export const pdfPreparationPoll = {
  intervalMs: 2_000,
  while: (status: PdfPreparationStatus | null) =>
    !!status && (!status.open || status.skipped > 0),
};

const count = (n: number) => `${n} page${n === 1 ? "" : "s"}`;

/** What to do about a failed page; other failed pages have their own card. */
function failedAdvice(status: PdfPreparationStatus, page: number) {
  const others =
    status.failed === 1 && status.ready === status.pages.length - 1
      ? `The other ${status.ready === 1 ? "page is" : `${status.ready} pages are`} ready. `
      : "";
  return `${others}Try that page again, or open the PDF with page ${page} marked unavailable; you can try it again from the page later.`;
}

export function PdfPreparationPanel({
  status,
  canWrite,
  busy,
  error,
  showStalled,
  onAction,
  onKeepWaiting,
  onRemove,
}: {
  status: PdfPreparationStatus;
  canWrite: boolean;
  busy: boolean;
  error: string | undefined;
  showStalled: boolean;
  onAction(page: number, action: "retry" | "skip"): void;
  onKeepWaiting(): void;
  onRemove?: (() => void) | undefined;
}) {
  const total = status.pages.length;
  const progress = `${status.ready} of ${total} pages ready`;
  return (
    <section className="pdf-preparation" aria-label="Preparing PDF pages">
      <h3>
        {status.failed
          ? `${count(status.failed)} couldn’t be prepared`
          : "Preparing pages…"}
      </h3>
      <div
        className="pdf-preparation-bar"
        role="progressbar"
        aria-label="Preparing pages"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={status.ready}
        aria-valuetext={progress}
      >
        <div style={{ width: `${(status.ready / total) * 100}%` }} />
      </div>
      <span role="status">
        {progress}
        {status.skipped > 0 && ` · ${count(status.skipped)} unavailable`}
      </span>
      {!status.failed && !showStalled && (
        <p>
          The PDF opens here when every page is ready. You can go back to
          Sources while it works.
        </p>
      )}
      {showStalled && (
        <div className="pdf-notice" role="alert">
          <strong>No progress for a minute. VERA is still trying.</strong>
          <p>
            No new page has been ready for a minute; {status.ready} of {total}{" "}
            are done. Keep waiting
            {canWrite && onRemove
              ? ", or remove this PDF and add it again later."
              : "."}
          </p>
          <div>
            <button type="button" disabled={busy} onClick={onKeepWaiting}>
              Keep waiting
            </button>
            {canWrite && onRemove && (
              <button type="button" disabled={busy} onClick={onRemove}>
                Remove this PDF
              </button>
            )}
          </div>
        </div>
      )}
      {status.pages
        .filter((p) => p.state === "failed")
        .map((p) => (
          <div key={p.page} className="pdf-notice failed" role="alert">
            <strong>PDF page {p.page} couldn’t be prepared</strong>
            <p>
              {canWrite
                ? failedAdvice(status, p.page)
                : "Producers, Editors and Researchers can try it again."}
            </p>
            {canWrite && (
              <div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onAction(p.page, "retry")}
                >
                  Try again
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onAction(p.page, "skip")}
                >
                  Open without page {p.page}
                </button>
              </div>
            )}
          </div>
        ))}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
