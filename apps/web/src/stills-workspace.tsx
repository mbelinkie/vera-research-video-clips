import { offReason, viewerReason, waitReason } from "./off-reason.ts";
import {
  ProjectDraftContext,
  useExpiryField,
} from "./project-expiry-drafts.tsx";
import type { UnavailableHandler } from "./browser-api.ts";
import { kindLabel } from "./source-row-data.ts";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  ApiErrorSchema,
  LibraryItemSchema,
  LibrarySourceSchema,
  StillAssetManifestSchema,
  type LibraryItem,
  type LibrarySource,
  type Project,
} from "@research-video/contracts";

import {
  researchCloudFetch as cloudFetch,
  researchRequest,
  readResearch,
  ResearchRequestError,
  projectPath,
  listAllItems,
  listSources,
  verifySource,
} from "./research-library-data.ts";
import {
  startResearchRead,
  researchReadFailure,
  useResearchRead,
} from "./research-refresh.ts";
import {
  useMemberNames,
  recordAuthorDescription,
} from "./video-rail-records.ts";
import { registeredFile } from "./local-file-player.tsx";
import {
  acceptsStillWrite,
  canCropStill,
  canCropCapture,
  captureCropKey,
  captureCropPath,
  type CaptureCropTarget,
  type CaptureCropPreview,
  verifyStillReceipt,
  reconcileStillRecords,
  refreshedStillSelection,
  safeExternalUrl,
  stillProvenanceLink,
} from "./still-workspace-values.ts";
import {
  containedImageRect,
  drawnCrop,
  minimumPointerCrop,
  movedCrop,
  normalizedPoint,
  resizedCropByDelta,
  type Corner,
  type Crop,
  type Point,
  type Rect,
} from "./still-crop-geometry.ts";

import { StillCropHandles } from "./still-crop-handles.tsx";

type StillsWorkspaceProps = {
  hidden?: boolean;
  authorization: string;
  browserSession?: boolean;
  csrfToken?: string | undefined;
  onAuthUnavailable: UnavailableHandler | undefined;
  isCurrent?: (() => boolean) | undefined;
  projectId: string;
  projects: readonly Project[];
  initialCaptureTarget?: CaptureCropTarget;
  captureSequence?: number;
  onCaptureFinished?: () => void;
  canWrite: boolean;
  memberId?: string | undefined;
  source?: LibrarySource;
  onSaved?: () => void;
};

type ImportMode = "url" | "file" | "page_picture";
type Draft = {
  title: string;
  topics: string;
  credit: string;
  licence: string;
  usageNote: string;
  pageUrl: string;
  pageUrlManuallyEdited: boolean;
  altText: string;
  originalUrl: string;
  url: string;
};

type AssetState = {
  itemId?: string;
  displayUrl?: string;
  byReference?: boolean;
  loading: boolean;
  unavailable: boolean;
};

type CropGesture = {
  pointerId: number;
  mode: "draw" | "move" | "resize";
  corner?: Corner;
  start: Point;
  startRaster: Rect;
  original: Crop;
  minimum: Point;
  previewUrl: string;
  targetId: string;
  projectId: string;
};

function rasterBounds(image: HTMLImageElement): Rect | undefined {
  if (!image.complete || !image.naturalWidth || !image.naturalHeight)
    return undefined;
  const box = image.getBoundingClientRect();
  return containedImageRect(
    { left: box.left, top: box.top, width: box.width, height: box.height },
    { width: image.naturalWidth, height: image.naturalHeight },
  );
}

const emptyCrop: Crop = { x: 0, y: 0, width: 1, height: 1 };

function emptyDraft(): Draft {
  return {
    title: "",
    topics: "",
    credit: "",
    licence: "",
    usageNote: "",
    pageUrl: "",
    pageUrlManuallyEdited: false,
    altText: "",
    originalUrl: "",
    url: "",
  };
}

function splitTopics(value: string) {
  return value
    .split(/[,\n]/u)
    .map((topic) => topic.trim())
    .filter(Boolean);
}

