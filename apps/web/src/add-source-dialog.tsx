import "./source-screen-styles.ts";
import {
  describeOff,
  offReason,
  viewerReason,
  waitReason,
} from "./off-reason.ts";
import { wrapDialogTab } from "./dialog-focus.ts";
import { helpText, useHelpScreen, useHelpWidth } from "./help/help-state.ts";
import {
  ProjectDraftContext,
  SOURCE_BULK_DRAFT,
  useExpiryField,
  type ProjectDraftRegistry,
} from "./project-expiry-drafts.tsx";
import {
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type SyntheticEvent,
} from "react";
import { isTypedWord, normalizeYouTubeUrl } from "@research-video/providers";
import {
  type CreateTranscriptionBatchResponse,
  type LibrarySource,
  type SourceSearchCandidate,
} from "@research-video/contracts";
import { desktopBridge } from "./api-client.ts";
import {
  LocalFileAddController,
  stagedFilePicker,
} from "./local-file-add-controller.ts";
import {
  attachSourceReason,
  type PendingSourceReason,
} from "./source-reason.ts";
import { findYouTubeSource, matchingYouTubeSource } from "./source-route.ts";
import {
  defaultSearchReviewDraft,
  SourceBulkIntakePanel,
  type BulkIntakePolicy,
} from "./source-bulk-intake-panel.tsx";
import {
  isDefiniteBulkRefusal,
  ordinaryYouTubeOptions,
  singleAdmissionAction,
  VideoNotFoundError,
  submitOrdinaryYouTube,
  verifyAdmittedYouTubeIdentity,
  type AdmittedYouTubeIdentity,
} from "./source-bulk-intake.ts";
export { verifyAdmittedYouTubeIdentity } from "./source-bulk-intake.ts";
import { useWebsitePaidChoices } from "./website-paid-choices.tsx";
import {
  addAudio,
  addImage,
  addPdf,
  addWebPage,
  readPdfRefusal,
  copyKind,
  emptyAddDetails,
  fileTitle,
  type AddDetails,
  type AddedSource,
  type AddWrite,
} from "./add-source-intake.ts";
import {
  AddAudioFields,
  AddCopyFile,
  AddImageFields,
  AddPdfPanel,
  type PdfMode,
} from "./add-source-panels.tsx";
import { SourceIngestPanel, useYouTubeSearch } from "./source-ingest-panel.tsx";
import { LiftedAddSource } from "./lifted/add-source.generated.tsx";
import { LiftedLocalFileAdd } from "./lifted/local-file-add.generated.tsx";
import { localFileAddValues } from "./lifted/local-file-add-values.ts";
import { typedLocation } from "./lifted/type-quote-panel-values.ts";
import { LiftedAddSourceLink } from "./lifted/add-source-link.generated.tsx";
import { LiftedAddSourceWebFile } from "./lifted/add-source-web-file.generated.tsx";
import { LiftedAddSourceWhy } from "./lifted/add-source-why.generated.tsx";
import { LiftedAddSourceWhyHelp } from "./lifted/add-source-why-help.generated.tsx";
import {
  liftedAddSourceValues,
  type AddKind,
  type AddLocationKind,
  type AddTypedKind,
} from "./lifted/add-source-values.ts";
import {
  emptyOfflineDraft,
  emptyTypedQuoteDraft,
  type OfflineSourceDraft,
  type QuoteItem,
  type TypedQuoteDraft,
} from "./typed-quote-model.ts";
import { saveAddTyped } from "./typed-quote-write.ts";
import { researchError } from "./research-refresh.ts";
import type { PendingPdfLinks } from "./pending-pdf-links.ts";
import {
  getResearchSource,
  projectPath,
  type ResearchRequest,
} from "./research-library-data.ts";

export type AddAction =
  "web" | "youtube" | "image" | "audio-url" | "file" | "quote" | "pdf";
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

const CLEAR_WHY_FIRST =
  "Clear the Why draft on the Link tab before adding a different source.";
export type LinkAction = Exclude<AddAction, "file" | "quote"> | "search";
const IMAGE = /\.(?:png|jpe?g|gif|webp|avif|svg)$/i;
const AUDIO = /\.(?:mp3|m4a|wav|aac|ogg|oga|flac|opus)$/i;
const LINK_SCHEME = /^[a-z][a-z\d+.-]*:\/\//i;

function linkCandidate(value: string): string {
  return LINK_SCHEME.test(value) ? value : `https://${value}`;
}

/** r14's Link field takes any link: route it to the add for its kind. Plain words are not a link; they search YouTube instead. */
export function linkAction(text: string): LinkAction {
  const value = text.trim();
  if (!value || /\s/.test(value) || isTypedWord(value)) return "search";
  try {
    normalizeYouTubeUrl(value);
    return "youtube";
  } catch {
    // Not YouTube: a web, image or audio link, or a search.
  }
  let link: URL;
  try {
    link = new URL(linkCandidate(value));
  } catch {
    return "search";
  }
  if (!link.hostname.includes(".")) return "search";
  if (IMAGE.test(link.pathname)) return "image";
  if (/\.pdf$/i.test(link.pathname)) return "pdf";
  if (AUDIO.test(link.pathname)) return "audio-url";
  return "web";
}

export function linkHandoffUrl(action: AddAction, text: string): string {
  const value = text.trim();
  if (
    action !== "web" &&
    action !== "image" &&
    action !== "audio-url" &&
    action !== "pdf"
  )
    return value;
  // Preserve explicit spelling and let the add's own validation handle
  // unusual or unsupported inputs. Only supply the inferred HTTPS scheme.
  if (
    LINK_SCHEME.test(value) ||
    !value ||
    /\s/.test(value) ||
    /^[\/\\]/.test(value)
  )
    return value;
  const candidate = linkCandidate(value);
  try {
    const parsed = new URL(candidate);
    if (
      parsed.protocol !== "https:" ||
      !parsed.hostname.includes(".") ||
      parsed.username ||
      parsed.password
    )
      return value;
    return candidate;
  } catch {
    return value;
  }
}

/** The alternate typed intake is an explicit fresh intent. Do not silently
 * discard a draft or the receipt of a source that was already created. */
