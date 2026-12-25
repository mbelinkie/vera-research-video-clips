/**
 * Page picture for a web page saved with its words (#865): select, copy, log
 * and open a quote as on a PDF page, on the exact page the quote was made on.
 */
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  LibraryItemSchema,
  SavedPageQuoteRequestSchema,
  SavedPageQuoteSchema,
  SavedPageSchema,
  SavedPageTextSchema,
  type LibraryItem,
  type LibrarySource,
  type SavedPage,
  type SavedPageQuote,
  type SavedPageWordRange,
} from "@research-video/contracts";
import {
  ProjectDraftContext,
  useExpiryField,
} from "./project-expiry-drafts.tsx";
import {
  researchError,
  useResearchMutation,
  useResearchRead,
} from "./research-catalog.tsx";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchScopeError,
  verifyItem,
  type ResearchRequest,
} from "./research-library-data.ts";
import {
  indexSavedPage,
  selectedText,
  wordRange,
  type WordSelection,
} from "./saved-page-selection.ts";
import { SavedPageView } from "./saved-page-view.tsx";
import { SelectedQuoteForm } from "./selected-quote-form.tsx";

type Quote = Extract<LibraryItem, { kind: "quote" }>;

/** The newest save of a source that has words, if any. */
export async function readPageWithWords(
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
  signal: AbortSignal,
) {
  const pages = await readResearch(
    request,
    `${projectPath(projectId)}/sources/${encodeURIComponent(sourceId)}/saved-pages`,
    SavedPageSchema.array(),
    { signal },
  );
  if (
    pages.some(
      (page) => page.projectId !== projectId || page.sourceId !== sourceId,
    )
  )
    throw new ResearchScopeError("Saved page does not belong to this source.");
  return pages.find((page) => page.words.count > 0) ?? null;
}

/** Which words a quote covers, or null for a quote made any other way. */
export async function readQuoteWords(
  request: ResearchRequest,
  projectId: string,
  itemId: string,
  signal: AbortSignal,
) {
  const words = await readResearch(
    request,
    `${projectPath(projectId)}/saved-page-quotes/${encodeURIComponent(itemId)}`,
    SavedPageQuoteSchema.nullable(),
    { signal },
  );
  if (words && words.itemId !== itemId)
    throw new ResearchScopeError("These words belong to another quote.");
  return words;
}

const sameWords = (a?: SavedPageWordRange, b?: SavedPageWordRange) =>
  a?.start === b?.start && a?.end === b?.end;

