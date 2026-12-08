import {
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { normalizeYouTubeUrl } from "@research-video/providers";
import {
  LibraryItemSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import { SourceIngestPanel } from "./source-ingest-panel.tsx";
import { LiftedAddSource } from "./lifted/add-source.generated.tsx";
import { LiftedAddSourceLink } from "./lifted/add-source-link.generated.tsx";
import { LiftedAddSourceWhy } from "./lifted/add-source-why.generated.tsx";
import {
  liftedAddSourceValues,
  type AddKind,
  type AddLocationKind,
  type AddTypedKind,
} from "./lifted/add-source-values.ts";
import {
  createOfflineSourceRequest,
  createTypedQuoteRequest,
  emptyTypedQuoteDraft,
  type OfflineSourceDraft,
  type TypedQuoteDraft,
} from "./typed-quote-model.ts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  verifySource,
  verifyItem,
  type ResearchRequest,
} from "./research-library-data.ts";

export type AddAction =
  "web" | "youtube" | "image" | "audio-url" | "file" | "quote";
export function dispatchAddAction(
  canWrite: boolean,
  busy: boolean,
  action: AddAction,
  launch: (action: AddAction, url: string) => void,
  url = "",
) {
  if (!canWrite || busy) return;
  launch(action, url);
}

export function linkAction(url: string): AddAction {
  try {
    normalizeYouTubeUrl(url);
    return "youtube";
  } catch {
    return "web";
  }
}

export function emptyOfflineDraft(): OfflineSourceDraft {
  return {
    subtype: "print_article",
    title: "",
    authors: "",
    publication: "",
    publisher: "",
    date: "",
    url: "",
    notes: "",
  };
}

// Validate both bodies before creating a source; retain its verified ID if
// the quote write fails, and reuse the same idempotency keys on retry.
export async function saveAddTyped({
  request,
  projectId,
  canWrite,
  source,
  quote,
  sourceKey,
  quoteKey,
  existingSourceId,
  signal,
  onSource,
}: {
  request: ResearchRequest;
  projectId: string;
  canWrite: boolean;
  source: OfflineSourceDraft;
  quote: TypedQuoteDraft;
  sourceKey: string;
  quoteKey: string;
  existingSourceId?: string;
  signal: AbortSignal;
  onSource(id: string): void;
}) {
  if (!canWrite || signal.aborted) return;
  const sourceBody = existingSourceId
    ? undefined
    : createOfflineSourceRequest(source, sourceKey);
  const quoteBody = createTypedQuoteRequest(
    existingSourceId ?? crypto.randomUUID(),
    quote,
    quoteKey,
  );
  const base = projectPath(projectId);
  let id = existingSourceId;
  if (!id) {
    const saved = verifySource(
      await readResearch(request, `${base}/sources`, LibrarySourceSchema, {
        ...jsonWrite("POST", sourceBody),
        signal,
      }),
      projectId,
    );
    if (saved.kind !== "offline")
      throw new Error("Expected an offline source.");
    if (signal.aborted) return;
    id = saved.id;
    onSource(id);
  }
  if (signal.aborted) return;
  const item = verifyItem(
    await readResearch(request, `${base}/items`, LibraryItemSchema, {
      ...jsonWrite("POST", { ...quoteBody, sourceId: id }),
      signal,
    }),
    projectId,
    id,
  );
  if (item.kind !== "quote") throw new Error("Expected a saved quote.");
  if (!signal.aborted) return item;
}

export function AddSourceActions({
  kind,
  canWrite,
  busy,
  pilot,
  canChooseFile = !pilot,
  launch,
}: {
  kind: AddKind;
  canWrite: boolean;
  busy: boolean;
  pilot: boolean;
  canChooseFile?: boolean;
  launch(action: AddAction): void;
}) {
  const button = (action: AddAction, label: string) => (
    <button
      type="button"
      disabled={!canWrite || busy}
      onClick={() => dispatchAddAction(canWrite, busy, action, launch)}
    >
      {label}
    </button>
  );
  return (
    <div
      className="research-add-actions"
      role="group"
      aria-label="Add a source"
    >
      {kind === "link" && (
        <>
          {button("web", "Web page URL")}
          {button("youtube", "YouTube URL")}
          {button("image", "Image URL")}
          {button("audio-url", "Audio URL")}
        </>
      )}
      {kind === "file" && (
        <>
          {button(
            "file",
            canChooseFile ? "File from this Mac" : "File copy or preview",
          )}
          {pilot && (
            <p>
              Registering originals by reference is unavailable in the pilot.
            </p>
          )}
        </>
      )}
      {kind === "typed" && button("quote", "Typed quote")}
    </div>
  );
}

export function AddSourceDialog({
  request,
  projectId,
  canWrite,
  pilot,
  canChooseFile,
  fileBusy = false,
  authorization = "",
  onBulkAdd,
  onSearchCandidatesSelected,
  onClose,
  onLaunch,
  onSaved,
}: {
  request: ResearchRequest;
  projectId: string;
  canWrite: boolean;
  pilot: boolean;
  canChooseFile: boolean;
  fileBusy?: boolean;
  authorization?: string;
  onBulkAdd?(): void;
  onSearchCandidatesSelected?(urls: string[]): void;
  onClose(): void;
  onLaunch(action: AddAction, url: string): void;
  onSaved(id?: string): void;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const [kind, setKind] = useState<AddKind>("link");
  const [typedKind, setTypedKind] = useState<AddTypedKind>("article");
  const [source, setSource] = useState(emptyOfflineDraft);
  const [quote, setQuote] = useState(emptyTypedQuoteDraft);
  const [locationKind, setLocationKind] = useState<AddLocationKind>("Page");
  const [url, setUrl] = useState("");
  const [youtube, setYoutube] = useState(false);
  const [why, setWhy] = useState("");
  const [whyOver, setWhyOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [existingSourceId, setExistingSourceId] = useState<string>();
  const sourceKey = useRef(crypto.randomUUID());
  const quoteKey = useRef(crypto.randomUUID());
  const operation = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    // The overlay belongs to the Sources region but covers the app viewport.
    // Inert all surrounding siblings while preserving pre-existing inertness.
    const changed: HTMLElement[] = [];
    for (
      let node = root.current;
      node && node !== document.body;
      node = node.parentElement as HTMLDivElement | null
    ) {
      for (const sibling of Array.from(node.parentElement?.children ?? [])) {
        if (
          sibling !== node &&
          sibling instanceof HTMLElement &&
          !sibling.inert
        ) {
          sibling.inert = true;
          changed.push(sibling);
        }
      }
    }
    root.current?.querySelector<HTMLElement>('[data-f="addurl"]')?.focus();
    return () => {
      operation.current?.abort();
      for (const sibling of changed) sibling.inert = false;
    };
  }, []);
  useLayoutEffect(() => {
    const fields = root.current?.querySelectorAll<HTMLInputElement>(
      '[data-f="add-typed"] fieldset:first-of-type input',
    );
    for (const field of fields ?? [])
      field.readOnly = !!existingSourceId || busy || !canWrite;
    for (const field of root.current?.querySelectorAll<HTMLInputElement>(
      '[data-f="add-typed"] [role="radio"]',
    ) ?? [])
      field.disabled = !!existingSourceId || busy || !canWrite;
  }, [kind, typedKind, existingSourceId, busy, canWrite]);
  useLayoutEffect(() => {
    if (!canWrite) operation.current?.abort();
  }, [canWrite]);
  useLayoutEffect(() => () => operation.current?.abort(), [projectId, request]);
  function launch(action: AddAction) {
    if (action === "youtube" && canWrite && !busy) {
      setYoutube(true);
      setError("");
      return;
    }
    dispatchAddAction(
      canWrite,
      busy || !!operation.current || (action === "file" && fileBusy),
      action,
      onLaunch,
      url,
    );
  }
  function close() {
    operation.current?.abort();
    onClose();
  }
  async function submit(another: boolean) {
    if (!canWrite || operation.current || busy) return;
    if (kind === "link") {
      if (linkAction(url) === "youtube")
        dispatchAddAction(canWrite, busy, "youtube", onLaunch, url);
      else launch("web");
      return;
    }
    if (kind === "file") {
      launch("file");
      return;
    }
    if (kind !== "typed") return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError("");
    try {
      const item = await saveAddTyped({
        request,
        projectId,
        canWrite,
        source: { ...source, notes: why },
        quote: {
          ...quote,
          page: quote.page.trim()
            ? locationKind === "Page"
              ? quote.page
              : `${locationKind}: ${quote.page}`
            : "",
        },
        sourceKey: sourceKey.current,
        quoteKey: quoteKey.current,
        ...(existingSourceId ? { existingSourceId } : {}),
        signal: controller.signal,
        onSource: setExistingSourceId,
      });
      if (!item || controller.signal.aborted) return;
      if (another) {
        onSaved();
        setQuote(emptyTypedQuoteDraft());
        quoteKey.current = crypto.randomUUID();
        queueMicrotask(() =>
          root.current
            ?.querySelector<HTMLElement>('[data-f="addt-text"]')
            ?.focus(),
        );
      } else onSaved(item.sourceId);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          cause instanceof Error
            ? cause.message
            : "Unable to save typed quote.",
        );
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }
  const values = liftedAddSourceValues({
    id,
    kind,
    compact: typeof window !== "undefined" && window.innerHeight <= 768,
    web: !canChooseFile,
    canWrite,
    busy: busy || (kind === "file" && fileBusy),
    canChooseFile,
    url,
    why: kind === "typed" ? why : "",
    whyOver: kind === "typed" && whyOver,
    typedKind,
    source,
    quote,
    locationKind,
    desktopNote: "",
    files: [],
    selectedFileId: null,
    onKind: (next) => {
      if (!busy) {
        setKind(next);
        setYoutube(false);
        setError("");
      }
    },
    onTypedKind: (next) => {
      if (!busy && !existingSourceId) {
        setTypedKind(next);
        setSource({
          ...emptyOfflineDraft(),
          subtype: next === "book" ? "book" : "print_article",
        });
        sourceKey.current = crypto.randomUUID();
      }
    },
    onUrl: setUrl,
    onWhy: (next, overflow) => {
      if (!busy && !existingSourceId && kind === "typed") {
        setWhy(next);
        setWhyOver(overflow);
        sourceKey.current = crypto.randomUUID();
      }
    },
    onSourceField: (field, value) => {
      if (!busy && !existingSourceId) {
        setSource((current) => ({ ...current, [field]: value }));
        sourceKey.current = crypto.randomUUID();
      }
    },
    onQuoteField: (field, value) => {
      if (!busy) {
        setQuote((current) => ({ ...current, [field]: value }));
        quoteKey.current = crypto.randomUUID();
      }
    },
    onLocationKind: (next) => {
      if (!busy) {
        setLocationKind(next);
        quoteKey.current = crypto.randomUUID();
      }
    },
    onFile: () => {},
    onOpenDesktop: () => {},
    onClose: close,
    onSubmit: (another) => void submit(another),
  });
  const actions = (
    <AddSourceActions
      kind={kind}
      canWrite={canWrite}
      busy={busy || (kind === "file" && fileBusy)}
      pilot={pilot}
      canChooseFile={canChooseFile}
      launch={launch}
    />
  );
  useLayoutEffect(() => {
    if (youtube)
      root.current
        ?.querySelector<HTMLElement>(".research-add-youtube input")
        ?.focus();
  }, [youtube]);
  const whyAvailable =
    kind === "typed" && canWrite && !busy && !existingSourceId;
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== "Tab") return;
    const controls = Array.from(
      root.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),[tabindex="0"]',
      ) ?? [],
    ).filter((el) => !el.closest("fieldset:disabled"));
    const first = controls[0],
      last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  }
  return (
    <div ref={root} className="research-add-dialog" onKeyDown={keyDown}>
      <LiftedAddSource
        {...values}
        linkPanel={
          <>
            <LiftedAddSourceLink {...values} />
            {actions}
            {youtube && canWrite && (
              <div className="research-add-youtube">
                <SourceIngestPanel
                  embedded
                  projectId={projectId}
                  authorization={authorization}
                  request={request}
                  canWrite={canWrite}
                  url={url}
                  onUrlChange={(next) => {
                    setUrl(next);
                    setError("");
                  }}
                  onSubmit={() => {
                    try {
                      normalizeYouTubeUrl(url);
                      dispatchAddAction(
                        canWrite,
                        busy,
                        "youtube",
                        onLaunch,
                        url,
                      );
                    } catch (cause) {
                      setError(
                        cause instanceof Error
                          ? cause.message
                          : "Enter a valid YouTube URL or video ID.",
                      );
                    }
                  }}
                  onBulkAdd={() => {
                    if (canWrite && !busy) onBulkAdd?.();
                  }}
                  onSearchCandidatesSelected={(urls) => {
                    if (canWrite && !busy) onSearchCandidatesSelected?.(urls);
                  }}
                />
              </div>
            )}
          </>
        }
        desktopFilePanel={actions}
        webFilePanel={
          <div data-f="add-file-web">
            {actions}
            {!pilot && !canChooseFile && (
              <p>
                Open Research desktop to register an original by reference, or
                keep a copy or preview.
              </p>
            )}
          </div>
        }
        whyPanel={
          <>
            <div
              title={!whyAvailable ? "Not available yet" : undefined}
              tabIndex={!whyAvailable ? 0 : undefined}
            >
              <fieldset disabled={!whyAvailable} className="research-add-why">
                <LiftedAddSourceWhy
                  {...values}
                  whyHelp={
                    <span>
                      {kind === "typed"
                        ? "Saved as offline source notes."
                        : "Source notes are supported for Typed sources."}
                    </span>
                  }
                />
              </fieldset>
            </div>
            {kind === "typed" && actions}
            {error && <p role="alert">{error}</p>}
            {busy && <p role="status">Saving…</p>}
            {existingSourceId && kind === "typed" && (
              <p role="status">
                Source saved. Further quotes use the same source.
              </p>
            )}
          </>
        }
      />
    </div>
  );
}
