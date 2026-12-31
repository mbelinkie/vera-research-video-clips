import {
  keywordWordIndex,
  staleKeywordNotice,
  type RetainedKeywordTarget,
} from "./source-route.ts";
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
  ResearchRequestError,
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
import {
  matchSavedPageReveal,
  clearRevealSequence,
  validRevealRange,
  type SavedPageRevealTarget,
  type SavedQuoteOpenRequest,
} from "./saved-page-reveal.ts";
import { SavedPageView } from "./saved-page-view.tsx";
import { SelectedQuoteForm } from "./selected-quote-form.tsx";
import { VeraLoading } from "./vera-logo.tsx";

type Quote = Extract<LibraryItem, { kind: "quote" }>;

const sameWords = (a?: SavedPageWordRange, b?: SavedPageWordRange) =>
  a?.start === b?.start && a?.end === b?.end;

export function SavedPageWorkspace({
  request,
  source,
  canWrite,
  newest,
  keywordTarget,
  quote,
  words,
  wordsError,
  quotes,
  tools,
  hidden,
  revealRequest,
  onRevealConsumed,
  onRequestOpenQuote,
  onOpenQuote,
  onCloseQuote,
  onSaved,
  onReload,
}: {
  request: ResearchRequest;
  source: LibrarySource;
  canWrite: boolean;
  newest: SavedPage;
  keywordTarget?:
    Extract<RetainedKeywordTarget, { kind: "saved_page_keyword" }> | undefined;
  /** The open quote. */
  quote: Quote | undefined;
  /** Its words: undefined while they load, null if it has none here. */
  words: SavedPageQuote | null | undefined;
  wordsError: string | undefined;
  /** The source's quotes, as listed now. */
  quotes: readonly Quote[];
  tools: ReactNode;
  /** Another view is showing. A selection or an unsaved quote waits here. */
  hidden: boolean;
  revealRequest: SavedQuoteOpenRequest | undefined;
  onRevealConsumed(sequence: number): void;
  /** A deliberate list click, unlike conflict reconciliation below. */
  onRequestOpenQuote(quote: Quote): void;
  onOpenQuote(quote: Quote): void;
  onCloseQuote(): void;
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
  const registry = useContext(ProjectDraftContext);
  const draftKey = `saved-page:${sourceId}:words`;
  type Draft = { page: string; words: SavedPageWordRange };
  // Word numbers mean nothing on another page. A save that arrives later is
  // shown only once nothing is selected, open or being logged on this one.
  const [homeId, setHomeId] = useState(
    () =>
      (canWrite && registry?.peek<Draft>(draftKey)?.value.page) || newest.id,
  );
  const pageId = open?.savedPageId ?? homeId;
  const inUse = !!open || !!selection || !!pending || words !== null;
  useEffect(() => {
    if (!inUse) setHomeId(newest.id);
  }, [inUse, newest.id]);

  const [focusTurn, setFocusTurn] = useState(0);
  const focusPage = () => setFocusTurn((n) => n + 1);

  const shown = useRef<SavedPageQuote | undefined>(undefined);
  const show = useCallback((next: SavedPageQuote | undefined) => {
    shown.current = next;
    setOpen(next);
    setSelection(next && { anchor: next.words.start, focus: next.words.end });
    setError(undefined);
  }, []);
  const quoteId = quote?.id;
  useEffect(() => {
    if (pending) return;
    const now = shown.current;
    // While a quote's words load, the last one stays. If they can't load, a
    // different quote's words must not look like this one's.
    if (words === undefined) {
      if (wordsError && now && now.itemId !== quoteId) show(undefined);
      return;
    }
    if (!words) {
      if (now) show(undefined);
    } else if (now?.itemId !== words.itemId) show(words);
    else if (!sameWords(now.words, words.words)) {
      // Someone moved it. Keep what this person has selected since.
      shown.current = words;
      setOpen(words);
      setSelection((current) =>
        current && sameWords(wordRange(current), now.words)
          ? { anchor: words.words.start, focus: words.words.end }
          : current,
      );
    }
  }, [words, wordsError, quoteId, pending, show]);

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
  const keywordWord =
    keywordTarget &&
    page &&
    index &&
    page.id === keywordTarget.savedPageId &&
    page.words.sha256 === keywordTarget.wordsSha256
      ? keywordWordIndex(
          index.words.map((word) => word.before + word.text),
          keywordTarget.firstTerm,
          keywordTarget.aliasPhrase,
        )
      : undefined;
  const keywordReveal =
    keywordTarget && keywordWord !== undefined && keywordWord >= 0
      ? { intentId: keywordTarget.intentId, word: keywordWord }
      : undefined;
  // Only a terminal failure of the requested page (not the previous page
  // still showing while the quote loads) can discard this open.
  const discardReveal =
    !!revealRequest &&
    words?.itemId === revealRequest.quoteId &&
    words.savedPageId === pageId &&
    (read.refused ||
      (!!page &&
        !!index &&
        !validRevealRange(words.words, index.words.length)));
  useEffect(() => {
    if (discardReveal && revealRequest)
      onRevealConsumed(revealRequest.sequence);
  }, [discardReveal, revealRequest, onRevealConsumed]);
  const quoteReveal = matchSavedPageReveal({
    request: discardReveal ? undefined : revealRequest,
    quoteId,
    words,
    open,
    page,
    wordCount: index?.words.length,
    hidden,
    locked: !!pending || busy,
    failed: !!wordsError || !!read.error,
  });

  // Local actions have their own turns. A background change to open/mark
  // never creates one, and changing the keyed page does not replay one.
  const [localReveal, setLocalReveal] = useState<SavedPageRevealTarget>();
  const localSequence = useRef(0);
  const revealLocal = useCallback((pageId: string, start: number) => {
    setLocalReveal({
      kind: "local",
      sequence: ++localSequence.current,
      pageId,
      start,
    });
  }, []);
  const localMatches =
    localReveal?.pageId === pageId &&
    localReveal.start === (pending ?? open?.words)?.start;
  useEffect(() => {
    if (
      localReveal &&
      (!localMatches || (revealRequest && !pending) || read.refused)
    )
      setLocalReveal((current) =>
        clearRevealSequence(current, localReveal.sequence),
      );
  }, [localReveal, localMatches, revealRequest, pending, read.refused]);
  const revealTarget =
    quoteReveal ??
    (localMatches && (!revealRequest || pending) && !read.error && !hidden
      ? localReveal
      : undefined);
  const acknowledge = useCallback(
    (target: SavedPageRevealTarget) => {
      if (target.kind === "quote") onRevealConsumed(target.sequence);
      else
        setLocalReveal((current) =>
          clearRevealSequence(current, target.sequence),
        );
    },
    [onRevealConsumed],
  );

  // The words waiting to be logged survive a new sign-in, like a PDF's.
  useLayoutEffect(() => {
    if (!registry || !canWrite || !index) return;
    const saved = registry.peek<Draft>(draftKey)?.value;
    registry.consume(draftKey);
    if (
      saved?.page === pageId &&
      validRevealRange(saved.words, index.words.length)
    ) {
      revealLocal(pageId, saved.words.start);
      setPending(saved.words);
      setSelection({ anchor: saved.words.start, focus: saved.words.end });
    }
  }, [registry, canWrite, draftKey, index, pageId, revealLocal]);
  useLayoutEffect(() => {
    if (!registry || !canWrite || !pending) return;
    return registry.bind(draftKey, { page: pageId, words: pending });
  }, [registry, canWrite, draftKey, pageId, pending]);

  const select = useCallback((next: WordSelection | undefined) => {
    setSelection(next);
    setError(undefined);
  }, []);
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
      if (range.start !== open.words.start) revealLocal(pageId, range.start);
      shown.current = { ...open, words: range };
      setOpen(shown.current);
      focusPage();
      onSaved(item);
    } catch (caught) {
      if (controller.signal.aborted) return;
      if (caught instanceof ResearchRequestError && caught.status === 409) {
        // Fetch the newer version, so trying again can work.
        const latest = await readResearch(
          request,
          `${base}/items/${open.itemId}`,
          LibraryItemSchema,
          { signal: controller.signal },
        ).catch(() => undefined);
        if (controller.signal.aborted) return;
        if (latest?.kind === "quote" && latest.sourceId === sourceId)
          onOpenQuote(latest);
        setError(
          "Someone changed this quote after you opened it. Your selection is kept. Choose Change quote to selection again to use it.",
        );
      } else setError(researchError(caught, "The quote couldn’t be changed."));
      onReload();
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <section
      className="saved-page-workspace"
      aria-label="Saved page"
      hidden={hidden}
    >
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
            onClick={() => {
              if (range && range.start !== open?.words.start)
                revealLocal(pageId, range.start);
              setPending(range);
            }}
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
        {pageId !== newest.id && !pending && (
          <button
            type="button"
            onClick={() => {
              setLocalReveal(undefined);
              show(undefined);
              setHomeId(newest.id);
              onCloseQuote();
            }}
          >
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
      {keywordTarget && read.loaded && !keywordReveal && (
        <p role="status">{staleKeywordNotice}</p>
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
      {!read.data && !read.error && (
        <VeraLoading>Loading saved page…</VeraLoading>
      )}
      {page && index && (
        <SavedPageView
          key={page.id}
          request={request}
          page={page}
          index={index}
          zoom={zoom}
          selection={selection}
          mark={pending ?? open?.words}
          keywordReveal={keywordReveal}
          locked={!!pending || busy}
          focusTurn={focusTurn}
          hidden={hidden}
          revealTarget={revealTarget}
          onRevealConsumed={acknowledge}
          onSelect={select}
        />
      )}
      <div className="saved-page-records">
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
            onClose={() => {
              setLocalReveal(undefined);
              setPending(undefined);
              focusPage();
            }}
            onSaved={(saved) => {
              shown.current = {
                itemId: saved.id,
                savedPageId: pageId,
                words: pending,
              };
              setOpen(shown.current);
              setPending(undefined);
              focusPage();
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
                    onClick={() => onRequestOpenQuote(item)}
                  >
                    {item.content.text}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </section>
  );
}