export function SavedPageWorkspace({
  request,
  source,
  canWrite,
  newest,
  quote,
  words,
  wordsError,
  quotes,
  tools,
  onOpenQuote,
  onSaved,
  onReload,
}: {
  request: ResearchRequest;
  source: LibrarySource;
  canWrite: boolean;
  newest: SavedPage;
  /** The open quote. */
  quote: Quote | undefined;
  /** Its words: undefined while they load, null if it has none here. */
  words: SavedPageQuote | null | undefined;
  wordsError: string | undefined;
  /** The source's quotes, as listed now. */
  quotes: readonly Quote[];
  tools: ReactNode;
  onOpenQuote(quote: Quote): void;
  onSaved(quote: Quote): void;
  onReload(): void;
}) {
  const { projectId, id: sourceId } = source;
  const base = projectPath(projectId);
  const [zoom, setZoom] = useExpiryField(`saved-page:${sourceId}:zoom`, 1);
  // What is on screen. A quote being logged holds it still.
  const [open, setOpen] = useState<SavedPageQuote>();
  const [selection, setSelection] = useState<WordSelection>();
  const [pending, setPending] = useState<SavedPageWordRange>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [retry, setRetry] = useState(0);
  const write = useResearchMutation();
  const pageId = open?.savedPageId ?? newest.id;

  const shown = useRef<SavedPageQuote | undefined>(undefined);
  const show = useCallback((next: SavedPageQuote | undefined) => {
    shown.current = next;
    setOpen(next);
    setSelection(next && { anchor: next.words.start, focus: next.words.end });
    setError(undefined);
  }, []);
  useEffect(() => {
    if (pending || words === undefined) return;
    const now = shown.current;
    if (!words) {
      if (now) show(undefined);
    } else if (
      now?.itemId !== words.itemId ||
      !sameWords(now.words, words.words)
    )
      show(words);
  }, [words, pending, show]);

  const load = useCallback(
    async (signal: AbortSignal) => {
      const path = `${base}/saved-pages/${pageId}`;
      const [page, text] = await Promise.all([
        newest.id === pageId
          ? newest
          : readResearch(request, path, SavedPageSchema, { signal }),
        readResearch(request, `${path}/words`, SavedPageTextSchema, { signal }),
      ]);
      if (page.id !== pageId || page.sourceId !== sourceId)
        throw new ResearchScopeError(
          "Saved page does not belong to this source.",
        );
      return { page, index: indexSavedPage(text) };
    },
    // A page never changes, so its id is enough.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [request, base, sourceId, pageId],
  );
  const read = useResearchRead(load, true, retry);
  const { page, index } = read.data ?? {};

  // The words waiting to be logged survive a new sign-in, like a PDF's.
  const registry = useContext(ProjectDraftContext);
  const draftKey = `saved-page:${sourceId}:words`;
  useLayoutEffect(() => {
    if (!registry || !canWrite || !index) return;
    const saved = registry.peek<{
      page: string;
      words: SavedPageWordRange;
    }>(draftKey)?.value;
    registry.consume(draftKey);
    if (saved?.page === pageId && saved.words.end < index.words.length) {
      setPending(saved.words);
      setSelection({ anchor: saved.words.start, focus: saved.words.end });
    }
  }, [registry, canWrite, draftKey, index, pageId]);
  useLayoutEffect(() => {
    if (!registry || !canWrite || !pending) return;
    return registry.bind(draftKey, { page: pageId, words: pending });
  }, [registry, canWrite, draftKey, pageId, pending]);

  const range = selection && wordRange(selection);
  const text = useMemo(
    () => (index && range ? selectedText(index, range) : ""),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [index, range?.start, range?.end],
  );
  const tooLong = text.length > 100_000;
  const usable = !!range && !tooLong && !pending && !busy;
  const moved = !!open && !!range && !sameWords(open.words, range);

  async function moveQuote() {
    if (!open || !range || quote?.id !== open.itemId || write.current) return;
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const item = verifyItem(
        await readResearch(
          request,
          `${base}/saved-page-quotes/${open.itemId}`,
          LibraryItemSchema,
          {
            ...jsonWrite("PATCH", {
              expectedVersion: quote.version,
              words: range,
            }),
            signal: controller.signal,
          },
        ),
        projectId,
        sourceId,
      );
      if (controller.signal.aborted) return;
      if (item.kind !== "quote" || item.id !== open.itemId)
        throw new Error("The server did not return this quote.");
      shown.current = { ...open, words: range };
      setOpen(shown.current);
      onSaved(item);
    } catch (caught) {
      if (controller.signal.aborted) return;
      setError(researchError(caught, "The quote couldn’t be changed."));
      onReload();
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <section className="saved-page-workspace" aria-label="Saved page">
      <div className="research-toolbar" aria-label="Saved page controls">
        {tools}
        <label>
          Zoom{" "}
          <select
            value={zoom}
            onChange={(event) => setZoom(Number(event.target.value))}
          >
            <option value={0.75}>75%</option>
            <option value={1}>100%</option>
            <option value={1.25}>125%</option>
            <option value={1.5}>150%</option>
            <option value={2}>200%</option>
          </select>
        </label>
        {canWrite && (
          <button
            type="button"
            disabled={!usable}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setPending(range)}
          >
            Log selected text
          </button>
        )}
        {canWrite && open && (
          <button
            type="button"
            disabled={!usable || !moved || quote?.id !== open.itemId}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void moveQuote()}
          >
            {busy ? "Saving…" : "Change quote to selection"}
          </button>
        )}
        {open && pageId !== newest.id && !pending && (
          <button type="button" onClick={() => show(undefined)}>
            Show newest save
          </button>
        )}
      </div>
      {canWrite && tooLong && (
        <p role="status">
          This selection is too long (maximum 100,000 characters). Select a
          shorter passage to log a quote.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {wordsError && (
        <p role="alert">
          This quote’s place on the page couldn’t be loaded. The quote is safe.{" "}
          <button type="button" onClick={onReload}>
            Try again
          </button>
        </p>
      )}
      {read.error && (
        <p role="alert">
          {read.error}{" "}
          <button type="button" onClick={() => setRetry((n) => n + 1)}>
            Try again
          </button>
        </p>
      )}
      {!read.data && !read.error && <p role="status">Loading saved page…</p>}
      {page && index && (
        <SavedPageView
          key={page.id}
          request={request}
          page={page}
          index={index}
          zoom={zoom}
          selection={selection}
          mark={pending ?? open?.words}
          locked={!!pending || busy}
          onSelect={setSelection}
        />
      )}
      {pending && canWrite && index && (
        <SelectedQuoteForm
          name="page quote"
          request={request}
          path={`${base}/saved-pages/${pageId}/quotes`}
          source={source}
          fieldKey={`saved-page-quote:${pageId}:${pending.start}:${pending.end}`}
          text={selectedText(index, pending)}
          read={({ speaker, speakerTitle, ...rest }) =>
            SavedPageQuoteRequestSchema.safeParse({
              ...rest,
              words: pending,
              ...(speaker ? { speaker } : {}),
              ...(speakerTitle ? { speakerTitle } : {}),
            })
          }
          onClose={() => setPending(undefined)}
          onSaved={(saved) => {
            shown.current = {
              itemId: saved.id,
              savedPageId: pageId,
              words: pending,
            };
            setOpen(shown.current);
            setPending(undefined);
            onSaved(saved);
          }}
        />
      )}
      {quotes.length > 0 && (
        <section className="research-quotes" aria-label="Saved quotes">
          <h3>Saved quotes</h3>
          <ul>
            {quotes.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  disabled={!!pending || busy}
                  aria-pressed={quote?.id === item.id}
                  onClick={() => onOpenQuote(item)}
                >
                  {item.content.text}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
