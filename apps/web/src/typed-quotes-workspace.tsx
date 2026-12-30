import {
  ProjectDraftContext,
  useExpiryField,
} from "./project-expiry-drafts.tsx";
import type { UnavailableHandler } from "./browser-api.ts";
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";

import {
  ApiErrorSchema,
  LibraryItemSchema,
  LibrarySourceSchema,
  type LibrarySource,
  type Project,
} from "@research-video/contracts";

import { readQuoteWords } from "./saved-page-quotes.ts";
import { shownLocation } from "./quote-location.ts";
import {
  researchCloudFetch as cloudFetch,
  readResearch,
  researchRequest,
  projectPath,
  ResearchRequestError,
} from "./research-library-data.ts";
import {
  createOfflineSourceRequest,
  createTypedQuoteRequest,
  emptyTypedQuoteDraft,
  typedQuoteDraftFromItem,
  typedQuoteSourceMatches,
  updateTypedQuoteRequest,
  updateTypedQuotePersonRequest,
  verifyTypedQuoteUpdate,
  type OfflineSourceDraft,
  type QuoteItem,
  type TypedQuoteDraft,
} from "./typed-quote-model.ts";
import {
  picturePath,
  uploadPicture,
  ReferencePicturePicker,
} from "./typed-quote-pictures.tsx";

type Props = {
  hidden?: boolean;
  authorization: string;
  browserSession?: boolean;
  csrfToken?: string | undefined;
  onAuthUnavailable?: UnavailableHandler | undefined;
  isCurrent?: (() => boolean) | undefined;
  projectId: string;
  projects: readonly Project[];
  initialSource?: LibrarySource | undefined;
  initialQuote?: QuoteItem | undefined;
  initialOpen?: boolean;
  /** Library person correction: one exact item, no other mutations. */
  personOnly?: boolean;
  onSaved?: (item: QuoteItem, continueAdding: boolean) => void;
  onClose?: () => void;
};

const pageSize = 20;
const quotePageSize = 100;
const offlineKinds: { value: OfflineSourceDraft["subtype"]; label: string }[] =
  [
    { value: "book", label: "Book" },
    { value: "print_article", label: "Print article" },
    { value: "interview", label: "Interview" },
    { value: "letter", label: "Letter" },
    { value: "document", label: "Document" },
    { value: "other", label: "Other" },
  ];

function newOfflineDraft(): OfflineSourceDraft {
  return {
    subtype: "book",
    title: "",
    authors: "",
    publication: "",
    publisher: "",
    date: "",
    url: "",
    notes: "",
  };
}

function sourceTitle(source: LibrarySource): string {
  return (
    source.bibliography.title?.value ??
    source.bibliography.url?.value ??
    `${source.kind.replace(/_/gu, " ")} source`
  );
}

function topicsFromText(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[,\n]/u)
        .map((topic) => topic.trim())
        .filter(Boolean),
    ),
  ];
}

function listPayload(payload: unknown): unknown {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object" && "items" in payload)
    return payload.items;
  return payload;
}

async function apiFailure(
  response: Response,
  fallback: string,
): Promise<Error> {
  const payload: unknown = await response.json().catch(() => undefined);
  const parsed = ApiErrorSchema.safeParse(payload);
  const message = parsed.success ? parsed.data.error.message : fallback;
  return new Error(
    `${response.status === 403 ? "Access denied: " : response.status === 409 ? "Conflict: " : ""}${message}`,
  );
}

