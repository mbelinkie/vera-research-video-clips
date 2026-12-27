import {
  ProjectDraftContext,
  useExpiryField,
} from "./project-expiry-drafts.tsx";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useReducer,
  useState,
} from "react";
import {
  getDocument,
  PDFWorker,
  VerbosityLevel,
  type PDFDocumentProxy,
} from "pdfjs-dist";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import {
  ApiErrorSchema,
  LibraryItemSchema,
  PdfQuoteRequestSchema,
  PdfPreparationStatusSchema,
  type PdfPreparationStatus,
  PdfSha256Schema,
  type LibraryItem,
  type LibrarySource,
  type PdfQuoteRequest,
} from "@research-video/contracts";
import { maxPdfImagePixels } from "@research-video/contracts/pdf-picture-sizing";
import { isDesktopRuntime } from "./api-client.ts";
import { PdfHighlights } from "./pdf-highlights.tsx";
import {
  PdfReaderControls,
  pdfFitZoom,
  PdfKeywordRow,
  wrapPdfMatch,
  type PdfZoom,
} from "./pdf-reader-controls.tsx";
import { usePdfSearch } from "./use-pdf-search.ts";
import { keywordPhrasesFor } from "./project-keyword-phrases.ts";
import { useProjectKeywordRead } from "./video-transcript-records.ts";
import { matchesForPdfPage, mergePdfMatches } from "./pdf-reader-geometry.ts";
import type { PdfMatch } from "./pdf-search-index.ts";
import { PdfPage } from "./pdf-page.tsx";
import { copyPdfCitation, pdfCitationText } from "./pdf-clipboard.ts";
import { SelectedQuoteForm } from "./selected-quote-form.tsx";
import {
  initialPdfSelection,
  updatePdfSelection,
  type PdfSelectionOutcome,
} from "./pdf-selection.ts";
import {
  restorePdfQuoteDraft,
  pdfQuoteRailSelection,
} from "./pdf-quote-rail-model.ts";
import {
  researchError,
  useResearchMutation,
  useResearchRead,
} from "./research-catalog.tsx";
import {
  jsonWrite,
  listItems,
  projectPath,
  readResearch,
  researchPageSize,
  ResearchRequestError,
  ResearchScopeError,
  verifyItem,
  type ResearchRequest,
} from "./research-library-data.ts";
import { useMemberNames } from "./video-rail-records.ts";
import { addedDay } from "./source-row-data.ts";
import { VeraLoading } from "./vera-logo.tsx";
import { z } from "zod";
import {
  PdfPreparationPanel,
  pdfPreparationPoll,
} from "./pdf-preparation-panel.tsx";
import "./pdf-reader.css";

const assetPaths = import.meta.glob<string>(
  [
    "../../../node_modules/pdfjs-dist/cmaps/*.bcmap",
    "../../../node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}",
    "../../../node_modules/pdfjs-dist/wasm/{jbig2,openjpeg,qcms_bg}.wasm",
  ],
  { query: "?url&inline", import: "default" },
);
const assets = new Map(
  Object.entries(assetPaths).map(([path, load]) => [
    path.split("/").at(-1),
    load,
  ]),
);

class BundledPdfData {
  async fetch({ filename }: { filename: string }) {
    const load = assets.get(filename);
    if (!load) throw new Error("Unknown PDF renderer asset.");
    // The desktop renderer's rvc: scheme cannot use fetch. Load each
    // packaged binary as a module only when PDF.js requests it.
    const data = await load();
    return Uint8Array.from(atob(data.slice(data.indexOf(",") + 1)), (byte) =>
      byte.charCodeAt(0),
    );
  }
}

type Quote = Extract<LibraryItem, { kind: "quote" }>;
type SearchCursor = { label: string; list: PdfMatch[]; position: number };
type SearchJump = SearchCursor & {
  mode: "find" | "keyword";
  token: number;
  match: PdfMatch;
  state: "moving" | "located" | "failed";
};

async function readAsset(
  request: ResearchRequest,
  path: string,
  mime: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const response = await request(path, { signal, cache: "no-store" });
  signal.throwIfAborted();
  if (
    !response.ok ||
    response.headers.get("content-type")?.split(";")[0] !== mime
  ) {
    const body = await response.json().catch(() => undefined);
    signal.throwIfAborted();
    const parsed = ApiErrorSchema.safeParse(body);
    throw new ResearchRequestError(
      response.status,
      typeof body?.error?.message === "string"
        ? body.error.message
        : "This PDF asset is unavailable.",
      !response.ok && parsed.success ? parsed.data.error.code : undefined,
    );
  }
  return response;
}

