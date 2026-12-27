import type { PdfPreparationStatus } from "@research-video/contracts";

export const pdfPreparationPoll = {
  intervalMs: 2_000,
  while: (status: PdfPreparationStatus | null) =>
    !!status && (!status.open || status.skipped > 0),
};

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
  return (
    <section className="pdf-preparation" aria-label="Preparing PDF pages">
      <h3>Preparing pages…</h3>
      <progress
        aria-label="Pages ready"
        value={status.ready}
        max={status.pages.length}
      />
      <p role="status">
        {status.ready} of {status.pages.length} pages ready
        {status.skipped > 0 && ` · ${status.skipped} unavailable`}
      </p>
      <p>You can leave and come back. Preparation continues.</p>
      {status.pages
        .filter((p) => p.state === "failed")
        .map((p) => (
          <div key={p.page}>
            <p>Page {p.page} could not be prepared.</p>
            {canWrite && (
              <>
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
              </>
            )}
          </div>
        ))}
      {showStalled && (
        <div>
          <p role="status">No new pages have been ready for 60 seconds.</p>
          <button type="button" disabled={busy} onClick={onKeepWaiting}>
            Keep waiting
          </button>
          {canWrite && onRemove && (
            <button type="button" disabled={busy} onClick={onRemove}>
              Remove this PDF
            </button>
          )}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
