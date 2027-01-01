import {
  staleKeywordNotice,
  type RetainedKeywordTarget,
} from "./source-route.ts";
import {
  ProjectDraftContext,
  useExpiryField,
} from "./project-expiry-drafts.tsx";
import {
  Fragment,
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
  PdfQuotePageSummarySchema,
  PdfPreparationStatusSchema,
  type PdfPreparationStatus,
  PdfSha256Schema,
  type LibraryItem,
  type LibrarySource,
  type PdfQuoteRequest,
} from "@research-video/contracts";
import { maxPdfImagePixels } from "@research-video/contracts/pdf-picture-sizing";
import { isDesktopRuntime } from "./api-client.ts";
import { PdfPicture, usePdfPagePicture } from "./pdf-page-picture.tsx";
import {
  PdfReaderControls,
  PdfPageTool,
  PdfScanBanner,
  PdfPageStrip,
  pdfFitZoom,
  PdfKeywordRow,
  wrapPdfMatch,
  type PdfZoom,
} from "./pdf-reader-controls.tsx";
import { usePdfSearch } from "./use-pdf-search.ts";
import { usePdfOcr } from "./use-pdf-ocr.ts";
import { keywordPhrasesFor } from "./project-keyword-phrases.ts";
import { useProjectKeywordRead } from "./video-transcript-records.ts";
import { matchesForPdfPage, mergePdfMatches } from "./pdf-reader-geometry.ts";
import type { PdfMatch } from "./pdf-search-index.ts";
import { PdfBoxOverlay, PdfCaptureForm } from "./pdf-box-tools.tsx";
import type { PdfSourceTarget } from "./source-route.ts";
import { readExactPdfTarget } from "./pdf-source-target.ts";
import { pdfCaptureAllowed, type PdfBox } from "./pdf-box-model.ts";
import type { Highlight } from "./pdf-highlights.tsx";
import { PdfPage } from "./pdf-page.tsx";
import {
  copyPdfCitation,
  isPdfCopyShortcut,
  pdfCitationText,
} from "./pdf-clipboard.ts";
import { PdfSelectionHandles } from "./pdf-selection-handles.tsx";
import { SelectedQuoteForm } from "./selected-quote-form.tsx";
import {
  initialPdfSelection,
  readPdfReaderSelection,
  updatePdfSelection,
  type PdfSelectionOutcome,
} from "./pdf-selection.ts";
import {
  restorePdfQuoteDraft,
  pdfQuoteRailSelection,
  pdfCrossPageIntentIsCurrent,
  type PdfCrossPageIntent,
} from "./pdf-quote-rail-model.ts";
import {
  researchError,
  useResearchMutation,
  useResearchRead,
} from "./research-catalog.tsx";
import {
  jsonWrite,
  listAllItems,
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
  keywordTarget,
  onRemoved,
  openTarget,
}: {
  request: ResearchRequest;
  source: LibrarySource;
  canWrite: boolean;
  refresh: number;
  recentQuote: Quote | undefined;
  keywordTarget?: RetainedKeywordTarget | undefined;
  onLogged(): void;
  onRemoved?(): void;
  openTarget?: PdfSourceTarget | undefined;
  onEdit(quote: Quote): void;
  onLibrary(item: Quote | Extract<LibraryItem, { kind: "still" }>): void;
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
  const pdfKey = `pdf:${sourceId}`;
  const [page, setPage] = useExpiryField(pdfKey + ":page", 1);
  const readerWindow = useRef<HTMLDivElement>(null);
  const scrollCarry = useRef<number | undefined>(undefined);
  const previousScrollTop = useRef(0);
  const [visible, setVisible] = useState<number[]>([]);
  const [zoom, setZoom] = useExpiryField<PdfZoom>(pdfKey + ":zoom", "fit");
  const [{ content: selected, outside, problem, lastPage }, dispatchSelection] =
    useReducer(updatePdfSelection, initialPdfSelection);
  const [draft, setDraft] = useState<{
    digest: string;
    scope: string;
    selection: PdfQuoteRequest["content"];
  }>();
  const [saved, setSaved] = useState<Quote>();
  const [quotePage, setQuotePage] = useState(0);
  const [keywordNotice, setKeywordNotice] = useState("");
  const [pdfHit, setPdfHit] =
    useState<Extract<RetainedKeywordTarget, { kind: "pdf_keyword" }>>();
  const handledKeyword = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      keywordTarget?.kind !== "pdf_keyword" ||
      !view?.pdf ||
      handledKeyword.current === keywordTarget.intentId
    )
      return;
    handledKeyword.current = keywordTarget.intentId;
    if (
      view.sha256 !== keywordTarget.documentSha256 ||
      keywordTarget.page > view.pdf.numPages
    ) {
      setKeywordNotice(staleKeywordNotice);
      return;
    }
    setPage(keywordTarget.page);
    setPdfHit(keywordTarget);
  }, [keywordTarget, view, setPage]);
  const [capture, setCapture] = useState<{
    mode: "box" | "typed";
    page: number;
    digest: string;
    scope: string;
  }>();
  const [box, setBox] = useState<PdfBox>();
  const [cropPreview, setCropPreview] = useState<string>();
  const [captureBusy, setCaptureBusy] = useState(false);
  const captureButton = useRef<HTMLButtonElement>(null);
  const capturePanel = useRef<HTMLDivElement>(null);
  const [savedStill, setSavedStill] = useState<{
    item: Extract<LibraryItem, { kind: "still" }>;
    page: number;
    box: PdfBox;
    digest: string;
    scope: string;
  }>();
  function cancelCapture() {
    setCapture(undefined);
    setBox(undefined);
    setCropPreview(undefined);
    setCaptureBusy(false);
    requestAnimationFrame(() => captureButton.current?.focus());
  }

  const [query, setQuery] = useState("");
  const [searchMode, setSearchMode] = useState<"find" | "keyword">("find");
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
    const layers = Array.from(
      element?.querySelectorAll(".pdf-reader-scroll .pdf-text-layer") ?? [],
    );
    const selection = element?.ownerDocument.getSelection();
    if (
      selection &&
      layers.some(
        (layer) =>
          layer.contains(selection.anchorNode) ||
          layer.contains(selection.focusNode),
      )
    )
      selection.removeAllRanges();
    dispatchSelection({ kind: "reset" });
    copyToken.current++;
    setCopyResult(undefined);
  }, []);
  const [fit, setFit] = useState<
    Record<number, { pdf: PDFDocumentProxy; zoom: number }>
  >({});
  const reportFit = useCallback(
    (page: number, pdf: PDFDocumentProxy, zoom: number) => {
      if (Number.isFinite(zoom) && zoom > 0)
        setFit((previous) =>
          previous[page]?.pdf === pdf && previous[page]?.zoom === zoom
            ? previous
            : { ...previous, [page]: { pdf, zoom } },
        );
    },
    [],
  );

  useEffect(() => {
    if (
      !openTarget &&
      !keywordTarget &&
      recentQuote?.sourceId === sourceId &&
      recentQuote.projectId === projectId
    ) {
      clearTransientSelection();
      setJump(undefined);
      setSaved(recentQuote);
    }
  }, [
    recentQuote,
    projectId,
    sourceId,
    clearTransientSelection,
    openTarget,
    keywordTarget,
  ]);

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
  const loadQuotePages = useCallback(
    (signal: AbortSignal) =>
      readResearch(request, base + "/quote-pages", PdfQuotePageSummarySchema, {
        signal,
      }),
    [request, base],
  );
  const quotePages = useResearchRead(
    loadQuotePages,
    Boolean(view?.pdf),
    refresh,
  );
  // The rail lists one page of quotes; the pages mark every one of them.
  const loadMarks = useCallback(
    async (signal: AbortSignal) => {
      const marks = new Map<number, Highlight[]>();
      for (const item of await listAllItems(request, projectId, signal, {
        kind: "quote",
        sourceId,
      })) {
        if (item.kind !== "quote" || !item.content.highlight) continue;
        const { page, rectangles } = item.content.highlight;
        if (page && rectangles)
          marks.set(page, [...(marks.get(page) ?? []), { rectangles }]);
      }
      return marks;
    },
    [request, projectId, sourceId],
  );
  const quoteMarks = useResearchRead(loadMarks, Boolean(view?.pdf), refresh);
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
  useLayoutEffect(() => {
    if (!registry || !canWrite || !pdf || !sha256 || !preparation) return;
    const key = pdfKey + ":capture";
    const saved = registry.peek<{
      capture: NonNullable<typeof capture>;
      box?: PdfBox;
    }>(key)?.value;
    if (!saved) return;
    registry.consume(key);
    const target = saved.capture;
    if (
      target.digest !== sha256 ||
      target.scope !== pdfKey ||
      !pdfCaptureAllowed(
        canWrite,
        sha256,
        preparation,
        target.page,
        target.mode,
      )
    )
      return;
    setPage(target.page);
    setCapture(target);
    setBox(saved.box);
  }, [registry, canWrite, pdf, sha256, preparation, pdfKey, setPage]);
  useLayoutEffect(() => {
    if (canWrite && capture)
      return registry?.bind(pdfKey + ":capture", { capture, box });
  }, [registry, canWrite, pdfKey, capture, box]);
  const activeCapture =
    canWrite &&
    capture &&
    capture.digest === sha256 &&
    capture.scope === pdfKey &&
    pdfCaptureAllowed(canWrite, sha256, preparation, capture.page, capture.mode)
      ? capture
      : undefined;
  useEffect(() => {
    if (capture && !activeCapture) {
      setCapture(undefined);
      setBox(undefined);
      setCropPreview(undefined);
      setCaptureBusy(false);
    }
  }, [capture, activeCapture]);
  useEffect(() => {
    setCropPreview(undefined);
    if (!activeCapture || activeCapture.mode !== "box" || !box) return;
    const canvas = readerWindow.current?.querySelector<HTMLCanvasElement>(
      `[data-pdf-page="${activeCapture.page}"] canvas`,
    );
    if (!canvas?.width || !canvas.height) return;
    const sx = box.x * canvas.width,
      sy = box.y * canvas.height;
    const sw = box.width * canvas.width,
      sh = box.height * canvas.height;
    const preview = document.createElement("canvas");
    const scale = Math.min(1, 320 / Math.max(sw, sh));
    preview.width = Math.max(1, Math.round(sw * scale));
    preview.height = Math.max(1, Math.round(sh * scale));
    preview
      .getContext("2d")
      ?.drawImage(canvas, sx, sy, sw, sh, 0, 0, preview.width, preview.height);
    setCropPreview(preview.toDataURL("image/png"));
  }, [activeCapture, box]);

  const handledTarget = useRef<string | undefined>(undefined);
  const [targetError, setTargetError] = useState("");
  useEffect(() => {
    if (
      !openTarget ||
      !sha256 ||
      !pdf ||
      handledTarget.current === openTarget.intentId
    )
      return;
    const controller = new AbortController();
    setTargetError("");
    void readExactPdfTarget(
      request,
      openTarget,
      source,
      sha256,
      controller.signal,
    )
      .then((item) => {
        if (controller.signal.aborted) return;
        handledTarget.current = openTarget.intentId;
        clearTransientSelection();
        setJump(undefined);
        setDraft(undefined);
        setCapture(undefined);
        setBox(undefined);
        setCaptureBusy(false);
        setPage(openTarget.page);
        setVisible([]);
        setSaved(item.kind === "quote" ? item : undefined);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          handledTarget.current = openTarget.intentId;
          setTargetError(
            researchError(error, "Could not open the saved PDF page."),
          );
        }
      });
    return () => controller.abort();
  }, [
    openTarget,
    sha256,
    pdf,
    request,
    source,
    setPage,
    clearTransientSelection,
  ]);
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
    setFit({});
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
    pdf && previewPage && previewPage <= pdf.numPages
      ? previewPage
      : (visible[0] ?? page);
  const allScanned = Boolean(
    preparation?.pages.length &&
    preparation.pages.every((p) => p.state === "ready-no-text"),
  );
  const mayCapture = (mode: "box" | "typed") =>
    !pending &&
    !activeCapture &&
    pdfCaptureAllowed(canWrite, sha256, preparation, controlPage, mode);
  function beginCapture(mode: "box" | "typed", targetPage = controlPage) {
    if (
      !canWrite ||
      !sha256 ||
      pending ||
      activeCapture ||
      !pdfCaptureAllowed(canWrite, sha256, preparation, targetPage, mode)
    )
      return;
    clearTransientSelection();
    setPdfHit(undefined);
    setJump(undefined);
    setSaved(undefined);
    setSavedStill(undefined);
    setPage(targetPage);
    setVisible([]);
    setBox(undefined);
    setCapture({ mode, page: targetPage, digest: sha256, scope: pdfKey });
  }
  useEffect(() => {
    if (activeCapture?.mode === "typed")
      capturePanel.current?.querySelector("textarea")?.focus();
  }, [activeCapture]);
  useLayoutEffect(() => {
    const reader = readerWindow.current;
    const carry = scrollCarry.current;
    scrollCarry.current = undefined;
    if (reader && carry !== undefined) {
      reader.scrollTo({ top: carry, left: reader.scrollLeft });
      previousScrollTop.current = reader.scrollTop;
      setVisible([page]);
    } else {
      if (jump?.state !== "moving") reader?.scrollTo({ top: 0, left: 0 });
      previousScrollTop.current = reader?.scrollTop ?? 0;
      setVisible([]);
    }
  }, [page, pdf, zoom, previewPage]);
  const measureVisible = useCallback((reader: HTMLElement) => {
    const pane = reader.getBoundingClientRect();
    const shown = Array.from(
      reader.querySelectorAll<HTMLElement>("[data-pdf-page]"),
    )
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        return (
          rect.height > 0 && rect.bottom > pane.top && rect.top < pane.bottom
        );
      })
      .map((el) => Number(el.dataset.pdfPage));
    setVisible((previous) =>
      previous.join(",") === shown.join(",") ? previous : shown,
    );
  }, []);
  useEffect(() => {
    const reader = readerWindow.current;
    if (!reader) return;
    const measure = () => measureVisible(reader);
    const observer = new ResizeObserver(measure);
    observer.observe(reader);
    for (const sheet of reader.children) observer.observe(sheet);
    measure();
    return () => observer.disconnect();
  }, [pdf, page, previewPage, zoom, measureVisible]);
  useEffect(() => {
    const reader = readerWindow.current;
    if (!reader || pending) return;
    const changed = () => reportSelection(readPdfReaderSelection(reader));
    reader.ownerDocument.addEventListener("selectionchange", changed);
    return () =>
      reader.ownerDocument.removeEventListener("selectionchange", changed);
  }, [pdf, pending, previewPage, reportSelection, page]);

  const printed =
    labels?.pdf === pdf ? labels?.values?.[controlPage - 1] : undefined;
  const pageCaption = (number: number) => {
    const label =
      labels?.pdf === pdf ? labels?.values?.[number - 1] : undefined;
    return `PDF page ${number}${label && label !== String(number) ? ` · p. ${label}` : ""}`;
  };
  const keywordRead = useProjectKeywordRead(request, projectId, !!pdf, refresh);
  const skippedPages =
    preparation?.pages
      .filter((p) => p.state === "skipped")
      .map((p) => p.page)
      .join(",") ?? "";
  const searchScope = JSON.stringify([
    projectId,
    sourceId,
    source.version,
    sha256,
    canWrite,
    skippedPages,
  ]);
  const ocr = usePdfOcr(pdf, searchScope);
  // A digest-bound staged quote remains usable after session OCR is cleared
  // (citation refresh or reopening the source). Keep its form and Clear action.
  const noSelectableText = allScanned && ocr.pages.size === 0 && !pending;
  const recognizing = ocr.status?.kind === "running";
  const recognitionAllowed = !pending && !activeCapture && !recognizing;
  const search = usePdfSearch(
    pdf,
    searchScope,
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
    skippedPages,
    ocr.pages,
  );
  const index =
    search.state?.state === "ready" ? search.state.index : undefined;
  const findMatches =
    search.find?.state === "ready" ? search.find.matches.get(query) : undefined;
  const keywords =
    search.keywords?.state === "ready" ? search.keywords.matches : undefined;
  const currentJump =
    jump &&
    (jump.mode === "find"
      ? findMatches === jump.list
      : keywords?.get(jump.label) === jump.list)
      ? jump
      : undefined;
  const currentFind = findCursor?.list === findMatches ? findCursor : undefined;
  const perPage = useMemo(() => {
    // Each keyword's matches are in page order; joined, they would not be.
    const lists = Array.from(keywords?.values() ?? []);
    return new Map(
      [page, page + 1].map((number) => [
        number,
        {
          keywords: mergePdfMatches(
            lists.flatMap((list) => matchesForPdfPage(list, number)),
          ),
          find: matchesForPdfPage(findMatches ?? [], number),
        },
      ]),
    );
  }, [keywords, findMatches, page]);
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
      if (!match || pending || activeCapture) return;
      setSearchMode(mode);
      setPdfHit(undefined);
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
    [pending, activeCapture, setPage, clearTransientSelection],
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

  const selection = pdfQuoteRailSelection({
    readable: Boolean(
      pdf && !view?.error && !activeCapture && (!saved || pending),
    ),
    canWrite,
    pending,
    selected,
  });
  const selectedLabel =
    selection && labels?.pdf === pdf
      ? labels?.values?.[selection.highlight.page - 1]
      : undefined;
  const [confirmation, setConfirmation] = useState<
    PdfCrossPageIntent & { proceed(): void }
  >();
  const confirmationScope = JSON.stringify([
    pdfKey,
    sha256,
    canWrite,
    zoom,
    page,
  ]);
  useEffect(() => setConfirmation(undefined), [confirmationScope, pdf]);
  function preflight(action: "log" | "copy", proceed: () => void) {
    if (action === "log" && !canWrite) return;
    if (pending) {
      proceed();
      return;
    }
    const reader = readerWindow.current;
    const native = reader?.ownerDocument.getSelection();
    const actual = reader ? readPdfReaderSelection(reader) : undefined;
    if (actual?.kind !== "cross-page") {
      // Do not use stale first-page content if the native range has changed.
      if (!lastPage) proceed();
      return;
    }
    if (!native?.anchorNode || !native.focusNode) return;
    if (
      action === "log" &&
      (!selected ||
        lastPage !== actual.lastPage ||
        JSON.stringify(actual.content) !== JSON.stringify(selected))
    )
      return;
    setConfirmation({
      action,
      content: actual.content,
      lastPage: actual.lastPage,
      scope: confirmationScope,
      anchor: native.anchorNode,
      focus: native.focusNode,
      anchorOffset: native.anchorOffset,
      focusOffset: native.focusOffset,
      proceed,
    });
  }
  const confirmButton = useRef<HTMLButtonElement>(null);
  function cancelConfirmation() {
    const intent = confirmation;
    setConfirmation(undefined);
    const reader = readerWindow.current;
    const native = reader?.ownerDocument.getSelection();
    if (
      !intent ||
      !reader ||
      !native ||
      !pdfCrossPageIntentIsCurrent(
        intent,
        confirmationScope,
        canWrite,
        readPdfReaderSelection(reader),
        native,
      )
    )
      return;
    reader.focus({ preventScroll: true });
    if (
      native.isCollapsed &&
      intent.anchor.isConnected &&
      intent.focus.isConnected
    )
      native.setBaseAndExtent(
        intent.anchor,
        intent.anchorOffset,
        intent.focus,
        intent.focusOffset,
      );
  }
  useLayoutEffect(() => {
    if (!confirmation || !confirmButton.current) return;
    const native = readerWindow.current?.ownerDocument.getSelection();
    if (
      !native ||
      native.anchorNode !== confirmation.anchor ||
      native.focusNode !== confirmation.focus ||
      native.anchorOffset !== confirmation.anchorOffset ||
      native.focusOffset !== confirmation.focusOffset
    )
      return;
    confirmButton.current.focus({ preventScroll: true });
    if (
      native.isCollapsed &&
      confirmation.anchor.isConnected &&
      confirmation.focus.isConnected
    )
      native.setBaseAndExtent(
        confirmation.anchor,
        confirmation.anchorOffset,
        confirmation.focus,
        confirmation.focusOffset,
      );
  }, [confirmation]);
  function confirmSelection() {
    const intent = confirmation;
    setConfirmation(undefined);
    const native = readerWindow.current?.ownerDocument.getSelection();
    const actual = readerWindow.current
      ? readPdfReaderSelection(readerWindow.current)
      : undefined;
    if (
      !intent ||
      !pdfCrossPageIntentIsCurrent(
        intent,
        confirmationScope,
        canWrite,
        actual,
        native,
      )
    )
      return;
    intent.proceed();
  }
  useEffect(() => {
    if (!confirmation) return;
    const reader = readerWindow.current;
    if (!reader) {
      setConfirmation(undefined);
      return;
    }
    const changed = () => {
      if (
        !pdfCrossPageIntentIsCurrent(
          confirmation,
          confirmationScope,
          canWrite,
          readPdfReaderSelection(reader),
          reader.ownerDocument.getSelection(),
        )
      )
        setConfirmation(undefined);
    };
    reader.ownerDocument.addEventListener("selectionchange", changed);
    return () =>
      reader.ownerDocument.removeEventListener("selectionchange", changed);
  }, [confirmation, confirmationScope, canWrite]);
  useEffect(() => {
    const reader = readerWindow.current;
    if (!reader || pending || activeCapture) return;
    const doc = reader.ownerDocument;
    const editable = (target: EventTarget | null) =>
      target instanceof HTMLElement &&
      !!target.closest(
        "input, textarea, [contenteditable]:not([contenteditable=false])",
      );
    const keydown = (event: KeyboardEvent) => {
      if (confirmation && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cancelConfirmation();
      } else if (
        isPdfCopyShortcut(
          event,
          editable(event.target) || editable(doc.activeElement),
        ) &&
        readPdfReaderSelection(reader).kind === "cross-page"
      ) {
        event.preventDefault();
        event.stopPropagation();
        copySelection();
      }
    };
    const copy = (event: ClipboardEvent) => {
      if (
        editable(event.target) ||
        editable(doc.activeElement) ||
        readPdfReaderSelection(reader).kind !== "cross-page"
      )
        return;
      event.preventDefault();
      copySelection();
    };
    doc.addEventListener("keydown", keydown, true);
    doc.addEventListener("copy", copy, true);
    return () => {
      doc.removeEventListener("keydown", keydown, true);
      doc.removeEventListener("copy", copy, true);
    };
  });
  if (quotes.refused) return <p role="alert">{quotes.error}</p>;

  function openPage(next: number) {
    if (pending || activeCapture || !pdf) return;
    setPdfHit(undefined);
    setJump(undefined);
    readerWindow.current?.scrollTo({ top: 0, left: 0 });
    setPage(Math.max(1, Math.min(pdf.numPages, next)));
    setVisible([]);
    clearTransientSelection();
    setSaved(undefined);
  }

  function copySelection() {
    const reader = readerWindow.current;
    const actual =
      !pending && reader ? readPdfReaderSelection(reader) : undefined;
    const content = actual?.kind === "cross-page" ? actual.content : selection;
    if (!content) return;
    const label =
      labels?.pdf === pdf
        ? labels?.values?.[content.highlight.page - 1]
        : undefined;
    preflight("copy", () => {
      const id = ++copyToken.current;
      const citation = pdfCitationText(source, content, label);
      const clipboard = navigator.clipboard;
      void copyPdfCitation(
        citation,
        clipboard?.writeText?.bind(clipboard),
      ).then((result) => {
        if (copyToken.current === id) setCopyResult(result);
      });
    });
  }
  const copyAction = (
    <button
      type="button"
      disabled={!selection}
      onPointerDown={(event) => event.preventDefault()}
      onClick={copySelection}
    >
      Copy with citation
    </button>
  );
  function clearQuote() {
    setConfirmation(undefined);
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
        if (activeCapture) return;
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
      {keywordNotice && <p role="status">{keywordNotice}</p>}
      {targetError && <p role="alert">{targetError}</p>}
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
      {!view && !prep.error && (mayOpen || !preparation) && (
        <p role="status">
          {mayOpen ? "Opening PDF…" : "Checking PDF preparation…"}
        </p>
      )}
      <div className="pdf-reader-pane">
        {pdf && !view?.error && (
          <>
            <PdfReaderControls
              tools={
                canWrite && (
                  <PdfPageTool
                    boxing={activeCapture?.mode === "box"}
                    noText={allScanned && !ocr.pages.has(controlPage)}
                    canBox={mayCapture("box")}
                    buttonRef={captureButton}
                    onText={cancelCapture}
                    onBox={() => beginCapture("box")}
                  />
                )
              }
              page={controlPage}
              total={pdf.numPages}
              printed={printed}
              zoom={saved && previewPage && !pending ? "fit" : zoom}
              fitZoom={
                fit[controlPage]?.pdf === pdf
                  ? fit[controlPage]?.zoom
                  : undefined
              }
              blocked={Boolean(pending || activeCapture)}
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
                if (pending || activeCapture) return;
                setJump(undefined);
                // A logged quote's picture can be of another page: stay on it.
                setPage(controlPage);
                setSaved(undefined);
                clearTransientSelection();
                setZoom(next);
              }}
              onQuery={(next) => {
                setSearchMode("find");
                setJump(undefined);
                setFindCursor(undefined);
                initialFind.current = undefined;
                setQuery(next);
              }}
              onFind={(step) => {
                if (pending || activeCapture || !findMatches?.length) return;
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
              blocked={Boolean(pending || activeCapture)}
              onKeyword={(label) => {
                const list = keywords?.get(label);
                if (pending || activeCapture || !list?.length) return;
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
            {allScanned && !ocr.pages.has(controlPage) && (
              <PdfScanBanner
                canWrite={canWrite}
                canCapture={mayCapture("typed")}
                onBox={() => beginCapture("box")}
                onType={() => beginCapture("typed")}
                canRecognize={recognitionAllowed}
                onRecognize={() => {
                  if (!recognitionAllowed) return;
                  if (saved && previewPage) {
                    setSaved(undefined);
                    setPage(controlPage);
                    setVisible([]);
                  }
                  void ocr.recognize(controlPage);
                }}
              />
            )}
            {ocr.status?.kind === "running" && (
              <p role="status" className="pdf-scan-note">
                Recognizing text on page {ocr.status.page}… {ocr.status.percent}
                %
              </p>
            )}
            {ocr.status?.kind === "failed" && (
              <p role="alert" className="pdf-scan-note">
                Could not recognize text on page {ocr.status.page}. Try again or
                type a quote.
              </p>
            )}
            {ocr.status?.kind === "ready" && (
              <p role="status" className="pdf-scan-note">
                Recognized text on page {ocr.status.page}.
              </p>
            )}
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
            quote={saved}
            pdf={pdf}
            onFitZoom={reportFit}
          />
        ) : (
          pdf && (
            <div className="pdf-reader-with-strip">
              <div
                className="pdf-page-scroll pdf-reader-scroll pdf-reader-window"
                ref={readerWindow}
                tabIndex={0}
                aria-label="PDF page reader"
                onScroll={(event) => {
                  const reader = event.currentTarget;
                  measureVisible(reader);
                  const down = reader.scrollTop > previousScrollTop.current;
                  previousScrollTop.current = reader.scrollTop;
                  // Keep both live layers while a native drag/range or staged
                  // quote is active. Otherwise advance the two-page window
                  // only once the first page is entirely above the viewport.
                  if (
                    !down ||
                    pending ||
                    activeCapture ||
                    confirmation ||
                    moving ||
                    page + 1 >= pdf.numPages
                  )
                    return;
                  const native = reader.ownerDocument.getSelection();
                  if (
                    native &&
                    !native.isCollapsed &&
                    (reader.contains(native.anchorNode) ||
                      reader.contains(native.focusNode))
                  )
                    return;
                  if (reader.matches(":active")) return;
                  const pane = reader.getBoundingClientRect();
                  const first = reader.querySelector<HTMLElement>(
                    `[data-pdf-page="${page}"]`,
                  );
                  const next = reader.querySelector<HTMLElement>(
                    `[data-pdf-page="${page + 1}"]`,
                  );
                  // Its caption comes first, and moves up with it.
                  const nextTop = (
                    reader.querySelectorAll(".pdf-page-caption")[1] ?? next
                  )?.getBoundingClientRect().top;
                  if (
                    !first ||
                    !next ||
                    nextTop === undefined ||
                    first.getBoundingClientRect().bottom > pane.top ||
                    next.getBoundingClientRect().height <= 0
                  )
                    return;
                  scrollCarry.current = Math.max(0, pane.top - nextTop);
                  setPage(page + 1);
                }}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === "PageUp" || event.key === "PageDown") {
                    event.preventDefault();
                    openPage(controlPage + (event.key === "PageUp" ? -1 : 1));
                  } else if (
                    event.shiftKey &&
                    event.key.startsWith("Arrow") &&
                    !pending &&
                    !activeCapture
                  ) {
                    const sheets = Array.from(
                      event.currentTarget.querySelectorAll<HTMLElement>(
                        ".pdf-reader-sheet",
                      ),
                    );
                    const target = sheets.find((sheet) =>
                      sheet.querySelector(`[data-pdf-page="${controlPage}"]`),
                    );
                    if (target) {
                      event.preventDefault();
                      target.dispatchEvent(
                        new KeyboardEvent("keydown", {
                          key: event.key,
                          shiftKey: true,
                          ctrlKey: event.ctrlKey,
                          metaKey: event.metaKey,
                          altKey: event.altKey,
                          bubbles: true,
                          cancelable: true,
                        }),
                      );
                    }
                  }
                }}
              >
                {Array.from(
                  { length: Math.min(2, pdf.numPages - page + 1) },
                  (_, offset) => page + offset,
                ).map((number) =>
                  preparation?.pages[number - 1]?.state === "skipped" ? (
                    <Fragment key={number}>
                      <span
                        className="pdf-page-caption"
                        data-caption={`${pageCaption(number)} · unavailable`}
                        aria-hidden="true"
                      />
                      <div
                        data-pdf-page={number}
                        className="pdf-unavailable-sheet"
                        role="note"
                      >
                        <strong>This page couldn’t be prepared</strong>
                        <p>
                          {canWrite
                            ? "Text on this page can’t be read, found or quoted until it’s ready."
                            : "Producers, Editors and Researchers can try it again."}{" "}
                          The rest of the PDF works as normal.
                        </p>
                        {canWrite && (
                          <button
                            type="button"
                            disabled={prepBusy}
                            onClick={() => void prepareAction(number, "retry")}
                          >
                            Try again
                          </button>
                        )}
                        {prepError && <p role="alert">{prepError}</p>}
                      </div>
                    </Fragment>
                  ) : (
                    <PdfPage
                      key={number}
                      embedded
                      caption={pageCaption(number)}
                      saved={
                        // The words were marked on these exact pages.
                        quotePages.data?.documentSha256 === sha256
                          ? quoteMarks.data?.get(number)
                          : undefined
                      }
                      pdf={pdf}
                      page={number}
                      zoom={zoom}
                      indexedPage={index?.pages[number - 1]}
                      recognized={ocr.pages.get(number)}
                      keywordTarget={
                        pdfHit?.page === number &&
                        pdfHit.documentSha256 === sha256
                          ? pdfHit
                          : undefined
                      }
                      keywordMatches={perPage.get(number)!.keywords}
                      findMatches={perPage.get(number)!.find}
                      activeFind={activeFind}
                      jump={
                        currentJump?.state !== "failed"
                          ? currentJump
                          : undefined
                      }
                      onLocated={locateJump}
                      onNavigate={(step) => openPage(number + step)}
                      onFitZoom={reportFit}
                      navigationBlocked={Boolean(pending || activeCapture)}
                      scanActions={
                        <span className="pdf-scan-actions">
                          {(!allScanned || number !== controlPage) && (
                            <button
                              type="button"
                              aria-label={`Recognize text on PDF page ${number}`}
                              disabled={!recognitionAllowed}
                              onClick={() => {
                                if (recognitionAllowed)
                                  void ocr.recognize(number);
                              }}
                            >
                              Recognize text
                            </button>
                          )}
                          {canWrite &&
                            pdfCaptureAllowed(
                              canWrite,
                              sha256,
                              preparation,
                              number,
                              "typed",
                            ) && (
                              <>
                                <button
                                  type="button"
                                  aria-label={`Type a quote on PDF page ${number}`}
                                  disabled={Boolean(pending || activeCapture)}
                                  onClick={() => beginCapture("typed", number)}
                                >
                                  Type a quote
                                </button>
                                <button
                                  type="button"
                                  aria-label={`Box a still on PDF page ${number}`}
                                  disabled={Boolean(pending || activeCapture)}
                                  onClick={() => beginCapture("box", number)}
                                >
                                  Box a still
                                </button>
                              </>
                            )}
                        </span>
                      }
                      boxTool={
                        activeCapture?.mode === "box" &&
                        activeCapture.page === number ? (
                          captureBusy ? (
                            box && (
                              <span
                                className="pdf-box-outline"
                                style={{
                                  left: `${box.x * 100}%`,
                                  top: `${box.y * 100}%`,
                                  width: `${box.width * 100}%`,
                                  height: `${box.height * 100}%`,
                                }}
                              />
                            )
                          ) : (
                            <PdfBoxOverlay
                              box={box}
                              onBox={setBox}
                              onConfirm={() =>
                                capturePanel.current
                                  ?.querySelector("input")
                                  ?.focus()
                              }
                              onCancel={cancelCapture}
                            />
                          )
                        ) : savedStill?.page === number &&
                          savedStill.digest === sha256 &&
                          savedStill.scope === pdfKey ? (
                          <span
                            className="pdf-box-outline"
                            style={{
                              left: `${savedStill.box.x * 100}%`,
                              top: `${savedStill.box.y * 100}%`,
                              width: `${savedStill.box.width * 100}%`,
                              height: `${savedStill.box.height * 100}%`,
                            }}
                          />
                        ) : undefined
                      }
                      highlight={
                        !lastPage &&
                        (pending ?? selected)?.highlight.page === number
                          ? (pending ?? selected)?.highlight
                          : undefined
                      }
                    />
                  ),
                )}
                {!pending && !activeCapture && (
                  <PdfSelectionHandles
                    key={`${page}:${zoom}`}
                    reader={readerWindow}
                  />
                )}
              </div>
              <PdfPageStrip
                total={pdf.numPages}
                page={controlPage}
                quotes={
                  quotePages.data && quotePages.data.documentSha256 === sha256
                    ? quotePages.data.pages
                    : []
                }
                ownQuotes={quotePages.data?.ownPages ?? []}
                matches={
                  searchMode === "keyword"
                    ? currentJump?.mode === "keyword"
                      ? currentJump.list
                      : (currentKeyword?.list ?? [])
                    : (findMatches ?? [])
                }
                activePage={
                  searchMode === "keyword"
                    ? currentJump?.mode === "keyword"
                      ? currentJump.match.page
                      : currentKeyword?.list[currentKeyword.position]?.page
                    : activeFind?.page
                }
                unavailable={Array.from(
                  new Set([
                    ...(index?.unavailablePages ?? []),
                    ...(preparation?.pages
                      .filter((p) => p.state === "skipped")
                      .map((p) => p.page) ?? []),
                  ]),
                )}
                imageOnly={Array.from(
                  new Set([
                    ...(index?.noTextPages ?? []),
                    ...(preparation?.pages
                      .filter(
                        (p) =>
                          p.state === "ready-no-text" && !ocr.pages.has(p.page),
                      )
                      .map((p) => p.page) ?? []),
                  ]),
                )}
                visible={visible.length ? visible : [page]}
                blocked={Boolean(pending || activeCapture)}
                onPage={openPage}
              />
            </div>
          )
        )}
      </div>
      {/* While its pages are prepared a new PDF has nothing to quote or list. */}
      {!view?.refused && (mayOpen || Boolean(quotes.data?.length)) && (
        <aside className="pdf-quote-rail" aria-label="PDF quote rail">
          {activeCapture && sha256 && (
            <div className="pdf-rail-quote" ref={capturePanel}>
              <PdfCaptureForm
                key={JSON.stringify(activeCapture)}
                mode={activeCapture.mode}
                request={request}
                source={source}
                digest={sha256}
                page={activeCapture.page}
                box={box}
                preview={cropPreview}
                onBusy={setCaptureBusy}
                onCancel={cancelCapture}
                onSaved={(item) => {
                  if (item.kind === "quote") {
                    setSaved(item);
                    setQuotePage(0);
                  } else if (item.kind === "still" && box)
                    setSavedStill({
                      item,
                      page: activeCapture.page,
                      box,
                      digest: sha256,
                      scope: pdfKey,
                    });
                  cancelCapture();
                  onLogged();
                }}
              />
            </div>
          )}
          {savedStill &&
            savedStill.digest === sha256 &&
            savedStill.scope === pdfKey &&
            !activeCapture && (
              <p role="status" className="pdf-rail-quote">
                Still saved.{" "}
                <button
                  type="button"
                  onClick={() => onLibrary(savedStill.item)}
                >
                  View in Library
                </button>
              </p>
            )}
          {pdf && !view?.error && !activeCapture && noSelectableText && (
            <p className="pdf-rail-quote pdf-rail-hint">
              {canWrite
                ? "Use Box a still to save part of a page as a still, or Type a quote to log a passage by hand."
                : "You’re a Viewer, so you can read this PDF. Producers, Editors and Researchers log quotes and stills."}
            </p>
          )}
          {pdf && !view?.error && !activeCapture && !noSelectableText && (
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
                  key={`${sha256}:${formEpoch}`}
                  pdfRail={{
                    hasSelection: Boolean(selection),
                    confirming: Boolean(confirmation),
                    onStage: () => {
                      if (selection && !lastPage) setPending(selection);
                    },
                    preflight: (proceed) =>
                      preflight("log", () => {
                        if (selection) setPending(selection);
                        proceed();
                      }),
                    copyAction,
                  }}
                  name="PDF quote"
                  request={request}
                  path={`${base}/quotes`}
                  source={source}
                  fieldKey={`pdf-quote:${sourceId}:${sha256}`}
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
              {confirmation && (
                <section
                  role="alertdialog"
                  aria-labelledby="pdf-confirm-title"
                  aria-describedby="pdf-confirm-text"
                  className="pdf-notice pdf-cross-page-confirm"
                >
                  <strong id="pdf-confirm-title">
                    This selection runs onto page {confirmation.lastPage}
                  </strong>
                  <p id="pdf-confirm-text">
                    A quote stays on one page. This is the text that will be{" "}
                    {confirmation.action === "log" ? "logged" : "copied"},
                    ending at the bottom of page{" "}
                    {confirmation.content.highlight.page}:
                  </p>
                  <blockquote tabIndex={0} aria-label="Text that will be kept">
                    {confirmation.content.text}
                  </blockquote>
                  <div>
                    <button
                      type="button"
                      className="primary"
                      ref={confirmButton}
                      onPointerDown={(e) => e.preventDefault()}
                      onClick={confirmSelection}
                    >
                      {confirmation.action === "log" ? "Log" : "Copy"} the page{" "}
                      {confirmation.content.highlight.page} part
                    </button>
                    <button
                      type="button"
                      onPointerDown={(e) => e.preventDefault()}
                      onClick={cancelConfirmation}
                    >
                      Change selection
                    </button>
                  </div>
                </section>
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
                  disabled={Boolean(pending || activeCapture)}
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
                        disabled={Boolean(pending || activeCapture)}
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
  quote,
  pdf,
  onFitZoom,
}: {
  request: ResearchRequest;
  quote: Quote;
  pdf: PDFDocumentProxy | undefined;
  onFitZoom(page: number, pdf: PDFDocumentProxy, zoom: number): void;
}) {
  const image = useRef<HTMLImageElement>(null);
  const { url, missing, page } = usePdfPagePicture(request, quote);
  useLayoutEffect(() => {
    const element = image.current;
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
  }, [url, pdf, page, onFitZoom]);
  // Opening a quote shows its words, wherever on the page they are. Once: a
  // later refresh leaves the page where the reader put it.
  useLayoutEffect(() => {
    const element = image.current;
    if (!element) return;
    const reveal = () => {
      const passage =
        element.parentElement?.querySelector<HTMLElement>(".pdf-highlight");
      if (!element.naturalHeight || !passage) return;
      const { top, bottom } = passage.getBoundingClientRect();
      if (top < 0 || bottom > window.innerHeight)
        passage.scrollIntoView({ block: "center", inline: "nearest" });
    };
    if (element.complete) reveal();
    else element.addEventListener("load", reveal, { once: true });
    return () => element.removeEventListener("load", reveal);
  }, [url]);
  if (missing)
    return <p role="alert">The saved page could not be displayed.</p>;
  if (!url) return <VeraLoading>Loading the saved page…</VeraLoading>;
  return <PdfPicture quote={quote} url={url} imageRef={image} />;
}
