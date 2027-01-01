import { ProjectDraftContext } from "./project-expiry-drafts.tsx";
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type SyntheticEvent,
} from "react";
import type { ResearchRequest } from "./research-library-data.ts";
import {
  hasNewerSavedPage,
  hasConflictingSavedHead,
  editDisplayedPage,
  enrichDisplayedPageConfirmation,
  validPageGroupName,
  type DisplayPageEdit,
  pageRasterPath,
  canRetryPageRaster,
  matchesPageRaster,
  sameDisplayedHead,
  type DisplayPage,
} from "./page-workspace-data.ts";
import { usePageReview } from "./page-review-controller.ts";
import {
  BoxFields,
  ReviewBoxFields,
  ReviewRaster,
  useBoxDrawing,
} from "./page-review-raster.tsx";
import type { ReviewBox } from "./page-review-decisions.ts";
import { useCompact } from "./video-source-head.tsx";
import { LiftedPageWorkspace } from "./lifted/page-workspace.generated.tsx";
import {
  pageWorkspaceValues,
  pageBoxEdit,
  type PageBoxDraft,
  regionRects,
} from "./lifted/page-workspace-values.ts";

const alreadySavedReason = "This Page is already in the Library";
const addPageControl = '[data-f="addpage"]';
const unavailable = '[data-addto], [data-f="addpage"]';
const wordsControl = '[data-f="m-words"]';

type CapturedBoxDraft = PageBoxDraft & {
  capture: DisplayPage["revision"]["capture"];
};

const groupControls =
  "[data-move], [data-remove], [data-rename], [data-rmgroup]";

function Raster({
  page,
  url,
  groupId,
  spot,
  draft,
  drawing,
  onDraw,
}: {
  page: DisplayPage;
  url: string;
  groupId: string | undefined;
  spot: boolean;
  draft: PageBoxDraft | undefined;
  drawing: boolean;
  onDraw(box: ReviewBox): void;
}) {
  const maskId = useId();
  const { capture, groups } = page.revision;
  const { preview, handlers } = useBoxDrawing(
    capture,
    drawing,
    url + ":" + (draft?.id ?? ""),
    (box) => {
      if (box) onDraw(box);
    },
  );
  const draftBox = preview ?? draft?.box;
  const selected = groups.find((g) => g.id === groupId);
  const rects = selected?.regions.flatMap(regionRects) ?? [];
  return (
    <div
      data-page-raster
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        cursor: drawing ? "crosshair" : "default",
        touchAction: drawing ? "none" : "auto",
      }}
      {...handlers}
    >
      <img
        src={url}
        alt="Saved page picture"
        draggable={false}
        style={{
          width: "100%",
          height: "100%",
          display: "block",
          userSelect: "none",
        }}
      />
      <svg
        aria-hidden="true"
        viewBox={`0 0 ${capture.width} ${capture.height}`}
        preserveAspectRatio="none"
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          pointerEvents: "none",
        }}
      >
        {spot && rects.length ? (
          <>
            <defs>
              <mask
                id={maskId}
                maskUnits="userSpaceOnUse"
                x={0}
                y={0}
                width={capture.width}
                height={capture.height}
              >
                <rect
                  width={capture.width}
                  height={capture.height}
                  fill="white"
                />
                {rects.map((r, i) => (
                  <rect key={i} {...r} fill="black" />
                ))}
              </mask>
            </defs>
            <rect
              width={capture.width}
              height={capture.height}
              fill="rgba(10,12,16,0.55)"
              mask={`url(#${maskId})`}
            />
          </>
        ) : (
          groups.flatMap((g) =>
            g.regions.flatMap((region) =>
              draft?.editing && draft.id === region.id
                ? []
                : regionRects(region).map((r, i) => (
                    <rect
                      key={region.id + ":" + i}
                      data-page-region={region.id}
                      {...r}
                      fill="none"
                      stroke={g.id === groupId ? "#c49b50" : "#4a6fa5"}
                      strokeWidth={g.id === groupId ? 3 : 2}
                      vectorEffect="non-scaling-stroke"
                    />
                  )),
            ),
          )
        )}
        {draftBox && (
          <rect
            data-page-draft
            {...draftBox}
            fill="rgba(196,155,80,0.13)"
            stroke="#c49b50"
            strokeWidth={2}
            strokeDasharray="5 3"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
    </div>
  );
}