export function canOpenQuoteSourceChooser(
  source: OfflineSourceDraft,
  quote: TypedQuoteDraft,
  existingSourceId?: string,
): boolean {
  return (
    !existingSourceId &&
    !Object.entries(source).some(
      ([field, value]) => field !== "subtype" && value.trim(),
    ) &&
    !Object.values(quote).some((value) =>
      Array.isArray(value) ? value.length > 0 : value.trim(),
    )
  );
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
      aria-description={offReason(
        [!canWrite, viewerReason],
        [busy, waitReason],
      )}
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
    </div>
  );
}

/**
 * The File panel when this window has no Mac file picker (RS-DF-21). In VERA
 * Web (the browser, "pilot") it is the design's lifted panel, whose words
 * replace the pilot sentence; Open in Desktop is not wired yet and the dialog
 * says so only on hover or focus. The existing copy and preview action stays
 * below the panel: the design does not show it. Desktop without the picker
 * keeps its own wording, since it is not VERA Web.
 */
export function AddFileWebPanel({
  web,
  copying = false,
  canWrite,
  busy,
  launch,
  onOpenDesktop,
}: {
  web: boolean;
  /** The copy's own fields are open below, so its button has done its job. */
  copying?: boolean;
  canWrite: boolean;
  busy: boolean;
  launch(action: AddAction): void;
  onOpenDesktop: ComponentProps<"button">["onClick"];
}) {
  const actions = !copying && (
    <AddSourceActions
      kind="file"
      canWrite={canWrite}
      busy={busy}
      pilot={false}
      canChooseFile={false}
      launch={launch}
    />
  );
  if (!web)
    return (
      <div data-f="add-file-web">
        {actions}
        <p>
          Open Research desktop to register an original by reference, or keep a
          copy or preview.
        </p>
      </div>
    );
  return (
    <>
      <LiftedAddSourceWebFile addOpenDesktop={onOpenDesktop} addDeskNote="" />
      {actions}
    </>
  );
}

/** Only a direct Link submit may turn a confirmed single-input batch into a source opener. */
export function admittedSingleVideoInput(
  direct: boolean,
  inputs: readonly string[],
): string | undefined {
  if (!direct || inputs.length !== 1 || !inputs[0]?.trim()) return undefined;
  return normalizeYouTubeUrl(inputs[0].trim()).canonicalUrl;
}

export async function resolveAddedVideo(
  request: ResearchRequest,
  projectId: string,
  url: string,
  batch: CreateTranscriptionBatchResponse,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const identity = verifyAdmittedYouTubeIdentity(projectId, url, batch);
  const source = await getResearchSource(
    request,
    projectId,
    identity.sourceId,
    signal,
  );
  signal.throwIfAborted();
  if (
    !source ||
    !matchingYouTubeSource([source], projectId, identity.canonicalUrl)
  )
    throw new Error("The admitted source does not match this video.");
  return source;
}

type RetainedSingleAdmission = {
  projectId: string;
  request: ResearchRequest;
  url: string;
  note: string;
  receipt?: CreateTranscriptionBatchResponse;
};

/** The dialog owns this latch for its lifetime. It is set before dispatch,
 * so a known receipt only retries the read and an uncertain receipt only
 * retries the exact lookup. */
export async function openSingleYouTube({
  request,
  projectId,
  url,
  why,
  policy,
  singleAdmission,
  signal,
  onBatchCreated,
}: {
  request: ResearchRequest;
  projectId: string;
  url: string;
  why: string;
  policy: BulkIntakePolicy | undefined;
  singleAdmission: { current: RetainedSingleAdmission | undefined };
  signal: AbortSignal;
  onBatchCreated(): void;
}): Promise<
  | { kind: "review"; url: string; note: string | undefined }
  | {
      kind: "source";
      identity: AdmittedYouTubeIdentity;
      source?: LibrarySource;
      pending: PendingSourceReason | undefined;
    }
> {
  signal.throwIfAborted();
  const retained = singleAdmission.current;
  const action = singleAdmissionAction(
    retained ? (retained.receipt ? "admitted" : "uncertain") : undefined,
  );
  if (
    retained &&
    (retained.projectId !== projectId || retained.request !== request)
  )
    throw new Error("This admission belongs to another project or session.");
  const note = retained?.note ?? why;
  let source: LibrarySource | undefined;
  let identity: AdmittedYouTubeIdentity | undefined;
  if (action === "handoff" && retained?.receipt) {
    identity = verifyAdmittedYouTubeIdentity(
      projectId,
      retained.url,
      retained.receipt,
    );
    if (note.trim())
      source = await resolveAddedVideo(
        request,
        projectId,
        retained.url,
        retained.receipt,
        signal,
      );
  } else {
    for (const canRetry of [true, false]) {
      const target = await findYouTubeSource(
        request,
        projectId,
        retained?.url ?? url,
        signal,
      );
      signal.throwIfAborted();
      source = target.source;
      if (source) {
        identity = {
          projectId,
          sourceId: source.id,
          ...normalizeYouTubeUrl(target.canonicalUrl),
        };
        break;
      }
      if (action === "reconcile")
        throw new Error(
          "The previous admission is unconfirmed. Check the worklist and retry opening; another batch will not be created.",
        );
      const options = ordinaryYouTubeOptions(
        policy?.transcriptionExecutionPolicy,
        policy?.translationConsent,
      );
      if (!options) {
        return {
          kind: "review",
          url: target.canonicalUrl,
          note: note.trim() || undefined,
        };
      }
      // Latch before dispatch: an error or lost response is not proof of
      // non-admission. Only a typed atomic server refusal clears it.
      const admission: RetainedSingleAdmission = {
        projectId,
        request,
        url: target.canonicalUrl,
        note,
      };
      singleAdmission.current = admission;
      try {
        const receipt = await submitOrdinaryYouTube(
          request,
          projectId,
          target.canonicalUrl,
          options,
          signal,
        );
        signal.throwIfAborted();
        admission.receipt = receipt;
      } catch (cause) {
        // These typed refusals prove no batch was admitted; a failed
        // item in a successful receipt cannot establish that.
        if (cause instanceof VideoNotFoundError || isDefiniteBulkRefusal(cause))
          singleAdmission.current = undefined;
        // A teammate may have added this video while we were waiting on YouTube.
        if (canRetry && cause instanceof VideoNotFoundError) continue;
        throw cause;
      }
      onBatchCreated();
      signal.throwIfAborted();
      identity = verifyAdmittedYouTubeIdentity(
        projectId,
        admission.url,
        admission.receipt,
      );
      if (note.trim())
        source = await resolveAddedVideo(
          request,
          projectId,
          admission.url,
          admission.receipt,
          signal,
        );
      break;
    }
  }
  signal.throwIfAborted();
  if (!identity) throw new Error("The admitted source could not be verified.");
  const pending = source
    ? await attachSourceReason(request, projectId, source.id, note, signal)
    : undefined;
  signal.throwIfAborted();
  return { kind: "source", identity, ...(source ? { source } : {}), pending };
}

