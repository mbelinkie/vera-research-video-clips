import { useLayoutEffect, useRef, useState, type SyntheticEvent } from "react";
import type { LibrarySource } from "@research-video/contracts";
import { emptyOfflineDraft, saveAddTyped } from "./add-source-dialog.tsx";
import type { ResearchRequest } from "./research-library-data.ts";
import type { QuoteItem } from "./typed-quote-model.ts";
import { LiftedTypeQuotePanel } from "./lifted/type-quote-panel.generated.tsx";
import {
  emptyTypeQuote,
  nextQuoteReceipt,
  typeQuotePanelValues,
  typeQuoteRequestDraft,
  type TypeQuoteDraft,
} from "./lifted/type-quote-panel-values.ts";
import "./offline-source-workspace.css";

/** Save one typed quote to an existing offline source. */
export async function saveTypeQuote({
  request,
  source,
  canWrite,
  draft,
  quoteKey,
  signal,
}: {
  request: ResearchRequest;
  source: Pick<LibrarySource, "id" | "projectId">;
  canWrite: boolean;
  draft: TypeQuoteDraft;
  quoteKey: string;
  signal: AbortSignal;
}): Promise<QuoteItem | undefined> {
  return saveAddTyped({
    request,
    projectId: source.projectId,
    canWrite,
    source: emptyOfflineDraft(),
    quote: typeQuoteRequestDraft(draft),
    sourceKey: "",
    quoteKey,
    existingSourceId: source.id,
    signal,
    onSource: () => {},
  });
}

const textField = '[data-f="tq-text"]';

/** r14's "Type a quote" panel (`data-f="tq"`) for an offline source. */
export function TypeQuotePanel({
  request,
  source,
  canWrite,
  currentUserId,
  receipt = "",
  onSaved,
  onClose,
}: {
  request: ResearchRequest;
  source: LibrarySource;
  canWrite: boolean;
  currentUserId?: string | undefined;
  /** Shown on open, as after a typed Add's Save and add another. */
  receipt?: string;
  onSaved(item: QuoteItem, more: boolean): void;
  onClose(): void;
}) {
  const [draft, setDraft] = useState(() => emptyTypeQuote(receipt));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [tip, setTip] = useState<{ left: number; top: number }>();
  const quoteKey = useRef(crypto.randomUUID());
  const operation = useRef<AbortController | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const focusText = () =>
    root.current?.querySelector<HTMLElement>(textField)?.focus();

  useLayoutEffect(() => {
    focusText();
    return () => operation.current?.abort();
  }, []);
  useLayoutEffect(() => {
    // The picture button keeps the design's look; it is not wired here yet.
    const picture = root.current?.querySelector('[data-f="tq-pic"]');
    picture?.setAttribute("aria-disabled", "true");
    if (!canWrite) operation.current?.abort();
  }, [canWrite]);

  async function save(more: boolean) {
    if (!canWrite || operation.current) return;
    if (!draft.text.trim()) {
      setDraft({ ...draft, bad: true });
      focusText();
      return;
    }
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const item = await saveTypeQuote({
        request,
        source,
        canWrite,
        draft,
        quoteKey: quoteKey.current,
        signal: controller.signal,
      });
      if (!item || controller.signal.aborted) return;
      quoteKey.current = crypto.randomUUID();
      if (more)
        setDraft({
          ...emptyTypeQuote(nextQuoteReceipt(source, item)),
          locKind: draft.locKind,
          topics: draft.topics,
        });
      onSaved(item, more);
      if (more) queueMicrotask(focusText);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          cause instanceof Error
            ? cause.message
            : "Unable to save; retry the same quote.",
        );
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }

  const values = typeQuotePanelValues({
    source,
    draft,
    busy,
    canWrite,
    error,
    currentUserId,
    onDraft: (next) => {
      setDraft(next);
      // A changed quote is a new save intent.
      quoteKey.current = crypto.randomUUID();
    },
    onSave: (more) => void save(more),
    onClose: () => {
      operation.current?.abort();
      onClose();
    },
  });

  // "Not available yet" shows only while the picture button is hovered or
  // focused (the app's shared tip).
  const pointTo = (event: SyntheticEvent) => {
    const control = (event.target as Element).closest?.('[data-f="tq-pic"]');
    const frame = root.current?.parentElement?.getBoundingClientRect();
    if (!control || !frame) return setTip(undefined);
    const box = control.getBoundingClientRect();
    setTip({ left: box.left - frame.left, top: box.bottom - frame.top + 6 });
  };

  return (
    <div
      ref={root}
      className="type-quote-panel"
      onPointerOver={pointTo}
      onPointerLeave={() => setTip(undefined)}
      onFocus={pointTo}
      onBlur={() => setTip(undefined)}
    >
      <LiftedTypeQuotePanel {...values} />
      {error && (
        <p role="alert" className="visually-hidden">
          {error}
        </p>
      )}
      {tip && (
        <span role="tooltip" className="not-available-tip" style={tip}>
          Not available yet
        </span>
      )}
    </div>
  );
}