export function PagePictureWorkspace({
  page,
  title,
  request,
  captureMessage,
  onBack,
  canWrite,
  actor,
  sourceVersion,
  refresh,
  onRefresh,
  onEdited,
  headReadFailed,
  onSelectWords,
  wordsOff,
  hidden = false,
}: {
  hidden?: boolean;
  page: DisplayPage | null;
  title: string;
  request: ResearchRequest;
  captureMessage?: string | undefined;
  onBack(): void;
  canWrite: boolean;
  actor?: string | undefined;
  sourceVersion: number;
  refresh: number;
  onRefresh(): void;
  onEdited(): void;
  headReadFailed: boolean;
  /** Opens the page's words, when it was saved with them. */
  onSelectWords?: (() => void) | undefined;
  /** Why words can't be selected here. */
  wordsOff?: string | undefined;
}) {
  // A read of a newer head is not permission to replace the displayed
  // receipt. Adopt a candidate only after its exact scoped raster decodes.
  const [displayed, setDisplayed] = useState<{
    page: DisplayPage | null;
    url?: string;
    confirmationPage?: DisplayPage;
  }>({ page });
  const { page: pinned, url } = displayed;
  const [target, setTarget] = useState(page);
  const inFlight = useRef<AbortController | undefined>(undefined);
  const editing = useRef<AbortController | undefined>(undefined);
  const ownEditTarget = useRef<DisplayPage | undefined>(undefined);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string>();
  const [boxDraft, setBoxDraft] = useState<CapturedBoxDraft>();
  const [rename, setRename] = useState<{ groupId: string; name: string }>();
  useLayoutEffect(() => {
    setEditBusy(false);
    setEditError(undefined);
    setRename(undefined);
    return () => {
      editing.current?.abort();
      editing.current = undefined;
    };
  }, [request, canWrite, page?.projectId, page?.sourceId, page?.id]);
  const [failure, setFailure] = useState<string>();
  const [refused, setRefused] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const compact = useCompact();
  const [fit, setFit] = useState(true);
  const [groupId, setGroupId] = useState<string>();
  const [open, setOpen] = useState<string[]>([]);
  const [spot, setSpot] = useState(false);
  const [available, setAvailable] = useState<number>();
  const pane = useRef<HTMLDivElement>(null);
  const sizer = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<{
    left: number;
    top: number;
    reason: string;
  }>();

  useEffect(() => {
    const workspace = root.current;
    if (hidden || !spot || !workspace) return;
    const ownerDocument = workspace.ownerDocument;

    const onClick = (event: MouseEvent) => {
      const target = event.target;
      if (
        target instanceof Element &&
        workspace.contains(target) &&
        target.closest('[data-cardbtn], [data-f="spot"], [data-f="review"]')
      ) {
        return;
      }
      setSpot(false);
    };
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setSpot(false);
    }

    ownerDocument.addEventListener("click", onClick, true);
    ownerDocument.addEventListener("keydown", onKeyDown, true);
    return () => {
      ownerDocument.removeEventListener("click", onClick, true);
      ownerDocument.removeEventListener("keydown", onKeyDown, true);
    };
  }, [spot, hidden]);

  useEffect(() => {
    if (!pinned && page && !refused) {
      setDisplayed({ page });
      setTarget(page);
    }
  }, [page, pinned, refused]);
  // The adopted URL belongs to the displayed head, not to an in-flight read.
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );
  useEffect(() => {
    if (!target) return;
    const controller = new AbortController();
    inFlight.current = controller;
    let candidateUrl: string | undefined;
    let adopted = false;
    setFailure(undefined);
    void (async () => {
      try {
        const response = await request(pageRasterPath(target), {
          signal: controller.signal,
          cache: "no-store",
        });
        if (controller.signal.aborted) return;
        if ([401, 403, 404].includes(response.status)) {
          setRefused(true);
          setDisplayed({ page: target });
          setSpot(false);
          setFailure(
            response.status === 404
              ? "The exact saved Page revision was not found."
              : "Access to the saved Page picture was refused.",
          );
          return;
        }
        if (
          !response.ok ||
          !response.headers
            .get("content-type")
            ?.match(/^image\/(png|jpeg|webp)(?:;|$)/u)
        )
          throw new Error("The saved picture could not be loaded.");
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        candidateUrl = URL.createObjectURL(blob);
        const raster = new Image();
        raster.src = candidateUrl;
        await raster.decode();
        if (controller.signal.aborted) return;
        if (
          !matchesPageRaster(target, raster.naturalWidth, raster.naturalHeight)
        )
          throw new Error(
            "The saved picture dimensions do not match its capture.",
          );
        adopted = true;
        setRefused(false);
        setDisplayed({ page: target, url: candidateUrl });
        // A lost edit reply can leave a new draft whose region is already
        // saved. Only the adopted newer pin proves it; an existing region's
        // identity says nothing about whether its geometry edit was saved.
        if (pinned && hasNewerSavedPage(pinned, target)) {
          setBoxDraft((current) =>
            current &&
            !current.editing &&
            target.revision.groups.some((group) =>
              group.regions.some(
                (region) => region.kind === "box" && region.id === current.id,
              ),
            )
              ? undefined
              : current,
          );
        }
        setRename(undefined);
        setEditError(undefined);
        if (
          ownEditTarget.current &&
          sameDisplayedHead(ownEditTarget.current, target)
        ) {
          const ids = new Set(target.revision.groups.map((group) => group.id));
          setGroupId((current) =>
            current && ids.has(current) ? current : undefined,
          );
          setOpen((current) => current.filter((id) => ids.has(id)));
        } else {
          setGroupId(undefined);
          setOpen([]);
        }
        ownEditTarget.current = undefined;
        setSpot(false);
      } catch (error) {
        if (!controller.signal.aborted)
          setFailure(
            error instanceof Error
              ? error.message
              : "The saved picture could not be displayed.",
          );
      } finally {
        if (candidateUrl && !adopted) URL.revokeObjectURL(candidateUrl);
      }
    })();
    return () => {
      controller.abort();
      if (inFlight.current === controller) inFlight.current = undefined;
    };
  }, [request, target, attempt]);
  // Enrich only the already decoded pin, without changing its object identity
  // (which scopes review sessions) or starting another raster or source read.
  // Retain the confirmation across later stale/null polls until a new pin is
  // adopted. The adoption update above drops the previous enrichment.
  useLayoutEffect(() => {
    if (!pinned || !url || refused) return;
    setDisplayed((current) => {
      if (current.page !== pinned || current.url !== url) return current;
      const previous = current.confirmationPage ?? pinned;
      const enriched = enrichDisplayedPageConfirmation(previous, page);
      return enriched === previous
        ? current
        : { ...current, confirmationPage: enriched };
    });
  }, [pinned, url, refused, page]);
  const active = refused ? null : pinned;
  const switching = !!active && !!target && !sameDisplayedHead(active, target);
  const retryPicture = canRetryPageRaster(pinned, target, !!failure, refused);
  const retrySelectedPicture = () => {
    if (!canRetryPageRaster(pinned, target, !!failure, refused)) return;
    inFlight.current?.abort();
    setAttempt((n) => n + 1);
  };
  // A successful save receipt is authoritative even while the parent head
  // reader is still showing its previous poll. Never replace the saved pin
  // until the new immutable revision raster has decoded.
  const latest =
    active &&
    target &&
    hasNewerSavedPage(active, target) &&
    (!page || !hasNewerSavedPage(target, page))
      ? target
      : page;
  const review = usePageReview({
    page: active,
    latest,
    request,
    actor,
    sourceVersion,
    canWrite,
    refresh,
    onSaved: (saved) => {
      inFlight.current?.abort();
      setTarget(saved);
      setAttempt((n) => n + 1);
      setSpot(false);
    },
    onRefresh,
    onNext: (id) => {
      if (hidden) return;
      requestAnimationFrame(() => {
        if (root.current?.closest("[hidden]")) return;
        const row = Array.from(
          root.current?.querySelectorAll<HTMLElement>("[data-rv]") ?? [],
        ).find((element) => element.dataset.rv === id);
        const next =
          row?.querySelector<HTMLButtonElement>("[data-rvact]") ??
          root.current?.querySelector<HTMLButtonElement>('[data-f="userev"]');
        next?.focus();
      });
    },
  });
  const reviewing = !!review.view?.entered;
  // A newer revision of this same Page is not a new draft scope. Keep the
  // unsaved coordinates and destination until confirmed, reconciled or canceled.
  useLayoutEffect(() => {
    setBoxDraft(undefined);
  }, [
    active?.projectId,
    active?.sourceId,
    active?.id,
    request,
    actor,
    reviewing,
    canWrite,
  ]);
  useEffect(() => {
    if (reviewing) setSpot(false);
  }, [reviewing]);
  const capture = active?.revision.capture;
  const draftCaptureChanged =
    !!boxDraft &&
    !!capture &&
    (boxDraft.capture.captureId !== capture.captureId ||
      boxDraft.capture.rasterDigest !== capture.rasterDigest ||
      boxDraft.capture.width !== capture.width ||
      boxDraft.capture.height !== capture.height);
  const destination = active?.revision.groups.find(
    (group) => group.id === boxDraft?.groupId,
  );
  const draftNotice =
    boxDraft && active && canWrite && !reviewing
      ? draftCaptureChanged
        ? "The saved picture changed. Your unsaved box is kept, but its coordinates belong to the previous picture. Cancel it before drawing on the new picture."
        : boxDraft.groupId !== "__new" && !destination
          ? boxDraft.editing
            ? "The highlight group being edited no longer exists. Your unsaved box is kept; cancel it before starting another edit."
            : "The destination group no longer exists. Your unsaved box is kept; choose another group or create a new one."
          : boxDraft.editing &&
              !destination?.regions.some(
                (region) => region.id === boxDraft.id && region.kind === "box",
              )
            ? "The highlight region being edited no longer exists in that group. Your unsaved box is kept; cancel it before starting another edit."
            : undefined
      : undefined;
  const canEditGroups =
    !!active &&
    !!url &&
    canWrite &&
    !editBusy &&
    !switching &&
    !reviewing &&
    !draftCaptureChanged &&
    !!page &&
    sameDisplayedHead(active, page) &&
    !failure &&
    !headReadFailed &&
    (!latest || !hasConflictingSavedHead(active, latest));
  const registry = useContext(ProjectDraftContext);
  const groupKey =
    active && `groups:${active.sourceId}:${active.id}:${active.head.revision}`;
  useLayoutEffect(() => {
    if (!registry || !groupKey || !canEditGroups) return;
    const saved = registry.peek<{
      rename?: typeof rename;
      box?: typeof boxDraft;
    }>(groupKey)?.value;
    if (!saved) return;
    registry.consume(groupKey);
    setBoxDraft(saved.box);
    setRename(saved.rename);
  }, [registry, groupKey, canEditGroups]);
  useLayoutEffect(() => {
    if (!registry || !groupKey || !canWrite) return;
    if (
      boxDraft?.newName ||
      (rename &&
        rename.name !==
          active?.revision.groups.find((g) => g.id === rename.groupId)?.name)
    )
      return registry.bind(
        groupKey,
        { rename, box: boxDraft },
        "Highlight group name",
      );
  }, [registry, groupKey, canWrite, active, rename, boxDraft]);
  const boxEdits =
    active?.revision.groups.flatMap((g) =>
      g.regions
        .filter((r) => r.kind === "box")
        .map((r) => `[data-edit="${r.id}"]`),
    ) ?? [];
  const unavailableEdits =
    canEditGroups && boxEdits.length
      ? `, [data-edit]:not(${boxEdits.join(",")})`
      : ", [data-edit]";
  // Leaving would lose a box that isn't saved yet.
  const noWords = !onSelectWords
    ? (wordsOff ??
      "This page was saved without selectable words. Use Draw box.")
    : boxDraft || editBusy
      ? "Confirm or cancel the box first."
      : undefined;
  const unavailableControls =
    unavailable +
    (noWords ? ", " + wordsControl : "") +
    unavailableEdits +
    (canEditGroups ? "" : ', [data-f="m-box"]') +
    (url ? "" : ", [data-rpick]") +
    (canEditGroups ? "" : ", " + groupControls);

  async function saveEdit(edit: DisplayPageEdit) {
    if (!canEditGroups || !active || editing.current) return;
    if (
      (edit.kind === "remove_group" || edit.kind === "remove_region") &&
      !window.confirm(
        edit.kind === "remove_group"
          ? "Remove this highlight group and its regions from the Page?"
          : "Remove this highlight region from the Page?",
      )
    )
      return;
    const controller = new AbortController();
    editing.current = controller;
    setEditBusy(true);
    setEditError(undefined);
    try {
      const saved = await editDisplayedPage(
        request,
        active,
        edit,
        crypto.randomUUID(),
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setRename(undefined);
      setBoxDraft(undefined);
      ownEditTarget.current = saved;
      setTarget(saved);
      setAttempt((n) => n + 1);
      onEdited();
    } catch (error) {
      if (!controller.signal.aborted) {
        setEditError(
          error instanceof Error ? error.message : "Could not save Page edit.",
        );
        onEdited();
      }
    } finally {
      if (editing.current === controller) {
        editing.current = undefined;
        setEditBusy(false);
      }
    }
  }

  function newBoxDraft(
    page: DisplayPage,
    box: ReviewBox | undefined,
  ): CapturedBoxDraft {
    const groups = page.revision.groups;
    return {
      id: crypto.randomUUID(),
      capture: page.revision.capture,
      box,
      groupId:
        groups.find((g) => g.id === groupId)?.id ?? groups[0]?.id ?? "__new",
      newName: "",
      editing: false,
    };
  }

  function startBox() {
    if (!canEditGroups || !active) return;
    setSpot(false);
    setRename(undefined);
    setBoxDraft((current) =>
      current && !current.editing ? current : newBoxDraft(active, undefined),
    );
  }

  function drawBox(box: ReviewBox) {
    if (!canEditGroups || !active) return;
    setSpot(false);
    setRename(undefined);
    setBoxDraft((current) =>
      current ? { ...current, box } : newBoxDraft(active, box),
    );
  }

  function editBox(id: string, regionId: string) {
    if (!canEditGroups || !active) return;
    const region = active.revision.groups
      .find((g) => g.id === id)
      ?.regions.find((r) => r.id === regionId);
    if (region?.kind !== "box") return;
    setSpot(false);
    setRename(undefined);
    setGroupId(id);
    setBoxDraft({
      id: region.id,
      capture: active.revision.capture,
      groupId: id,
      box: region.box,
      newName: "",
      editing: true,
    });
    revealRegion(region.box);
  }

  function confirmBox() {
    if (!canEditGroups || !active || !boxDraft) return;
    const edit = pageBoxEdit(active, boxDraft, () => crypto.randomUUID());
    if (edit) void saveEdit(edit);
  }

  function cancelBox() {
    if (editing.current) return;
    setBoxDraft(undefined);
    // The focused field goes with the draft, so keep the person's place.
    root.current?.querySelector<HTMLElement>('[data-f="m-box"]')?.focus();
  }

  function revealRegion(rect: { x: number; y: number } | undefined) {
    const viewport = pane.current;
    const surface = sizer.current;
    if (hidden || !rect || !active || !url || !viewport || !surface) return;
    const bounds = surface.getBoundingClientRect();
    const paneBounds = viewport.getBoundingClientRect();
    viewport.scrollTop +=
      bounds.top +
      surface.clientTop +
      (rect.y * surface.clientHeight) / active.revision.capture.height -
      paneBounds.top -
      70;
    if (!fit)
      viewport.scrollLeft +=
        bounds.left +
        surface.clientLeft +
        (rect.x * surface.clientWidth) / active.revision.capture.width -
        paneBounds.left -
        40;
  }
  useLayoutEffect(() => {
    const element = pane.current;
    if (!element) return;
    const resize = () => {
      if (element.clientWidth) setAvailable(element.clientWidth);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const unavailableReason = (control: Element) =>
    control.matches(addPageControl)
      ? alreadySavedReason
      : noWords && control.matches(wordsControl)
        ? noWords
        : control.matches("[data-edit]") && canEditGroups
          ? "Text regions cannot be edited with Draw box."
          : control.matches(groupControls + ', [data-edit], [data-f="m-box"]')
            ? "Wait for the current saved Page revision before editing"
            : !canWrite
              ? "Read-only — you cannot edit this Page."
              : !url
                ? "Load the saved Page picture first."
                : "This Page editing workflow is not mounted.";
  useLayoutEffect(() => {
    for (const el of root.current?.querySelectorAll(
      '[data-rpick], [data-edit], [data-f="m-box"], ' +
        wordsControl +
        ", " +
        groupControls,
    ) ?? [])
      if (!el.matches(unavailableControls)) {
        el.removeAttribute("aria-disabled");
        el.removeAttribute("aria-description");
      }
    for (const el of root.current?.querySelectorAll(unavailableControls) ??
      []) {
      el.setAttribute("aria-disabled", "true");
      el.setAttribute("aria-description", unavailableReason(el));
      if (el.matches(addPageControl)) {
        el.setAttribute("title", alreadySavedReason);
      }
    }
  });
  function pointTo(event: SyntheticEvent) {
    const control = (event.target as Element).closest(unavailableControls);
    const frame = root.current?.getBoundingClientRect();
    if (!control || !frame) return setTip(undefined);
    const box = control.getBoundingClientRect();
    setTip({
      left: Math.max(0, Math.min(box.left - frame.left, frame.width - 160)),
      top: box.bottom - frame.top + 6,
      reason: unavailableReason(control),
    });
  }
  const values = pageWorkspaceValues({
    title,
    review: review.view,
    page: active && (displayed.confirmationPage ?? active),
    latestPage: latest,
    pictureState: active
      ? url
        ? "ready"
        : failure
          ? "unavailable"
          : "loading"
      : undefined,
    picture:
      reviewing && review.view && review.url ? (
        <ReviewRaster
          own={review.view.own}
          url={review.url}
          decisions={review.view.decisions}
          draft={review.view.draft}
          enabled={review.view.verified && !review.view.busy}
          onDraw={review.draw}
        />
      ) : !reviewing && active && url ? (
        <Raster
          page={active}
          url={url}
          groupId={groupId}
          spot={spot}
          draft={draftCaptureChanged ? undefined : boxDraft}
          drawing={canEditGroups && !spot}
          onDraw={drawBox}
        />
      ) : undefined,
    captureMessage: failure
      ? failure + (active ? " Its revision and groups are unchanged." : "")
      : active
        ? undefined
        : captureMessage,
    fit,
    paneWidth: available,
    compact,
    canWrite,
    editBusy: !canEditGroups,
    rename,
    boxDraft,
    onWords: noWords ? undefined : onSelectWords,
    onBoxStart: startBox,
    onBoxEdit: editBox,
    onBoxDestination: (id) => {
      if (canEditGroups)
        setBoxDraft((current) =>
          current && !current.editing ? { ...current, groupId: id } : current,
        );
    },
    onBoxName: (name) => {
      if (canEditGroups)
        setBoxDraft((current) =>
          current && !current.editing ? { ...current, newName: name } : current,
        );
    },
    onBoxConfirm: confirmBox,
    onBoxCancel: editBusy ? undefined : cancelBox,
    onRename: (id, name) => {
      setBoxDraft(undefined);
      setRename({ groupId: id, name });
    },
    onRenameChange: (name) =>
      setRename((current) => current && { ...current, name }),
    onRenameCancel: () => setRename(undefined),
    onMoveNew: (id, regionId) => {
      if (!canEditGroups) return;
      const name = window.prompt("Name the new highlight group")?.trim();
      if (!name) return;
      if (!validPageGroupName(name)) {
        setEditError("Enter a name (1–200 characters).");
        return;
      }
      void saveEdit({
        kind: "move_region",
        groupId: id,
        regionId,
        newGroup: { groupId: crypto.randomUUID(), name },
      });
    },
    onEdit: (edit) => void saveEdit(edit),
    selectedGroup: groupId,
    openGroups: open,
    spotlight: spot,
    paneRef: pane,
    sizerRef: sizer,
    onBack,
    onFit: setFit,
    onGroup: (id) => {
      setGroupId(id);
      if (!spot)
        setOpen((current) =>
          current.includes(id)
            ? current.filter((item) => item !== id)
            : [...current, id],
        );
      const group = active?.revision.groups.find((g) => g.id === id);
      revealRegion(
        group?.regions
          .flatMap(regionRects)
          .sort((a, b) => a.y - b.y || a.x - b.x)[0],
      );
    },
    onRegion: (id, regionId) => {
      setGroupId(id);
      setSpot(false);
      const region = active?.revision.groups
        .find((g) => g.id === id)
        ?.regions.find((r) => r.id === regionId);
      revealRegion(region && regionRects(region)[0]);
    },
    onSpotlight: () => {
      if (
        url &&
        !boxDraft &&
        active?.revision.groups.some(
          (g) => g.id === groupId && g.regions.length,
        )
      )
        setSpot((current) => !current);
    },
    onLatest: () => {
      if (
        editing.current ||
        !active ||
        !latest ||
        !hasNewerSavedPage(active, latest)
      )
        return;
      inFlight.current?.abort();
      setTarget(latest);
      setAttempt((n) => n + 1);
    },
  });
  // The lift does not expose disabled props for all review controls. Keep
  // the generated markup and truthfully disable those without a handler.
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    for (const [selector, enabled] of [
      ['[data-f="review"]', !!values.startReview],
      ['[data-f="keeprev"]', !!values.keepRev],
      ['[data-f="cancel"]', !!values.cancelBtn],
    ] as const) {
      const button = element.querySelector<HTMLButtonElement>(selector);
      if (button) button.disabled = !enabled;
    }
    for (const row of values.rvItems) {
      const elementRow = Array.from(
        element.querySelectorAll<HTMLElement>("[data-rv]"),
      ).find((node) => node.dataset.rv === row.id);
      for (const action of row.acts) {
        const button = Array.from(
          elementRow?.querySelectorAll<HTMLButtonElement>("[data-rvact]") ?? [],
        ).find((node) => node.dataset.rvact === action.k);
        if (button) button.disabled = !action.go;
      }
    }
  });
  return (
    <div
      ref={root}
      className="research-page-workspace"
      hidden={hidden}
      onPointerDownCapture={(event) => {
        const control = (event.target as Element).closest<HTMLSelectElement>(
          "select[data-move]",
        );
        if (control && !canEditGroups) {
          event.preventDefault();
          control.focus();
        }
      }}
      onClickCapture={(event) => {
        const control = (event.target as Element).closest(unavailableControls);
        if (control) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onKeyDownCapture={(event) => {
        if (event.key === "Escape" && boxDraft && !reviewing && !editBusy) {
          event.preventDefault();
          event.stopPropagation();
          cancelBox();
          return;
        }
        if (event.key === "Escape" && review.view?.draft && values.cancelBtn) {
          event.preventDefault();
          event.stopPropagation();
          review.view.onCancelDraft();
          return;
        }
        if (
          (event.target as Element).closest(unavailableControls) &&
          event.key !== "Tab"
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onPointerOver={pointTo}
      onPointerLeave={() => setTip(undefined)}
      onFocus={pointTo}
      onBlur={() => setTip(undefined)}
    >
      <LiftedPageWorkspace
        {...values}
        draftExcerpt={
          reviewing && review.view?.draft ? (
            <ReviewBoxFields
              key={review.view.draft.regionId}
              draft={review.view.draft}
              capture={review.view.own.review.capture}
              enabled={
                review.view.verified && !review.view.busy && !!review.url
              }
              onDraw={review.draw}
            />
          ) : !reviewing && active && boxDraft && canWrite ? (
            <>
              <BoxFields
                key={boxDraft.id}
                box={boxDraft.box}
                capture={boxDraft.capture}
                enabled={canEditGroups}
                label="Drawn box in native pixels"
                onDraw={(box) => {
                  if (canEditGroups)
                    setBoxDraft((current) => current && { ...current, box });
                }}
              />
              {draftNotice && <span role="alert">{draftNotice}</span>}
            </>
          ) : (
            values.draftExcerpt
          )
        }
        saveStateText={editBusy ? "Saving Page edit…" : values.saveStateText}
        saveNote={
          editError ? (
            <span role="alert">
              {editError} The displayed revision is unchanged.
            </span>
          ) : (
            values.saveNote
          )
        }
        captureMessage={
          reviewing && review.rasterError ? (
            <>
              {review.rasterError} The saved revision is unchanged.{" "}
              <button
                type="button"
                disabled={!review.view?.verified || review.view.busy}
                onClick={review.retryRaster}
              >
                Try replacement picture again
              </button>
            </>
          ) : failure && !url ? (
            <>
              {values.captureMessage}{" "}
              {retryPicture && (
                <button type="button" onClick={retrySelectedPicture}>
                  Try picture again
                </button>
              )}
            </>
          ) : (
            values.captureMessage
          )
        }
        recaptureMessage={
          switching ? (
            <>
              {values.recaptureMessage}{" "}
              <span role={failure ? "alert" : "status"}>
                {failure
                  ? "Revision " +
                    target?.head.revision +
                    ": " +
                    failure +
                    " The displayed revision is unchanged."
                  : "Loading saved revision " + target?.head.revision + "…"}
                {retryPicture && (
                  <>
                    {" "}
                    <button type="button" onClick={retrySelectedPicture}>
                      Try picture again
                    </button>
                  </>
                )}
              </span>
            </>
          ) : (
            values.recaptureMessage
          )
        }
      />
      {(review.readError || review.writeError || review.busy) && (
        <div
          className="research-page-review-status"
          role={review.busy ? "status" : "alert"}
        >
          {review.busy ? (
            "Updating recapture review…"
          ) : (
            <>
              {review.writeError ?? review.readError}{" "}
              {review.frozen ? (
                <button type="button" onClick={review.retryWrite}>
                  Retry {review.frozen.action === "save" ? "save" : "discard"}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    review.retryRead();
                    onRefresh();
                  }}
                >
                  Refresh review
                </button>
              )}
            </>
          )}
        </div>
      )}
      {editError && !values.savedOn && (
        <p role="alert">{editError} The displayed revision is unchanged.</p>
      )}
      {tip && (
        <span
          role="tooltip"
          className="not-available-tip"
          style={{ left: tip.left, top: tip.top }}
        >
          {tip.reason}
        </span>
      )}
    </div>
  );
}