export function AddSourceDialog({
  request,
  pendingPdfLinks,
  projectId,
  canWrite,
  pilot,
  canChooseFile,
  localImport = false,
  authorization = "",
  website = false,
  bulkPolicy: givenPolicy,
  bulkDraft = "",
  onBulkDraftChange,
  onBatchCreated,
  onClose,
  onChooseTypedSource,
  onAdded,
  onSaved,
}: {
  request: ResearchRequest;
  pendingPdfLinks: PendingPdfLinks;
  projectId: string;
  canWrite: boolean;
  pilot: boolean;
  canChooseFile: boolean;
  /** Read web pages through this Mac's own service. */
  localImport?: boolean;
  authorization?: string;
  /** On the website, Bulk add offers this project's own paid choices. */
  website?: boolean;
  bulkPolicy?: BulkIntakePolicy;
  bulkDraft?: string;
  onBulkDraftChange?(text: string): void;
  onBatchCreated(): void;
  onClose(): void;
  onChooseTypedSource(): void;
  /** A web page, image, audio or PDF is saved. */
  onAdded(source: AddedSource): void;
  /** Only `another` (Save and add another) opens the source's panel. */
  onSaved(
    id?: string,
    quote?: QuoteItem,
    another?: boolean,
    pendingWhy?: PendingSourceReason,
    playback?: AdmittedYouTubeIdentity,
  ): void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const bulkEscape = useRef<() => boolean>(null);
  const [kind, setKind] = useExpiryField<AddKind>("add:kind", "link", canWrite);
  const [typedKind, setTypedKind] = useExpiryField<AddTypedKind>(
    "add:typed-kind",
    "article",
    canWrite,
  );
  const [source, setSource] = useExpiryField(
    "add:source",
    emptyOfflineDraft,
    canWrite,
    "Typed source details",
  );
  const [quote, setQuote] = useExpiryField(
    "add:quote",
    emptyTypedQuoteDraft,
    canWrite,
    "Typed quote",
  );
  const [locationKind, setLocationKind] = useExpiryField<AddLocationKind>(
    "add:location-kind",
    "Page",
    canWrite,
  );
  const [url, setUrl] = useExpiryField(
    "add:url",
    "",
    canWrite,
    "Source address",
  );
  const [searchReview, setSearchReview] = useState<{
    query: string;
    picks: readonly SourceSearchCandidate[];
  }>();
  const [bulk, setBulk] = useExpiryField<string | undefined>(
    SOURCE_BULK_DRAFT,
    undefined,
    canWrite && !searchReview,
    "Bulk source inputs",
  );
  const websitePolicy = useWebsitePaidChoices(
    request,
    projectId,
    website && !givenPolicy && canWrite && bulk !== undefined,
  );
  const bulkPolicy = givenPolicy ?? websitePolicy;
  // Outlives the review step, so Back to search keeps the name and options.
  const [searchReviewDraft, setSearchReviewDraft] = useExpiryField(
    "add:search-review",
    defaultSearchReviewDraft,
    canWrite,
    "Batch options",
  );
  const [why, setWhy] = useExpiryField(
    "add:why",
    "",
    canWrite,
    "Source reason",
  );
  const [whyOver, setWhyOver] = useState(false);
  // A link and a file copy each keep their own details.
  const [linkDetails, setLinkDetails] = useExpiryField(
    "add:link-details",
    emptyAddDetails,
    canWrite,
    "Link details",
  );
  const [copyDetails, setCopyDetails] = useExpiryField(
    "add:copy-details",
    emptyAddDetails,
    canWrite,
    "File details",
  );
  const [copyOpen, setCopyOpen] = useExpiryField(
    "add:copy-open",
    false,
    canWrite,
  );
  const [copyFile, setCopyFile] = useState<File>();
  const [pdfMode, setPdfMode] = useExpiryField<PdfMode>(
    "add:pdf-mode",
    "file",
    canWrite,
  );
  const [pdfFile, setPdfFile] = useState<File>();
  const [pdfUrl, setPdfUrl] = useExpiryField(
    "add:pdf-url",
    "",
    canWrite,
    "PDF address",
  );
  // Once a Why note was typed it stays on screen, so it can be cleared for a
  // link that cannot keep one.
  const [whyTyped, setWhyTyped] = useExpiryField(
    "add:why-typed",
    false,
    canWrite,
  );
  const addIntent = useRef<{ entry: string; file?: File; key: string }>(
    undefined,
  );
  // The hosted draft registry is scoped to the admitted person and project.
  const registry = useContext(ProjectDraftContext);
  type ImageIntent = { entry: string; checksum: string; key: string };
  const imageIntent = useRef<{
    registry: ProjectDraftRegistry;
    value: ImageIntent | undefined;
  }>(undefined);
  const releaseImageIntent = useRef<() => void>(undefined);
  const imageDraftKey = "add:image-upload";
  useLayoutEffect(() => {
    if (!registry) return;
    if (imageIntent.current?.registry !== registry) {
      imageIntent.current = {
        registry,
        value: registry.peek<ImageIntent>(imageDraftKey)?.value,
      };
      registry.consume(imageDraftKey);
    }
    if (imageIntent.current.value)
      releaseImageIntent.current = registry.bind(
        imageDraftKey,
        imageIntent.current.value,
      );
    return () => releaseImageIntent.current?.();
  }, [registry]);
  const [singleReasonDraft, setSingleReasonDraft] = useExpiryField<
    string | undefined
  >("add:single-reason", undefined, canWrite, "Source reason");
  const [directVideo, setDirectVideo] = useExpiryField(
    "add:direct-video",
    false,
    canWrite,
  );
  function openBulk(
    inputs: string,
    note?: string,
    direct = false,
    searchOrigin = false,
  ) {
    if (!canWrite || singleAdmission.current) return;
    if (why.trim() && !note) {
      setError(
        "A Why note belongs to one video or web page. Submit a single link first, or clear the note before bulk adding.",
      );
      return;
    }
    setSingleReasonDraft(note);
    setDirectVideo(direct);
    setBulk(inputs);
    setSearchReview(
      searchOrigin
        ? {
            query: youtubeSearch.applied?.query ?? youtubeSearch.query,
            picks: [...youtubeSearch.picks.values()],
          }
        : undefined,
    );
    if (!searchOrigin) onBulkDraftChange?.(inputs);
  }
  // Plain words in the Link field search YouTube (the existing search panel).
  const [autoSearch, setAutoSearch] = useState<{ query: string }>();
  const [leavingSearch, setLeavingSearch] = useState(false);
  const discardAction = useRef<(() => void) | undefined>(undefined);
  function stayPicking() {
    discardAction.current = undefined;
    setLeavingSearch(false);
  }
  function afterDiscard(action: () => void) {
    if (!canWrite || !youtubeSearch.picks.size) {
      action();
      return;
    }
    const previousKind = kind;
    discardAction.current = () => {
      setKind(previousKind);
      action();
    };
    setKind("search");
    setLeavingSearch(true);
  }
  function confirmDiscard() {
    const action = discardAction.current;
    stayPicking();
    if (!action || !canWrite) return;
    youtubeSearch.clearPicks();
    action();
  }
  const youtubeSearch = useYouTubeSearch({
    projectId,
    request,
    authorization,
    canWrite,
    active: kind === "search" && bulk === undefined,
    autoSearch,
  });
  // A review snapshot is private to the same project/session/write scope.
  const reviewScope = useRef({ projectId, request, authorization, canWrite });
  useLayoutEffect(() => {
    const previous = reviewScope.current;
    if (
      previous.projectId === projectId &&
      previous.request === request &&
      previous.authorization === authorization &&
      previous.canWrite === canWrite
    )
      return;
    reviewScope.current = { projectId, request, authorization, canWrite };
    stayPicking();
    setSearchReviewDraft(defaultSearchReviewDraft);
    if (searchReview) {
      setSearchReview(undefined);
      setBulk(undefined);
    }
  }, [projectId, request, authorization, canWrite]);
  // Hover and focus each show the tip, independently.
  const [hoverTip, setHoverTip] = useState<{ left: number; top: number }>();
  const [focusTip, setFocusTip] = useState<{ left: number; top: number }>();
  const tip = hoverTip ?? focusTip;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [existingSourceId, setExistingSourceId] = useState<string>();
  const [sourceIntent, setSourceIntent] = useExpiryField(
    "add:source-intent",
    () => crypto.randomUUID(),
    canWrite,
    undefined,
    true,
  );
  const [quoteIntent, setQuoteIntent] = useExpiryField(
    "add:quote-intent",
    () => crypto.randomUUID(),
    canWrite,
    undefined,
    true,
  );
  const sourceKey = useRef(sourceIntent);
  const quoteKey = useRef(quoteIntent);
  const operation = useRef<AbortController | null>(null);
  const singleAdmission = useRef<RetainedSingleAdmission | undefined>(
    undefined,
  );
  const picker =
    typeof window !== "undefined" && canWrite && canChooseFile
      ? stagedFilePicker(desktopBridge())
      : undefined;
  const file = useMemo(
    () => new LocalFileAddController(projectId, picker),
    [projectId, request, picker],
  );
  const fileState = useSyncExternalStore(
    file.subscribe,
    file.snapshot,
    file.snapshot,
  );
  const fileBusy = Boolean(fileState.pending);
  useLayoutEffect(() => () => file.reset(), [file]);
  useLayoutEffect(() => {
    // An explicit registration already dispatched cannot be cancelled retroactively.
    const cancel = root.current?.querySelector<HTMLButtonElement>(
      '[data-f="addcancel"]',
    );
    if (cancel) cancel.disabled = fileState.pending === "commit";
    for (const tab of root.current?.querySelectorAll<HTMLButtonElement>(
      '[role="tab"]',
    ) ?? [])
      tab.disabled = fileBusy;
  }, [fileBusy, fileState.pending, kind]);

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
          !sibling.matches("[data-help-host]") &&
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
    const whyField = root.current?.querySelector("textarea[data-f='addwhy']");
    if (whyField instanceof HTMLTextAreaElement)
      whyField.readOnly = !canWrite || busy || kind !== "link";
  }, [kind, typedKind, existingSourceId, busy, canWrite, url]);
  useLayoutEffect(() => {
    if (!canWrite) operation.current?.abort();
  }, [canWrite]);
  // Saving switches the pressed button off, and the browser would then drop
  // focus out of the window: Escape and Tab must keep working throughout.
  const returnFocus = useRef<HTMLElement>(undefined);
  function startBusy() {
    const active = document.activeElement;
    returnFocus.current =
      active instanceof HTMLElement && root.current?.contains(active)
        ? active
        : undefined;
    setBusy(true);
  }
  useLayoutEffect(() => {
    const frame = root.current;
    if (!frame) return;
    const active = document.activeElement;
    const lost =
      !frame.contains(active) ||
      active === frame ||
      !!active?.matches(":disabled");
    if (busy) {
      if (lost) frame.focus({ preventScroll: true });
    } else if (returnFocus.current) {
      if (lost) returnFocus.current.focus();
      returnFocus.current = undefined;
    }
  }, [busy]);
  useEffect(() => {
    if (error)
      root.current
        ?.querySelector('[role="alert"]')
        ?.scrollIntoView({ block: "nearest" });
  }, [error]);
  useEffect(() => {
    if (copyOpen)
      root.current
        ?.querySelector<HTMLElement>('[data-f="add-copy-file"]')
        ?.focus();
  }, [copyOpen]);
  useLayoutEffect(() => () => operation.current?.abort(), [projectId, request]);
  async function launchYouTube() {
    if (!canWrite || busy || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    startBusy();
    setError("");
    try {
      const result = await openSingleYouTube({
        request,
        projectId,
        url,
        why,
        policy: bulkPolicy,
        singleAdmission,
        signal: controller.signal,
        onBatchCreated,
      });
      controller.signal.throwIfAborted();
      if (result.kind === "review") openBulk(result.url, result.note, true);
      else
        onSaved(
          result.identity.sourceId,
          undefined,
          undefined,
          result.pending,
          result.identity,
        );
    } catch (cause) {
      if (!controller.signal.aborted) {
        const detail =
          cause instanceof Error ? cause.message : "Unable to open this video.";
        setError(
          singleAdmission.current
            ? `${detail} Submit again to retry opening this exact video, without creating another batch.`
            : detail,
        );
      }
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }

  /** The same entry keeps its key, so trying again cannot add it twice. */
  function intentKey(entry: string, file?: File) {
    const last = addIntent.current;
    if (last?.entry !== entry || last.file !== file)
      addIntent.current = {
        entry,
        ...(file ? { file } : {}),
        key: crypto.randomUUID(),
      };
    return addIntent.current!.key;
  }
  const pdfRefusal =
    kind === "pdf" || kind === "link" ? readPdfRefusal(error) : undefined;
  function chooseAnotherPdf() {
    setKind("pdf");
    setPdfMode("file");
    setPdfFile(undefined);
    setError("");
    // The button goes with its message. Empty the field too, so the same
    // file, saved again, still counts as a choice.
    requestAnimationFrame(() => {
      const field = root.current?.querySelector<HTMLInputElement>(
        '[data-f="addpdf-pick"]',
      );
      if (!field) return;
      field.value = "";
      field.focus();
    });
  }
  async function runAdd(
    entry: unknown,
    file: File | undefined,
    fallback: string,
    add: (write: AddWrite) => Promise<AddedSource>,
    pdfUrl?: string,
  ) {
    if (!canWrite || busy || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    startBusy();
    setError("");
    try {
      const key =
        pdfUrl === undefined
          ? intentKey(JSON.stringify(entry), file)
          : pendingPdfLinks.keyFor(pdfUrl);
      const added = await add({
        request,
        projectId,
        key,
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        if (pdfUrl !== undefined) pendingPdfLinks.confirm(pdfUrl, key);
        onAdded(added);
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError(researchError(cause, fallback));
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }
  function addPdfUrl(link: string) {
    return runAdd(
      ["pdf", link],
      undefined,
      "The PDF could not be added.",
      (write) => addPdf(write, link),
      link,
    );
  }
  function addLink(action: Exclude<LinkAction, "youtube" | "search">) {
    const link = linkHandoffUrl(action, url);
    const entry = [action, link];
    if (action === "web") {
      const note = why.trim();
      return runAdd(entry, undefined, "The page could not be added.", (write) =>
        addWebPage(write, link, note, localImport),
      );
    }
    if (action === "pdf") return addPdfUrl(link);
    return action === "image"
      ? runAdd(
          [...entry, linkDetails],
          undefined,
          "The image could not be added.",
          (write) => addImage(write, link, linkDetails),
        )
      : runAdd(
          [...entry, linkDetails],
          undefined,
          "The audio could not be added.",
          (write) => addAudio(write, link, linkDetails),
        );
  }
  async function addImageCopy(write: AddWrite, image: File) {
    const intent = imageIntent.current;
    if (!registry || intent?.registry !== registry)
      return addImage(write, image, copyDetails);
    // Bound the read before hashing the upload. The still endpoint
    // accepts images up to 20 MiB.
    if (image.size > 20 * 1024 * 1024)
      throw new Error("This image exceeds the size limit.");
    const hash = await crypto.subtle.digest(
      "SHA-256",
      await image.arrayBuffer(),
    );
    write.signal.throwIfAborted();
    const checksum = Array.from(new Uint8Array(hash), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const entry = JSON.stringify(copyDetails);
    const previous = intent.value;
    const key =
      previous?.entry === entry && previous.checksum === checksum
        ? previous.key
        : write.key;
    // Register before sending. A failed fetch can snapshot the draft
    // and retire the session before its rejection reaches this dialog.
    intent.value = { entry, checksum, key };
    releaseImageIntent.current?.();
    releaseImageIntent.current = registry.bind(imageDraftKey, intent.value);
    const added = await addImage({ ...write, key }, image, copyDetails);
    if (!write.signal.aborted) discardImageIntent();
    return added;
  }
  function addCopy() {
    if (!copyFile) return;
    const copy = copyKind(copyFile);
    return copy === "image"
      ? runAdd(
          ["image-file", copyDetails],
          copyFile,
          "The image could not be added.",
          (write) => addImageCopy(write, copyFile),
        )
      : runAdd(
          ["audio-file", copyDetails],
          copyFile,
          "The audio could not be added.",
          (write) => addAudio(write, copyFile, copyDetails),
        );
  }
  function discardImageIntent() {
    if (imageIntent.current) imageIntent.current.value = undefined;
    releaseImageIntent.current?.();
    releaseImageIntent.current = undefined;
    addIntent.current = undefined;
  }
  function addPdfTab() {
    const pdf = pdfMode === "file" ? pdfFile : pdfUrl;
    if (!pdf) return;
    if (typeof pdf === "string") return addPdfUrl(pdf);
    return runAdd(
      ["pdf", "file", ""],
      pdf,
      "The PDF could not be added.",
      (write) => addPdf(write, pdf),
    );
  }

  function launch(action: AddAction) {
    if (
      !canWrite ||
      busy ||
      operation.current ||
      (action === "file" && fileBusy)
    )
      return;
    if (action === "youtube") {
      afterDiscard(() => void launchYouTube());
      return;
    }
    if (why.trim() && action !== "web") {
      setError(
        kind === "link"
          ? "Clear the Why draft before adding a source that does not support shared notes."
          : CLEAR_WHY_FIRST,
      );
      return;
    }
    if (action === "file") {
      setError("");
      setCopyOpen(true);
      return;
    }
    afterDiscard(() => {
      if (action === "quote") onChooseTypedSource();
      else void addLink(action);
    });
  }
  function finishClose() {
    if (file.snapshot().pending === "commit") return;
    file.reset();
    operation.current?.abort();
    discardImageIntent();
    onClose();
  }
  function close() {
    if (file.snapshot().pending === "commit") return;
    afterDiscard(finishClose);
  }
  async function submit(another: boolean, discardConfirmed = false) {
    if (!canWrite || operation.current || busy) return;
    if (kind === "link") {
      const action = linkAction(url);
      if (action === "search") {
        setAutoSearch({ query: url.trim() });
        setKind("search");
        stayPicking();
        setError("");
      } else launch(action);
      return;
    }
    if (why.trim()) {
      setError(CLEAR_WHY_FIRST);
      return;
    }
    if (!discardConfirmed && youtubeSearch.picks.size) {
      afterDiscard(() => void submit(another, true));
      return;
    }
    if (kind === "file") {
      if (canChooseFile) await file.commit((id) => onSaved(id));
      else await addCopy();
      return;
    }
    if (kind === "pdf") {
      await addPdfTab();
      return;
    }
    if (kind !== "typed") return;
    const controller = new AbortController();
    operation.current = controller;
    startBusy();
    setError("");
    try {
      const item = await saveAddTyped({
        request,
        projectId,
        canWrite,
        source,
        quote: {
          ...quote,
          page: typedLocation(locationKind, quote.page),
        },
        sourceKey: sourceKey.current,
        quoteKey: quoteKey.current,
        ...(existingSourceId ? { existingSourceId } : {}),
        signal: controller.signal,
        onSource: setExistingSourceId,
      });
      if (!item || controller.signal.aborted) return;
      // Both close Add. Only Save and add another opens the new source, in its
      // Type a quote panel (#1176).
      onSaved(item.sourceId, item, another);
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
  const quoteChooserReady = canOpenQuoteSourceChooser(
    source,
    quote,
    existingSourceId,
  );
  // An image or audio link needs a name before it can be saved.
  const linkNeeds =
    kind === "link"
      ? (["image", "audio-url"] as const).find(
          (action) => action === linkAction(url),
        )
      : undefined;
  const copy = copyFile ? copyKind(copyFile) : undefined;
  const ready =
    kind === "link"
      ? // With a Why note the button stays on, to say why that must go first.
        !linkNeeds || !!why.trim() || !!linkDetails.title.trim()
      : kind === "file"
        ? copyOpen && !!copy && !!copyDetails.title.trim()
        : pdfMode === "file"
          ? !!pdfFile
          : !!pdfUrl.trim();
  const compact = typeof window !== "undefined" && window.innerHeight <= 768;
  const values = liftedAddSourceValues({
    // The design names its ids after its frame: F1280, or F1024 compact.
    id: compact ? "F1024" : "F1280",
    kind,
    compact,
    web: !canChooseFile,
    canWrite,
    busy: busy || (kind === "file" && fileBusy),
    canChooseFile,
    url,
    why,
    whyOver,
    typedKind,
    source,
    quote,
    locationKind,
    desktopNote: "",
    files: fileState.selection
      ? [
          {
            id: fileState.selection.token,
            name: fileState.selection.name,
            meta: "",
          },
        ]
      : [],
    selectedFileId: fileState.selection?.token ?? null,
    ready,
    onKind: (next) => {
      if (
        !busy &&
        !operation.current &&
        !singleAdmission.current &&
        !file.snapshot().pending
      ) {
        if (next !== kind) {
          file.reset();
          // A browser file field cannot show an earlier choice again.
          setCopyOpen(false);
          setCopyFile(undefined);
          setPdfFile(undefined);
        }
        setKind(next);
        stayPicking();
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
        setSourceIntent(sourceKey.current);
      }
    },
    onUrl: (next) => {
      if (!operation.current && !singleAdmission.current) setUrl(next);
    },
    onWhy: (next, over) => {
      if (
        canWrite &&
        !busy &&
        !operation.current &&
        !singleAdmission.current &&
        kind === "link"
      ) {
        setWhy(next);
        setWhyOver(over);
        if (next) setWhyTyped(true);
      }
    },
    onSourceField: (field, value) => {
      if (!busy && !existingSourceId) {
        setSource((current) => ({ ...current, [field]: value }));
        sourceKey.current = crypto.randomUUID();
        setSourceIntent(sourceKey.current);
      }
    },
    onQuoteField: (field, value) => {
      if (!busy) {
        setQuote((current) => ({ ...current, [field]: value }));
        quoteKey.current = crypto.randomUUID();
        setQuoteIntent(quoteKey.current);
      }
    },
    onLocationKind: (next) => {
      if (!busy) {
        setLocationKind(next);
        quoteKey.current = crypto.randomUUID();
        setQuoteIntent(quoteKey.current);
      }
    },
    onFile: () => {},
    onOpenDesktop: () => {},
    onClose: close,
    onSubmit: (another) => void submit(another),
  });
  const enter = () => {
    if (!values.addOff) void submit(false);
  };
  const detailFields = (
    needs: "image" | "audio-url" | "audio",
    fromFile: boolean,
  ) => {
    const Fields = needs === "image" ? AddImageFields : AddAudioFields;
    const change = fromFile ? setCopyDetails : setLinkDetails;
    return (
      <Fields
        file={fromFile}
        details={fromFile ? copyDetails : linkDetails}
        busy={busy}
        onChange={(field: keyof AddDetails, value: string) =>
          change((current) => ({ ...current, [field]: value }))
        }
        onEnter={enter}
      />
    );
  };
  function chooseCopy(next: File | undefined) {
    setCopyFile(next);
    const chosen = next && copyKind(next);
    setError(
      next && !chosen
        ? "Choose a JPEG, PNG or WebP image, or an audio file."
        : "",
    );
    if (next && chosen === "audio")
      setCopyDetails((current) => ({ ...current, title: fileTitle(next) }));
  }
  const pickerAction = (
    <AddSourceActions
      kind="file"
      canWrite={canWrite}
      busy={busy || fileBusy}
      pilot={false}
      canChooseFile
      launch={() => void file.pick()}
    />
  );
  useLayoutEffect(() => {
    const tab = root.current?.querySelector<HTMLElement>(
      '[data-f="addkind-search"]',
    );
    if (tab) {
      tab.id = "add-youtube-tab";
      if (kind === "search")
        tab.setAttribute("aria-controls", "add-youtube-panel");
      else tab.removeAttribute("aria-controls");
    }
    for (const item of root.current?.querySelectorAll<HTMLElement>(
      '[role="tablist"][aria-label="What are you adding?"] [role="tab"]',
    ) ?? [])
      item.tabIndex = item.getAttribute("aria-selected") === "true" ? 0 : -1;
    if (kind === "search" && bulk === undefined)
      root.current
        ?.querySelector<HTMLElement>('[data-f="yt-q"]:not(:disabled)')
        ?.focus();
  }, [kind, bulk, youtubeSearch.available]);
  useLayoutEffect(() => {
    const button = root.current?.querySelector('[data-f="add-open-desktop"]');
    button?.setAttribute("aria-disabled", "true");
    button?.setAttribute(
      "aria-description",
      "Open VERA Desktop directly to add local files.",
    );
  });
  // The lifted Add and Save buttons have no slot for why they are off.
  const addOffReason = offReason(
    [!values.addOff, ""],
    [!canWrite, viewerReason],
    [busy || (kind === "file" && fileBusy), waitReason],
    [kind === "link" && !url.trim(), "Enter a link first."],
    [kind === "link", "Give the file a title first."],
    [kind === "typed", String(values.addTReq)],
    [kind === "pdf" && pdfMode === "file", "Choose a PDF first."],
    [kind === "pdf", "Enter the PDF’s link first."],
    [kind === "file" && copy, "Give the file a title first."],
    [true, "Choose a file first."],
  );
  useLayoutEffect(() => {
    for (const button of root.current?.querySelectorAll(
      '[data-f="addgo"], [data-f="addgo-more"]',
    ) ?? [])
      describeOff(button, addOffReason);
  });
  // There is no registered browser-to-desktop launch workflow in this view.
  const pointTo = (event: SyntheticEvent) => {
    const why = (event.target as Element).closest?.(
      '[data-f="add-open-desktop"]',
    );
    const frame = root.current?.getBoundingClientRect();
    if (!why || !frame) return undefined;
    const at = why.getBoundingClientRect();
    return { left: at.left - frame.left, top: at.bottom - frame.top + 6 };
  };
  function keyDown(
    event: KeyboardEvent<HTMLDivElement> | globalThis.KeyboardEvent,
  ) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (bulkEscape.current?.()) return;
      const filters = root.current?.querySelector<HTMLButtonElement>(
        '[data-f="yt-morefilters"][aria-expanded="true"]',
      );
      if (filters) {
        filters.click();
        filters.focus();
      } else if (leavingSearch) stayPicking();
      else close();
      return;
    }
    const tab = (event.target as HTMLElement).closest(
      '[role="tablist"][aria-label="What are you adding?"] [role="tab"]',
    );
    if (tab && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      const tabs = Array.from(
        root.current?.querySelectorAll<HTMLButtonElement>(
          '[role="tablist"][aria-label="What are you adding?"] [role="tab"]:not(:disabled)',
        ) ?? [],
      );
      const index = tabs.indexOf(tab as HTMLButtonElement);
      const next =
        tabs[
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) %
                tabs.length
        ];
      if (next) {
        event.preventDefault();
        next.click();
        next.focus();
      }
      return;
    }
    if (root.current) wrapDialogTab(root.current, event);
  }

  useHelpScreen("add-source", 3, {
    ref: root,
    after: bulk === undefined ? '[role="dialog"] > h3' : "#research-bulk-title",
    containPanel: true,
  });
  const besideHelp = useHelpWidth() > 0;
  const dialogKeys = useEffectEvent(keyDown);
  useLayoutEffect(() => {
    const frame = root.current;
    if (!helpText || !frame) return;
    const dialog = frame.querySelector('[role="dialog"]');
    if (besideHelp) dialog?.removeAttribute("aria-modal");

    // The Help controls are portaled here, so their React events go to the
    // header. Keep Tab in the window and let Escape close Add a source once
    // Help has closed.
    const keys = (event: globalThis.KeyboardEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest("[data-help-host], [data-help-btn]"))
        wrapDialogTab(frame, event);
      if (
        event.key === "Escape" &&
        target.closest('[data-help-btn][aria-expanded="false"]')
      )
        dialogKeys(event);
    };
    frame.addEventListener("keydown", keys, true);
    return () => {
      if (besideHelp) dialog?.setAttribute("aria-modal", "true");
      frame.removeEventListener("keydown", keys, true);
    };
  }, [besideHelp, bulk]);

  return (
    <div
      ref={root}
      tabIndex={-1}
      className={
        "research-add-dialog" +
        (kind === "search" && bulk === undefined ? " research-add-search" : "")
      }
      onKeyDown={keyDown}
      onPointerOver={(event) => setHoverTip(pointTo(event))}
      onPointerLeave={() => setHoverTip(undefined)}
      onFocus={(event) => setFocusTip(pointTo(event))}
      onBlur={() => setFocusTip(undefined)}
    >
      {bulk !== undefined ? (
        <SourceBulkIntakePanel
          request={request}
          projectId={projectId}
          canWrite={canWrite}
          initialInputs={bulk}
          {...(bulkPolicy ? { policy: bulkPolicy } : {})}
          {...(onBulkDraftChange && !searchReview
            ? { onDraftChange: onBulkDraftChange }
            : {})}
          onClose={searchReview ? finishClose : close}
          escapeRef={bulkEscape}
          {...(searchReview
            ? {
                searchOrigin: {
                  ...searchReview,
                  draft: searchReviewDraft,
                  onDraft: setSearchReviewDraft,
                  onBack: () => {
                    setBulk(undefined);
                    setSearchReview(undefined);
                    setKind("search");
                    stayPicking();
                  },
                },
              }
            : {})}
          singleReasonDraft={singleReasonDraft}
          openDirectVideo={directVideo}
          onCreated={async (receipt, signal, confirmedInputs) => {
            signal.throwIfAborted();
            onBatchCreated();
            if (searchReview) {
              youtubeSearch.clearPicks();
              setSearchReviewDraft(defaultSearchReviewDraft);
              finishClose();
              return;
            }
            const candidate = singleReasonDraft
              ? confirmedInputs[0]
              : admittedSingleVideoInput(directVideo, confirmedInputs);
            if (!candidate) {
              if (singleReasonDraft)
                throw new Error("The admitted video could not be verified.");
              finishClose();
              return;
            }
            const identity = verifyAdmittedYouTubeIdentity(
              projectId,
              candidate,
              receipt,
            );
            const admitted = singleReasonDraft?.trim()
              ? await resolveAddedVideo(
                  request,
                  projectId,
                  candidate,
                  receipt,
                  signal,
                )
              : undefined;
            signal.throwIfAborted();
            const pending =
              admitted && singleReasonDraft
                ? await attachSourceReason(
                    request,
                    projectId,
                    admitted.id,
                    singleReasonDraft,
                    signal,
                  )
                : undefined;
            if (!signal.aborted)
              onSaved(
                identity.sourceId,
                undefined,
                undefined,
                pending,
                identity,
              );
          }}
        />
      ) : (
        <LiftedAddSource
          {...values}
          // Keep the frozen r14 template intact; replace its obsolete PDF
          // placeholder using the existing content slot.
          addIsPdf={false}
          // This slot also carries the message, which every tab must show.
          addShowWhy={
            values.addIsPdf || values.addShowWhy || copyOpen || !!error || busy
          }
          addIsLink={kind === "search" || values.addIsLink}
          addGoLabel={
            kind === "link" && url.trim() && linkAction(url) === "search"
              ? "Search YouTube"
              : values.addGoLabel
          }
          linkPanel={
            kind === "search" ? (
              <SourceIngestPanel
                search={youtubeSearch}
                onLink={() => {
                  setKind("link");
                  stayPicking();
                }}
                onClose={close}
                leaving={leavingSearch}
                onStay={stayPicking}
                onDiscard={confirmDiscard}
                error={error}
                onContinue={(urls) => {
                  if (canWrite && !busy && !operation.current)
                    openBulk(urls.join("\n"), undefined, false, true);
                }}
              />
            ) : (
              <>
                <LiftedAddSourceLink
                  {...values}
                  addKey={(event) => {
                    // Enter goes on to what is missing, or adds the source.
                    if (event.key === "Enter" && linkNeeds && !ready) {
                      event.preventDefault();
                      root.current
                        ?.querySelector<HTMLElement>(
                          '[data-f="addi-title"], [data-f="adda-title"]',
                        )
                        ?.focus();
                    } else values.addKey?.(event);
                  }}
                />
                <div className="research-add-actions">
                  <button
                    type="button"
                    disabled={!canWrite || busy || !!singleAdmission.current}
                    aria-description={offReason(
                      [!canWrite, viewerReason],
                      [busy, waitReason],
                      [
                        singleAdmission.current,
                        "Finish adding this source first.",
                      ],
                    )}
                    onClick={() => {
                      if (
                        !operation.current &&
                        canWrite &&
                        !busy &&
                        !singleAdmission.current
                      ) {
                        if (why.trim()) openBulk(bulkDraft || url.trim());
                        else
                          afterDiscard(() => openBulk(bulkDraft || url.trim()));
                      }
                    }}
                  >
                    Bulk add
                  </button>
                </div>
              </>
            )
          }
          desktopFilePanel={
            <LiftedLocalFileAdd
              {...localFileAddValues(pickerAction, fileState.selection?.name)}
            />
          }
          webFilePanel={
            <AddFileWebPanel
              copying={copyOpen}
              // VERA Web is any window without the desktop bridge.
              web={pilot || (typeof window !== "undefined" && !desktopBridge())}
              canWrite={canWrite}
              busy={busy || fileBusy}
              launch={launch}
              onOpenDesktop={values.addOpenDesktop}
            />
          }
          whyPanel={
            kind === "search" ? null : (
              <>
                {linkNeeds && detailFields(linkNeeds, false)}
                {kind === "pdf" && (
                  <AddPdfPanel
                    mode={pdfMode}
                    url={pdfUrl}
                    ready={ready}
                    busy={busy}
                    onMode={(next) => {
                      setPdfMode(next);
                      setPdfFile(undefined);
                      setError("");
                    }}
                    onUrl={setPdfUrl}
                    onFile={(next) => {
                      setPdfFile(next);
                      setError("");
                    }}
                    onEnter={enter}
                  />
                )}
                {pdfRefusal && (
                  <div className="research-add-refusal" role="alert">
                    <strong>{pdfRefusal.title}</strong>
                    <span>{pdfRefusal.advice}</span>
                    <div className="research-add-actions">
                      {pdfRefusal.notPdf &&
                        (kind === "link" || pdfMode === "url") && (
                          <>
                            <button
                              type="button"
                              disabled={busy || !canWrite}
                              onClick={() => {
                                const link =
                                  kind === "link" ? url.trim() : pdfUrl.trim();
                                void runAdd(
                                  ["web", link],
                                  undefined,
                                  "The page could not be added.",
                                  (write) =>
                                    addWebPage(
                                      write,
                                      link,
                                      kind === "link" ? why.trim() : "",
                                      localImport,
                                    ),
                                );
                              }}
                            >
                              Add as web page
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => {
                                setError("");
                                root.current
                                  ?.querySelector<HTMLElement>(
                                    kind === "pdf"
                                      ? '[name="addpdf-link"], [data-f="addpdf-link"]'
                                      : '[data-f="add-link"]',
                                  )
                                  ?.focus();
                              }}
                            >
                              Edit the link
                            </button>
                          </>
                        )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={chooseAnotherPdf}
                      >
                        {pdfRefusal.notPdf
                          ? "Choose a file"
                          : "Choose another file"}
                      </button>
                    </div>
                  </div>
                )}
                {kind === "file" && copyOpen && (
                  <>
                    <AddCopyFile busy={busy} onFile={chooseCopy} />
                    {copy && detailFields(copy, true)}
                  </>
                )}
                {/* Only a video or web page can keep a shared Why note. */}
                {kind === "link" && (!linkNeeds || whyTyped) && (
                  <LiftedAddSourceWhy
                    {...values}
                    whyHelp={<LiftedAddSourceWhyHelp />}
                  />
                )}
                {kind === "typed" && (
                  <div className="research-add-actions">
                    <button
                      type="button"
                      disabled={!canWrite || busy || !quoteChooserReady}
                      onClick={() => {
                        if (
                          canOpenQuoteSourceChooser(
                            source,
                            quote,
                            existingSourceId,
                          )
                        )
                          launch("quote");
                      }}
                    >
                      Choose an existing source or another offline type
                    </button>
                    {!quoteChooserReady && (
                      <p>
                        {existingSourceId
                          ? "Finish saving this quote before choosing another source."
                          : "Clear the typed draft before choosing another source."}
                      </p>
                    )}
                  </div>
                )}
                {((error && !pdfRefusal) ||
                  (kind === "file" && fileState.error)) && (
                  <p role="alert">{error || fileState.error}</p>
                )}
                {kind === "file" && fileState.pending && (
                  <p role="status">
                    {fileState.pending === "pick"
                      ? "Choose a file in the Mac picker."
                      : "Adding by reference and preparing the shared preview…"}
                  </p>
                )}
                {busy && <p role="status">Saving…</p>}
                {existingSourceId && kind === "typed" && (
                  <p role="status">
                    Source saved. Further quotes use the same source.
                  </p>
                )}
              </>
            )
          }
        />
      )}
      {tip && bulk === undefined && (
        <span
          role="tooltip"
          className="not-available-tip"
          style={{ left: tip.left, top: tip.top }}
        >
          Open VERA Desktop directly to add local files.
        </span>
      )}
    </div>
  );
}