function optionalText(value: string) {
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function sourceUrl(source: LibrarySource | undefined) {
  if (!source) return undefined;
  const bibliography = source.bibliography as {
    url?: { value?: string };
  };
  if (bibliography.url?.value) return safeExternalUrl(bibliography.url.value);
  const details = source.details as {
    submittedUrl?: string;
    originalUrl?: string;
    pageUrl?: string;
  };
  return safeExternalUrl(
    details.submittedUrl ?? details.originalUrl ?? details.pageUrl,
  );
}

function sourceLabel(source: LibrarySource | undefined) {
  if (!source) return undefined;
  const bibliography = source.bibliography as {
    title?: { value?: string };
  };
  return bibliography.title?.value ?? source.kind.replace(/_/gu, " ");
}

function itemTitle(item: LibraryItem) {
  return item.kind === "still"
    ? (item.content.title ?? "Untitled still")
    : "Still";
}

function referenceThumbnailPath(projectId: string, sourceId: string) {
  return `/cloud-api/api/projects/${projectId}/local-files/${encodeURIComponent(sourceId)}/thumbnail`;
}

function cropError(crop: Crop) {
  if (![crop.x, crop.y, crop.width, crop.height].every(Number.isFinite))
    return "Crop coordinates must be numbers.";
  if (crop.width <= 0 || crop.height <= 0)
    return "Crop width and height must be greater than zero.";
  if (
    crop.x < 0 ||
    crop.y < 0 ||
    crop.x + crop.width > 1 ||
    crop.y + crop.height > 1
  )
    return "Crop must stay within the image. Use values from 0 to 1.";
  return undefined;
}

async function responseError(response: Response, fallback: string) {
  const payload = await response.json().catch(() => undefined);
  const parsed = ApiErrorSchema.safeParse(payload);
  return parsed.success ? parsed.data.error.message : fallback;
}

function StillThumbnail({
  authorization,
  browserSession,
  csrfToken,
  item,
  onAuthUnavailable,
  isCurrent,
  projectId,
}: {
  authorization: string;
  browserSession: boolean;
  csrfToken: string | undefined;
  item: LibraryItem;
  onAuthUnavailable: UnavailableHandler | undefined;
  isCurrent?: (() => boolean) | undefined;
  projectId: string;
}) {
  const [thumbnailUrl, setThumbnailUrl] = useState<string>();
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    let objectUrl: string | undefined;
    void (async () => {
      try {
        const auth = {
          authorization,
          csrfToken,
          onUnavailable: browserSession ? onAuthUnavailable : undefined,
          isCurrent,
        };
        let response = await cloudFetch(
          `/cloud-api/api/projects/${projectId}/stills/${item.id}/assets/thumbnail`,
          { signal: controller.signal },
          auth,
        );
        // A by-reference image has no retained still assets; its source keeps
        // a small shared thumbnail instead.
        if (!response.ok) {
          const sourceResponse = await cloudFetch(
            `/cloud-api/api/projects/${projectId}/sources/${item.sourceId}`,
            { signal: controller.signal },
            auth,
          );
          if (!sourceResponse.ok) throw new Error();
          const source = verifySource(
            LibrarySourceSchema.parse(await sourceResponse.json()),
            projectId,
            item.sourceId,
          );
          if (source.kind !== "image" || !registeredFile(source))
            throw new Error();
          response = await cloudFetch(
            referenceThumbnailPath(projectId, item.sourceId),
            { signal: controller.signal },
            auth,
          );
        }
        if (!response.ok) throw new Error();
        const blob = await response.blob();
        if (!/^image\/(png|jpeg|webp)$/u.test(blob.type)) throw new Error();
        objectUrl = URL.createObjectURL(blob);
        const raster = new Image();
        raster.src = objectUrl;
        await raster.decode();
        if (active) setThumbnailUrl(objectUrl);
        else URL.revokeObjectURL(objectUrl);
      } catch (error) {
        if (active && !(error instanceof Error && error.name === "AbortError"))
          setUnavailable(true);
      }
    })();
    return () => {
      active = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [
    authorization,
    browserSession,
    csrfToken,
    item.id,
    onAuthUnavailable,
    isCurrent,
    projectId,
  ]);

  if (thumbnailUrl)
    return <img className="stills-thumbnail-image" src={thumbnailUrl} alt="" />;
  return (
    <span
      className="stills-thumbnail-fallback"
      aria-label={unavailable ? "Thumbnail unavailable" : "Loading thumbnail"}
    >
      {unavailable ? "Unavailable" : "Loading"}
    </span>
  );
}

export function StillsWorkspace(props: StillsWorkspaceProps) {
  // Changing member, permission or source discards drafts and object URLs,
  // even when the caller keeps this component mounted.
  return (
    <StillWorkspaceSession
      key={JSON.stringify([
        props.projectId,
        props.authorization,
        props.csrfToken,
        props.browserSession,
        props.memberId,
        props.canWrite,
        props.source?.id,
        // The sequence changes on a new capture or navigation away from an
        // active crop, not when the current crop is saved or cancelled.
        props.captureSequence,
      ])}
      {...props}
    />
  );
}

function StillWorkspaceSession({
  hidden,
  authorization,
  browserSession = false,
  csrfToken,
  onAuthUnavailable,
  isCurrent,
  projectId,
  projects,
  initialCaptureTarget,
  onCaptureFinished,
  canWrite: writeAllowed,
  source: scopedSource,
  memberId,
  onSaved,
}: StillsWorkspaceProps) {
  const stillKey = `stills:${scopedSource?.id ?? "intake"}:${scopedSource?.version ?? ""}`;
  const registry = useContext(ProjectDraftContext);
  const [open, setOpen] = useExpiryField(
    stillKey + ":open",
    Boolean(initialCaptureTarget || scopedSource?.kind === "image"),
  );
  const titleId = useId();
  const cropHelpId = useId();
  const [items, setItems] = useState<LibraryItem[]>([]);
  const [pageSources, setPageSources] = useState<LibrarySource[]>([]);
  const [loadedSources, setLoadedSources] = useState<LibrarySource[]>([]);
  const [selectedItemId, setSelectedItemId] = useExpiryField(
    stillKey + ":selected",
    "",
  );
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [importMode, setImportMode] = useExpiryField<ImportMode>(
    stillKey + ":mode",
    scopedSource?.kind === "web_page" ? "page_picture" : "url",
  );
  const [draft, setDraft] = useExpiryField<Draft>(
    stillKey + ":draft",
    () => ({
      ...emptyDraft(),
      title: initialCaptureTarget
        ? initialCaptureTarget.role === "top"
          ? "Top picture crop"
          : "Passage picture crop"
        : "",
      pageUrl:
        scopedSource?.kind === "web_page"
          ? (sourceUrl(scopedSource) ?? "")
          : "",
    }),
    writeAllowed && !initialCaptureTarget,
    "Still details",
  );
  const [file, setFile] = useState<File>();
  const [filePreviewUrl, setFilePreviewUrl] = useState<string>();
  const [pageSourceId, setPageSourceId] = useState(
    scopedSource?.kind === "web_page" ? scopedSource.id : "",
  );
  const [crop, setCrop] = useState<Crop>(emptyCrop);
  const [cropTargetId, setCropTargetId] = useState("");
  const [captureTarget, setCaptureTarget] = useState(initialCaptureTarget);
  const [capturePreview, setCapturePreview] = useState<CaptureCropPreview>({
    key: "",
    loading: false,
    unavailable: false,
  });
  const captureHeading = useRef<HTMLHeadingElement>(null);
  const [captureRetry, setCaptureRetry] = useState(0);
  const cropTrigger = useRef<HTMLButtonElement>(null);
  const cropPreviewRef = useRef<HTMLDivElement>(null);
  const cropImageRef = useRef<HTMLImageElement>(null);
  const cropSurfaceRef = useRef<HTMLDivElement>(null);
  const cropGesture = useRef<CropGesture | null>(null);
  const [cropLayout, setCropLayout] = useState<{
    url: string;
    bounds: Rect;
  }>();
  const [formBusy, setFormBusy] = useState(false);
  const [formMessage, setFormMessage] = useState<string>();
  const [formError, setFormError] = useState<string>();
  const [assetState, setAssetState] = useState<AssetState>({
    loading: false,
    unavailable: false,
  });
  const [selectedSource, setSelectedSource] = useState<LibrarySource>();
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState<Draft>(() => emptyDraft());
  const [editBusy, setEditBusy] = useState(false);
  const [editVersion, setEditVersion] = useState<number>();
  const [editConflict, setEditConflict] = useState(false);
  const [reviewStill, setReviewStill] = useState<LibraryItem>();
  const [editMessage, setEditMessage] = useState<string>();
  const pendingWrite = useRef<AbortController | null>(null);
  const lastSave = useRef<{
    intent: string;
    file: File | undefined;
    key: string;
  } | null>(null);
  useLayoutEffect(() => () => pendingWrite.current?.abort(), []);
  const scopedSourceId = scopedSource?.id;
  const scopedSourceRef = useRef(scopedSource);
  scopedSourceRef.current = scopedSource;
  const listReader = useRef<
    | ReturnType<
        typeof startResearchRead<{
          items: LibraryItem[];
          sources: LibrarySource[];
        }>
      >
    | undefined
  >(undefined);
  const request = useMemo(
    () =>
      researchRequest({
        authorization,
        csrfToken,
        onUnavailable: browserSession ? onAuthUnavailable : undefined,
        isCurrent,
      }),
    [authorization, csrfToken, browserSession, onAuthUnavailable, isCurrent],
  );
  const activeList = Boolean(open && !hidden && projectId && authorization);
  const { memberName } = useMemberNames(request, projectId, activeList, 0);

  const selectedItem = items.find((item) => item.id === selectedItemId);
  const selectedProject = projects.find((project) => project.id === projectId);
  const canWrite = writeAllowed && Boolean(projectId && authorization);
  const selectedItemSource = selectedItem
    ? (loadedSources.find((source) => source.id === selectedItem.sourceId) ??
      pageSources.find((source) => source.id === selectedItem.sourceId))
    : undefined;
  const selectedPreviewUrl =
    assetState.itemId === selectedItemId ? assetState.displayUrl : undefined;
  const cropTarget = items.find((item) => item.id === cropTargetId);
  const captureReady =
    captureTarget &&
    canCropCapture(
      canWrite,
      captureTarget,
      { projectId, sourceId: scopedSource?.id },
      capturePreview,
    );
  const gestureTargetId = captureTarget
    ? captureCropKey(captureTarget)
    : cropTargetId;
  const cropping = Boolean(captureTarget || cropTarget);
  const cropPreviewUrl = captureTarget
    ? captureReady
      ? capturePreview.url
      : undefined
    : cropTargetId
      ? canCropStill(canWrite, cropTargetId, assetState)
        ? selectedPreviewUrl
        : undefined
      : filePreviewUrl;
  const cropBounds =
    cropPreviewUrl && cropLayout?.url === cropPreviewUrl
      ? cropLayout.bounds
      : undefined;
  const currentSourceForForm = pageSources.find(
    (source) => source.id === pageSourceId,
  );
  const pageSourceUrl = sourceUrl(currentSourceForForm);
  const normalizedCropError = cropError(crop);
  const formTitle = captureTarget
    ? "Crop a saved picture"
    : cropTarget
      ? "Crop a saved still"
      : "Save a new still";

  useLayoutEffect(() => {
    if (captureTarget || cropTargetId) captureHeading.current?.focus();
  }, [captureTarget, cropTargetId]);

  useEffect(() => {
    if (
      !captureTarget ||
      !open ||
      !canWrite ||
      scopedSource?.kind !== "web_page" ||
      captureTarget.projectId !== projectId ||
      captureTarget.sourceId !== scopedSource.id
    )
      return;
    const key = captureCropKey(captureTarget);
    const controller = new AbortController();
    let objectUrl: string | undefined;
    setCapturePreview({ key, loading: true, unavailable: false });
    void (async () => {
      try {
        const response = await cloudFetch(
          captureCropPath(captureTarget),
          {
            signal: controller.signal,
            cache: "no-store",
          },
          {
            authorization,
            csrfToken,
            onUnavailable: browserSession ? onAuthUnavailable : undefined,
            isCurrent,
          },
        );
        if (!response.ok) throw new Error("Saved picture unavailable.");
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        if (blob.type !== "image/png")
          throw new Error("Saved picture is not PNG.");
        objectUrl = URL.createObjectURL(blob);
        const raster = new Image();
        raster.src = objectUrl;
        await raster.decode();
        if (controller.signal.aborted) return;
        if (
          raster.naturalWidth !== captureTarget.width ||
          raster.naturalHeight !== captureTarget.height
        )
          throw new Error("Saved picture dimensions changed.");
        setCapturePreview({
          key,
          url: objectUrl,
          width: raster.naturalWidth,
          height: raster.naturalHeight,
          loading: false,
          unavailable: false,
        });
      } catch {
        if (!controller.signal.aborted)
          setCapturePreview({ key, loading: false, unavailable: true });
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [
    captureTarget,
    captureRetry,
    open,
    canWrite,
    projectId,
    scopedSource?.id,
    scopedSource?.kind,
    authorization,
    csrfToken,
    browserSession,
    onAuthUnavailable,
    isCurrent,
  ]);

  const previousOpen = useRef(open);
  // Opening/closing the workspace is an explicit lifecycle boundary. Polls
  // never run this reset or touch the user's crop, form or edit baseline.
  useEffect(() => {
    setItems([]);
    setPageSources([]);
    setLoadedSources([]);
    if (previousOpen.current !== open) setSelectedItemId("");
    previousOpen.current = open;
    setSelectedSource(undefined);
    setAssetState({ loading: false, unavailable: false });
    setCropTargetId("");
    setFormMessage(undefined);
    setFormError(undefined);
    setLoading(false);
    setLoadError(undefined);
  }, [open]);

  useEffect(() => {
    if (!activeList) return;
    let first = true;
    setLoading(true);
    const reader = startResearchRead(
      async (signal) => {
        const next = await listAllItems(request, projectId, signal, {
          kind: "still",
          ...(scopedSourceId ? { sourceId: scopedSourceId } : {}),
        });
        const verifiedItems = next.map((item) =>
          verifyStillReceipt(item, { projectId, sourceId: scopedSourceId }),
        );
        // Keep the existing page-source chooser authorized alongside the list.
        // Scoped sources come from the parent; only unscoped intake needs a
        // project page-source read.
        const scoped = scopedSourceRef.current;
        const sources = scoped
          ? [verifySource(scoped, projectId, scopedSourceId)]
          : await listSources(
              request,
              projectId,
              new URLSearchParams({
                kind: "web_page",
                limit: "100",
                offset: "0",
              }),
              signal,
            );
        return {
          items: verifiedItems,
          sources: sources.filter((source) => source.kind === "web_page"),
        };
      },
      true,
      ({ items: next, sources }) => {
        const initialScopedLoad = first && Boolean(scopedSourceId);
        first = false;
        setItems((current) => reconcileStillRecords(current, next));
        setPageSources(sources);
        setSelectedItemId((current) =>
          refreshedStillSelection(current, next, initialScopedLoad),
        );
        setLoading(false);
        setLoadError(undefined);
      },
      (error) => {
        const failure = researchReadFailure({ data: true }, error);
        if (!failure.data) {
          setItems([]);
          setSelectedItemId("");
          setPageSources([]);
          setLoadedSources([]);
        }
        setLoading(false);
        setLoadError(failure.error);
      },
      { document, window, now: () => performance.now() },
    );
    listReader.current = reader;
    return () => {
      reader.stop();
      if (listReader.current === reader) listReader.current = undefined;
    };
  }, [activeList, projectId, request, scopedSourceId]);

  useEffect(() => {
    if (!file) {
      setFilePreviewUrl(undefined);
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    setFilePreviewUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);

  useEffect(() => {
    setEditMessage(undefined);
    setEditing(false);
    setEditConflict(false);
    setReviewStill(undefined);
    setEditVersion(undefined);
  }, [selectedItemId, projectId, authorization]);

  const editKey =
    selectedItem && `still-edit:${selectedItem.id}:${selectedItem.sourceId}`;
  useEffect(() => {
    if (!registry || !canWrite || !selectedItem || !editKey) return;
    const saved = registry.peek<{
      draft: Draft;
      conflict: boolean;
      version: number;
    }>(editKey)?.value;
    if (!saved) return;
    setEditDraft(saved.draft);
    setEditVersion(selectedItem.version);
    setEditConflict(saved.conflict || saved.version !== selectedItem.version);
    setEditing(true);
  }, [registry, canWrite, editKey]);
  useLayoutEffect(() => {
    if (
      !registry ||
      !canWrite ||
      !editKey ||
      !editing ||
      selectedItem?.version !== editVersion
    )
      return;
    // Only once the editor holds it, as in the clip editor.
    registry.consume(editKey);
    return registry.bind(
      editKey,
      { draft: editDraft, conflict: editConflict, version: editVersion },
      selectedItem.kind === "still" &&
        (editDraft.title !== (selectedItem.content.title ?? "") ||
          editDraft.credit !== (selectedItem.content.credit ?? "") ||
          editDraft.licence !== (selectedItem.content.licence ?? "") ||
          editDraft.usageNote !== (selectedItem.content.usageNote ?? "") ||
          editDraft.topics !== selectedItem.topics.join(", "))
        ? "Still metadata"
        : undefined,
    );
  }, [
    registry,
    canWrite,
    editKey,
    editing,
    editVersion,
    editDraft,
    editConflict,
    selectedItem?.version,
  ]);

  const rasterItemId =
    selectedItem?.kind === "still" ? selectedItem.id : undefined;
  const rasterSourceId =
    selectedItem?.kind === "still" ? selectedItem.sourceId : undefined;
  const knownSourceRef = useRef<LibrarySource | undefined>(undefined);
  knownSourceRef.current =
    (scopedSource?.id === rasterSourceId ? scopedSource : undefined) ??
    loadedSources.find((source) => source.id === rasterSourceId) ??
    pageSources.find((source) => source.id === rasterSourceId);
  useEffect(() => {
    if (!rasterItemId || !rasterSourceId) {
      setSelectedSource(undefined);
      setAssetState({ loading: false, unavailable: false });
      return;
    }
    const knownSource = knownSourceRef.current;
    setSelectedSource(knownSource);
    const controller = new AbortController();
    let active = true;
    let objectUrl: string | undefined;
    setAssetState({
      itemId: rasterItemId,
      loading: true,
      unavailable: false,
    });
    void (async () => {
      try {
        const auth = {
          authorization,
          csrfToken,
          onUnavailable: browserSession ? onAuthUnavailable : undefined,
          isCurrent,
        };
        let response = await cloudFetch(
          `/cloud-api/api/projects/${projectId}/stills/${rasterItemId}/assets/display`,
          { signal: controller.signal },
          auth,
        );
        const byReference = !response.ok;
        if (byReference) {
          const sourceResponse = knownSource
            ? undefined
            : await cloudFetch(
                `/cloud-api/api/projects/${projectId}/sources/${rasterSourceId}`,
                { signal: controller.signal },
                auth,
              );
          const source =
            knownSource ??
            (sourceResponse?.ok
              ? verifySource(
                  LibrarySourceSchema.parse(await sourceResponse.json()),
                  projectId,
                  rasterSourceId,
                )
              : undefined);
          if (source?.kind !== "image" || !registeredFile(source))
            throw new Error("Saved preview unavailable.");
          response = await cloudFetch(
            referenceThumbnailPath(projectId, rasterSourceId),
            { signal: controller.signal },
            auth,
          );
        }
        if (!response.ok) throw new Error();
        const blob = await response.blob();
        if (!/^image\/(png|jpeg|webp)$/u.test(blob.type)) throw new Error();
        objectUrl = URL.createObjectURL(blob);
        const raster = new Image();
        raster.src = objectUrl;
        await raster.decode();
        if (active)
          setAssetState({
            itemId: rasterItemId,
            displayUrl: objectUrl,
            byReference,
            loading: false,
            unavailable: false,
          });
        else URL.revokeObjectURL(objectUrl);
      } catch (error) {
        if (active && !(error instanceof Error && error.name === "AbortError"))
          setAssetState({
            itemId: rasterItemId,
            loading: false,
            unavailable: true,
          });
      }
      if (!knownSource && active) {
        try {
          const response = await cloudFetch(
            `/cloud-api/api/projects/${projectId}/sources/${rasterSourceId}`,
            { signal: controller.signal },
            {
              authorization,
              csrfToken,
              onUnavailable: browserSession ? onAuthUnavailable : undefined,
              isCurrent,
            },
          );
          if (response.ok && active) {
            const source = verifySource(
              LibrarySourceSchema.parse(await response.json()),
              projectId,
              rasterSourceId,
            );
            if (!active) return;
            setSelectedSource(source);
            setLoadedSources((current) => [
              ...current.filter((candidate) => candidate.id !== source.id),
              source,
            ]);
          }
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") return;
        }
      }
    })();
    return () => {
      active = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [
    authorization,
    browserSession,
    csrfToken,
    onAuthUnavailable,
    isCurrent,
    projectId,
    rasterItemId,
    rasterSourceId,
  ]);

  const formPreviewAlt =
    draft.altText.trim() || draft.title.trim() || "Still preview";
  const provenanceSource =
    selectedSource?.id === selectedItem?.sourceId
      ? selectedSource
      : selectedItemSource;
  // A kept page picture belongs to the page URL at capture time, not to
  // the source's editable citation. Older stills may have no kept manifest.
  const pageStill = provenanceSource?.kind === "web_page";
  const loadManifest = useCallback(
    async (signal: AbortSignal) => {
      const request = researchRequest({
        authorization,
        csrfToken,
        onUnavailable: browserSession ? onAuthUnavailable : undefined,
        isCurrent,
      });
      try {
        return await readResearch(
          request,
          `${projectPath(projectId)}/stills/${selectedItemId}/assets`,
          StillAssetManifestSchema,
          { signal },
        );
      } catch (error) {
        if (error instanceof ResearchRequestError && error.status === 404)
          return null;
        throw error;
      }
    },
    [
      authorization,
      browserSession,
      csrfToken,
      onAuthUnavailable,
      isCurrent,
      projectId,
      selectedItemId,
    ],
  );
  const manifest = useResearchRead(
    loadManifest,
    open &&
      !!authorization &&
      !!projectId &&
      pageStill &&
      selectedItem?.kind === "still",
  );
  const selectedSourceLink = stillProvenanceLink(
    pageStill,
    manifest,
    sourceUrl(provenanceSource),
  );
  const provenanceDetails = provenanceSource?.details;
  const selectedPageLink = safeExternalUrl(
    provenanceDetails && "pageUrl" in provenanceDetails
      ? provenanceDetails.pageUrl
      : undefined,
  );
  const selectedSourceName = sourceLabel(provenanceSource);

  const measureCropPreview = useCallback(() => {
    const image = cropImageRef.current;
    const preview = cropPreviewRef.current;
    const raster = image && rasterBounds(image);
    if (!preview || !raster || !cropPreviewUrl) {
      setCropLayout(undefined);
      return;
    }
    const outer = preview.getBoundingClientRect();
    // Absolute children are positioned from the preview's padding edge, not
    // its outer border. The raster is also letterboxed *within* the img.
    const bounds = {
      left: raster.left - outer.left - preview.clientLeft,
      top: raster.top - outer.top - preview.clientTop,
      width: raster.width,
      height: raster.height,
    };
    setCropLayout((previous) =>
      previous?.url === cropPreviewUrl &&
      previous.bounds.left === bounds.left &&
      previous.bounds.top === bounds.top &&
      previous.bounds.width === bounds.width &&
      previous.bounds.height === bounds.height
        ? previous
        : { url: cropPreviewUrl, bounds },
    );
  }, [cropPreviewUrl]);

  useEffect(() => {
    measureCropPreview();
    const image = cropImageRef.current;
    const preview = cropPreviewRef.current;
    if (!image || !preview || !cropPreviewUrl) return;
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measureCropPreview);
    observer?.observe(image);
    observer?.observe(preview);
    window.addEventListener("resize", measureCropPreview);
    window.addEventListener("scroll", measureCropPreview, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measureCropPreview);
      window.removeEventListener("scroll", measureCropPreview, true);
    };
  }, [cropPreviewUrl, measureCropPreview]);

  function abandonCropGesture() {
    const active = cropGesture.current;
    cropGesture.current = null;
    if (active && cropSurfaceRef.current?.hasPointerCapture(active.pointerId))
      cropSurfaceRef.current.releasePointerCapture(active.pointerId);
  }

  // Never let a captured pointer from the previous saved item/asset update the
  // next item's crop. If the same draft loses its asset, restore its snapshot.
  useEffect(() => {
    const active = cropGesture.current;
    if (
      active &&
      (active.previewUrl !== cropPreviewUrl ||
        active.targetId !== gestureTargetId ||
        active.projectId !== projectId)
    ) {
      abandonCropGesture();
      if (active.targetId === gestureTargetId && active.projectId === projectId)
        setCrop(active.original);
    }
  }, [cropPreviewUrl, gestureTargetId, projectId]);

  useEffect(
    () => () => {
      // No state update after unmount, and no pointer capture left behind.
      const active = cropGesture.current;
      cropGesture.current = null;
      if (active && cropSurfaceRef.current?.hasPointerCapture(active.pointerId))
        cropSurfaceRef.current.releasePointerCapture(active.pointerId);
    },
    [],
  );

  function gestureCrop(
    active: CropGesture,
    event: React.PointerEvent<HTMLDivElement>,
  ): Crop | undefined {
    const image = cropImageRef.current;
    const raster = image && rasterBounds(image);
    const point =
      raster &&
      normalizedPoint(
        { x: event.clientX, y: event.clientY },
        active.mode === "resize" ? active.startRaster : raster,
        active.mode !== "resize",
      );
    if (!point) return undefined;
    if (active.mode === "draw")
      return drawnCrop(active.start, point, active.minimum);
    const delta = { x: point.x - active.start.x, y: point.y - active.start.y };
    if (active.mode === "move") return movedCrop(active.original, delta);
    return active.corner
      ? resizedCropByDelta(
          active.original,
          active.corner,
          delta,
          active.minimum,
        )
      : undefined;
  }

  function currentCropGesture(active: CropGesture) {
    return (
      active.previewUrl === cropPreviewUrl &&
      active.targetId === gestureTargetId &&
      active.projectId === projectId
    );
  }

  function resizeCropWithKeys(corner: Corner, delta: Point) {
    if (formBusy || cropGesture.current || !cropPreviewUrl || !cropBounds)
      return;
    const image = cropImageRef.current;
    const raster = image && rasterBounds(image);
    const minimum =
      raster &&
      image &&
      minimumPointerCrop(
        { width: image.naturalWidth, height: image.naturalHeight },
        raster,
      );
    if (!minimum) return;
    setCrop(
      (current) =>
        resizedCropByDelta(current, corner, delta, minimum) ?? current,
    );
    setFormError(undefined);
  }

  function handleCropPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (
      event.button !== 0 ||
      !event.isPrimary ||
      cropGesture.current ||
      formBusy ||
      !cropPreviewUrl ||
      !cropBounds
    )
      return;
    const image = cropImageRef.current;
    const raster = image && rasterBounds(image);
    const minimum =
      raster &&
      image &&
      minimumPointerCrop(
        { width: image.naturalWidth, height: image.naturalHeight },
        raster,
      );
    const target = event.target instanceof HTMLElement ? event.target : null;
    const cornerName =
      target?.closest<HTMLElement>("[data-crop-corner]")?.dataset.cropCorner;
    const corner = (["nw", "ne", "sw", "se"] as string[]).includes(
      cornerName ?? "",
    )
      ? (cornerName as Corner)
      : undefined;
    const start =
      raster &&
      normalizedPoint({ x: event.clientX, y: event.clientY }, raster, !corner);
    if (!raster || !start || !minimum) return;
    const inside = Boolean(target?.closest(".stills-crop-box"));
    const full =
      crop.x === 0 && crop.y === 0 && crop.width === 1 && crop.height === 1;
    const mode = corner
      ? "resize"
      : full || !inside || Boolean(cropError(crop))
        ? "draw"
        : "move";
    const active: CropGesture = {
      pointerId: event.pointerId,
      mode,
      ...(corner ? { corner } : {}),
      start,
      startRaster: raster,
      original: crop,
      minimum,
      previewUrl: cropPreviewUrl,
      targetId: gestureTargetId,
      projectId,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      return;
    }
    cropGesture.current = active;
    event.preventDefault();
  }

  function handleCropPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const active = cropGesture.current;
    if (!active || active.pointerId !== event.pointerId) return;
    if (!currentCropGesture(active)) {
      abandonCropGesture();
      return;
    }
    const next = gestureCrop(active, event);
    if (next) {
      setCrop(next);
      setFormError(undefined);
    } else if (active.mode === "draw") {
      // A transient tiny drag must never replace the original valid selection.
      setCrop(active.original);
    }
  }

  function finishCropPointer(
    event: React.PointerEvent<HTMLDivElement>,
    commit: boolean,
  ) {
    const active = cropGesture.current;
    if (!active || active.pointerId !== event.pointerId) return;
    if (!currentCropGesture(active)) {
      abandonCropGesture();
      return;
    }
    const next = commit ? gestureCrop(active, event) : undefined;
    abandonCropGesture();
    setCrop(next ?? active.original);
    if (next) setFormError(undefined);
  }

  function resetForm() {
    if (cropTargetId) cropTrigger.current?.focus();
    if (captureTarget) {
      captureHeading.current?.focus();
      onCaptureFinished?.();
    }
    abandonCropGesture();
    lastSave.current = null;
    setDraft({
      ...emptyDraft(),
      pageUrl:
        scopedSource?.kind === "web_page"
          ? (sourceUrl(scopedSource) ?? "")
          : "",
    });
    setFile(undefined);
    setPageSourceId(scopedSource?.kind === "web_page" ? scopedSource.id : "");
    setCrop(emptyCrop);
    setCaptureTarget(undefined);
    setCropTargetId("");
    setFormMessage(undefined);
    setFormError(undefined);
    setImportMode(scopedSource?.kind === "web_page" ? "page_picture" : "url");
  }

  function updateDraft(
    field: Exclude<keyof Draft, "pageUrlManuallyEdited">,
    value: string,
  ) {
    setDraft((current) => ({
      ...current,
      [field]: value,
      pageUrlManuallyEdited:
        field === "pageUrl" || current.pageUrlManuallyEdited,
    }));
    setFormError(undefined);
    setFormMessage(undefined);
  }

  function updateCrop(field: keyof Crop, rawValue: string) {
    const value = Number(rawValue);
    if (!Number.isFinite(value)) return;
    abandonCropGesture();
    setCrop((current) => ({
      ...current,
      [field]: Math.min(1, Math.max(0, value)),
    }));
    setFormError(undefined);
  }

  function openCrop(item: LibraryItem) {
    if (item.kind !== "still" || !canCropStill(canWrite, item.id, assetState))
      return;
    abandonCropGesture();
    setSelectedItemId(item.id);
    if (captureTarget) onCaptureFinished?.();
    setCaptureTarget(undefined);
    setCropTargetId(item.id);
    setImportMode("page_picture");
    setDraft({
      ...emptyDraft(),
      title: `${item.content.title ?? "Still"} crop`,
      credit: item.content.credit ?? "",
      licence: item.content.licence ?? "",
      usageNote: item.content.usageNote ?? "",
      topics: item.topics.join(", "),
    });
    setCrop(emptyCrop);
    setFormError(undefined);
    setFormMessage(undefined);
  }

  function handleFile(event: React.ChangeEvent<HTMLInputElement>) {
    abandonCropGesture();
    const next = event.currentTarget.files?.[0];
    setFile(next);
    setFormError(undefined);
    setFormMessage(undefined);
  }

  async function saveNewStill(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pendingWrite.current) return;
    if (!canWrite) {
      setFormError(
        "Choose a visible project and connect before saving a still.",
      );
      return;
    }
    if (captureTarget && (loading || !captureReady || !cropBounds)) {
      setFormError("A verified saved picture is required to crop.");
      return;
    }
    if (
      cropTargetId &&
      (!cropTarget || !canCropStill(canWrite, cropTargetId, assetState))
    ) {
      setFormError("A retained image is required to crop.");
      return;
    }
    if (
      !cropping &&
      scopedSource &&
      (scopedSource.kind !== "web_page" ||
        importMode !== "page_picture" ||
        pageSourceId !== scopedSource.id)
    )
      return;
    if (!draft.title.trim()) {
      setFormError("Add a title for this still.");
      return;
    }
    if ((cropping || importMode === "page_picture") && normalizedCropError) {
      setFormError(normalizedCropError);
      return;
    }
    if (!cropping && importMode !== "url" && !file) {
      setFormError("Choose one image file to continue.");
      return;
    }
    if (!cropping && importMode === "page_picture" && !currentSourceForForm) {
      setFormError("Choose the existing web-page source for this picture.");
      return;
    }
    setFormBusy(true);
    setFormError(undefined);
    setFormMessage(undefined);
    const controller = new AbortController();
    pendingWrite.current = controller;
    const intent = JSON.stringify({
      importMode,
      draft,
      cropTargetId,
      captureTarget,
      crop,
      pageSourceId,
    });
    const previous = lastSave.current;
    const idempotencyKey =
      previous?.intent === intent && previous.file === file
        ? previous.key
        : crypto.randomUUID();
    lastSave.current = { intent, file, key: idempotencyKey };
    const metadata = {
      idempotencyKey,
      title: draft.title.trim(),
      ...(splitTopics(draft.topics).length
        ? { topics: splitTopics(draft.topics) }
        : {}),
      ...(optionalText(draft.credit)
        ? { credit: optionalText(draft.credit) }
        : {}),
      ...(optionalText(draft.licence)
        ? { licence: optionalText(draft.licence) }
        : {}),
      ...(optionalText(draft.usageNote)
        ? { usageNote: optionalText(draft.usageNote) }
        : {}),
      ...(optionalText(draft.pageUrl)
        ? { pageUrl: optionalText(draft.pageUrl) }
        : {}),
      ...(optionalText(draft.altText)
        ? { altText: optionalText(draft.altText) }
        : {}),
    };
    try {
      let response: Response;
      if (captureTarget) {
        const { pageUrl: _pageUrl, ...cropMetadata } = metadata;
        const { sourceId, captureId, role, revisionId } = captureTarget;
        response = await cloudFetch(
          `/cloud-api/api/projects/${projectId}/stills/from-capture-picture`,
          {
            method: "POST",
            signal: controller.signal,
            headers: {
              accept: "application/json",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              ...cropMetadata,
              sourceId,
              captureId,
              role,
              revisionId,
              crop,
            }),
          },
          {
            authorization,
            csrfToken,
            onUnavailable: browserSession ? onAuthUnavailable : undefined,
            isCurrent,
          },
        );
      } else if (cropTarget) {
        const { pageUrl: _pageUrl, ...cropMetadata } = metadata;
        response = await cloudFetch(
          `/cloud-api/api/projects/${projectId}/stills/${cropTarget.id}/crop`,
          {
            method: "POST",
            signal: controller.signal,
            headers: {
              accept: "application/json",
              "content-type": "application/json",
            },
            body: JSON.stringify({ ...cropMetadata, crop }),
          },
          {
            authorization,
            csrfToken,
            onUnavailable: browserSession ? onAuthUnavailable : undefined,
            isCurrent,
          },
        );
      } else if (importMode === "url") {
        response = await cloudFetch(
          `/cloud-api/api/projects/${projectId}/stills/from-url`,
          {
            method: "POST",
            signal: controller.signal,
            headers: {
              accept: "application/json",
              "content-type": "application/json",
            },
            body: JSON.stringify({ ...metadata, url: draft.url.trim() }),
          },
          {
            authorization,
            csrfToken,
            onUnavailable: browserSession ? onAuthUnavailable : undefined,
            isCurrent,
          },
        );
      } else {
        const body = new FormData();
        body.append(
          "metadata",
          JSON.stringify(
            importMode === "page_picture"
              ? { ...metadata, sourceId: pageSourceId, crop }
              : {
                  ...metadata,
                  ...(optionalText(draft.originalUrl)
                    ? { originalUrl: optionalText(draft.originalUrl) }
                    : {}),
                },
          ),
        );
        body.append("image", file!);
        response = await cloudFetch(
          `/cloud-api/api/projects/${projectId}/stills/${importMode === "page_picture" ? "from-page-picture" : "from-file"}`,
          {
            method: "POST",
            headers: { accept: "application/json" },
            signal: controller.signal,
            body,
          },
          {
            authorization,
            csrfToken,
            onUnavailable: browserSession ? onAuthUnavailable : undefined,
            isCurrent,
          },
        );
      }
      if (!response.ok)
        throw new Error(
          await responseError(response, "Unable to save this still."),
        );
      const created = verifyStillReceipt(
        LibraryItemSchema.parse(await response.json()),
        {
          projectId,
          sourceId:
            captureTarget?.sourceId ??
            cropTarget?.sourceId ??
            (importMode === "page_picture" ? pageSourceId : undefined),
        },
      );
      if (cropTarget && created.id === cropTarget.id)
        throw new Error("Crop must create a new still.");
      if (!acceptsStillWrite(pendingWrite.current, controller)) return;
      listReader.current?.refresh();
      setItems((current) => [
        created,
        ...current.filter((item) => item.id !== created.id),
      ]);
      setLoadedSources((current) =>
        current.filter((source) => source.id !== created.sourceId),
      );
      setSelectedItemId(created.id);
      resetForm();
      setFormMessage("Still saved to the selected project.");
      onSaved?.();
    } catch (error) {
      if (acceptsStillWrite(pendingWrite.current, controller))
        setFormError(
          error instanceof Error ? error.message : "Unable to save this still.",
        );
    } finally {
      if (acceptsStillWrite(pendingWrite.current, controller)) {
        pendingWrite.current = null;
        setFormBusy(false);
      }
    }
  }

  async function saveEdit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      pendingWrite.current ||
      !selectedItem ||
      selectedItem.kind !== "still" ||
      editVersion === undefined ||
      editConflict ||
      !canWrite
    )
      return;
    const controller = new AbortController();
    pendingWrite.current = controller;
    setEditBusy(true);
    setEditMessage(undefined);
    try {
      const response = await cloudFetch(
        `/cloud-api/api/projects/${projectId}/items/${selectedItem.id}`,
        {
          method: "PATCH",
          signal: controller.signal,
          headers: {
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            expectedVersion: editVersion,
            topics: splitTopics(editDraft.topics),
            content: {
              ...(optionalText(editDraft.title)
                ? { title: optionalText(editDraft.title) }
                : {}),
              ...(optionalText(editDraft.credit)
                ? { credit: optionalText(editDraft.credit) }
                : {}),
              ...(optionalText(editDraft.licence)
                ? { licence: optionalText(editDraft.licence) }
                : {}),
              ...(optionalText(editDraft.usageNote)
                ? { usageNote: optionalText(editDraft.usageNote) }
                : {}),
            },
          }),
        },
        {
          authorization,
          csrfToken,
          onUnavailable: browserSession ? onAuthUnavailable : undefined,
          isCurrent,
        },
      );
      if (!response.ok) {
        if (
          response.status === 409 &&
          acceptsStillWrite(pendingWrite.current, controller)
        ) {
          setEditConflict(true);
          setReviewStill(undefined);
        }
        throw new Error(
          await responseError(response, "Unable to update this still."),
        );
      }
      const updated = verifyStillReceipt(
        LibraryItemSchema.parse(await response.json()),
        {
          projectId,
          sourceId: selectedItem.sourceId,
          itemId: selectedItem.id,
        },
      );
      if (updated.version <= editVersion)
        throw new Error("The still response did not advance its version.");
      if (!acceptsStillWrite(pendingWrite.current, controller)) return;
      listReader.current?.refresh();
      setItems((current) =>
        current.map((item) =>
          item.id === updated.id && item.version <= updated.version
            ? updated
            : item,
        ),
      );
      setEditing(false);
      setEditMessage("Still metadata updated.");
      onSaved?.();
    } catch (error) {
      if (acceptsStillWrite(pendingWrite.current, controller))
        setEditMessage(
          error instanceof Error
            ? error.message
            : "Unable to update this still.",
        );
    } finally {
      if (acceptsStillWrite(pendingWrite.current, controller)) {
        pendingWrite.current = null;
        setEditBusy(false);
      }
    }
  }

  async function reloadStill() {
    if (!selectedItem || pendingWrite.current) return;
    const controller = new AbortController();
    pendingWrite.current = controller;
    setEditBusy(true);
    try {
      const response = await cloudFetch(
        `/cloud-api/api/projects/${projectId}/items/${selectedItem.id}`,
        { signal: controller.signal, cache: "no-store" },
        {
          authorization,
          csrfToken,
          onUnavailable: browserSession ? onAuthUnavailable : undefined,
          isCurrent,
        },
      );
      if (!response.ok)
        throw new Error(
          await responseError(response, "Unable to reload this still."),
        );
      const latest = LibraryItemSchema.parse(await response.json());
      if (
        latest.kind !== "still" ||
        latest.id !== selectedItem.id ||
        latest.projectId !== projectId ||
        latest.sourceId !== selectedItem.sourceId
      )
        throw new Error("The reloaded still did not match this project.");
      if (acceptsStillWrite(pendingWrite.current, controller))
        setReviewStill(latest);
    } catch (error) {
      if (acceptsStillWrite(pendingWrite.current, controller))
        setEditMessage(
          error instanceof Error
            ? error.message
            : "Unable to reload this still.",
        );
    } finally {
      if (acceptsStillWrite(pendingWrite.current, controller)) {
        pendingWrite.current = null;
        setEditBusy(false);
      }
    }
  }

  const formSourceHint = useMemo(() => {
    if (importMode !== "page_picture" || !currentSourceForForm)
      return undefined;
    return pageSourceUrl
      ? `Source URL: ${pageSourceUrl}`
      : sourceLabel(currentSourceForForm);
  }, [currentSourceForForm, importMode, pageSourceUrl]);

  return (
    <section
      className="stills-workspace"
      hidden={hidden}
      aria-labelledby={titleId}
    >
      <div className="section-heading">
        <div>
          <p className="eyebrow">Project library</p>
          <h2 id={titleId}>Stills</h2>
        </div>
        <div className="action-row">
          <span className="status">
            {selectedProject ? selectedProject.name : "No project selected"}
          </span>
          <button
            type="button"
            disabled={formBusy || editBusy}
            onClick={() => {
              if (open) resetForm();
              setOpen(!open);
            }}
          >
            {open ? "Close stills" : "Open stills"}
          </button>
        </div>
      </div>

      {!open ? (
        <p className="form-message">
          Open the stills workspace to review retained images and import a new
          one.
        </p>
      ) : !projectId ? (
        <p className="form-message">
          Select a visible project in the transcription queue to manage saved
          stills.
        </p>
      ) : !authorization ? (
        <p className="form-message">
          Connect a session before loading this project’s stills.
        </p>
      ) : (
        <>
          <div className="stills-layout">
            <div className="stills-library-panel">
              <div className="panel-heading">
                <span>Saved stills</span>
                <span role="status" className="precision">
                  {loading ? "Loading" : `${items.length} saved`}
                </span>
              </div>
              {loadError ? (
                <p className="form-message error" role="alert">
                  {loadError}
                </p>
              ) : null}
              {items.length ? (
                <div className="stills-list" aria-label="Saved stills">
                  {items.map((item) => (
                    <button
                      className={
                        item.id === selectedItemId
                          ? "stills-list-item selected"
                          : "stills-list-item"
                      }
                      key={item.id}
                      type="button"
                      disabled={formBusy || editBusy}
                      onClick={() => {
                        if (
                          captureTarget ||
                          (cropTargetId && cropTargetId !== item.id)
                        )
                          resetForm();
                        if (item.id !== selectedItemId)
                          registry?.retainForNavigation("still-edit:");
                        setSelectedItemId(item.id);
                      }}
                      aria-pressed={item.id === selectedItemId}
                      aria-description={recordAuthorDescription(
                        item.createdBy,
                        memberId,
                        memberName,
                      )}
                    >
                      <StillThumbnail
                        authorization={authorization}
                        browserSession={browserSession}
                        csrfToken={csrfToken}
                        item={item}
                        onAuthUnavailable={onAuthUnavailable}
                        isCurrent={isCurrent}
                        projectId={projectId}
                      />
                      <span>
                        <strong>{itemTitle(item)}</strong>
                        <small>
                          {item.kind === "still" && item.content.credit
                            ? item.content.credit
                            : "No credit supplied"}
                        </small>
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="stills-empty">
                  {scopedSource
                    ? "No retained stills from this source yet."
                    : "No retained stills in this project yet."}
                </p>
              )}
            </div>

            <div className="stills-detail-panel">
              {selectedItem && selectedItem.kind === "still" ? (
                <>
                  <div className="stills-preview-frame">
                    {selectedPreviewUrl ? (
                      <img
                        src={selectedPreviewUrl}
                        alt={selectedItem.content.title ?? "Saved still"}
                      />
                    ) : (
                      <span>
                        {assetState.loading
                          ? "Loading saved preview…"
                          : "Saved preview unavailable"}
                      </span>
                    )}
                  </div>
                  <p className="rights-statement">
                    Saved copy; permission to use this image is not verified.
                  </p>
                  <div className="stills-detail-heading">
                    <div>
                      <p className="eyebrow">Saved still</p>
                      <h3>{itemTitle(selectedItem)}</h3>
                    </div>
                    <div className="action-row">
                      {!assetState.byReference && (
                        <button
                          type="button"
                          ref={cropTrigger}
                          onClick={() => openCrop(selectedItem)}
                          disabled={
                            !canCropStill(
                              canWrite,
                              selectedItem.id,
                              assetState,
                            ) ||
                            formBusy ||
                            editBusy
                          }
                          aria-description={offReason(
                            [!canWrite, viewerReason],
                            [formBusy || editBusy, waitReason],
                            [
                              !canCropStill(
                                canWrite,
                                selectedItem.id,
                                assetState,
                              ),
                              "The picture is not loaded.",
                            ],
                          )}
                        >
                          Crop this still
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          if (!editing && selectedItem.kind === "still") {
                            setEditDraft({
                              ...emptyDraft(),
                              title: selectedItem.content.title ?? "",
                              credit: selectedItem.content.credit ?? "",
                              licence: selectedItem.content.licence ?? "",
                              usageNote: selectedItem.content.usageNote ?? "",
                              topics: selectedItem.topics.join(", "),
                            });
                            setEditVersion(selectedItem.version);
                            setEditConflict(false);
                            setReviewStill(undefined);
                            setEditMessage(undefined);
                          }
                          setEditing(!editing);
                        }}
                        disabled={!canWrite || formBusy || editBusy}
                        aria-description={offReason(
                          [!canWrite, viewerReason],
                          [formBusy || editBusy, waitReason],
                        )}
                      >
                        {editing ? "Cancel edit" : "Edit metadata"}
                      </button>
                    </div>
                  </div>
                  {editing ? (
                    <form
                      className="stills-edit-form"
                      onSubmit={(event) => void saveEdit(event)}
                    >
                      <label>
                        Title
                        <input
                          value={editDraft.title}
                          onChange={(event) =>
                            setEditDraft((current) => ({
                              ...current,
                              title: event.target.value,
                            }))
                          }
                        />
                      </label>
                      <label>
                        Topics
                        <input
                          value={editDraft.topics}
                          onChange={(event) =>
                            setEditDraft((current) => ({
                              ...current,
                              topics: event.target.value,
                            }))
                          }
                          placeholder="topic, person, theme"
                        />
                      </label>
                      <label>
                        Credit
                        <input
                          value={editDraft.credit}
                          onChange={(event) =>
                            setEditDraft((current) => ({
                              ...current,
                              credit: event.target.value,
                            }))
                          }
                        />
                      </label>
                      <label>
                        Licence
                        <input
                          value={editDraft.licence}
                          onChange={(event) =>
                            setEditDraft((current) => ({
                              ...current,
                              licence: event.target.value,
                            }))
                          }
                        />
                      </label>
                      <label>
                        Usage note
                        <textarea
                          rows={3}
                          value={editDraft.usageNote}
                          onChange={(event) =>
                            setEditDraft((current) => ({
                              ...current,
                              usageNote: event.target.value,
                            }))
                          }
                        />
                      </label>
                      {editConflict && (
                        <div aria-label="Still conflict review">
                          <p>
                            Your draft is retained. Review saved metadata before
                            retrying.
                          </p>
                          <button
                            type="button"
                            disabled={editBusy}
                            onClick={() => void reloadStill()}
                          >
                            Reload latest still
                          </button>
                          {reviewStill?.kind === "still" && (
                            <>
                              <dl>
                                <dt>Saved title</dt>
                                <dd>
                                  {reviewStill.content.title ?? "(empty)"}
                                </dd>
                                <dt>Saved topics</dt>
                                <dd>
                                  {reviewStill.topics.join(", ") || "(empty)"}
                                </dd>
                                <dt>Saved credit</dt>
                                <dd>
                                  {reviewStill.content.credit ?? "(empty)"}
                                </dd>
                                <dt>Saved licence</dt>
                                <dd>
                                  {reviewStill.content.licence ?? "(empty)"}
                                </dd>
                                <dt>Saved usage note</dt>
                                <dd>
                                  {reviewStill.content.usageNote ?? "(empty)"}
                                </dd>
                              </dl>
                              <button
                                type="button"
                                disabled={editBusy}
                                onClick={() => {
                                  setEditVersion(reviewStill.version);
                                  listReader.current?.refresh();
                                  setItems((current) =>
                                    current.map((item) =>
                                      item.id === reviewStill.id &&
                                      item.version <= reviewStill.version
                                        ? reviewStill
                                        : item,
                                    ),
                                  );
                                  setEditConflict(false);
                                  setReviewStill(undefined);
                                  setEditMessage(undefined);
                                }}
                              >
                                Keep my draft and edit reviewed version
                              </button>
                            </>
                          )}
                        </div>
                      )}
                      <div className="action-row">
                        <button
                          className="primary-action"
                          type="submit"
                          disabled={editBusy || editConflict || !canWrite}
                        >
                          {editBusy ? "Saving…" : "Save metadata"}
                        </button>
                      </div>
                    </form>
                  ) : (
                    <dl className="stills-metadata">
                      <div>
                        <dt>Topics</dt>
                        <dd>
                          {selectedItem.topics.length
                            ? selectedItem.topics.join(", ")
                            : "None"}
                        </dd>
                      </div>
                      <div>
                        <dt>Credit</dt>
                        <dd>{selectedItem.content.credit ?? "Not supplied"}</dd>
                      </div>
                      <div>
                        <dt>Licence</dt>
                        <dd>
                          {selectedItem.content.licence ?? "Not supplied"}
                        </dd>
                      </div>
                      <div>
                        <dt>Usage note</dt>
                        <dd>
                          {selectedItem.content.usageNote ?? "Not supplied"}
                        </dd>
                      </div>
                    </dl>
                  )}
                  {editMessage ? (
                    <p className="form-message" role="status">
                      {editMessage}
                    </p>
                  ) : null}
                  <div className="stills-provenance">
                    <strong>Provenance</strong>
                    <span>
                      {provenanceSource
                        ? kindLabel(provenanceSource)
                        : "Source record"}
                    </span>
                    {selectedSourceName ? (
                      <span>{selectedSourceName}</span>
                    ) : null}
                    {pageStill && manifest.error ? (
                      <span>Saved picture provenance unavailable.</span>
                    ) : null}
                    {selectedSourceLink ? (
                      <a
                        href={selectedSourceLink}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open source link
                      </a>
                    ) : null}
                    {selectedPageLink &&
                    selectedPageLink !== selectedSourceLink ? (
                      <a
                        href={selectedPageLink}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open containing page
                      </a>
                    ) : null}
                  </div>
                </>
              ) : (
                <div className="stills-empty-detail">
                  <h3>Select a saved still</h3>
                  <p>
                    Choose a thumbnail to inspect the kept preview, metadata and
                    provenance.
                  </p>
                </div>
              )}
            </div>
          </div>

          {scopedSource?.kind === "image" && !cropTarget && formMessage && (
            <p role="status">{formMessage}</p>
          )}
          {canWrite &&
            (!scopedSource ||
              scopedSource.kind === "web_page" ||
              cropTarget) && (
              <form
                className="stills-import-panel"
                onSubmit={(event) => void saveNewStill(event)}
                onKeyDown={(event) => {
                  if (
                    event.key !== "Escape" ||
                    !cropping ||
                    formBusy ||
                    editBusy ||
                    event.defaultPrevented
                  )
                    return;
                  event.preventDefault();
                  event.stopPropagation();
                  resetForm();
                }}
              >
                <div className="section-heading">
                  <div>
                    <p className="eyebrow">Retain an image</p>
                    <h3
                      ref={captureHeading}
                      tabIndex={cropping ? -1 : undefined}
                    >
                      {formTitle}
                    </h3>
                  </div>
                  {cropping ? (
                    <button
                      type="button"
                      className="quiet-button"
                      disabled={formBusy || editBusy}
                      onClick={resetForm}
                    >
                      Cancel crop
                    </button>
                  ) : null}
                </div>
                {!cropping && !scopedSource ? (
                  <div
                    className="stills-mode-tabs"
                    role="tablist"
                    aria-label="Still import method"
                  >
                    {(["url", "file", "page_picture"] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        role="tab"
                        disabled={formBusy || editBusy}
                        aria-selected={importMode === mode}
                        className={importMode === mode ? "selected" : ""}
                        onClick={() => {
                          setImportMode(mode);
                          setFormError(undefined);
                          setFormMessage(undefined);
                        }}
                      >
                        {mode === "url"
                          ? "Public image URL"
                          : mode === "file"
                            ? "Upload file"
                            : "Page picture"}
                      </button>
                    ))}
                  </div>
                ) : null}
                {!cropping && importMode === "url" ? (
                  <label>
                    Public image URL
                    <input
                      type="url"
                      required
                      value={draft.url}
                      onChange={(event) =>
                        updateDraft("url", event.target.value)
                      }
                      placeholder="https://example.org/image.jpg"
                    />
                  </label>
                ) : null}
                {!cropping && importMode !== "url" ? (
                  <label>
                    Image file
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      onChange={handleFile}
                    />
                  </label>
                ) : null}
                {!cropping && importMode === "file" ? (
                  <label>
                    Original image URL (optional)
                    <input
                      type="url"
                      value={draft.originalUrl}
                      onChange={(event) =>
                        updateDraft("originalUrl", event.target.value)
                      }
                    />
                  </label>
                ) : null}
                {!cropping && importMode === "page_picture" ? (
                  <label>
                    Existing web-page source
                    <select
                      required
                      value={pageSourceId}
                      disabled={Boolean(scopedSource)}
                      onChange={(event) => {
                        setPageSourceId(event.target.value);
                        const selected = pageSources.find(
                          (source) => source.id === event.target.value,
                        );
                        const url = sourceUrl(selected);
                        setDraft((current) =>
                          current.pageUrlManuallyEdited
                            ? current
                            : { ...current, pageUrl: url ?? "" },
                        );
                      }}
                    >
                      <option value="">Choose a source</option>
                      {pageSources.map((source) => (
                        <option key={source.id} value={source.id}>
                          {sourceLabel(source) ?? source.id}
                        </option>
                      ))}
                    </select>
                    {formSourceHint ? <span>{formSourceHint}</span> : null}
                  </label>
                ) : null}
                {captureTarget && (
                  <p>
                    Saved {captureTarget.role === "top" ? "top" : "passage"}{" "}
                    picture · {captureTarget.width} × {captureTarget.height}{" "}
                    pixels · {sourceLabel(scopedSource)}
                  </p>
                )}
                <div className="stills-form-grid">
                  <label>
                    Title
                    <input
                      required
                      value={draft.title}
                      onChange={(event) =>
                        updateDraft("title", event.target.value)
                      }
                    />
                  </label>
                  <label>
                    Topics
                    <input
                      value={draft.topics}
                      onChange={(event) =>
                        updateDraft("topics", event.target.value)
                      }
                      placeholder="topic, person, theme"
                    />
                  </label>
                  <label>
                    Credit
                    <input
                      value={draft.credit}
                      onChange={(event) =>
                        updateDraft("credit", event.target.value)
                      }
                    />
                  </label>
                  <label>
                    Licence
                    <input
                      value={draft.licence}
                      onChange={(event) =>
                        updateDraft("licence", event.target.value)
                      }
                    />
                  </label>
                  {!captureTarget && (
                    <label>
                      Page URL (optional)
                      <input
                        type="url"
                        value={draft.pageUrl}
                        onChange={(event) =>
                          updateDraft("pageUrl", event.target.value)
                        }
                      />
                    </label>
                  )}
                  <label>
                    Alt text (optional)
                    <input
                      value={draft.altText}
                      onChange={(event) =>
                        updateDraft("altText", event.target.value)
                      }
                    />
                  </label>
                </div>
                <label>
                  Usage note (optional)
                  <textarea
                    rows={3}
                    value={draft.usageNote}
                    onChange={(event) =>
                      updateDraft("usageNote", event.target.value)
                    }
                    placeholder="Context, intended use or rights reminder"
                  />
                </label>
                {importMode === "page_picture" || cropping ? (
                  <div className="stills-crop-editor">
                    <div className="stills-crop-preview" ref={cropPreviewRef}>
                      {cropPreviewUrl ? (
                        <>
                          <img
                            ref={cropImageRef}
                            src={cropPreviewUrl}
                            alt={formPreviewAlt}
                            onLoad={measureCropPreview}
                            onError={() => {
                              setCropLayout(undefined);
                              if (captureTarget)
                                setCapturePreview({
                                  key: captureCropKey(captureTarget),
                                  loading: false,
                                  unavailable: true,
                                });
                            }}
                          />
                          {cropBounds ? (
                            <div
                              ref={cropSurfaceRef}
                              className="stills-crop-surface"
                              style={{
                                left: cropBounds.left,
                                top: cropBounds.top,
                                width: cropBounds.width,
                                height: cropBounds.height,
                                pointerEvents: formBusy ? "none" : undefined,
                              }}
                              onPointerDown={handleCropPointerDown}
                              onPointerMove={handleCropPointerMove}
                              onPointerUp={(event) =>
                                finishCropPointer(event, true)
                              }
                              onPointerCancel={(event) =>
                                finishCropPointer(event, false)
                              }
                              onLostPointerCapture={(event) =>
                                finishCropPointer(event, false)
                              }
                            >
                              <div
                                className="stills-crop-box"
                                data-full={
                                  crop.x === 0 &&
                                  crop.y === 0 &&
                                  crop.width === 1 &&
                                  crop.height === 1
                                }
                                style={{
                                  left: `${crop.x * 100}%`,
                                  top: `${crop.y * 100}%`,
                                  width: `${crop.width * 100}%`,
                                  height: `${crop.height * 100}%`,
                                }}
                              >
                                <StillCropHandles
                                  disabled={formBusy}
                                  onResize={resizeCropWithKeys}
                                />
                              </div>
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <span>
                          {captureTarget
                            ? capturePreview.loading
                              ? "Loading saved picture…"
                              : "Saved picture preview unavailable."
                            : cropTarget
                              ? assetState.loading
                                ? "Loading saved still preview…"
                                : "Saved still preview unavailable."
                              : "Choose an image to preview the crop."}
                        </span>
                      )}
                    </div>
                    {captureTarget && capturePreview.unavailable && (
                      <button
                        type="button"
                        disabled={formBusy}
                        onClick={() => setCaptureRetry((n) => n + 1)}
                      >
                        Try picture again
                      </button>
                    )}
                    <div
                      className="stills-crop-coordinates"
                      aria-describedby={cropHelpId}
                    >
                      <p id={cropHelpId}>
                        Drag on the image to draw a crop, drag inside to move,
                        or drag a corner to resize. You can also use the arrow
                        keys, or type values from 0 to 1, where 1 is the full
                        width or height of the image.
                      </p>
                      {(["x", "y", "width", "height"] as const).map((field) => (
                        <label key={field}>
                          {field === "x"
                            ? "Left (x)"
                            : field === "y"
                              ? "Top (y)"
                              : field === "width"
                                ? "Width"
                                : "Height"}
                          <input
                            type="number"
                            min="0"
                            max="1"
                            // Pointer crops can have sub-step precision. Native
                            // step-mismatch validation must not block their POST.
                            step="any"
                            value={crop[field]}
                            onKeyDown={(event) => {
                              if (
                                event.key !== "ArrowUp" &&
                                event.key !== "ArrowDown"
                              )
                                return;
                              event.preventDefault();
                              updateCrop(
                                field,
                                String(
                                  crop[field] +
                                    (event.key === "ArrowUp" ? 0.01 : -0.01),
                                ),
                              );
                            }}
                            onChange={(event) =>
                              updateCrop(field, event.target.value)
                            }
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                ) : null}
                <p className="rights-statement">
                  Saved copy; permission to use this image is not verified.
                </p>
                {formError ? (
                  <p className="form-message error" role="alert">
                    {formError}
                  </p>
                ) : null}
                {formMessage ? (
                  <p className="form-message" role="status">
                    {formMessage}
                  </p>
                ) : null}
                <div className="action-row">
                  <button
                    className="primary-action"
                    type="submit"
                    disabled={
                      formBusy ||
                      editBusy ||
                      !canWrite ||
                      Boolean(
                        captureTarget &&
                        (loading || !captureReady || !cropBounds),
                      ) ||
                      Boolean(
                        cropTargetId &&
                        !canCropStill(canWrite, cropTargetId, assetState),
                      ) ||
                      Boolean(
                        normalizedCropError &&
                        (importMode === "page_picture" || cropping),
                      )
                    }
                  >
                    {formBusy
                      ? "Saving…"
                      : cropping
                        ? "Save cropped still"
                        : "Save new still"}
                  </button>
                  <button type="button" onClick={resetForm} disabled={formBusy}>
                    Cancel
                  </button>
                </div>
              </form>
            )}
        </>
      )}
    </section>
  );
}
