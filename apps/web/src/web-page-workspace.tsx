import {
  keywordTextDigest,
  keywordWordIndex,
  staleKeywordNotice,
  type RetainedKeywordTarget,
} from "./source-route.ts";
import { offReason, waitReason } from "./off-reason.ts";
import {
  ProjectDraftContext,
  useExpiryField,
} from "./project-expiry-drafts.tsx";
import {
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import {
  CreateItemRequestSchema,
  LibraryItemSchema,
  LibrarySourceSchema,
  UpdateSourceRequestSchema,
  type LibraryItem,
  type LibrarySource,
} from "@research-video/contracts";
import {
  readSavedSourcePicture,
  jsonWrite,
  listItems,
  readResearch,
  researchPageSize,
  projectPath,
  ResearchRequestError,
  verifyItem,
  verifySource,
  type ResearchRequest,
} from "./research-library-data.ts";
import {
  ResearchImage,
  researchError,
  sourceKinds,
  sourceTitle,
  useResearchMutation,
  useResearchRead,
} from "./research-catalog.tsx";
import { findExactQuoteSpan, selectionQuote } from "./quote-spans.ts";
import { articleWords, spanOf } from "./lifted/web-page-body-values.ts";
import {
  readWordSelection,
  WebPageBody,
  WebPageFailedHead,
} from "./web-page-body.tsx";
import {
  useCompact,
  VideoSourceHead,
  WhyStatus,
} from "./video-source-head.tsx";
import {
  useSourceReason,
  type PendingSourceReason,
  type SourceReasonHead,
} from "./source-reason.ts";
import { useMemberNames } from "./video-rail-records.ts";
import { keywordPhrasesFor } from "./project-keyword-phrases.ts";
import { useProjectKeywords } from "./video-transcript-records.ts";
import { LiftedWebPageFailed } from "./lifted/web-page-failed.generated.tsx";
import {
  webPageFailedValues,
  failedArticleControlReason,
  safeFailedArticleUrl,
  type FailedValuesData,
} from "./lifted/web-page-failed-values.ts";

import { isDesktopRuntime } from "./api-client.ts";
import { readSourcePage } from "./page-workspace-data.ts";
import {
  captureCropKey,
  captureCropTarget,
  type CaptureCropTarget,
} from "./still-workspace-values.ts";
import { readPageWithWords, readQuoteWords } from "./saved-page-quotes.ts";
import {
  clearRevealSequence,
  type SavedQuoteOpenRequest,
} from "./saved-page-reveal.ts";
import {
  readingViewOf,
  sameReaderScope,
  WebPageSourceView,
  type ReaderScope,
} from "./web-page-source-view.tsx";

/** Neither is needed until Page picture is opened, and the first only for a
 * page saved without its words. */
const PagePictureWorkspace = lazy(() =>
  import("./page-picture-workspace.tsx").then(({ PagePictureWorkspace }) => ({
    default: PagePictureWorkspace,
  })),
);
const SavedPageWorkspace = lazy(() =>
  import("./saved-page-workspace.tsx").then(({ SavedPageWorkspace }) => ({
    default: SavedPageWorkspace,
  })),
);

const failedControls =
  '[data-f="retry-extract"], .lift-web-page-failed-1, .lift-web-page-failed-4, [data-f="lq-edit"]';

function FailedArticle({
  root,
  ...data
}: FailedValuesData & { root: React.RefObject<HTMLDivElement | null> }) {
  const [tip, setTip] = useState<{
    left: number;
    top: number;
    control: Element;
  }>();
  const originalUrl = safeFailedArticleUrl(data.source.bibliography.url?.value);
  const desktop = isDesktopRuntime();
  // The lift has no disabled props for these prototype controls.
  const reasonFor = (control: Element) =>
    failedArticleControlReason(
      control.matches('[data-f="retry-extract"]')
        ? "retry"
        : control.matches(".lift-web-page-failed-1")
          ? "original"
          : control.matches(".lift-web-page-failed-4")
            ? "library"
            : "edit",
      data.canWrite,
      !!data.onViewInLibrary,
      originalUrl,
      desktop,
    );
  useLayoutEffect(() => {
    for (const button of root.current?.querySelectorAll(failedControls) ?? []) {
      if (reasonFor(button)) button.setAttribute("aria-disabled", "true");
      else button.removeAttribute("aria-disabled");
    }
  });
  function pointTo(event: SyntheticEvent) {
    const control = (event.target as Element).closest(failedControls);
    const frame = root.current?.getBoundingClientRect();
    if (!control || !frame) return setTip(undefined);
    const box = control.getBoundingClientRect();
    const reason = reasonFor(control);
    if (!reason) return setTip(undefined);
    setTip({
      left: box.left - frame.left,
      top: box.bottom - frame.top + 6,
      control,
    });
  }
  const tipReason = tip && reasonFor(tip.control);
  return (
    <div
      ref={root}
      className="web-page-body-frame"
      onClickCapture={(event) => {
        const control = (event.target as Element).closest(failedControls);
        if (control && reasonFor(control)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (
          control?.matches(".lift-web-page-failed-1") &&
          originalUrl &&
          !desktop
        ) {
          event.preventDefault();
          event.stopPropagation();
          window.open(originalUrl, "_blank", "noopener,noreferrer");
        }
      }}
      onPointerOver={pointTo}
      onPointerLeave={() => setTip(undefined)}
      onFocus={pointTo}
      onBlur={() => setTip(undefined)}
    >
      <LiftedWebPageFailed {...webPageFailedValues(data)} />
      {tip && tipReason && (
        <span
          role="tooltip"
          className="not-available-tip"
          style={{ left: tip.left, top: tip.top }}
        >
          {tipReason}
        </span>
      )}
    </div>
  );
}

/** The same guarded Why note is available in Source details in either view. */
function SourceReasonDetails({ head }: { head: SourceReasonHead }) {
  const { controller, state } = head;
  const disabled =
    !controller.canWrite || state.busy || !state.confirmed || state.needsReload;
  return (
    <section aria-label="Why added" className="web-page-reason-details">
      <strong>Why added</strong>
      {state.editing ? (
        <>
          <textarea
            aria-label="Why added"
            rows={3}
            value={state.draft}
            readOnly={!controller.canWrite || state.busy}
            onChange={(event) => controller.change(event.target.value)}
          />
          <span aria-live="polite">
            {state.over
              ? "200-character limit. The extra text wasn’t added."
              : `${state.draft.length} / 200`}
          </span>
          <div className="action-row">
            <button
              type="button"
              disabled={disabled}
              onClick={() => void controller.save()}
            >
              Save Why note
            </button>
            <button
              type="button"
              disabled={state.busy}
              onClick={controller.cancel}
            >
              Cancel Why edit
            </button>
          </div>
          <span>Shared with the project. Leave empty to remove.</span>
        </>
      ) : (
        <>
          <p>
            {state.confirmed
              ? (state.confirmed.reason?.text ?? "No Why note.")
              : "Why note could not be read."}
          </p>
          {state.confirmed?.reason && (
            <span>Last edited by {state.confirmed.reason.updatedByName}</span>
          )}
          {controller.canWrite && (
            <button type="button" disabled={disabled} onClick={controller.edit}>
              Edit Why note
            </button>
          )}
        </>
      )}
      <WhyStatus head={{ controller, state: { ...state, open: true } }} />
    </section>
  );
}

type Quote = Extract<LibraryItem, { kind: "quote" }>;

export function WebPageWorkspace({
  source,
  request,
  canWrite,
  refresh,
  onSourceChange,
  onBackToSources,
  pendingReason,
  onReasonResolved,
  onLogged,
  onManualQuote,
  onViewInLibrary,
  onCaptureCrop,
  recentQuote,
  comments,
  records,
  userId,
  startOnPicture = false,
  keywordTarget,
}: {
  source: LibrarySource;
  /** Opened from its saved Page: show Page picture before Text. */
  startOnPicture?: boolean;
  keywordTarget?: RetainedKeywordTarget | undefined;
  request: ResearchRequest;
  canWrite: boolean;
  refresh: number;
  onSourceChange(source: LibrarySource): void;
  onBackToSources(): void;
  pendingReason?: PendingSourceReason | undefined;
  onReasonResolved?(): void;
  onLogged(): void;
  onManualQuote(quote?: Quote): void;
  onViewInLibrary?(quote: Quote): void;
  onCaptureCrop?(target?: CaptureCropTarget): void;
  recentQuote?: Quote | undefined;
  comments?(onOpen: () => void): ReactNode;
  /** The source's other records (stills, the manual quote editor). */
  records?: ReactNode;
  userId?: string | undefined;
}) {
  const { projectId, id: sourceId } = source;
  const base = projectPath(projectId);
  const [storedView, setView] = useExpiryField<"text" | "picture" | "details">(
    `page:${sourceId}:${source.version}:view`,
    startOnPicture ? "picture" : "text",
  );
  const view = readingViewOf(storedView);
  const [detailsOpen, setDetailsOpen] = useExpiryField(
    `page:${sourceId}:${source.version}:details-open`,
    false,
  );
  // Older expiry drafts can contain the third, citation-only view. Migrate
  // that value into the independent panel without changing the reader key.
  useLayoutEffect(() => {
    if (storedView === "details") {
      setDetailsOpen(true);
      setView("text");
    }
  }, [storedView, setDetailsOpen, setView]);
  // The reason controller stays alive across both headers and Source details.
  const reasonHead = useSourceReason(
    request,
    projectId,
    sourceId,
    canWrite,
    pendingReason,
    onLogged,
    onReasonResolved,
  );
  const [quotePage, setQuotePage] = useState(0);
  const [selectedQuote, setSelectedQuote] = useState<Quote>();
  const [openRequest, setOpenRequest] = useState<
    SavedQuoteOpenRequest & { scope: ReaderScope }
  >();
  const openSequence = useRef(0);
  const acknowledgeReveal = useCallback((sequence: number) => {
    setOpenRequest((current) => clearRevealSequence(current, sequence));
  }, []);
  const [focusQuoteId, setFocusQuoteId] = useState<string>();
  const extraction =
    "extraction" in source.details ? source.details.extraction : undefined;
  const text = extraction?.status === "ready" ? extraction.text : "";
  const registry = useContext(ProjectDraftContext);
  const anchorKey = `page:${sourceId}:${source.version}:anchor`;
  type SavedAnchor = {
    span: { start: number; end: number };
    text: string;
    fromKeys: boolean;
    key: string;
  };
  const [pending, setPending] = useState<
    | {
        selection: ReturnType<typeof selectionQuote>;
        span: { start: number; end: number };
        /** Made with Shift and the arrow keys, so the runs draw it. */
        fromKeys: boolean;
        key: string;
      }
    | undefined
  >(() => {
    const saved = canWrite
      ? registry?.peek<SavedAnchor>(anchorKey)?.value
      : undefined;
    if (
      !saved ||
      !Number.isInteger(saved.span.start) ||
      !Number.isInteger(saved.span.end) ||
      saved.span.start < 0 ||
      saved.span.end > text.length ||
      saved.span.start >= saved.span.end ||
      !text.slice(saved.span.start, saved.span.end).trim()
    )
      return undefined;
    const selection = selectionQuote(text, saved.span.start, saved.span.end);
    return selection.text === saved.text
      ? {
          span: saved.span,
          selection,
          fromKeys: saved.fromKeys,
          key: saved.key,
        }
      : undefined;
  });
  useLayoutEffect(() => {
    if (!registry || !canWrite) return;
    registry.consume(anchorKey);
    if (
      pending &&
      pending.span.start >= 0 &&
      pending.span.end <= text.length &&
      pending.span.start < pending.span.end &&
      text.slice(pending.span.start, pending.span.end).trim()
    ) {
      const selection = selectionQuote(
        text,
        pending.span.start,
        pending.span.end,
      );
      if (selection.text === pending.selection.text)
        return registry.bind(anchorKey, {
          span: pending.span,
          text: selection.text,
          fromKeys: pending.fromKeys,
          key: pending.key,
        });
    }
  }, [registry, canWrite, anchorKey, pending, text]);
  const [speaker, setSpeaker] = useExpiryField(
    `page:${sourceId}:${source.version}:speaker`,
    "",
    canWrite && Boolean(pending),
    "Page quote speaker",
  );
  const [speakerTitle, setSpeakerTitle] = useExpiryField(
    `page:${sourceId}:${source.version}:speaker-title`,
    "",
    canWrite && Boolean(pending),
    "Page quote speaker",
  );
  const [topics, setTopics] = useExpiryField(
    `page:${sourceId}:${source.version}:topics`,
    "",
    canWrite && Boolean(pending),
    "Page quote Topics",
  );
  const [notes, setNotes] = useExpiryField(
    `page:${sourceId}:${source.version}:notes`,
    "",
    canWrite && Boolean(pending),
    "Page quote note",
  );
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  // The design's article text (its runs carry clean text offsets).
  const textRoot = useRef<HTMLDivElement>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const failedRoot = useRef<HTMLDivElement>(null);
  const readerScroll = useRef<HTMLDivElement>(null);
  // Use the real source top, including wrapped app chrome and any banners.
  // Only this web-page source gets a viewport-bounded shell.
  useLayoutEffect(() => {
    const frame = workspace.current?.parentElement;
    if (!frame) return;
    const shell = frame.closest<HTMLElement>(".shell");
    const update = () => {
      if (!frame.getClientRects().length) return;
      const top =
        frame.getBoundingClientRect().top +
        window.scrollY +
        (shell?.scrollTop ?? 0);
      const value = `${Math.max(0, top)}px`;
      if (frame.style.getPropertyValue("--web-page-source-top") !== value)
        frame.style.setProperty("--web-page-source-top", value);
    };
    update();
    const observer = new ResizeObserver(update);
    for (
      let element: Element | null = frame;
      element;
      element = element.parentElement
    ) {
      for (
        let sibling = element.previousElementSibling;
        sibling;
        sibling = sibling.previousElementSibling
      )
        observer.observe(sibling);
      if (element === shell) break;
      if (element.parentElement) observer.observe(element.parentElement);
    }
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      frame.style.removeProperty("--web-page-source-top");
    };
  }, []);
  const pictureScope: ReaderScope = { request, projectId, sourceId, userId };
  const [startedPicture, setStartedPicture] = useState<ReaderScope>();
  const [pictureRefresh, setPictureRefresh] = useState(0);
  const pictureEnabled =
    view === "picture" || sameReaderScope(startedPicture, pictureScope);
  useLayoutEffect(() => {
    if (view === "picture")
      setStartedPicture({ request, projectId, sourceId, userId });
  }, [view, request, projectId, sourceId, userId]);
  const write = useResearchMutation();
  const span = selectedQuote && findExactQuoteSpan(text, selectedQuote.content);
  const words = useMemo(() => articleWords(text), [text]);
  const [keywordNotice, setKeywordNotice] = useState("");
  const [revealWord, setRevealWord] = useState<{
    intentId: string;
    word: number;
  }>();
  const handledKeyword = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!keywordTarget || handledKeyword.current === keywordTarget.intentId)
      return;
    if (keywordTarget.kind === "saved_page_keyword") {
      handledKeyword.current = keywordTarget.intentId;
      setView("picture");
      return;
    }
    if (keywordTarget.kind !== "web_keyword") return;
    let cancelled = false;
    void keywordTextDigest(text)
      .then((digest) => {
        if (cancelled) return;
        handledKeyword.current = keywordTarget.intentId;
        const parts = words.W.map((_, i) =>
          text.slice(
            i === 0 ? 0 : words.WC[i]!,
            words.WC[i + 1] ?? text.length,
          ),
        );
        const word =
          digest === keywordTarget.textSha256
            ? keywordWordIndex(
                parts,
                keywordTarget.firstTerm,
                keywordTarget.aliasPhrase,
              )
            : undefined;
        if (word === undefined || word < 0)
          setKeywordNotice(staleKeywordNotice);
        else {
          setView("text");
          setRevealWord({ intentId: keywordTarget.intentId, word });
          setKeywordNotice("Opened first keyword hit.");
        }
      })
      .catch(() => {
        if (!cancelled) setKeywordNotice(staleKeywordNotice);
      });
    return () => {
      cancelled = true;
    };
  }, [keywordTarget, text, words, setView]);
  const compact = useCompact();
  const phrases = useProjectKeywords(request, projectId, !!text, refresh);
  const keywords = useMemo(
    () => keywordPhrasesFor(phrases, undefined),
    [phrases],
  );
  const { memberName } = useMemberNames(request, projectId, true, refresh);
  const failedView = view === "text" && !text;

  const loadQuotes = useCallback(
    async (signal: AbortSignal) => {
      const query = new URLSearchParams({
        kind: "quote",
        sourceId,
        limit: String(researchPageSize),
        offset: String(quotePage * researchPageSize),
      });
      const items = await listItems(request, projectId, query, signal);
      return items.filter((item): item is Quote => item.kind === "quote");
    },
    [projectId, quotePage, request, sourceId],
  );
  const quotes = useResearchRead(loadQuotes, true, refresh + retry, true);
  const [topPicture, setTopPicture] = useState(false);
  const pictureItemId = topPicture ? undefined : selectedQuote?.id;
  const requestOpenQuote = (quote: Quote) => {
    setSelectedQuote(quote);
    setTopPicture(false);
    setOpenRequest({
      sequence: ++openSequence.current,
      quoteId: quote.id,
      scope: pictureScope,
    });
  };
  const loadPicture = useCallback(
    (signal: AbortSignal) =>
      readSavedSourcePicture(
        request,
        projectId,
        sourceId,
        pictureItemId,
        signal,
      ),
    [projectId, pictureItemId, request, sourceId, userId],
  );
  const picture = useResearchRead(
    loadPicture,
    pictureEnabled,
    refresh + retry + pictureRefresh,
  );
  const loadPage = useCallback(
    (signal: AbortSignal) =>
      readSourcePage(request, projectId, sourceId, signal),
    [request, projectId, sourceId, userId],
  );
  const page = useResearchRead(
    loadPage,
    pictureEnabled,
    refresh + retry + pictureRefresh,
    true,
  );
  // A page saved with its words shows them, unless the open quote has a
  // picture of its own or the person chose another picture.
  // Once opened it stays, out of sight, so leaving loses nothing unsaved.
  const [wordsOpened, setWordsOpened] = useState<ReaderScope>();
  const loadWords = useCallback(
    (signal: AbortSignal) =>
      readPageWithWords(request, projectId, sourceId, signal),
    [request, projectId, sourceId, userId],
  );
  const withWords = useResearchRead(
    loadWords,
    pictureEnabled,
    refresh + retry + pictureRefresh,
  );
  const wordsPage = withWords.data ?? undefined;
  useEffect(() => {
    if (
      keywordTarget?.kind === "saved_page_keyword" &&
      (withWords.loaded || withWords.error) &&
      wordsPage?.id !== keywordTarget.savedPageId
    )
      setKeywordNotice(staleKeywordNotice);
  }, [keywordTarget, withWords.loaded, withWords.error, wordsPage]);
  const openQuoteId = selectedQuote?.id;
  const loadQuoteWords = useCallback(
    async (signal: AbortSignal) =>
      openQuoteId
        ? readQuoteWords(request, projectId, openQuoteId, signal)
        : null,
    [request, projectId, openQuoteId, userId],
  );
  const quoteWords = useResearchRead(
    loadQuoteWords,
    pictureEnabled && !!wordsPage,
    refresh + retry + pictureRefresh,
  );
  // A request belongs to the current reader and selected item, not to a
  // retained picture or the next session. A transient failure may be retried.
  const discardOpenRequest =
    !!openRequest &&
    (!sameReaderScope(openRequest.scope, pictureScope) ||
      openRequest.quoteId !== openQuoteId ||
      quotes.refused ||
      quoteWords.refused ||
      withWords.refused ||
      withWords.data === null ||
      quoteWords.data === null ||
      (!!quoteWords.data && quoteWords.data.itemId !== openRequest.quoteId));
  const revealRequest = discardOpenRequest ? undefined : openRequest;
  useEffect(() => {
    if (discardOpenRequest && openRequest)
      acknowledgeReveal(openRequest.sequence);
  }, [discardOpenRequest, openRequest, acknowledgeReveal]);
  const [pictureChoice, setPictureChoice] = useState<{
    quoteId: string | undefined;
    words: boolean;
  }>();
  const selectedKeywordPicture = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      keywordTarget?.kind !== "saved_page_keyword" ||
      wordsPage?.id !== keywordTarget.savedPageId ||
      selectedKeywordPicture.current === keywordTarget.intentId
    )
      return;
    selectedKeywordPicture.current = keywordTarget.intentId;
    setPictureChoice({ quoteId: openQuoteId, words: true });
  }, [keywordTarget, wordsPage, openQuoteId]);
  const choice =
    pictureChoice?.quoteId === openQuoteId ? pictureChoice?.words : undefined;
  const chooseWords = (words: boolean) =>
    setPictureChoice({ quoteId: openQuoteId, words });

  const capture = picture.data;
  const asset =
    capture?.assets.find(
      ({ role }) => role === "passage" && capture.itemId === pictureItemId,
    ) ?? capture?.assets.find(({ role }) => role === "top");

  const cropTarget =
    canWrite && view === "picture" && picture.loaded && capture && asset
      ? captureCropTarget(projectId, sourceId, capture, asset.role)
      : undefined;
  const cropKey = cropTarget && captureCropKey(cropTarget);
  // A draft belongs to the selected picture, not to the next quote/view.
  useLayoutEffect(
    () => () => onCaptureCrop?.(),
    [onCaptureCrop, request, cropKey, pictureItemId, topPicture, view],
  );

  // Preserve the mounted pin through a successful null poll or transient
  // network error. Authoritative access/scope refusals still unmount it.
  const [openedPage, setOpenedPage] = useState<ReaderScope>();
  useEffect(() => {
    if (!pictureEnabled || page.refused) setOpenedPage(undefined);
    else if (page.data) setOpenedPage({ request, projectId, sourceId, userId });
  }, [
    pictureEnabled,
    page.data,
    page.refused,
    request,
    projectId,
    sourceId,
    userId,
  ]);
  const retainedPage =
    !page.refused && sameReaderScope(openedPage, pictureScope);
  const quoteWordsKnown = quoteWords.loaded || !!quoteWords.error;
  const known = quoteWordsKnown && (page.loaded || !!page.error);
  const byDefault =
    !!quoteWords.data ||
    (!page.data &&
      !retainedPage &&
      (!pictureItemId || (picture.loaded && asset?.role !== "passage")));
  const decided =
    choice ??
    (known && (quoteWords.data || !pictureItemId || picture.loaded)
      ? byDefault
      : undefined);
  // While another quote's words load, the page stays as it is.
  const wordsShown = useRef(false);
  const wordsSelected = !!wordsPage && (decided ?? wordsShown.current);
  const showWords = view === "picture" && wordsSelected;
  useEffect(() => {
    if (view === "picture") wordsShown.current = showWords;
    if (!showWords) return;
    setWordsOpened({ request, projectId, sourceId, userId });
    // A Page that someone saves meanwhile doesn't take over the view.
    if (choice === undefined && decided)
      setPictureChoice({ quoteId: openQuoteId, words: true });
  }, [
    view,
    showWords,
    choice,
    decided,
    openQuoteId,
    request,
    projectId,
    sourceId,
    userId,
  ]);
  // Don't show another picture for the moment it takes to find the words.
  const findingWords =
    pictureEnabled &&
    !page.data &&
    !retainedPage &&
    !wordsSelected &&
    !picture.error &&
    (wordsPage ? decided === undefined : !withWords.loaded && !withWords.error);
  const showPageWorkspace =
    pictureEnabled &&
    !wordsSelected &&
    !findingWords &&
    !page.refused &&
    (page.loaded || page.error || retainedPage) &&
    (!pictureItemId ||
      ((picture.loaded || picture.error) && asset?.role !== "passage")) &&
    (!!page.data ||
      retainedPage ||
      ((picture.loaded || picture.error) && !asset));
  // Once shown it stays, out of sight, while a quote's own picture or words
  // are read or take its place: the place, zoom and an unsaved box survive.
  const [openedWorkspace, setOpenedWorkspace] = useState<ReaderScope>();
  useEffect(() => {
    if (showPageWorkspace)
      setOpenedWorkspace({ request, projectId, sourceId, userId });
  }, [showPageWorkspace, request, projectId, sourceId, userId]);
  const keepPageWorkspace =
    showPageWorkspace ||
    (retainedPage && sameReaderScope(openedWorkspace, pictureScope));

  useEffect(() => {
    if (
      recentQuote &&
      recentQuote.projectId === projectId &&
      recentQuote.sourceId === sourceId
    ) {
      setOpenRequest(undefined);
      setSelectedQuote(recentQuote);
      setTopPicture(false);
      setQuotePage(0);
      setFocusQuoteId(recentQuote.id);
    }
  }, [recentQuote, projectId, sourceId]);

  useEffect(() => {
    if (!focusQuoteId) return;
    const target = Array.from(
      workspace.current?.querySelectorAll<HTMLElement>(
        "[data-open], [data-lq], [data-saved-quote]",
      ) ?? [],
    ).find(
      (card) =>
        !card.closest("[hidden]") &&
        (card.dataset.open ?? card.dataset.lq ?? card.dataset.savedQuote) ===
          focusQuoteId,
    );
    if (target) {
      target.focus();
      setFocusQuoteId(undefined);
    }
  }, [focusQuoteId, quotes.data, view]);

  function selectWords([a, b]: [number, number], fromKeys: boolean) {
    if (view !== "text" || !text || !canWrite || write.current) return;
    const exact = spanOf(words, a, b);
    const selected = selectionQuote(text, exact.start, exact.end);
    setPending((current) =>
      current?.span.start === exact.start && current.span.end === exact.end
        ? current.fromKeys === fromKeys
          ? current
          : { ...current, fromKeys }
        : {
            selection: selected,
            span: exact,
            fromKeys,
            key: crypto.randomUUID(),
          },
    );
  }

  function clearSelection() {
    if (!canWrite || write.current) return;
    window.getSelection()?.removeAllRanges();
    setPending(undefined);
    setError(undefined);
  }

  function clearDraft() {
    window.getSelection()?.removeAllRanges();
    setPending(undefined);
    setTopics("");
    setNotes("");
    setSpeaker("");
    setSpeakerTitle("");
    setError(undefined);
  }

  useEffect(() => {
    function onSelectionChange() {
      if (
        view !== "text" ||
        !textRoot.current ||
        !text ||
        !canWrite ||
        write.current
      )
        return;
      const range = readWordSelection(textRoot.current, words);
      if (range) selectWords(range, false);
    }
    document.addEventListener("selectionchange", onSelectionChange);
    return () =>
      document.removeEventListener("selectionchange", onSelectionChange);
  });

  async function logQuote(event: FormEvent) {
    event.preventDefault();
    if (!pending || !canWrite || write.current) return;
    const body = CreateItemRequestSchema.safeParse({
      kind: "quote",
      sourceId,
      content: {
        ...pending.selection,
        ...(speaker.trim() ? { speaker: speaker.trim() } : {}),
        ...(speakerTitle.trim() ? { speakerTitle: speakerTitle.trim() } : {}),
      },
      notes,
      topics: topics
        .split(",")
        .map((topic) => topic.trim())
        .filter(Boolean),
      idempotencyKey: pending.key,
    });
    if (!body.success) {
      setError(body.error.issues[0]?.message ?? "Check the quote fields.");
      return;
    }
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const item = verifyItem(
        await readResearch(request, `${base}/items`, LibraryItemSchema, {
          ...jsonWrite("POST", body.data),
          signal: controller.signal,
        }),
        projectId,
        sourceId,
      );
      if (controller.signal.aborted) return;
      if (item.kind !== "quote")
        throw new Error("The saved item is not a quote.");
      setOpenRequest(undefined);
      setSelectedQuote(item);
      setTopPicture(false);
      setFocusQuoteId(item.id);
      setQuotePage(0);
      setPending(undefined);
      setTopics("");
      setNotes("");
      setSpeaker("");
      setSpeakerTitle("");
      window.getSelection()?.removeAllRanges();
      onLogged();
    } catch (caught) {
      if (!controller.signal.aborted)
        setError(researchError(caught, "The quote could not be saved."));
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const quoteStatus = (
    <>
      {quotes.error && (
        <p role="alert">
          {quotes.error}{" "}
          <button type="button" onClick={() => setRetry((n) => n + 1)}>
            Try again
          </button>
        </p>
      )}
      {!quotes.data && !quotes.error && <p role="status">Loading quotes…</p>}
      {quotes.data?.length === 0 && <p>No saved quotes.</p>}
    </>
  );
  const quotePagination = !!(
    quotePage || quotes.data?.length === researchPageSize
  ) && (
    <div className="research-pagination">
      <button
        type="button"
        disabled={!quotePage}
        onClick={() => setQuotePage((n) => n - 1)}
      >
        Previous quotes
      </button>
      <button
        type="button"
        disabled={quotes.data?.length !== researchPageSize || quotePage >= 3333}
        onClick={() => setQuotePage((n) => n + 1)}
      >
        More quotes
      </button>
    </div>
  );

  // The list can hold a newer version of the open quote.
  const listedQuote = quotes.data?.find(({ id }) => id === openQuoteId);
  const openQuote =
    listedQuote && selectedQuote && listedQuote.version > selectedQuote.version
      ? listedQuote
      : selectedQuote;
  const pageBehind = !!page.data || retainedPage;
  const wordsButton = (
    <button
      type="button"
      aria-pressed={showWords}
      onClick={() => chooseWords(true)}
    >
      Select words
    </button>
  );
  const pictureTools = (
    <nav aria-label="Picture views">
      {wordsButton}
      {pageBehind && (
        <button
          type="button"
          aria-pressed={false}
          onClick={() => chooseWords(false)}
        >
          {canWrite ? "Draw box" : "Page picture"}
        </button>
      )}
      {!pageBehind &&
        (["passage", "top"] as const).map(
          (role) =>
            capture?.assets.some((each) => each.role === role) && (
              <button
                key={role}
                type="button"
                aria-pressed={false}
                onClick={() => {
                  setTopPicture(role === "top");
                  chooseWords(false);
                }}
              >
                {role === "top" ? "Top picture" : "Quote picture"}
              </button>
            ),
        )}
    </nav>
  );

  const quoteForm = canWrite && pending && (
    <form
      className="research-quote-form"
      onSubmit={(event) => void logQuote(event)}
    >
      <blockquote>{pending.selection.text}</blockquote>
      <label>
        Speaker{" "}
        <input
          value={speaker}
          disabled={busy}
          onChange={(event) => setSpeaker(event.target.value)}
        />
      </label>
      <label>
        Speaker title{" "}
        <input
          value={speakerTitle}
          disabled={busy}
          onChange={(event) => setSpeakerTitle(event.target.value)}
        />
      </label>
      <label>
        Topics{" "}
        <input
          value={topics}
          placeholder="Comma-separated Topics"
          disabled={busy}
          onChange={(event) => {
            setTopics(event.target.value);
            setPending(
              (current) => current && { ...current, key: crypto.randomUUID() },
            );
          }}
        />
      </label>
      <label>
        Note{" "}
        <textarea
          value={notes}
          disabled={busy}
          onChange={(event) => {
            setNotes(event.target.value);
            setPending(
              (current) => current && { ...current, key: crypto.randomUUID() },
            );
          }}
        />
      </label>
      <button type="submit" disabled={busy}>
        {busy ? "Saving…" : "Log quote"}
      </button>
      <button type="button" disabled={busy} onClick={clearDraft}>
        Cancel
      </button>
      {error && <p role="alert">{error}</p>}
    </form>
  );

  // The lifted structured picture already has its own source heading.
  // Text and legacy/word pictures use the original heading instead.
  const structuredPicture = view === "picture" && showPageWorkspace;
  const visibleReasonHead = detailsOpen
    ? { ...reasonHead, state: { ...reasonHead.state, open: false } }
    : reasonHead;
  const changeDetails = (open: boolean) => {
    setDetailsOpen(open);
    // A note read or saved in the panel doesn't open again in the header.
    // Escape keeps an unsaved draft, which the header then shows.
    if (!open && reasonHead.state.open) reasonHead.controller.escape();
  };
  // r5 places the shared source controls above either reader. The remaining
  // records and quote actions keep their existing callbacks.
  return (
    <div
      ref={workspace}
      className="video-source-view research-article research-web-page-workspace"
    >
      {keywordNotice && <p role="status">{keywordNotice}</p>}
      <WebPageSourceView
        view={view}
        picture={
          showWords
            ? "words"
            : showPageWorkspace
              ? page.data || retainedPage
                ? "picture"
                : "unconfirmed"
              : asset && !findingWords
                ? asset.role
                : "unconfirmed"
        }
        onView={(next) => {
          if (next === view) return;
          // A saved quote still waiting for its card doesn't take the focus.
          setFocusQuoteId(undefined);
          // Only return the secondary records scroller to its reader.
          // The reader's own text/picture and rail scroll positions stay put.
          if (readerScroll.current) readerScroll.current.scrollTop = 0;
          // Recheck the retained picture metadata when returning, without
          // destroying the currently valid pin or the pending word draft.
          if (next === "picture" && pictureEnabled)
            setPictureRefresh((n) => n + 1);
          setView(next);
        }}
        detailsOpen={detailsOpen}
        onDetails={changeDetails}
        comments={comments?.(() => {
          if (detailsOpen) changeDetails(false);
        })}
        details={
          <>
            <CitationEditor
              request={request}
              source={source}
              canWrite={canWrite}
              onSourceChange={onSourceChange}
            />
            <SourceReasonDetails head={reasonHead} />
          </>
        }
      />
      {!structuredPicture && (
        <div className="web-page-source-head">
          {extraction?.status === "ready" ? (
            <VideoSourceHead
              title={sourceTitle(source)}
              kindLine={sourceKinds[source.kind]}
              onBack={onBackToSources}
              head={visibleReasonHead}
            />
          ) : (
            <WebPageFailedHead
              title={sourceTitle(source)}
              kind={sourceKinds[source.kind]}
              onBack={onBackToSources}
              head={visibleReasonHead}
            />
          )}
        </div>
      )}
      <div
        className="web-page-reader-scroll"
        ref={readerScroll}
        role="region"
        aria-label="Reader and source records"
        tabIndex={0}
      >
        <div className="web-page-reading-area">
          <div
            className="video-source-frame video-source-body web-page-body"
            hidden={view !== "text"}
          >
            {text ? (
              <WebPageBody
                source={source}
                hidden={view !== "text"}
                revealWord={revealWord}
                text={text}
                words={words}
                quotes={quotes.data ?? []}
                keywords={keywords}
                userId={userId}
                memberName={memberName}
                compact={compact}
                quotesError={quotes.error}
                textRoot={textRoot}
                keyboardSelection={pending?.fromKeys ? pending.span : undefined}
                draft={pending?.span}
                onSelectWords={selectWords}
                onClear={clearDraft}
                onClearSelection={clearSelection}
                onReleaseKeys={() =>
                  setPending(
                    (current) => current && { ...current, fromKeys: false },
                  )
                }
                onOpenQuote={requestOpenQuote}
                tools={quoteForm || null}
              />
            ) : (
              <FailedArticle
                root={failedRoot}
                source={source}
                quotes={quotes.data ?? []}
                quotesLoaded={!!quotes.data}
                canWrite={canWrite && !quotes.refused}
                userId={userId}
                memberName={memberName}
                onTypeQuote={() => {
                  if (canWrite && !quotes.refused) onManualQuote();
                }}
                onEditQuote={(quote) => {
                  if (canWrite && !quotes.refused) onManualQuote(quote);
                }}
                {...(onViewInLibrary && !quotes.refused
                  ? { onViewInLibrary }
                  : {})}
              />
            )}
          </div>
          <div className="research-page-view" hidden={view !== "picture"}>
            {page.error && (
              <p role="alert">
                {page.error}{" "}
                <button type="button" onClick={() => setRetry((n) => n + 1)}>
                  Try again
                </button>
              </p>
            )}
            {(showWords || sameReaderScope(wordsOpened, pictureScope)) &&
              wordsPage && (
                <Suspense fallback={<p role="status">Loading picture…</p>}>
                  <SavedPageWorkspace
                    key={JSON.stringify(["words", projectId, sourceId, userId])}
                    request={request}
                    source={source}
                    canWrite={canWrite}
                    newest={wordsPage}
                    keywordTarget={
                      keywordTarget?.kind === "saved_page_keyword"
                        ? keywordTarget
                        : undefined
                    }
                    quote={openQuote}
                    words={quoteWords.data}
                    wordsError={quoteWords.error}
                    quotes={quotes.data ?? []}
                    tools={pictureTools}
                    hidden={!showWords}
                    revealRequest={revealRequest}
                    onRevealConsumed={acknowledgeReveal}
                    onRequestOpenQuote={requestOpenQuote}
                    onCloseQuote={() => {
                      setOpenRequest(undefined);
                      setSelectedQuote(undefined);
                      setPictureChoice({ quoteId: undefined, words: true });
                    }}
                    onOpenQuote={(quote) => {
                      setSelectedQuote(quote);
                      setTopPicture(false);
                    }}
                    onSaved={(quote) => {
                      setOpenRequest(undefined);
                      setSelectedQuote(quote);
                      setTopPicture(false);
                      setQuotePage(0);
                      setPictureChoice({ quoteId: quote.id, words: true });
                      onLogged();
                    }}
                    onReload={onLogged}
                  />
                </Suspense>
              )}
            {keepPageWorkspace && (
              <Suspense fallback={<p role="status">Loading picture…</p>}>
                <PagePictureWorkspace
                  key={JSON.stringify(["page", projectId, sourceId, userId])}
                  page={page.data ?? null}
                  title={source.bibliography.title?.value ?? "Page"}
                  request={request}
                  canWrite={canWrite}
                  actor={userId}
                  sourceVersion={source.version}
                  refresh={refresh + retry}
                  onRefresh={onLogged}
                  captureMessage={
                    page.error
                      ? "Page could not be loaded: " + page.error
                      : picture.error
                        ? "Picture could not be loaded: " + picture.error
                        : undefined
                  }
                  onBack={onBackToSources}
                  onEdited={() => setRetry((n) => n + 1)}
                  {...(wordsPage
                    ? { onSelectWords: () => chooseWords(true) }
                    : {
                        wordsOff: withWords.error
                          ? wordsFailedReason + " Use Draw box."
                          : withWords.loaded
                            ? noWordsReason + " Use Draw box."
                            : "Looking for this page’s words…",
                      })}
                  headReadFailed={!!page.error}
                  hidden={view !== "picture" || !showPageWorkspace}
                />
              </Suspense>
            )}
            <div
              className={
                showPageWorkspace || wordsSelected
                  ? "research-page-legacy-navigation"
                  : "research-detail web-page-legacy-reader"
              }
              hidden={wordsSelected}
            >
              {findingWords && <p role="status">Loading picture…</p>}
              {pictureEnabled && !wordsSelected && !findingWords && (
                <>
                  {(selectedQuote || (!showPageWorkspace && asset)) && (
                    <nav aria-label="Picture views">
                      {wordsPage
                        ? wordsButton
                        : !showPageWorkspace &&
                          asset && (
                            <NoWords
                              reason={
                                withWords.error
                                  ? wordsFailedReason
                                  : noWordsReason
                              }
                              {...(withWords.error
                                ? { onRetry: () => setRetry((n) => n + 1) }
                                : {})}
                            />
                          )}
                      {selectedQuote && (
                        <>
                          <button
                            type="button"
                            aria-pressed={!topPicture}
                            onClick={() => setTopPicture(false)}
                          >
                            Quote picture
                          </button>
                          <button
                            type="button"
                            aria-pressed={topPicture}
                            onClick={() => setTopPicture(true)}
                          >
                            Top picture
                          </button>
                        </>
                      )}
                    </nav>
                  )}
                  {picture.error && !showPageWorkspace && (
                    <p role="alert">
                      {picture.error}{" "}
                      <button
                        type="button"
                        onClick={() => setRetry((n) => n + 1)}
                      >
                        Try again
                      </button>
                    </p>
                  )}
                  {!showPageWorkspace && !picture.loaded && !picture.error && (
                    <p role="status">Loading picture…</p>
                  )}
                  {!showPageWorkspace && picture.loaded && !asset && (
                    <p>No saved picture for this view.</p>
                  )}
                  {cropTarget && onCaptureCrop && (
                    <button
                      type="button"
                      onClick={() => onCaptureCrop(cropTarget)}
                    >
                      {showPageWorkspace
                        ? "Crop saved Chrome top picture"
                        : "Crop picture"}
                    </button>
                  )}
                  {!showPageWorkspace && asset && capture && (
                    <>
                      <p>
                        {asset.role === "passage"
                          ? "Passage picture"
                          : "Top of article"}
                      </p>
                      <div
                        className="research-page-picture"
                        style={{
                          aspectRatio: `${asset.width} / ${asset.height}`,
                        }}
                      >
                        <ResearchImage
                          request={request}
                          path={`${base}/extension-captures/${capture.captureId}/assets/${asset.role}?revisionId=${asset.revisionId}`}
                          alt={
                            asset.role === "passage"
                              ? "Saved picture of the quoted passage"
                              : "Saved picture of the top of the article"
                          }
                        />
                        {asset.role === "passage" &&
                          asset.normalizedRectangles.map((rectangle, index) => (
                            <span
                              key={index}
                              aria-hidden="true"
                              style={{
                                left: `${rectangle.x * 100}%`,
                                top: `${rectangle.y * 100}%`,
                                width: `${rectangle.width * 100}%`,
                                height: `${rectangle.height * 100}%`,
                              }}
                            />
                          ))}
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
        <div className="video-source-records research-web-page-records">
          <div className="research-toolbar">
            {canWrite && text && (
              <button type="button" onClick={() => onManualQuote()}>
                New quote
              </button>
            )}
            {canWrite && selectedQuote && (
              <button
                type="button"
                onClick={() => onManualQuote(selectedQuote)}
              >
                Edit selected quote
              </button>
            )}
          </div>
          {selectedQuote && text && !span && (
            <p className="muted">
              This quote has no unique match in the clean article text.
            </p>
          )}
          {quoteStatus}
          {view === "picture" &&
            !wordsSelected &&
            !quotes.refused &&
            !!quotes.data?.length && (
              <section className="research-quotes" aria-label="Saved quotes">
                <h3>Saved quotes</h3>
                <ul>
                  {quotes.data.map((quote) => (
                    <li key={quote.id}>
                      <button
                        type="button"
                        data-saved-quote={quote.id}
                        aria-pressed={
                          selectedQuote?.id === quote.id && !topPicture
                        }
                        onClick={() => {
                          requestOpenQuote(quote);
                          if (readerScroll.current)
                            readerScroll.current.scrollTop = 0;
                        }}
                      >
                        {quote.content.text}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          {quotePagination}
          {records}
        </div>
      </div>
    </div>
  );
}

const noWordsReason = "This page was saved without selectable words.";
const wordsFailedReason = "The words saved with this page couldn’t be loaded.";

/** Select words, off, with its reason in view. */
function NoWords({
  reason,
  onRetry,
}: {
  reason: string;
  onRetry?: () => void;
}) {
  const id = useId();
  return (
    <>
      <button
        type="button"
        aria-disabled="true"
        aria-pressed={false}
        aria-describedby={id}
      >
        Select words
      </button>
      <span id={id} className="muted">
        {reason}
      </span>
      {onRetry && (
        <button type="button" onClick={onRetry}>
          Try again
        </button>
      )}
    </>
  );
}

const fields = {
  title: "Title",
  authors: "Authors",
  publication: "Publication",
  publisher: "Publisher",
  date: "Publication date",
  url: "URL",
  credit: "Credit",
} as const;
const fieldNames = Object.keys(fields) as (keyof typeof fields)[];

function fieldText(source: LibrarySource, field: keyof typeof fields) {
  const value = source.bibliography[field]?.value;
  return Array.isArray(value) ? value.join("\n") : (value ?? "");
}

/**
 * r14's one-line citation (`citeOf`, line 342) and its detail wording (line
 * 519): what is known, then what a full citation still lacks.
 */
export function citationLine(source: LibrarySource): string {
  const { bibliography: b, details } = source;
  const authors = b.authors?.value?.join(", ");
  const title = b.title?.value;
  const article = "subtype" in details && details.subtype === "print_article";
  const parts = article
    ? [
        authors,
        title && `“${title}”`,
        b.publication?.value,
        b.date?.value,
        b.url?.value,
      ]
    : [authors, title, b.publisher?.value, b.date?.value];
  const needed = article
    ? { byline: authors, publication: b.publication, date: b.date, URL: b.url }
    : { author: authors, publisher: b.publisher, year: b.date };
  const missing = Object.entries(needed)
    .filter(([, value]) => !value)
    .map(([name]) => name);
  const known = parts.filter(Boolean).join(", ");
  if (!missing.length) return known;
  return `${known ? `${known}. ` : ""}Incomplete: no ${missing.join(", ")}.`;
}

type CitationProps = {
  request: ResearchRequest;
  source: LibrarySource;
  canWrite: boolean;
  onSourceChange(source: LibrarySource): void;
};

/**
 * A picture or a typed source opens on its content, so its citation is one
 * line that opens the fields (#805). The form stays mounted while closed, so
 * closing it keeps what was typed. Other sources show the form as it is.
 */
export function CitationEditor(props: CitationProps) {
  const { source, canWrite } = props;
  if (source.kind !== "image" && source.kind !== "offline")
    return <CitationForm {...props} />;
  const filled = fieldNames.filter((field) => fieldText(source, field));
  return (
    <details className="research-citation-line">
      <summary>
        <strong>Citation</strong> {citationLine(source)}
      </summary>
      {canWrite ? (
        <CitationForm {...props} />
      ) : (
        <dl>
          {filled.map((field) => (
            <div key={field}>
              <dt>{fields[field]}</dt>
              <dd>{fieldText(source, field)}</dd>
            </div>
          ))}
        </dl>
      )}
    </details>
  );
}

function CitationForm({
  request,
  source,
  canWrite,
  onSourceChange,
}: CitationProps) {
  const [draft, setDraft] = useExpiryField<
    Partial<Record<keyof typeof fields, string>>
  >(
    `citation:${source.id}:${source.version}:draft`,
    {},
    canWrite,
    "Source citation",
  );
  const [version, setVersion] = useState(source.version);
  const [conflict, setConflict] = useState(false);
  const [review, setReview] = useState<LibrarySource>();
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const write = useResearchMutation();
  const path = `${projectPath(source.projectId)}/sources/${source.id}`;
  function change(field: keyof typeof fields, value: string) {
    if (!Object.keys(draft).length) setVersion(source.version);
    setDraft((current) => ({ ...current, [field]: value }));
    setMessage(undefined);
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!canWrite || write.current || conflict || !Object.keys(draft).length)
      return;
    const bibliography = Object.fromEntries(
      Object.entries(draft).map(([field, input]) => {
        const value = input.trim();
        return [
          field,
          value
            ? {
                value:
                  field === "authors"
                    ? value
                        .split("\n")
                        .map((author) => author.trim())
                        .filter(Boolean)
                    : value,
                state: "confirmed",
              }
            : null,
        ];
      }),
    );
    const body = UpdateSourceRequestSchema.safeParse({
      expectedVersion: version,
      bibliography,
    });
    if (!body.success) {
      setError(body.error.issues[0]?.message ?? "Check citation fields.");
      return;
    }
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const updated = verifySource(
        await readResearch(request, path, LibrarySourceSchema, {
          ...jsonWrite("PATCH", body.data),
          signal: controller.signal,
        }),
        source.projectId,
        source.id,
      );
      if (controller.signal.aborted) return;
      onSourceChange(updated);
      setDraft({});
      setMessage("Citation saved.");
    } catch (caught) {
      if (controller.signal.aborted) return;
      if (caught instanceof ResearchRequestError && caught.status === 409) {
        try {
          const latest = verifySource(
            await readResearch(request, path, LibrarySourceSchema, {
              signal: controller.signal,
            }),
            source.projectId,
            source.id,
          );
          if (controller.signal.aborted) return;
          onSourceChange(latest);
          setReview(latest);
        } catch {
          if (controller.signal.aborted) return;
        }
        setConflict(true);
        setError(
          caught.message +
            " Your citation draft is retained. Review the saved fields before retrying.",
        );
      } else
        setError(researchError(caught, "The citation could not be saved."));
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  async function reloadCitation() {
    if (write.current) return;
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    try {
      const latest = verifySource(
        await readResearch(request, path, LibrarySourceSchema, {
          signal: controller.signal,
        }),
        source.projectId,
        source.id,
      );
      if (!controller.signal.aborted) {
        onSourceChange(latest);
        setReview(latest);
      }
    } catch (caught) {
      if (!controller.signal.aborted)
        setError(researchError(caught, "Could not reload citation."));
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <form className="research-citation" onSubmit={(event) => void save(event)}>
      {fieldNames.map((field) => {
        const value = draft[field] ?? fieldText(source, field);
        const state = source.bibliography[field]?.state;
        return (
          <div key={field}>
            <label>
              {fields[field]}
              {field === "authors" ? (
                <textarea
                  placeholder="One author per line"
                  value={value}
                  readOnly={!canWrite}
                  disabled={busy}
                  onChange={(event) => change(field, event.target.value)}
                />
              ) : (
                <input
                  value={value}
                  type={field === "url" ? "url" : "text"}
                  readOnly={!canWrite}
                  disabled={busy}
                  onChange={(event) => change(field, event.target.value)}
                />
              )}
            </label>
            {conflict && review && draft[field] !== undefined && (
              <p>
                Saved {fields[field]}: {fieldText(review, field) || "(empty)"}
              </p>
            )}
            {draft[field] === undefined && state && (
              <small>
                {state === "automatic" ? "Found automatically" : "Confirmed"}
              </small>
            )}
            {canWrite &&
              state === "automatic" &&
              draft[field] === undefined && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => change(field, value)}
                >
                  Confirm {fields[field].toLowerCase()}
                </button>
              )}
          </div>
        );
      })}
      {canWrite && (
        <button
          type="submit"
          disabled={busy || conflict || !Object.keys(draft).length}
          aria-description={offReason(
            [busy, waitReason],
            [conflict, "Resolve the conflicting change first."],
            [!Object.keys(draft).length, "Change a citation field first."],
          )}
        >
          Save citation
        </button>
      )}
      {error && <p role="alert">{error}</p>}
      {conflict && canWrite && (
        <div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void reloadCitation()}
          >
            Reload saved citation
          </button>
          {review && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setVersion(review.version);
                setConflict(false);
                setReview(undefined);
                setError(undefined);
              }}
            >
              Keep my draft and edit reviewed version
            </button>
          )}
        </div>
      )}
      {message && <p role="status">{message}</p>}
    </form>
  );
}