export function PdfWorkspace({
  request,
  source,
  canWrite,
  onLogged,
  onEdit,
  onLibrary,
  refresh,
  recentQuote,
  onRemoved,
}: {
  request: ResearchRequest;
  source: LibrarySource;
  canWrite: boolean;
  refresh: number;
  recentQuote: Quote | undefined;
  onLogged(): void;
  onRemoved?(): void;
  onEdit(quote: Quote): void;
  onLibrary(quote: Quote): void;
}) {
  const { projectId, id: sourceId } = source;
  const base = `${projectPath(projectId)}/pdfs/${sourceId}`;
  const [prepRefresh, setPrepRefresh] = useState(0);
  const loadPrep = useCallback(
    async (signal: AbortSignal) => {
      try {
        return await readResearch(
          request,
          base + "/preparation",
          PdfPreparationStatusSchema,
          { signal },
        );
      } catch (error) {
        if (
          error instanceof ResearchRequestError &&
          error.status === 404 &&
          error.code === "pdf_not_retained"
        )
          return null;
        throw error;
      }
    },
    [request, base],
  );
  const prep = useResearchRead(loadPrep, true, prepRefresh, pdfPreparationPoll);
  const preparation = prep.data;
  const mayOpen = preparation === null || preparation?.open === true;
  const prepDigest = preparation?.documentSha256;
  const prepAction = useResearchMutation();
  const [prepBusy, setPrepBusy] = useState(false);
  const [prepError, setPrepError] = useState<string>();
  const [waitingForProgress, setWaitingForProgress] = useState<number>();
  async function prepareAction(page: number, action: "retry" | "skip") {
    if (!canWrite || !preparation || prepAction.current) return;
    const controller = new AbortController();
    prepAction.current = controller;
    setPrepBusy(true);
    setPrepError(undefined);
    try {
      const receipt = await readResearch(
        request,
        base + "/pages/" + page + "/preparation",
        PdfPreparationStatusSchema,
        {
          ...jsonWrite("POST", {
            documentSha256: preparation.documentSha256,
            action,
          }),
          signal: controller.signal,
        },
      );
      if (receipt.documentSha256 !== preparation.documentSha256)
        throw new ResearchScopeError("Preparation changed. Reopen this PDF.");
      if (!controller.signal.aborted) setPrepRefresh((n) => n + 1);
    } catch (error) {
      if (!controller.signal.aborted)
        setPrepError(researchError(error, "The page could not be updated."));
    } finally {
      if (prepAction.current === controller) {
        prepAction.current = null;
        if (!controller.signal.aborted) setPrepBusy(false);
      }
    }
  }
  async function removePdf() {
    if (
      !canWrite ||
      !preparation?.stalled ||
      !onRemoved ||
      prepAction.current ||
      !window.confirm(
        "Remove this unused PDF from the project? This cannot be undone.",
      )
    )
      return;
    const controller = new AbortController();
    prepAction.current = controller;
    setPrepBusy(true);
    setPrepError(undefined);
    try {
      const receipt = await readResearch(
        request,
        base + "/remove-unused",
        z.strictObject({ sourceId: z.uuid() }),
        {
          ...jsonWrite("POST", {
            confirmed: true,
            documentSha256: preparation.documentSha256,
            expectedVersion: source.version,
          }),
          signal: controller.signal,
        },
      );
      if (receipt.sourceId !== sourceId)
        throw new ResearchScopeError("Unexpected removal receipt.");
      if (!controller.signal.aborted) onRemoved();
    } catch (error) {
      if (!controller.signal.aborted)
        setPrepError(researchError(error, "Could not remove the PDF."));
    } finally {
      if (prepAction.current === controller) {
        prepAction.current = null;
        if (!controller.signal.aborted) setPrepBusy(false);
      }
    }
  }
  const [view, setView] = useState<{
    pdf?: PDFDocumentProxy;
    sha256?: string;
    error?: string;
    refused?: boolean;
    notRetained?: boolean;
  }>();
  const [retry, setRetry] = useState(0);
  const [formEpoch, setFormEpoch] = useState(0);
  const registry = useContext(ProjectDraftContext);
  const pdfKey = `pdf:${sourceId}:${source.version}`;
  const [page, setPage] = useExpiryField(pdfKey + ":page", 1);
  const [zoom, setZoom] = useExpiryField<PdfZoom>(pdfKey + ":zoom", "fit");
  const [{ content: selected, outside, problem }, dispatchSelection] =
    useReducer(updatePdfSelection, initialPdfSelection);
  const [draft, setDraft] = useState<{
    digest: string;
    scope: string;
    selection: PdfQuoteRequest["content"];
  }>();
  const [saved, setSaved] = useState<Quote>();
  const [quotePage, setQuotePage] = useState(0);

  const [query, setQuery] = useState("");
  const [findCursor, setFindCursor] = useState<SearchCursor>();
  const [keywordCursor, setKeywordCursor] = useState<SearchCursor>();
  const [jump, setJump] = useState<SearchJump>();
  const token = useRef(0);
  const initialFind = useRef<PdfMatch[] | undefined>(undefined);
  const workspace = useRef<HTMLDivElement>(null);
  const copyToken = useRef(0);
  const [copyResult, setCopyResult] = useState<
    { copied: true } | { copied: false; text: string }
  >();
  const clearTransientSelection = useCallback(() => {
    const element = workspace.current;
    const layer = element?.querySelector(
      ".pdf-reader-scroll > .pdf-page > .pdf-text-layer",
    );
    const selection = element?.ownerDocument.getSelection();
    if (
      selection &&
      ((selection.anchorNode && layer?.contains(selection.anchorNode)) ||
        (selection.focusNode && layer?.contains(selection.focusNode)))
    )
      selection.removeAllRanges();
    dispatchSelection({ kind: "reset" });
    copyToken.current++;
    setCopyResult(undefined);
  }, []);
  const [fit, setFit] = useState<{
    page: number;
    pdf: PDFDocumentProxy;
    zoom: number;
  }>();
  const reportFit = useCallback(
    (page: number, pdf: PDFDocumentProxy, zoom: number) => {
      if (Number.isFinite(zoom) && zoom > 0)
        setFit((previous) =>
          previous?.page === page &&
          previous.pdf === pdf &&
          previous.zoom === zoom
            ? previous
            : { page, pdf, zoom },
        );
    },
    [],
  );

  useEffect(() => {
    if (
      recentQuote?.sourceId === sourceId &&
      recentQuote.projectId === projectId
    ) {
      clearTransientSelection();
      setJump(undefined);
      setSaved(recentQuote);
    }
  }, [recentQuote, projectId, sourceId, clearTransientSelection]);

  useEffect(() => {
    const controller = new AbortController();
    let loading: ReturnType<typeof getDocument> | undefined;
    let port: Worker | undefined;
    let worker: PDFWorker | undefined;
    let loaded = false;
    function releaseWorker() {
      worker?.destroy();
      port?.terminate();
    }
    clearTransientSelection();
    setView(undefined);
    if (!mayOpen) return;
    async function load() {
      const response = await readAsset(
        request,
        `${base}/document`,
        "application/pdf",
        controller.signal,
      );
      const data = await response.arrayBuffer();
      // The desktop byte bridge does not expose ETag. Derive the same
      // digest from the authorized retained bytes there; the server checks it.
      const header = response.headers.get("etag");
      const sha256 = PdfSha256Schema.parse(
        header === null && isDesktopRuntime()
          ? Array.from(
              new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
              (byte) => byte.toString(16).padStart(2, "0"),
            ).join("")
          : header?.match(/^"([a-f0-9]{64})"$/)?.[1],
      );
      if (prepDigest && sha256 !== prepDigest)
        throw new ResearchScopeError("The prepared PDF changed. Reopen it.");
      if (controller.signal.aborted) return;
      // Pass a dedicated worker directly so PDF.js does not wrap the custom
      // desktop scheme's same-origin script in a blob URL.
      const documentPort = new Worker(pdfWorker, { type: "module" });
      port = documentPort;
      const workerError = new Promise<never>((_, reject) => {
        documentPort.addEventListener(
          "error",
          () => reject(new Error("The PDF worker could not start.")),
          {
            once: true,
            signal: controller.signal,
          },
        );
      });
      worker = PDFWorker.create({ port });
      loading = getDocument({
        data,
        worker,
        BinaryDataFactory: BundledPdfData,
        useWorkerFetch: false,
        disableWorkerRendering: true,
        useSystemFonts: false,
        maxImageSize: maxPdfImagePixels,
        canvasMaxAreaInBytes: 64_000_000,
        stopAtErrors: true,
        verbosity: VerbosityLevel.ERRORS,
      });
      const pdf = await Promise.race([loading.promise, workerError]);
      loaded = true;
      if (!controller.signal.aborted) setView({ pdf, sha256 });
    }
    // In development StrictMode immediately disposes the first effect. Avoid
    // starting a document request for that discarded mount.
    void Promise.resolve()
      .then(load)
      .catch((error: unknown) => {
        releaseWorker();
        if (!controller.signal.aborted) {
          const notRetained =
            error instanceof ResearchRequestError &&
            error.status === 404 &&
            error.code === "pdf_not_retained";
          setView({
            error: notRetained
              ? "This source has no stored PDF. Add the PDF again from Sources to select and log new passages."
              : researchError(error, "This PDF could not be opened."),
            notRetained,
            refused:
              error instanceof ResearchRequestError &&
              [401, 403].includes(error.status),
          });
        }
      });
    return () => {
      controller.abort();
      if (loaded && loading)
        void loading
          .destroy()
          .catch(() => {})
          .finally(releaseWorker);
      else releaseWorker();
    };
  }, [base, request, retry, clearTransientSelection, mayOpen, prepDigest]);

  const loadQuotes = useCallback(
    (signal: AbortSignal) =>
      listItems(
        request,
        projectId,
        new URLSearchParams({
          kind: "quote",
          sourceId,
          limit: String(researchPageSize),
          offset: String(quotePage * researchPageSize),
        }),
        signal,
      ),
    [request, projectId, sourceId, quotePage],
  );
  const quotes = useResearchRead(loadQuotes, true, refresh);
  const { memberName } = useMemberNames(
    request,
    projectId,
    Boolean(view?.pdf),
    refresh,
  );
  const previewPage =
    saved?.content.highlight?.page ?? saved?.content.pdfTypedPage?.page;
  const pdf = mayOpen ? view?.pdf : undefined;
  const sha256 = view?.sha256;
  const pending =
    canWrite && draft?.digest === sha256 && draft?.scope === pdfKey
      ? draft.selection
      : undefined;
  const setPending = useCallback(
    (selection: PdfQuoteRequest["content"] | undefined) => {
      if (!selection) setDraft(undefined);
      else if (canWrite && sha256)
        setDraft({ digest: sha256, scope: pdfKey, selection });
    },
    [canWrite, sha256, pdfKey],
  );
  const reportSelection = useCallback((outcome: PdfSelectionOutcome) => {
    if (outcome.kind !== "empty") {
      copyToken.current++;
      setCopyResult(undefined);
    }
    dispatchSelection(outcome);
  }, []);
  const [labels, setLabels] = useState<{
    pdf: PDFDocumentProxy;
    values: string[] | null;
  }>();
  useEffect(() => {
    setLabels(undefined);
    setFit(undefined);
    if (!pdf) return;
    let disposed = false;
    void pdf.getPageLabels().then(
      (values) => {
        if (!disposed) setLabels({ pdf, values });
      },
      () => {},
    );
    return () => {
      disposed = true;
    };
  }, [pdf]);
  useEffect(() => {
    if (pdf && (page < 1 || page > pdf.numPages) && !pending)
      setPage(Math.max(1, Math.min(page, pdf.numPages)));
  }, [pdf, page, pending, setPage]);
  const controlPage =
    pdf && previewPage && previewPage <= pdf.numPages ? previewPage : page;
  const printed =
    labels?.pdf === pdf ? labels?.values?.[controlPage - 1] : undefined;
  const keywordRead = useProjectKeywordRead(request, projectId, !!pdf, refresh);
  const search = usePdfSearch(
    pdf,
    JSON.stringify([projectId, sourceId, source.version, sha256, canWrite]),
    query,
    keywordRead.error || keywordRead.refused
      ? { state: "error" }
      : keywordRead.data
        ? {
            state: "ready",
            // Like a saved web page, a PDF records no language.
            keywords: keywordRead.data.keywords.map(({ label, phrases }) => ({
              label,
              phrases: keywordPhrasesFor(phrases, undefined),
            })),
          }
        : { state: "loading" },
  );
  const index =
    search.state?.state === "ready" ? search.state.index : undefined;
  const findMatches =
    search.find?.state === "ready" ? search.find.matches.get(query) : undefined;
  const keywords =
    search.keywords?.state === "ready" ? search.keywords.matches : undefined;
  const pageKeywords = useMemo(
    () =>
      mergePdfMatches(
        Array.from(keywords?.values() ?? []).flatMap((list) =>
          matchesForPdfPage(list, page),
        ),
      ),
    [keywords, page],
  );
  const currentJump =
    jump &&
    (jump.mode === "find"
      ? findMatches === jump.list
      : keywords?.get(jump.label) === jump.list)
      ? jump
      : undefined;
  const currentFind = findCursor?.list === findMatches ? findCursor : undefined;
  const pageFindMatches = useMemo(
    () => matchesForPdfPage(findMatches ?? [], page),
    [findMatches, page],
  );
  const activeFind =
    currentJump?.mode === "find" && currentJump.state !== "failed"
      ? currentJump.match
      : currentFind?.list[currentFind.position];
  const currentKeyword =
    keywordCursor && keywords?.get(keywordCursor.label) === keywordCursor.list
      ? keywordCursor
      : undefined;
  const moving = currentJump?.state === "moving";
  useEffect(() => {
    if (findCursor && !currentFind) setFindCursor(undefined);
    if (keywordCursor && !currentKeyword) setKeywordCursor(undefined);
    if (jump && !currentJump) setJump(undefined);
    if (!findMatches) initialFind.current = undefined;
  }, [
    findCursor,
    currentFind,
    keywordCursor,
    currentKeyword,
    jump,
    currentJump,
    findMatches,
  ]);

  const requestJump = useCallback(
    (
      mode: SearchJump["mode"],
      label: string,
      list: PdfMatch[],
      position: number,
    ) => {
      const match = list[position];
      if (!match || pending) return;
      clearTransientSelection();
      setSaved(undefined);
      setPage(match.page);
      setJump({
        mode,
        label,
        list,
        position,
        match,
        token: ++token.current,
        state: "moving",
      });
    },
    [pending, setPage, clearTransientSelection],
  );
  useEffect(() => {
    if (!findMatches?.length || pending) return;
    if (initialFind.current === findMatches) return;
    initialFind.current = findMatches;
    requestJump("find", query, findMatches, 0);
  }, [findMatches, pending, query, requestJump]);
  const locateJump = useCallback(
    (id: number, located: boolean) => {
      if (
        !currentJump ||
        currentJump.token !== id ||
        currentJump.state !== "moving"
      )
        return;
      setJump({ ...currentJump, state: located ? "located" : "failed" });
      if (located) {
        const cursor = {
          label: currentJump.label,
          list: currentJump.list,
          position: currentJump.position,
        };
        if (currentJump.mode === "find") setFindCursor(cursor);
        else setKeywordCursor(cursor);
      }
    },
    [currentJump],
  );
  const indexStatus =
    search.state?.state === "indexing"
      ? `Searching PDF… ${search.state.progress.completed} of ${search.state.progress.total} pages`
      : search.state?.state === "error"
        ? "PDF search unavailable."
        : "";
  const keywordStatus =
    indexStatus ||
    (search.catalogState === "error"
      ? "Keywords unavailable."
      : search.catalogState === "loading"
        ? "Loading keywords…"
        : search.keywords?.state === "searching"
          ? "Searching keywords…"
          : search.keywords?.state === "error"
            ? "Keyword search unavailable."
            : "");

  useLayoutEffect(() => {
    if (!registry || !canWrite || !sha256) return;
    const anchorKey = pdfKey + ":anchor";
    const saved = registry.peek<{
      digest: string;
      selection: PdfQuoteRequest["content"];
    }>(anchorKey)?.value;
    registry.consume(anchorKey);
    const restored = restorePdfQuoteDraft(canWrite, sha256, saved);
    if (restored) {
      setSaved(undefined);
      setPage(restored.highlight.page);
      setPending(restored);
    }
  }, [registry, canWrite, pdfKey, sha256, setPage, setPending]);
  useLayoutEffect(() => {
    if (!registry || !canWrite || !sha256 || !pending) return;
    return registry.bind(pdfKey + ":anchor", {
      digest: sha256,
      selection: pending,
    });
  }, [registry, canWrite, pdfKey, sha256, pending]);

  if (quotes.refused) return <p role="alert">{quotes.error}</p>;

  function openPage(next: number) {
    if (pending || !pdf) return;
    setJump(undefined);
    setPage(Math.max(1, Math.min(pdf.numPages, next)));
    clearTransientSelection();
    setSaved(undefined);
  }

  const selection = pdfQuoteRailSelection({
    readable: Boolean(pdf && !view?.error && (!saved || pending)),
    canWrite,
    pending,
    selected,
  });
  const selectedLabel =
    selection && labels?.pdf === pdf
      ? labels?.values?.[selection.highlight.page - 1]
      : undefined;
  const copyAction = (
    <button
      type="button"
      disabled={!selection}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        if (!selection) return;
        const id = ++copyToken.current;
        const citation = pdfCitationText(source, selection, selectedLabel);
        const clipboard = navigator.clipboard;
        void copyPdfCitation(
          citation,
          clipboard?.writeText?.bind(clipboard),
        ).then((result) => {
          if (copyToken.current === id) setCopyResult(result);
        });
      }}
    >
      Copy with citation
    </button>
  );
  function clearQuote() {
    setFormEpoch((value) => value + 1);
    setPending(undefined);
    clearTransientSelection();
  }
  return (
    <div
      className="research-detail pdf-workspace"
      aria-label="PDF workspace"
      ref={workspace}
      onKeyDown={(event) => {
        if (
          !(event.target instanceof HTMLElement) ||
          !event.target.closest(".pdf-reader-scroll") ||
          event.nativeEvent.isComposing ||
          event.repeat ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.target.matches("input, textarea, [contenteditable=true]")
        )
          return;
        if (event.key.toLowerCase() === "q" && canWrite && selection) {
          const form =
            workspace.current?.querySelector<HTMLFormElement>(".pdf-rail-form");
          if (form) {
            event.preventDefault();
            form.requestSubmit();
          }
        } else if (event.key === "Escape" && !pending) {
          clearTransientSelection();
        }
      }}
    >
      {view?.error && (
        <p role="alert">
          {view.error}{" "}
          {!view.notRetained && (
            <button
              type="button"
              onClick={() => {
                clearTransientSelection();
                setPending(undefined);
                setSaved(undefined);
                setRetry((value) => value + 1);
              }}
            >
              Retry
            </button>
          )}
        </p>
      )}
      {prep.error && (
        <p role="alert">
          {prep.error}{" "}
          <button type="button" onClick={() => setPrepRefresh((n) => n + 1)}>
            Retry status
          </button>
        </p>
      )}
      {preparation && !preparation.open && (
        <PdfPreparationPanel
          status={preparation}
          canWrite={canWrite}
          busy={prepBusy}
          error={prepError}
          showStalled={
            preparation.stalled && waitingForProgress !== preparation.ready
          }
          onAction={prepareAction}
          onKeepWaiting={() => {
            setWaitingForProgress(preparation.ready);
            setPrepRefresh((n) => n + 1);
          }}
          onRemove={onRemoved && source.version === 1 ? removePdf : undefined}
        />
      )}
      {!view && !prep.error && (
        <p role="status">
          {mayOpen
            ? "Opening PDF…"
            : preparation
              ? ""
              : "Checking PDF preparation…"}
        </p>
      )}
      <div className="pdf-reader-pane">
        {pdf && !view?.error && (
          <>
            <PdfReaderControls
              page={controlPage}
              total={pdf.numPages}
              printed={printed}
              zoom={saved && previewPage && !pending ? "fit" : zoom}
              fitZoom={
                fit?.pdf === pdf && fit.page === controlPage
                  ? fit.zoom
                  : undefined
              }
              blocked={Boolean(pending)}
              query={query}
              findCount={findMatches?.length}
              findPosition={currentFind ? currentFind.position + 1 : 0}
              findStatus={
                moving && currentJump?.mode === "find"
                  ? "Moving…"
                  : query.trim() && !findMatches
                    ? search.find?.state === "error" ||
                      search.state?.state === "error"
                      ? "Unavailable"
                      : "Searching…"
                    : ""
              }
              onPage={openPage}
              onZoom={(next) => {
                if (pending) return;
                setJump(undefined);
                // A logged quote's picture can be of another page: stay on it.
                setPage(controlPage);
                setSaved(undefined);
                clearTransientSelection();
                setZoom(next);
              }}
              onQuery={(next) => {
                setJump(undefined);
                setFindCursor(undefined);
                initialFind.current = undefined;
                setQuery(next);
              }}
              onFind={(step) => {
                if (pending || !findMatches?.length) return;
                const previous =
                  currentJump?.mode === "find"
                    ? currentJump.position
                    : (currentFind?.position ?? (step > 0 ? -1 : 0));
                requestJump(
                  "find",
                  query,
                  findMatches,
                  wrapPdfMatch(previous, step, findMatches.length),
                );
              }}
            />
            <PdfKeywordRow
              matches={keywords}
              index={index}
              status={keywordStatus}
              active={
                currentJump?.mode === "keyword" &&
                currentJump.state === "moving"
                  ? currentJump.label
                  : currentKeyword?.label
              }
              position={
                currentJump?.mode === "keyword" &&
                currentJump.state === "moving" &&
                currentJump.label !== currentKeyword?.label
                  ? 0
                  : currentKeyword
                    ? currentKeyword.position + 1
                    : 0
              }
              blocked={Boolean(pending)}
              onKeyword={(label) => {
                const list = keywords?.get(label);
                if (pending || !list?.length) return;
                const previous =
                  currentJump?.mode === "keyword" && currentJump.label === label
                    ? currentJump.position
                    : currentKeyword?.label === label
                      ? currentKeyword.position
                      : -1;
                requestJump(
                  "keyword",
                  label,
                  list,
                  wrapPdfMatch(previous, 1, list.length),
                );
              }}
            />
            {query.trim() &&
              index &&
              (index.noTextPages.length > 0 ||
                index.unavailablePages.length > 0) && (
                <p className="pdf-find-skipped" role="status">
                  Not searched:{" "}
                  {[
                    index.noTextPages.length
                      ? `${index.noTextPages.length} image-only ${index.noTextPages.length === 1 ? "page" : "pages"}`
                      : "",
                    index.unavailablePages.length
                      ? `${index.unavailablePages.length} unavailable ${index.unavailablePages.length === 1 ? "page" : "pages"}`
                      : "",
                  ]
                    .filter(Boolean)
                    .join(", ")}
                </p>
              )}
            {currentJump?.state === "failed" && (
              <p role="status">
                The match could not be located on the rendered page.
              </p>
            )}
          </>
        )}
        {!view?.error && saved && previewPage && !pending ? (
          <SavedPdfPage
            key={saved.id}
            request={request}
            path={`${base}/pages/${previewPage}/picture`}
            quote={saved}
            pdf={pdf}
            onFitZoom={reportFit}
          />
        ) : (
          pdf &&
          (preparation?.pages[page - 1]?.state === "skipped" ? (
            <div className="pdf-reader-scroll" role="status">
              <p>Page {page} is unavailable.</p>
              {canWrite && (
                <button
                  type="button"
                  disabled={prepBusy}
                  onClick={() => void prepareAction(page, "retry")}
                >
                  Try again
                </button>
              )}
              {prepError && <p role="alert">{prepError}</p>}
            </div>
          ) : (
            <>
              <PdfPage
                pdf={pdf}
                page={page}
                zoom={zoom}
                indexedPage={index?.pages[page - 1]}
                keywordMatches={pageKeywords}
                findMatches={pageFindMatches}
                activeFind={activeFind}
                jump={currentJump?.state !== "failed" ? currentJump : undefined}
                onLocated={locateJump}
                onNavigate={(step) => openPage(page + step)}
                onFitZoom={reportFit}
                navigationBlocked={Boolean(pending)}
                highlight={(pending ?? selected)?.highlight}
                {...(!pending ? { onSelection: reportSelection } : {})}
              />
            </>
          ))
        )}
      </div>
      {!view?.refused && (
        <aside className="pdf-quote-rail" aria-label="PDF quote rail">
          {pdf && !view?.error && (
            <section className="pdf-rail-quote" aria-label="Quote">
              {!(canWrite && sha256) && (
                <div className="pdf-rail-heading">
                  <h3>Quote</h3>
                  <button
                    type="button"
                    disabled={!selection}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={clearQuote}
                  >
                    Clear
                  </button>
                </div>
              )}
              {!selection && !canWrite && (
                <p className="pdf-rail-hint">
                  Select text on a page to quote it. With the pages focused,
                  Shift and the arrow keys select by word.
                </p>
              )}
              {!pending && (outside || problem) && (
                <div role="status">
                  {outside &&
                    "Select text within a single PDF page to log a quote."}
                  {problem === "too-long" &&
                    "This selection is too long (maximum 100,000 characters). Select a shorter passage to log a quote."}
                  {problem === "too-many-rectangles" &&
                    "This selection has too many text fragments (maximum 200). Select a smaller passage to log a quote."}
                </div>
              )}
              {canWrite && sha256 ? (
                <SelectedQuoteForm
                  key={`${source.version}:${sha256}:${formEpoch}`}
                  pdfRail={{
                    hasSelection: Boolean(selection),
                    onStage: () => {
                      if (selection) setPending(selection);
                    },
                    copyAction,
                  }}
                  name="PDF quote"
                  request={request}
                  path={`${base}/quotes`}
                  source={source}
                  fieldKey={`pdf-quote:${source.id}:${source.version}:${sha256}`}
                  text={selection?.text ?? ""}
                  place={
                    selection
                      ? `Page ${selectedLabel && selectedLabel !== String(selection.highlight.page) ? `${selectedLabel} (PDF page ${selection.highlight.page})` : selection.highlight.page}`
                      : "Page —"
                  }
                  read={({ speaker, speakerTitle, ...rest }) =>
                    PdfQuoteRequestSchema.safeParse(
                      selection
                        ? {
                            ...rest,
                            documentSha256: sha256,
                            content: {
                              ...selection,
                              ...(speaker ? { speaker } : {}),
                              ...(speakerTitle ? { speakerTitle } : {}),
                            },
                          }
                        : undefined,
                    )
                  }
                  onClose={clearQuote}
                  onSaved={(quote) => {
                    clearQuote();
                    setSaved(quote);
                    setQuotePage(0);
                    onLogged();
                  }}
                />
              ) : (
                <>
                  {selection && (
                    <>
                      <blockquote>{selection.text}</blockquote>
                      <p>Page {selection.highlight.page}</p>
                    </>
                  )}
                  {!selection && <p>Page —</p>}
                  <div className="pdf-rail-actions research-toolbar">
                    {canWrite && (
                      <button type="button" disabled>
                        Log quote · Q
                      </button>
                    )}
                    {copyAction}
                  </div>
                  {!canWrite && (
                    <p>
                      You’re a Viewer, so you can read and copy with citation.
                    </p>
                  )}
                </>
              )}
              {copyResult &&
                (copyResult.copied ? (
                  <p role="status">Copied with citation.</p>
                ) : (
                  <div>
                    <p role="status">
                      Could not copy automatically. Select and copy the citation
                      below.
                    </p>
                    <textarea
                      aria-label="Citation to copy"
                      readOnly
                      value={copyResult.text}
                    />
                  </div>
                ))}
            </section>
          )}
          <section className="research-quotes" aria-label="Saved PDF quotes">
            <div className="pdf-logged-heading">
              <h3>
                Logged from this PDF
                {quotes.data &&
                  ` (${quotePage * researchPageSize + quotes.data.length}${quotes.data.length === researchPageSize ? "+" : ""})`}
              </h3>
              {saved && (
                <button
                  type="button"
                  disabled={Boolean(pending)}
                  onClick={() => onLibrary(saved)}
                >
                  View in Library
                </button>
              )}
            </div>
            {saved && !pending && (!view?.notRetained || canWrite) && (
              <div className="pdf-logged-heading pdf-logged-actions">
                {!view?.notRetained && (
                  <button
                    type="button"
                    onClick={() => openPage(previewPage ?? page)}
                  >
                    Back to PDF
                  </button>
                )}
                {canWrite && (
                  <button type="button" onClick={() => onEdit(saved)}>
                    Edit selected quote
                  </button>
                )}
              </div>
            )}
            {quotes.error && <p role="alert">{quotes.error}</p>}
            {quotes.data?.length === 0 && (
              <p>Nothing logged from this PDF yet.</p>
            )}
            <ul>
              {quotes.data?.map(
                (item) =>
                  item.kind === "quote" && (
                    <li key={item.id}>
                      <button
                        type="button"
                        disabled={Boolean(pending)}
                        aria-pressed={saved?.id === item.id}
                        onClick={() => {
                          setJump(undefined);
                          setSaved(item);
                          clearTransientSelection();
                        }}
                      >
                        {item.content.text}
                        <small title={item.id}>
                          {[
                            item.id.slice(-8),
                            item.content.location,
                            memberName(item.createdBy),
                            addedDay(item.createdAt),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </small>
                      </button>
                    </li>
                  ),
              )}
            </ul>
            {(quotePage > 0 || quotes.data?.length === researchPageSize) && (
              <div className="research-toolbar">
                <button
                  type="button"
                  disabled={!quotePage}
                  onClick={() => setQuotePage(quotePage - 1)}
                >
                  Previous quotes
                </button>
                <button
                  type="button"
                  disabled={
                    quotes.data?.length !== researchPageSize ||
                    quotePage >= 3333
                  }
                  onClick={() => setQuotePage(quotePage + 1)}
                >
                  More quotes
                </button>
              </div>
            )}
          </section>
        </aside>
      )}
    </div>
  );
}

function SavedPdfPage({
  request,
  path,
  quote,
  pdf,
  onFitZoom,
}: {
  request: ResearchRequest;
  path: string;
  quote: Quote;
  pdf: PDFDocumentProxy | undefined;
  onFitZoom(page: number, pdf: PDFDocumentProxy, zoom: number): void;
}) {
  const image = useRef<HTMLImageElement>(null);
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void readAsset(request, path, "image/png", controller.signal)
      .then((response) => response.blob())
      .then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch((caught: unknown) => {
        if (!controller.signal.aborted)
          setError(
            researchError(caught, "The saved page could not be displayed."),
          );
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path, request]);
  useLayoutEffect(() => {
    const element = image.current;
    const page =
      quote.content.highlight?.page ?? quote.content.pdfTypedPage?.page;
    if (!element || !pdf || !page) return;
    const measure = () => {
      if (element.naturalWidth && element.naturalHeight && element.clientWidth)
        onFitZoom(
          page,
          pdf,
          pdfFitZoom(
            element.naturalWidth,
            element.naturalHeight,
            element.clientWidth,
          ),
        );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    element.addEventListener("load", measure);
    return () => {
      observer.disconnect();
      element.removeEventListener("load", measure);
    };
  }, [
    url,
    pdf,
    quote.content.highlight?.page,
    quote.content.pdfTypedPage?.page,
    onFitZoom,
  ]);
  if (error) return <p role="alert">{error}</p>;
  if (!url) return <VeraLoading>Loading the saved page…</VeraLoading>;

  return (
    <div className="pdf-page pdf-saved-page">
      <img
        ref={image}
        src={url}
        alt={`Saved picture of PDF page ${quote.content.highlight?.page ?? quote.content.pdfTypedPage?.page}`}
      />
      <PdfHighlights highlight={quote.content.highlight} />
    </div>
  );
}
