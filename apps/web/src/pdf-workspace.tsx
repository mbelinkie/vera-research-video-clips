import {
  ProjectDraftContext,
  useExpiryField,
} from "./project-expiry-drafts.tsx";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useReducer,
  useState,
  type FormEvent,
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
  PdfSha256Schema,
  type LibraryItem,
  type LibrarySource,
  type PdfQuoteRequest,
} from "@research-video/contracts";
import { isDesktopRuntime } from "./api-client.ts";
import { PdfHighlights, PdfPage } from "./pdf-page.tsx";
import { initialPdfSelection, updatePdfSelection } from "./pdf-selection.ts";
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
  verifyItem,
  type ResearchRequest,
} from "./research-library-data.ts";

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
  refresh,
  recentQuote,
}: {
  request: ResearchRequest;
  source: LibrarySource;
  canWrite: boolean;
  refresh: number;
  recentQuote: Quote | undefined;
  onLogged(): void;
  onEdit(quote: Quote): void;
}) {
  const { projectId, id: sourceId } = source;
  const base = `${projectPath(projectId)}/pdfs/${sourceId}`;
  const [view, setView] = useState<{
    pdf?: PDFDocumentProxy;
    sha256?: string;
    error?: string;
    refused?: boolean;
    notRetained?: boolean;
  }>();
  const [retry, setRetry] = useState(0);
  const registry = useContext(ProjectDraftContext);
  const pdfKey = `pdf:${sourceId}:${source.version}`;
  const [page, setPage] = useExpiryField(pdfKey + ":page", 1);
  const [zoom, setZoom] = useExpiryField(pdfKey + ":zoom", 1);
  const [{ content: selected, outside, problem }, dispatchSelection] =
    useReducer(updatePdfSelection, initialPdfSelection);
  const [pending, setPending] = useState<PdfQuoteRequest["content"]>();
  const [saved, setSaved] = useState<Quote>();
  const [quotePage, setQuotePage] = useState(0);

  useEffect(() => {
    if (
      recentQuote?.sourceId === sourceId &&
      recentQuote.projectId === projectId
    ) {
      dispatchSelection({ kind: "reset" });
      setSaved(recentQuote);
    }
  }, [recentQuote, projectId, sourceId]);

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
    setView(undefined);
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
        maxImageSize: 16_000_000,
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
  }, [base, request, retry]);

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
  const previewPage = saved?.content.highlight?.page;
  const pdf = view?.pdf;
  const sha256 = view?.sha256;
  useLayoutEffect(() => {
    if (!registry || !canWrite || !sha256) return;
    const anchorKey = pdfKey + ":anchor";
    const saved = registry.peek<{
      digest: string;
      selection: PdfQuoteRequest["content"];
    }>(anchorKey)?.value;
    registry.consume(anchorKey);
    if (saved?.digest === sha256) setPending(saved.selection);
  }, [registry, canWrite, pdfKey, sha256]);
  useLayoutEffect(() => {
    if (!registry || !canWrite || !sha256 || !pending) return;
    return registry.bind(pdfKey + ":anchor", {
      digest: sha256,
      selection: pending,
    });
  }, [registry, canWrite, pdfKey, sha256, pending]);

  if (quotes.refused) return <p role="alert">{quotes.error}</p>;

  function openPage(next: number) {
    setPage(next);
    dispatchSelection({ kind: "reset" });
    setSaved(undefined);
  }

  return (
    <div className="research-detail pdf-workspace" aria-label="PDF workspace">
      {view?.error && (
        <p role="alert">
          {view.error}{" "}
          {!view.notRetained && (
            <button
              type="button"
              onClick={() => {
                dispatchSelection({ kind: "reset" });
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
      {!view && <p role="status">Opening PDF…</p>}
      {!view?.error && saved && previewPage ? (
        <SavedPdfPage
          key={saved.id}
          request={request}
          path={`${base}/pages/${previewPage}/picture`}
          quote={saved}
        />
      ) : (
        pdf && (
          <>
            <div className="research-toolbar" aria-label="PDF page controls">
              <button
                type="button"
                disabled={page <= 1 || Boolean(pending)}
                aria-description={
                  pending
                    ? "Finish logging the current quote first."
                    : page <= 1
                      ? "Already on the first page."
                      : undefined
                }
                onClick={() => openPage(page - 1)}
              >
                Previous page
              </button>
              <label>
                Page{" "}
                <select
                  aria-label="PDF page"
                  value={page}
                  disabled={Boolean(pending)}
                  onChange={(event) => openPage(Number(event.target.value))}
                >
                  {Array.from({ length: pdf.numPages }, (_, index) => (
                    <option key={index + 1} value={index + 1}>
                      {index + 1}
                    </option>
                  ))}
                </select>{" "}
                of {pdf.numPages}
              </label>
              <button
                type="button"
                disabled={page >= pdf.numPages || Boolean(pending)}
                aria-description={
                  pending
                    ? "Finish logging the current quote first."
                    : page >= pdf.numPages
                      ? "Already on the last page."
                      : undefined
                }
                onClick={() => openPage(page + 1)}
              >
                Next page
              </button>
              <label>
                Zoom{" "}
                <select
                  value={zoom}
                  disabled={Boolean(pending)}
                  onChange={(event) => {
                    dispatchSelection({ kind: "reset" });
                    setZoom(Number(event.target.value));
                  }}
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
                  disabled={!selected || Boolean(pending)}
                  aria-description={
                    pending
                      ? "Finish logging the current quote first."
                      : !selected
                        ? "Select text within a PDF page first."
                        : undefined
                  }
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => setPending(selected)}
                >
                  Log selected text
                </button>
              )}
            </div>
            {canWrite && !pending && (
              <div role="status">
                {outside &&
                  "Select text within a single PDF page to log a quote."}
                {problem === "too-long" &&
                  "This selection is too long (maximum 100,000 characters). Select a shorter passage to log a quote."}
                {problem === "too-many-rectangles" &&
                  "This selection has too many text fragments (maximum 200). Select a smaller passage to log a quote."}
              </div>
            )}
            <PdfPage
              key={`${page}:${zoom}`}
              pdf={pdf}
              page={page}
              zoom={zoom}
              highlight={(pending ?? selected)?.highlight}
              {...(canWrite && !pending
                ? { onSelection: dispatchSelection }
                : {})}
            />
          </>
        )
      )}
      {pending && canWrite && sha256 && !view?.error && (
        <PdfQuoteForm
          request={request}
          path={`${base}/quotes`}
          source={source}
          selection={pending}
          documentSha256={sha256}
          onClose={() => {
            document.getSelection()?.removeAllRanges();
            setPending(undefined);
            dispatchSelection({ kind: "reset" });
          }}
          onSaved={(quote) => {
            document.getSelection()?.removeAllRanges();
            setPending(undefined);
            dispatchSelection({ kind: "reset" });
            setSaved(quote);
            setQuotePage(0);
            onLogged();
          }}
        />
      )}
      {!view?.refused && (
        <section className="research-quotes" aria-label="Saved PDF quotes">
          <div className="research-toolbar">
            <h3>Saved quotes</h3>
            {saved && !view?.notRetained && (
              <button
                type="button"
                onClick={() => openPage(previewPage ?? page)}
              >
                Back to PDF
              </button>
            )}
            {canWrite && saved && (
              <button type="button" onClick={() => onEdit(saved)}>
                Edit selected quote
              </button>
            )}
          </div>
          {quotes.error && <p role="alert">{quotes.error}</p>}
          {quotes.data?.length === 0 && <p>No saved quotes.</p>}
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
                        setSaved(item);
                        dispatchSelection({ kind: "reset" });
                      }}
                    >
                      {item.content.text}
                      {item.content.location && (
                        <small>{item.content.location}</small>
                      )}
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
                  quotes.data?.length !== researchPageSize || quotePage >= 3333
                }
                onClick={() => setQuotePage(quotePage + 1)}
              >
                More quotes
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

function SavedPdfPage({
  request,
  path,
  quote,
}: {
  request: ResearchRequest;
  path: string;
  quote: Quote;
}) {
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
  if (error) return <p role="alert">{error}</p>;
  if (!url) return <p role="status">Loading the saved page…</p>;

  return (
    <div className="pdf-page pdf-saved-page">
      <img
        src={url}
        alt={`Saved picture of PDF page ${quote.content.highlight?.page}`}
      />
      <PdfHighlights highlight={quote.content.highlight} />
    </div>
  );
}

function PdfQuoteForm({
  request,
  path,
  source,
  selection,
  documentSha256,
  onClose,
  onSaved,
}: {
  request: ResearchRequest;
  path: string;
  source: LibrarySource;
  selection: PdfQuoteRequest["content"];
  documentSha256: string;
  onClose(): void;
  onSaved(quote: Quote): void;
}) {
  const fieldKey = `pdf-quote:${source.id}:${source.version}:${documentSha256}:${JSON.stringify(selection.highlight)}`;
  const [key, setKey] = useExpiryField(
    fieldKey + ":intent",
    () => crypto.randomUUID(),
    true,
    undefined,
    true,
  );
  const [speaker, setSpeaker] = useExpiryField(
    fieldKey + ":speaker",
    "",
    true,
    "PDF quote speaker",
  );
  const [speakerTitle, setSpeakerTitle] = useExpiryField(
    fieldKey + ":speaker-title",
    "",
    true,
    "PDF quote speaker",
  );
  const [topics, setTopics] = useExpiryField(
    fieldKey + ":topics",
    "",
    true,
    "PDF quote Topics",
  );
  const [notes, setNotes] = useExpiryField(
    fieldKey + ":notes",
    "",
    true,
    "PDF quote note",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const write = useResearchMutation();
  const speakerInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    speakerInput.current?.focus();
  }, []);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (write.current) return;
    const fields = new FormData(event.currentTarget);
    const speaker = String(fields.get("speaker")).trim();
    const speakerTitle = String(fields.get("speakerTitle")).trim();
    const body = PdfQuoteRequestSchema.safeParse({
      idempotencyKey: key,
      documentSha256,
      content: {
        ...selection,
        ...(speaker ? { speaker } : {}),
        ...(speakerTitle ? { speakerTitle } : {}),
      },
      notes: fields.get("notes"),
      topics: String(fields.get("topics"))
        .split(",")
        .map((topic) => topic.trim())
        .filter(Boolean),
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
        await readResearch(request, path, LibraryItemSchema, {
          ...jsonWrite("POST", body.data),
          signal: controller.signal,
        }),
        source.projectId,
        source.id,
      );
      if (item.kind !== "quote")
        throw new Error("The server did not return a quote.");
      if (!controller.signal.aborted) onSaved(item);
    } catch (caught) {
      if (!controller.signal.aborted)
        setError(researchError(caught, "The PDF quote could not be saved."));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      write.current = null;
    }
  }
  return (
    <form
      className="research-quote-form pdf-quote-form"
      aria-label="Log PDF quote"
      onChange={() => setKey(crypto.randomUUID())}
      onSubmit={(event) => void save(event)}
    >
      <blockquote>{selection.text}</blockquote>
      <p>Page {selection.highlight.page}</p>
      <fieldset disabled={busy}>
        <label>
          Speaker name{" "}
          <input
            ref={speakerInput}
            name="speaker"
            maxLength={300}
            value={speaker}
            onChange={(event) => setSpeaker(event.target.value)}
          />
        </label>
        <label>
          Speaker title{" "}
          <input
            name="speakerTitle"
            maxLength={300}
            value={speakerTitle}
            onChange={(event) => setSpeakerTitle(event.target.value)}
          />
        </label>
        <label>
          Topics{" "}
          <input
            name="topics"
            placeholder="Comma-separated Topics"
            value={topics}
            onChange={(event) => setTopics(event.target.value)}
          />
        </label>
        <label>
          Note{" "}
          <textarea
            name="notes"
            maxLength={20_000}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
          />
        </label>
        <div className="research-toolbar">
          <button type="submit">{busy ? "Saving…" : "Save quote"}</button>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
        </div>
      </fieldset>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