/** Standalone entrypoint: #81 can later mount this within a source workspace. */
export function TypedQuotesWorkspace({
  hidden,
  authorization,
  browserSession = false,
  csrfToken,
  onAuthUnavailable,
  isCurrent,
  projectId,
  projects,
  initialSource,
  initialQuote,
  initialOpen = false,
  personOnly = false,
  onSaved,
  onClose,
}: Props) {
  const headingId = useId();
  const addMenuId = useId();
  const [open, setOpen] = useState(initialOpen);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [sourceMode, setSourceMode] = useState<"existing" | "new">("existing");
  const [selectedSource, setSelectedSource] = useState<
    LibrarySource | undefined
  >(initialSource);
  const [sourceDraft, setSourceDraft] = useState(newOfflineDraft);
  const [quoteDraft, setQuoteDraft] = useState(() =>
    initialQuote
      ? typedQuoteDraftFromItem(initialQuote)
      : emptyTypedQuoteDraft(),
  );
  const [topicsText, setTopicsText] = useState(
    () => initialQuote?.topics.join(", ") ?? "",
  );
  const typedKey = `typed-quote:${initialSource?.id ?? "intake"}:${initialSource?.version ?? ""}:${initialQuote?.id ?? ""}:${personOnly}`;
  const registry = useContext(ProjectDraftContext);
  const [queryInput, setQueryInput] = useExpiryField(
    typedKey + ":query-input",
    "",
  );
  const [query, setQuery] = useExpiryField(typedKey + ":query", "");
  const [offset, setOffset] = useState(0);
  const [sources, setSources] = useState<LibrarySource[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceError, setSourceError] = useState<string>();
  const [sourceRetry, setSourceRetry] = useState(0);
  const [quotes, setQuotes] = useState<QuoteItem[]>([]);
  const [quotesError, setQuotesError] = useState<string>();
  const [quotesRetry, setQuotesRetry] = useState(0);
  const [quoteOffset, setQuoteOffset] = useState(0);
  const [moreQuotes, setMoreQuotes] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [focusSavedId, setFocusSavedId] = useState<string>();
  const [editingItem, setEditingItem] = useState<QuoteItem | undefined>(
    initialQuote,
  );
  const [editLoading, setEditLoading] = useState(false);
  const [editConflict, setEditConflict] = useState(false);
  const [reviewQuote, setReviewQuote] = useState<QuoteItem>();
  const [sourcePicture, setSourcePicture] = useState<File>();
  const [quotePicture, setQuotePicture] = useState<File>();
  const [pictureRefresh, setPictureRefresh] = useState(0);
  const quoteTextRef = useRef<HTMLTextAreaElement>(null);
  const speakerRef = useRef<HTMLInputElement>(null);
  const focusEditor = () =>
    (personOnly ? speakerRef.current : quoteTextRef.current)?.focus();
  const savedQuoteRefs = useRef(new Map<string, HTMLLIElement>());
  const listRequest = useRef<AbortController | null>(null);
  const quoteRequest = useRef<AbortController | null>(null);
  const saveRequest = useRef<AbortController | null>(null);
  const editRequest = useRef<AbortController | null>(null);
  // If the item PATCH/POST committed but an attachment failed, only retry
  // pictures. Retrying the entire save could create a second quote.
  const savedPendingPictures = useRef<QuoteItem | null>(null);
  const pendingAddAnother = useRef(false);
  // Keys belong to user intentions, not HTTP attempts. A failed write is retried
  // with the same key; edits/new quotes begin a new intention.
  const sourceIntentKey = useRef(crypto.randomUUID());
  const quoteIntentKey = useRef(crypto.randomUUID());
  const context = useRef({ projectId, authorization, csrfToken });
  context.current = { projectId, authorization, csrfToken };
  const previousContext = useRef({ projectId, authorization, csrfToken });
  const canWrite = Boolean(projectId && authorization);
  const projectName = projects.find(
    (project) => project.id === projectId,
  )?.name;

  // The outer app remounts for project/identity changes. Also invalidate a
  // live component when the same user receives a different browser session.
  useEffect(() => {
    const previous = previousContext.current;
    if (
      previous.projectId === projectId &&
      previous.authorization === authorization &&
      previous.csrfToken === csrfToken
    )
      return;
    previousContext.current = { projectId, authorization, csrfToken };
    listRequest.current?.abort();
    quoteRequest.current?.abort();
    saveRequest.current?.abort();
    editRequest.current?.abort();
    saveRequest.current = null;
    setSaving(false);
    setOpen(false);
    setAddMenuOpen(false);
    setSelectedSource(undefined);
    setSources([]);
    setQuotes([]);
    setQuoteOffset(0);
    setMoreQuotes(false);
    setQuery("");
    setQueryInput("");
    setOffset(0);
    setSourceDraft(newOfflineDraft());
    setQuoteDraft(emptyTypedQuoteDraft());
    setTopicsText("");
    setError(undefined);
    setMessage(undefined);
    setFocusSavedId(undefined);
    setEditingItem(undefined);
    setEditLoading(false);
    setEditConflict(false);
    setSourcePicture(undefined);
    setQuotePicture(undefined);
    savedPendingPictures.current = null;
    pendingAddAnother.current = false;
    sourceIntentKey.current = crypto.randomUUID();
    quoteIntentKey.current = crypto.randomUUID();
  }, [projectId, authorization, csrfToken]);

  useEffect(
    () => () => {
      listRequest.current?.abort();
      quoteRequest.current?.abort();
      saveRequest.current?.abort();
      editRequest.current?.abort();
    },
    [],
  );

  const auth = {
    authorization,
    csrfToken,
    onUnavailable: browserSession ? onAuthUnavailable : undefined,
    isCurrent,
  };

  type SavedEditor = {
    sourceMode: "existing" | "new";
    source?: { id: string; version: number };
    quote?: { id: string; version: number };
    sourceDraft: OfflineSourceDraft;
    quoteDraft: TypedQuoteDraft;
    topicsText: string;
    sourceKey: ReturnType<typeof crypto.randomUUID>;
    quoteKey: ReturnType<typeof crypto.randomUUID>;
  };
  const [recoveringDraft, setRecoveringDraft] = useState(() =>
    Boolean(registry?.peek(typedKey)),
  );
  const [recoveryRetry, setRecoveryRetry] = useState(0);
  const [recoveryError, setRecoveryError] = useState(false);
  useEffect(() => {
    if (!registry || !recoveringDraft || !canWrite) return;
    const saved = registry.peek<SavedEditor>(typedKey)?.value;
    if (!saved) {
      setRecoveringDraft(false);
      return;
    }
    const controller = new AbortController();
    const finish = () => {
      registry.consume(typedKey);
      setRecoveringDraft(false);
    };
    const restore = async () => {
      setRecoveryError(false);
      try {
        const request = researchRequest(auth);
        const base = projectPath(projectId);
        let source: LibrarySource | undefined;
        let quote: QuoteItem | undefined;
        if (saved.source) {
          const fresh = await readResearch(
            request,
            `${base}/sources/${encodeURIComponent(saved.source.id)}`,
            LibrarySourceSchema,
            { signal: controller.signal, cache: "no-store" },
          );
          if (
            fresh.projectId !== projectId ||
            fresh.id !== saved.source.id ||
            fresh.version !== saved.source.version
          ) {
            finish();
            return;
          }
          source = fresh;
        }
        if (saved.quote) {
          const fresh = await readResearch(
            request,
            `${base}/items/${encodeURIComponent(saved.quote.id)}`,
            LibraryItemSchema,
            { signal: controller.signal, cache: "no-store" },
          );
          if (
            !source ||
            fresh.kind !== "quote" ||
            fresh.projectId !== projectId ||
            fresh.sourceId !== source.id ||
            fresh.id !== saved.quote.id
          ) {
            finish();
            return;
          }
          quote = fresh;
        }
        if (controller.signal.aborted || (isCurrent && !isCurrent())) return;
        setOpen(true);
        setSourceMode(saved.sourceMode);
        setSelectedSource(source);
        if (quote && saved.quote && quote.version !== saved.quote.version) {
          setEditConflict(true);
          setError(
            "This quote was changed elsewhere. Reload its latest version before editing again.",
          );
          setEditingItem({ ...quote, version: saved.quote.version });
        } else setEditingItem(quote);
        setSourceDraft(saved.sourceDraft);
        setQuoteDraft(saved.quoteDraft);
        setTopicsText(saved.topicsText);
        sourceIntentKey.current = saved.sourceKey;
        quoteIntentKey.current = saved.quoteKey;
        finish();
      } catch (cause) {
        if (controller.signal.aborted || (isCurrent && !isCurrent())) return;
        if (
          cause instanceof ResearchRequestError &&
          [403, 404].includes(cause.status)
        )
          finish();
        else setRecoveryError(true);
      }
    };
    void restore();
    return () => controller.abort();
  }, [
    registry,
    typedKey,
    recoveringDraft,
    recoveryRetry,
    canWrite,
    projectId,
    authorization,
    csrfToken,
    onAuthUnavailable,
    isCurrent,
    browserSession,
  ]);
  useLayoutEffect(() => {
    if (
      !registry ||
      !open ||
      !canWrite ||
      recoveringDraft ||
      savedPendingPictures.current
    )
      return;
    const baseline = editingItem
      ? typedQuoteDraftFromItem(editingItem)
      : emptyTypedQuoteDraft();
    const dirty =
      (!selectedSource &&
        JSON.stringify(sourceDraft) !== JSON.stringify(newOfflineDraft())) ||
      JSON.stringify(quoteDraft) !== JSON.stringify(baseline) ||
      topicsText !== (editingItem?.topics.join(", ") ?? "");
    return registry.bind(
      typedKey,
      {
        sourceMode,
        ...(selectedSource
          ? {
              source: {
                id: selectedSource.id,
                version: selectedSource.version,
              },
            }
          : {}),
        ...(editingItem
          ? { quote: { id: editingItem.id, version: editingItem.version } }
          : {}),
        sourceDraft,
        quoteDraft,
        topicsText,
        sourceKey: sourceIntentKey.current,
        quoteKey: quoteIntentKey.current,
      },
      dirty ? "Typed quote" : undefined,
    );
  });
  useEffect(() => {
    listRequest.current?.abort();
    if (!open || !canWrite || selectedSource || sourceMode !== "existing")
      return;
    const controller = new AbortController();
    listRequest.current = controller;
    setSourceLoading(true);
    setSourceError(undefined);
    void (async () => {
      try {
        const params = new URLSearchParams({
          limit: String(pageSize),
          offset: String(offset),
        });
        if (query) params.set("q", query);
        const response = await cloudFetch(
          `/cloud-api/api/projects/${projectId}/sources?${params}`,
          { signal: controller.signal },
          auth,
        );
        if (!response.ok)
          throw await apiFailure(response, "Unable to load sources.");
        const next = LibrarySourceSchema.array().parse(
          listPayload(await response.json()),
        );
        if (next.some((source) => source.projectId !== projectId))
          throw new Error("Source list did not match the selected project.");
        if (controller.signal.aborted) return;
        setSources((current) =>
          offset === 0
            ? next
            : [
                ...current,
                ...next.filter(
                  (source) => !current.some((seen) => seen.id === source.id),
                ),
              ],
        );
        setHasMore(next.length === pageSize);
      } catch (cause) {
        if (!controller.signal.aborted)
          setSourceError(
            cause instanceof Error ? cause.message : "Unable to load sources.",
          );
      } finally {
        if (!controller.signal.aborted) setSourceLoading(false);
      }
    })();
    return () => controller.abort();
  }, [
    open,
    canWrite,
    projectId,
    authorization,
    csrfToken,
    browserSession,
    onAuthUnavailable,
    isCurrent,
    selectedSource,
    sourceMode,
    query,
    offset,
    sourceRetry,
  ]);

  useEffect(() => {
    quoteRequest.current?.abort();
    if (quoteOffset === 0) setQuotes([]);
    setQuotesError(undefined);
    if (!open || !canWrite || !selectedSource || personOnly) return;
    const controller = new AbortController();
    quoteRequest.current = controller;
    void (async () => {
      try {
        const params = new URLSearchParams({
          kind: "quote",
          sourceId: selectedSource.id,
          limit: String(quotePageSize),
          offset: String(quoteOffset),
        });
        const response = await cloudFetch(
          `/cloud-api/api/projects/${projectId}/items?${params}`,
          { signal: controller.signal },
          auth,
        );
        if (!response.ok)
          throw await apiFailure(response, "Unable to load source quotes.");
        const next = LibraryItemSchema.array()
          .parse(listPayload(await response.json()))
          .filter(
            (item): item is QuoteItem =>
              item.kind === "quote" && item.sourceId === selectedSource.id,
          );
        if (next.some((item) => item.projectId !== projectId))
          throw new Error("Quote list did not match the selected project.");
        if (!controller.signal.aborted) {
          setQuotes((current) =>
            quoteOffset === 0
              ? next
              : [
                  ...current,
                  ...next.filter(
                    (item) => !current.some((seen) => seen.id === item.id),
                  ),
                ],
          );
          setMoreQuotes(next.length === quotePageSize);
        }
      } catch (cause) {
        if (!controller.signal.aborted)
          setQuotesError(
            cause instanceof Error
              ? cause.message
              : "Unable to load source quotes.",
          );
      }
    })();
    return () => controller.abort();
  }, [
    open,
    canWrite,
    projectId,
    authorization,
    csrfToken,
    browserSession,
    onAuthUnavailable,
    isCurrent,
    selectedSource,
    personOnly,
    quotesRetry,
    quoteOffset,
  ]);

  // A quote made from a saved page keeps that page's words (#865). The server
  // refuses other text, so the field says so before anything is typed.
  const [pageQuoteId, setPageQuoteId] = useState<string>();
  const webQuoteId =
    open && selectedSource?.kind === "web_page" ? editingItem?.id : undefined;
  useEffect(() => {
    if (!webQuoteId) return;
    const controller = new AbortController();
    readQuoteWords(
      researchRequest(auth),
      projectId,
      webQuoteId,
      controller.signal,
    )
      .then((words) => {
        if (words && !controller.signal.aborted) setPageQuoteId(webQuoteId);
      })
      // The server still protects the text.
      .catch(() => undefined);
    return () => controller.abort();
  }, [auth, projectId, webQuoteId]);
  const fromPage = !!editingItem && pageQuoteId === editingItem.id;

  useEffect(() => {
    if (open && editingItem)
      (personOnly ? speakerRef.current : quoteTextRef.current)?.focus();
  }, [open, editingItem, personOnly]);

  // Opened for one source ("Type a quote instead"): start in the quote (#914).
  const startInQuote = initialOpen && !!initialSource && !initialQuote;
  useEffect(() => {
    if (startInQuote) quoteTextRef.current?.focus();
  }, [startInQuote]);

  useEffect(() => {
    if (open && message === "Quote saved. Add another to the same source.")
      quoteTextRef.current?.focus();
  }, [open, message]);

  // Ordinary Save retains the edit target but still focuses its saved row.
  useEffect(() => {
    if (focusSavedId) savedQuoteRefs.current.get(focusSavedId)?.focus();
  }, [focusSavedId, quotes]);

  function changeSourceDraft<K extends keyof OfflineSourceDraft>(
    field: K,
    value: OfflineSourceDraft[K],
  ) {
    setSourceDraft((current) => ({ ...current, [field]: value }));
    sourceIntentKey.current = crypto.randomUUID();
    setError(undefined);
    setMessage(undefined);
  }

  function changeQuoteDraft<K extends keyof TypedQuoteDraft>(
    field: K,
    value: TypedQuoteDraft[K],
  ) {
    setQuoteDraft((current) => ({ ...current, [field]: value }));
    quoteIntentKey.current = crypto.randomUUID();
    setError(undefined);
    setMessage(undefined);
    setFocusSavedId(undefined);
  }

  function chooseSource(source: LibrarySource) {
    if (
      !canWrite ||
      saveRequest.current ||
      savedPendingPictures.current ||
      !typedQuoteSourceMatches(source, projectId)
    )
      return;
    setSelectedSource(source);
    setSourceMode("existing");
    setError(undefined);
    setMessage(undefined);
    quoteIntentKey.current = crypto.randomUUID();
    setFocusSavedId(undefined);
    setSourcePicture(undefined);
    setQuotePicture(undefined);
    setQuoteOffset(0);
    setMoreQuotes(false);
    queueMicrotask(() => quoteTextRef.current?.focus());
  }

  function cancelEdit() {
    editRequest.current?.abort();
    if (personOnly) {
      onClose?.();
      return;
    }
    setEditLoading(false);
    setEditConflict(false);
    setReviewQuote(undefined);
    setEditingItem(undefined);
    setQuoteDraft(emptyTypedQuoteDraft());
    setTopicsText("");
    setQuotePicture(undefined);
    setError(undefined);
    quoteIntentKey.current = crypto.randomUUID();
  }

  async function editQuote(item: QuoteItem, reviewOnly = false) {
    if (saveRequest.current || savedPendingPictures.current || !selectedSource)
      return;
    editRequest.current?.abort();
    const controller = new AbortController();
    editRequest.current = controller;
    setEditLoading(true);
    setError(undefined);
    const expected = { ...context.current };
    try {
      const response = await cloudFetch(
        `/cloud-api/api/projects/${projectId}/items/${item.id}`,
        { signal: controller.signal, cache: "no-store" },
        auth,
      );
      if (!response.ok)
        throw await apiFailure(response, "Unable to open quote for editing.");
      const fresh = LibraryItemSchema.parse(await response.json());
      if (
        fresh.kind !== "quote" ||
        fresh.projectId !== projectId ||
        fresh.sourceId !== selectedSource.id ||
        fresh.id !== item.id
      )
        throw new Error("Edited quote is not in the selected source.");
      if (
        controller.signal.aborted ||
        context.current.projectId !== expected.projectId ||
        context.current.authorization !== expected.authorization ||
        context.current.csrfToken !== expected.csrfToken
      )
        return;
      if (reviewOnly) {
        setReviewQuote(fresh);
        return;
      }
      setReviewQuote(undefined);
      const draft = typedQuoteDraftFromItem(fresh);
      setEditingItem(fresh);
      setQuoteDraft(draft);
      setTopicsText(draft.topics.join(", "));
      setQuotePicture(undefined);
      setEditConflict(false);
      setMessage(undefined);
      setFocusSavedId(undefined);
      queueMicrotask(() => {
        if (!controller.signal.aborted) focusEditor();
      });
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          cause instanceof Error ? cause.message : "Unable to open quote.",
        );
    } finally {
      if (editRequest.current === controller) {
        editRequest.current = null;
        setEditLoading(false);
      }
    }
  }

  function finishSavedQuote(item: QuoteItem, skippedPictures = false) {
    savedPendingPictures.current = null;
    if (skippedPictures) {
      setSourcePicture(undefined);
      setQuotePicture(undefined);
    }
    setError(undefined);
    const wasEditing = Boolean(editingItem);
    // Keep an edited quote from a later page mounted and focused; a new
    // quote belongs at the beginning of the list, which we refresh.
    if (!wasEditing) setQuoteOffset(0);
    if (!wasEditing || quoteOffset === 0) setQuotesRetry((retry) => retry + 1);
    quoteIntentKey.current = crypto.randomUUID();
    const continueAdding = pendingAddAnother.current;
    pendingAddAnother.current = false;
    onSaved?.(item, continueAdding);
    setEditConflict(false);
    setReviewQuote(undefined);
    setEditingItem(undefined);
    setMessage(
      skippedPictures
        ? "Quote saved without the selected pictures."
        : wasEditing
          ? "Quote changes saved."
          : continueAdding
            ? "Quote saved. Add another to the same source."
            : "Quote saved to this source.",
    );
    if (continueAdding || wasEditing) {
      setQuoteDraft(emptyTypedQuoteDraft());
      setTopicsText("");
      setFocusSavedId(wasEditing ? item.id : undefined);
      if (continueAdding) queueMicrotask(() => quoteTextRef.current?.focus());
    } else {
      // A retained draft belongs to this saved item, not a fresh create
      // intent. Reuse the versioned edit flow until the form is cleared.
      setEditingItem(item);
      setFocusSavedId(item.id);
    }
  }

  async function saveQuote(addAnother: boolean) {
    if (saveRequest.current || editLoading || editConflict || !canWrite) return;
    if (selectedSource && !typedQuoteSourceMatches(selectedSource, projectId)) {
      setError("The selected source does not belong to this project.");
      return;
    }
    if (
      personOnly &&
      (!editingItem ||
        !initialQuote ||
        editingItem.id !== initialQuote.id ||
        editingItem.projectId !== projectId ||
        editingItem.sourceId !== selectedSource?.id)
    )
      return;
    const controller = new AbortController();
    let nextSource = selectedSource;
    let quoteRequestBody:
      ReturnType<typeof createTypedQuoteRequest> | undefined;
    let sourceRequestBody:
      ReturnType<typeof createOfflineSourceRequest> | undefined;
    let editBody: ReturnType<typeof updateTypedQuoteRequest> | undefined;
    try {
      // Validate both documents before making either write. A failed quote
      // validation must not leave an accidental empty source in the Library.
      if (savedPendingPictures.current) {
        // A previous HTTP write has already succeeded. Only pictures remain.
      } else if (editingItem) {
        editBody = personOnly
          ? updateTypedQuotePersonRequest(editingItem, quoteDraft)
          : updateTypedQuoteRequest(editingItem, quoteDraft);
      } else if (!nextSource && sourceMode === "new") {
        sourceRequestBody = createOfflineSourceRequest(
          sourceDraft,
          sourceIntentKey.current,
        );
        quoteRequestBody = createTypedQuoteRequest(
          // Validate before the source exists; the server-generated source ID
          // replaces this placeholder before the quote POST.
          crypto.randomUUID(),
          quoteDraft,
          quoteIntentKey.current,
        );
      } else if (nextSource) {
        quoteRequestBody = createTypedQuoteRequest(
          nextSource.id,
          quoteDraft,
          quoteIntentKey.current,
        );
      } else
        throw new Error("Choose a source or create an offline source first.");
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Check the source and quote fields.",
      );
      return;
    }
    saveRequest.current = controller;
    setSaving(true);
    setError(undefined);
    setMessage(undefined);
    const expected = { ...context.current };
    const isCurrent = () =>
      !controller.signal.aborted &&
      context.current.projectId === expected.projectId &&
      context.current.authorization === expected.authorization &&
      context.current.csrfToken === expected.csrfToken;
    const post = async (path: string, body: unknown) => {
      const response = await cloudFetch(
        path,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
        auth,
      );
      if (!response.ok)
        throw await apiFailure(
          response,
          "Unable to save; retry the same quote.",
        );
      return response.json() as Promise<unknown>;
    };
    try {
      const base = `/cloud-api/api/projects/${projectId}`;
      if (!nextSource && !savedPendingPictures.current) {
        nextSource = LibrarySourceSchema.parse(
          await post(`${base}/sources`, sourceRequestBody),
        );
        if (!typedQuoteSourceMatches(nextSource, projectId, true))
          throw new Error("Created source did not match the selected project.");
        if (!isCurrent()) return;
        // Keep a successfully created source even if the subsequent quote fails.
        setSelectedSource(nextSource);
        setSourceMode("existing");
      }
      let item = savedPendingPictures.current;
      if (!item && editingItem) {
        const response = await cloudFetch(
          `${base}/items/${editingItem.id}`,
          {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
            },
            body: JSON.stringify(editBody),
            signal: controller.signal,
          },
          auth,
        );
        if (response.status === 409) {
          const refusal = await apiFailure(
            response,
            "This quote was changed elsewhere.",
          );
          if (isCurrent()) {
            setReviewQuote(undefined);
            setEditConflict(true);
            setError(
              refusal.message +
                " Reload its latest version before editing again; your draft has not been overwritten.",
            );
          }
          return;
        }
        if (!response.ok)
          throw await apiFailure(response, "Unable to update quote.");
        const updated = LibraryItemSchema.parse(await response.json());
        item = verifyTypedQuoteUpdate(editingItem, updated);
      } else if (!item) {
        const body = { ...quoteRequestBody!, sourceId: nextSource!.id };
        const created = LibraryItemSchema.parse(
          await post(`${base}/items`, body),
        );
        if (created.kind !== "quote") throw new Error("Expected saved quote.");
        item = created;
      }
      if (
        item.kind !== "quote" ||
        item.sourceId !== nextSource?.id ||
        item.projectId !== projectId
      )
        throw new Error(
          "Saved quote response did not match the selected source.",
        );
      if (!isCurrent()) return;
      if (!savedPendingPictures.current)
        pendingAddAnother.current = editingItem ? false : addAnother;
      savedPendingPictures.current = item;
      setQuotes((current) => [
        item,
        ...current.filter((existing) => existing.id !== item.id),
      ]);
      // The picture writes are intentionally separate, versioned operations.
      // Retain item/source IDs and file inputs if any upload fails.
      if (sourcePicture && nextSource?.kind === "offline") {
        await uploadPicture(
          picturePath(projectId, "source", nextSource.id),
          sourcePicture,
          auth,
          controller.signal,
        );
        if (!isCurrent()) return;
        setSourcePicture(undefined);
        setPictureRefresh((value) => value + 1);
      }
      if (quotePicture) {
        await uploadPicture(
          picturePath(projectId, "quote", item.id),
          quotePicture,
          auth,
          controller.signal,
        );
        if (!isCurrent()) return;
        setQuotePicture(undefined);
        setPictureRefresh((value) => value + 1);
      }
      finishSavedQuote(item);
    } catch (cause) {
      if (isCurrent()) {
        setError(
          `${savedPendingPictures.current ? "Quote saved, but its picture upload failed. Retry pictures without creating another quote: " : ""}${cause instanceof Error ? cause.message : "Unable to save; retry this quote."}`,
        );
      }
    } finally {
      if (saveRequest.current === controller) saveRequest.current = null;
      if (isCurrent()) setSaving(false);
    }
  }

  if (recoveringDraft)
    return (
      <div role="status">
        {recoveryError
          ? "Unable to verify the draft's source. Retry or discard it."
          : "Checking your quote draft…"}
        {recoveryError && (
          <button
            type="button"
            onClick={() => setRecoveryRetry((value) => value + 1)}
          >
            Retry
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            registry?.consume(typedKey);
            setRecoveringDraft(false);
          }}
        >
          Discard draft
        </button>
      </div>
    );
  return (
    <section
      className="typed-quotes-workspace"
      hidden={hidden}
      aria-labelledby={headingId}
    >
      <div className="section-heading">
        <div>
          <p className="eyebrow">Project library</p>
          <h2 id={headingId}>Typed quotes</h2>
        </div>
        <div className="typed-quotes-add" hidden={personOnly}>
          <span className="status">{projectName ?? "No project selected"}</span>
          <button
            type="button"
            aria-expanded={addMenuOpen}
            aria-controls={addMenuId}
            disabled={
              !canWrite ||
              saving ||
              editLoading ||
              Boolean(savedPendingPictures.current)
            }
            onClick={() => setAddMenuOpen((value) => !value)}
          >
            + Add
          </button>
          {addMenuOpen && (
            <div id={addMenuId} className="typed-quotes-add-menu">
              <button
                type="button"
                onClick={() => {
                  setOpen(true);
                  setAddMenuOpen(false);
                }}
              >
                Typed quote
              </button>
            </div>
          )}
        </div>
      </div>
      {open && (
        <div className="typed-quotes-body">
          <div className="typed-quotes-topline">
            <strong>{editingItem ? "Edit saved quote" : "Log a quote"}</strong>
            <button
              type="button"
              className="quiet-button"
              disabled={
                saving || editLoading || Boolean(savedPendingPictures.current)
              }
              onClick={() => {
                setOpen(false);
                setError(undefined);
                setMessage(undefined);
                onClose?.();
              }}
            >
              Close
            </button>
          </div>
          <p className="muted">
            Saving to {projectName ?? "the selected project"}. Your quote text
            is retained exactly as entered.
          </p>
          <div className="typed-quotes-source" aria-label="Quote source">
            <h3>1. Source</h3>
            {selectedSource ? (
              <div className="typed-quotes-selected">
                <p>
                  <strong>Selected source:</strong>{" "}
                  {sourceTitle(selectedSource)}{" "}
                  <span className="muted">
                    ({selectedSource.kind.replace(/_/gu, " ")})
                  </span>
                </p>
                <button
                  type="button"
                  hidden={Boolean(initialSource)}
                  disabled={
                    saving ||
                    Boolean(editingItem) ||
                    editLoading ||
                    Boolean(savedPendingPictures.current)
                  }
                  onClick={() => {
                    setSelectedSource(undefined);
                    setSourcePicture(undefined);
                    setQuotePicture(undefined);
                    setSources([]);
                    setQuoteOffset(0);
                    setMoreQuotes(false);
                    setOffset(0);
                    setSourceRetry((retry) => retry + 1);
                    setFocusSavedId(undefined);
                  }}
                >
                  Change source
                </button>
              </div>
            ) : (
              <>
                <div className="typed-quotes-tabs">
                  <button
                    type="button"
                    aria-pressed={sourceMode === "existing"}
                    disabled={saving}
                    onClick={() => setSourceMode("existing")}
                  >
                    Choose existing source
                  </button>
                  <button
                    type="button"
                    aria-pressed={sourceMode === "new"}
                    disabled={saving}
                    onClick={() => setSourceMode("new")}
                  >
                    New offline source
                  </button>
                </div>
                {sourceMode === "existing" ? (
                  <div className="typed-quotes-chooser">
                    <form
                      className="typed-quotes-search"
                      onSubmit={(event) => {
                        event.preventDefault();
                        setSources([]);
                        setOffset(0);
                        setQuery(queryInput.trim());
                        setSourceRetry((retry) => retry + 1);
                      }}
                    >
                      <label htmlFor="typed-source-search">
                        Search existing sources (including web pages)
                      </label>
                      <div>
                        <input
                          id="typed-source-search"
                          value={queryInput}
                          onChange={(event) =>
                            setQueryInput(event.target.value)
                          }
                          placeholder="Title, author or URL"
                          maxLength={500}
                        />
                        <button type="submit" disabled={sourceLoading}>
                          Search
                        </button>
                      </div>
                    </form>
                    {sourceError && (
                      <p role="alert">
                        {sourceError}{" "}
                        <button
                          type="button"
                          onClick={() => setSourceRetry((retry) => retry + 1)}
                        >
                          Retry sources
                        </button>
                      </p>
                    )}
                    <ul className="typed-quotes-source-list">
                      {sources.map((source) => (
                        <li key={source.id}>
                          <button
                            type="button"
                            onClick={() => chooseSource(source)}
                          >
                            <strong>{sourceTitle(source)}</strong>
                            <span>{source.kind.replace(/_/gu, " ")}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                    {sourceLoading && <p role="status">Loading sources…</p>}
                    {!sourceLoading && !sourceError && sources.length === 0 && (
                      <p className="muted">
                        No sources found. You can create an offline source.
                      </p>
                    )}
                    {hasMore && (
                      <button
                        type="button"
                        disabled={sourceLoading}
                        onClick={() => setOffset((value) => value + pageSize)}
                      >
                        Load more sources
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="typed-quotes-source-form">
                    <label>
                      Source type
                      <select
                        value={sourceDraft.subtype}
                        onChange={(event) =>
                          changeSourceDraft(
                            "subtype",
                            event.target.value as OfflineSourceDraft["subtype"],
                          )
                        }
                      >
                        {offlineKinds.map((kind) => (
                          <option key={kind.value} value={kind.value}>
                            {kind.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Source title *
                      <input
                        required
                        maxLength={500}
                        value={sourceDraft.title}
                        onChange={(event) =>
                          changeSourceDraft("title", event.target.value)
                        }
                      />
                    </label>
                    <label>
                      Authors (one per line)
                      <textarea
                        rows={2}
                        value={sourceDraft.authors}
                        onChange={(event) =>
                          changeSourceDraft("authors", event.target.value)
                        }
                      />
                    </label>
                    <label>
                      Publication
                      <input
                        maxLength={500}
                        value={sourceDraft.publication}
                        onChange={(event) =>
                          changeSourceDraft("publication", event.target.value)
                        }
                      />
                    </label>
                    <label>
                      Publisher
                      <input
                        maxLength={500}
                        value={sourceDraft.publisher}
                        onChange={(event) =>
                          changeSourceDraft("publisher", event.target.value)
                        }
                      />
                    </label>
                    <label>
                      Publication date
                      <input
                        maxLength={100}
                        value={sourceDraft.date}
                        onChange={(event) =>
                          changeSourceDraft("date", event.target.value)
                        }
                      />
                    </label>
                    <label>
                      URL (optional)
                      <input
                        type="url"
                        value={sourceDraft.url}
                        onChange={(event) =>
                          changeSourceDraft("url", event.target.value)
                        }
                      />
                    </label>
                    <label>
                      Source notes
                      <textarea
                        rows={2}
                        value={sourceDraft.notes}
                        onChange={(event) =>
                          changeSourceDraft("notes", event.target.value)
                        }
                      />
                    </label>
                    <p className="muted">
                      Only the first save creates this source; later quotes
                      reuse it.
                    </p>
                    <ReferencePicturePicker
                      label="Source cover photo"
                      file={sourcePicture}
                      onFileChange={setSourcePicture}
                      projectId={projectId}
                      kind="source"
                      auth={auth}
                      refreshKey={pictureRefresh}
                      disabled={saving}
                    />
                  </div>
                )}
              </>
            )}
          </div>
          {!personOnly && selectedSource?.kind === "offline" && (
            <ReferencePicturePicker
              key={`source-${selectedSource.id}`}
              label="Source cover photo"
              file={sourcePicture}
              onFileChange={setSourcePicture}
              projectId={projectId}
              kind="source"
              ownerId={selectedSource.id}
              auth={auth}
              refreshKey={pictureRefresh}
              disabled={saving || Boolean(savedPendingPictures.current)}
            />
          )}
          <form
            className="typed-quotes-form"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              void saveQuote(false);
            }}
          >
            <h3>{editingItem ? "2. Correct quote details" : "2. Quote"}</h3>
            {editingItem && (
              <p className="muted">
                Editing a saved quote. The source and browser capture provenance
                stay unchanged.
              </p>
            )}
            <label>
              Quote text *
              <textarea
                ref={quoteTextRef}
                readOnly={
                  personOnly ||
                  fromPage ||
                  (selectedSource?.kind === "pdf" &&
                    Boolean(editingItem?.content.highlight?.page))
                }
                required
                disabled={saving || Boolean(savedPendingPictures.current)}
                rows={5}
                maxLength={100000}
                value={quoteDraft.text}
                onChange={(event) =>
                  changeQuoteDraft("text", event.target.value)
                }
                placeholder="Enter the exact words, including punctuation and line breaks"
              />
            </label>
            {fromPage && (
              <p className="muted">
                To change these words, select others in Page picture.
              </p>
            )}
            <div className="typed-quotes-grid">
              <label>
                Speaker name
                <input
                  ref={speakerRef}
                  disabled={saving || Boolean(savedPendingPictures.current)}
                  maxLength={300}
                  value={quoteDraft.speaker}
                  onChange={(event) =>
                    changeQuoteDraft("speaker", event.target.value)
                  }
                />
              </label>
              <label>
                Speaker title / role
                <input
                  disabled={saving || Boolean(savedPendingPictures.current)}
                  maxLength={500}
                  value={quoteDraft.speakerTitle}
                  onChange={(event) =>
                    changeQuoteDraft("speakerTitle", event.target.value)
                  }
                />
              </label>
              <label>
                Page / location
                <input
                  readOnly={personOnly}
                  disabled={saving || Boolean(savedPendingPictures.current)}
                  maxLength={500}
                  value={quoteDraft.page}
                  onChange={(event) =>
                    changeQuoteDraft("page", event.target.value)
                  }
                />
              </label>
              <label>
                Topics (comma-separated)
                <input
                  readOnly={personOnly}
                  disabled={saving || Boolean(savedPendingPictures.current)}
                  value={topicsText}
                  onChange={(event) => {
                    const value = event.target.value;
                    setTopicsText(value);
                    // Only deliberate input edits may split saved Topic names.
                    setQuoteDraft((current) => ({
                      ...current,
                      topics: topicsFromText(value),
                    }));
                    quoteIntentKey.current = crypto.randomUUID();
                    setError(undefined);
                    setMessage(undefined);
                  }}
                />
              </label>
            </div>
            <label>
              Quote note
              <textarea
                readOnly={personOnly}
                disabled={saving || Boolean(savedPendingPictures.current)}
                rows={2}
                maxLength={20000}
                value={quoteDraft.note}
                onChange={(event) =>
                  changeQuoteDraft("note", event.target.value)
                }
              />
            </label>
            <label>
              Citation override (optional)
              <textarea
                readOnly={personOnly}
                disabled={saving || Boolean(savedPendingPictures.current)}
                rows={2}
                maxLength={20000}
                value={quoteDraft.citationOverride}
                onChange={(event) =>
                  changeQuoteDraft("citationOverride", event.target.value)
                }
              />
            </label>
            {!personOnly && (
              <ReferencePicturePicker
                key={`quote-${editingItem?.id ?? "new"}`}
                label="Quote photo"
                file={quotePicture}
                onFileChange={setQuotePicture}
                projectId={projectId}
                kind="quote"
                ownerId={editingItem?.id}
                auth={auth}
                refreshKey={pictureRefresh}
                disabled={saving || Boolean(savedPendingPictures.current)}
              />
            )}
            {error && (
              <p className="typed-quotes-error" role="alert">
                {error}
              </p>
            )}
            {message && (
              <p className="typed-quotes-success" role="status">
                {message}
              </p>
            )}
            {editConflict && editingItem && (
              <div aria-label="Quote conflict review">
                <button
                  type="button"
                  onClick={() => void editQuote(editingItem, true)}
                  disabled={editLoading || saving}
                >
                  Reload latest quote
                </button>
                {reviewQuote && (
                  <>
                    <h4>Saved quote (your draft is unchanged)</h4>
                    <dl>
                      {Object.entries(typedQuoteDraftFromItem(reviewQuote)).map(
                        ([field, value]) => (
                          <div key={field}>
                            <dt>{field}</dt>
                            <dd>
                              {Array.isArray(value)
                                ? value.join(", ")
                                : value || "(empty)"}
                            </dd>
                          </div>
                        ),
                      )}
                    </dl>
                    <button
                      type="button"
                      disabled={editLoading || saving}
                      onClick={() => {
                        setEditingItem(reviewQuote);
                        setEditConflict(false);
                        setReviewQuote(undefined);
                        setError(undefined);
                      }}
                    >
                      Keep my draft and edit reviewed version
                    </button>
                    <button
                      type="button"
                      disabled={editLoading || saving}
                      onClick={() => void editQuote(editingItem)}
                    >
                      Discard my draft and reload
                    </button>
                  </>
                )}
              </div>
            )}
            <div className="typed-quotes-actions">
              <button
                type="submit"
                disabled={!canWrite || saving || editLoading || editConflict}
              >
                {saving
                  ? "Saving…"
                  : savedPendingPictures.current
                    ? "Retry pictures"
                    : editingItem
                      ? "Save changes"
                      : "Save"}
              </button>
              {!editingItem && (
                <button
                  type="button"
                  disabled={
                    !canWrite ||
                    saving ||
                    editLoading ||
                    editConflict ||
                    Boolean(savedPendingPictures.current)
                  }
                  onClick={() => void saveQuote(true)}
                >
                  Save and add another
                </button>
              )}
              {editingItem && !savedPendingPictures.current && (
                <button
                  type="button"
                  disabled={saving || editLoading}
                  onClick={cancelEdit}
                >
                  Cancel edit
                </button>
              )}
              {savedPendingPictures.current && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() =>
                    finishSavedQuote(savedPendingPictures.current!, true)
                  }
                >
                  Continue without pictures
                </button>
              )}
            </div>
          </form>
          {!personOnly && selectedSource && (
            <section
              className="typed-quotes-saved"
              aria-label="Quotes from selected source"
            >
              <h3>Saved quotes</h3>
              {quotesError && (
                <p role="alert">
                  {quotesError}{" "}
                  <button
                    type="button"
                    onClick={() => setQuotesRetry((value) => value + 1)}
                  >
                    Retry quotes
                  </button>
                </p>
              )}
              <ul>
                {quotes.map((item) => (
                  <li
                    key={item.id}
                    ref={(node) => {
                      if (node) savedQuoteRefs.current.set(item.id, node);
                      else savedQuoteRefs.current.delete(item.id);
                    }}
                    tabIndex={-1}
                    aria-label={`Saved quote: ${item.content.text.slice(0, 100)}`}
                  >
                    <blockquote>{item.content.text}</blockquote>
                    <small>
                      {shownLocation(item.content.location) ?? "No page"}
                    </small>
                    <button
                      type="button"
                      disabled={
                        saving ||
                        editLoading ||
                        Boolean(savedPendingPictures.current)
                      }
                      onClick={() => void editQuote(item)}
                      aria-label={`Edit quote: ${item.content.text.slice(0, 100)}`}
                    >
                      Edit quote
                    </button>
                  </li>
                ))}
              </ul>
              {!quotes.length && !quotesError && (
                <p className="muted">No quotes from this source yet.</p>
              )}
              {moreQuotes && !quotesError && (
                <button
                  type="button"
                  onClick={() =>
                    setQuoteOffset((value) => value + quotePageSize)
                  }
                >
                  Load more saved quotes
                </button>
              )}
            </section>
          )}
        </div>
      )}
    </section>
  );
}
