import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  cancelOwnPageReview,
  matchesReviewRaster,
  readOwnPageReview,
  reviewRasterPath,
  sameDisplayedHead,
  saveOwnPageReview,
  validReviewBox,
  type DisplayPage,
  type OwnPageReview,
  type ReviewDecision,
} from "./page-workspace-data.ts";
import {
  confirmReviewDraft,
  reviewDecisionState,
  setReviewDecision,
  type ReviewBox,
  type ReviewDecisions,
  type ReviewDraft,
} from "./page-review-decisions.ts";
import {
  ResearchRequestError,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";
import { researchError, startResearchRead } from "./research-refresh.ts";

type Session = {
  own: OwnPageReview;
  entered: boolean;
  verified: boolean;
  decisions: ReviewDecisions;
  draft?: ReviewDraft | undefined;
};
type Write =
  | { action: "cancel" }
  | {
      action: "save";
      decisions: readonly ReviewDecision[];
      key: string;
    };

const refused = (error: unknown) =>
  error instanceof ResearchScopeError ||
  (error instanceof ResearchRequestError &&
    [401, 403, 404, 409].includes(error.status));

export function usePageReview({
  page,
  latest,
  request,
  actor,
  sourceVersion,
  canWrite,
  refresh,
  onSaved,
  onRefresh,
  onNext,
}: {
  page: DisplayPage | null;
  latest: DisplayPage | null;
  request: ResearchRequest;
  actor?: string | undefined;
  sourceVersion: number;
  canWrite: boolean;
  refresh: number;
  onSaved(page: DisplayPage): void;
  onRefresh(): void;
  onNext(regionId: string | undefined): void;
}) {
  const eligible =
    canWrite && !!page && !!latest && sameDisplayedHead(page, latest);
  // The pinned page is stable across ordinary head polls. A new request,
  // actor, source version, or head invalidates the whole review session.
  const scope = useMemo(
    () =>
      eligible && page ? { page, request, actor, sourceVersion } : undefined,
    [eligible, page, request, actor, sourceVersion],
  );
  const currentScope = useRef(scope);
  const [owned, setOwned] = useState<{
    scope: typeof scope;
    session: Session;
  }>();
  const session = scope && owned?.scope === scope ? owned.session : undefined;
  const sessionRef = useRef(session);
  const [readError, setReadError] = useState<string>();
  const [writeError, setWriteError] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [rasterRetry, setRasterRetry] = useState(0);
  const [raster, setRaster] = useState<{ own: OwnPageReview; url: string }>();
  const [rasterError, setRasterError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [frozen, setFrozen] = useState<Write>();
  const writeRef = useRef<AbortController | undefined>(undefined);
  const frozenRef = useRef<Write | undefined>(undefined);
  const consumed = useRef(new Set<string>());
  const callbacks = useRef({ onSaved, onRefresh, onNext });

  useLayoutEffect(() => {
    callbacks.current = { onSaved, onRefresh, onNext };
    sessionRef.current = session;
  });
  useLayoutEffect(() => {
    currentScope.current = scope;
    sessionRef.current = undefined;
    setOwned(undefined);
    setReadError(undefined);
    setWriteError(undefined);
    setRaster(undefined);
    setRasterError(undefined);
    setBusy(false);
    setFrozen(undefined);
    frozenRef.current = undefined;
    consumed.current.clear();
    return () => {
      currentScope.current = undefined;
      writeRef.current?.abort();
      writeRef.current = undefined;
      sessionRef.current = undefined;
    };
  }, [scope]);

  function publish(next: Session | undefined) {
    if (!scope || currentScope.current !== scope) return;
    sessionRef.current = next;
    setOwned(next ? { scope, session: next } : undefined);
  }

  useEffect(() => {
    if (!scope) return;
    const reader = startResearchRead(
      (signal) => readOwnPageReview(scope.request, scope.page, signal),
      true,
      (own) => {
        if (
          currentScope.current !== scope ||
          writeRef.current ||
          frozenRef.current
        )
          return;
        setReadError(undefined);
        if (!own || consumed.current.has(own.reviewId)) {
          publish(undefined);
          return;
        }
        if (own.expectedSourceVersion !== scope.sourceVersion) {
          publish(undefined);
          setReadError(
            "The recapture review no longer matches the source version.",
          );
          return;
        }
        const previous = sessionRef.current;
        if (previous && JSON.stringify(previous.own) === JSON.stringify(own)) {
          publish(
            previous.verified ? previous : { ...previous, verified: true },
          );
        } else {
          setWriteError(undefined);
          publish({
            own,
            entered: false,
            verified: true,
            decisions: new Map(),
          });
        }
      },
      (error) => {
        if (currentScope.current !== scope) return;
        // A transport failure or consumed-row race during a POST must not
        // change its frozen payload. An explicit authorization refusal,
        // however, must immediately remove the protected review picture.
        if (
          error instanceof ResearchRequestError &&
          [401, 403].includes(error.status)
        ) {
          writeRef.current?.abort();
          writeRef.current = undefined;
          frozenRef.current = undefined;
          setFrozen(undefined);
          setBusy(false);
          setWriteError(undefined);
          publish(undefined);
          setReadError(
            researchError(error, "Access to the recapture review was refused."),
          );
          return;
        }
        if (writeRef.current || frozenRef.current) return;
        const previous = sessionRef.current;
        publish(
          !refused(error) && previous
            ? { ...previous, verified: false }
            : undefined,
        );
        setReadError(
          researchError(error, "The recapture review could not be loaded."),
        );
      },
      { document, window, now: () => performance.now() },
    );
    return () => reader.stop();
    // publish closes over only the immutable scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, refresh, retry]);

  const own = session?.entered ? session.own : undefined;
  useEffect(() => {
    if (!scope || !own) return;
    const controller = new AbortController();
    let candidate: string | undefined;
    setRasterError(undefined);
    void (async () => {
      try {
        const response = await scope.request(reviewRasterPath(own), {
          signal: controller.signal,
          cache: "no-store",
        });
        controller.signal.throwIfAborted();
        if ([401, 403, 404].includes(response.status))
          throw new ResearchRequestError(
            response.status,
            "Access to the replacement picture was refused.",
          );
        if (
          !response.ok ||
          !response.headers.get("content-type")?.match(/^image\/png(?:;|$)/u)
        )
          throw new Error("The replacement picture could not be loaded.");
        const blob = await response.blob();
        controller.signal.throwIfAborted();
        const digest = new Uint8Array(
          await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()),
        );
        const hex = Array.from(digest, (n) =>
          n.toString(16).padStart(2, "0"),
        ).join("");
        if ("sha256:" + hex !== own.review.capture.rasterDigest)
          throw new Error(
            "The replacement picture does not match its capture digest.",
          );
        controller.signal.throwIfAborted();
        candidate = URL.createObjectURL(blob);
        const image = new Image();
        image.src = candidate;
        await image.decode();
        controller.signal.throwIfAborted();
        if (!matchesReviewRaster(own, image.naturalWidth, image.naturalHeight))
          throw new Error(
            "The replacement picture dimensions do not match its capture.",
          );
        if (currentScope.current === scope && sessionRef.current?.own === own)
          setRaster({ own, url: candidate });
      } catch (error) {
        if (controller.signal.aborted || currentScope.current !== scope) return;
        setRasterError(
          researchError(
            error,
            "The replacement picture could not be displayed.",
          ),
        );
        if (refused(error)) {
          publish(undefined);
          setReadError(
            "The replacement review is no longer available. Refresh the saved Page.",
          );
        }
      }
    })();
    return () => {
      controller.abort();
      if (candidate) URL.revokeObjectURL(candidate);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, own, rasterRetry]);

  const url = own && raster?.own === own ? raster.url : undefined;
  const earlier = page?.revision.groups.flatMap((g) => g.regions) ?? [];
  const actionable = () => {
    const current = sessionRef.current;
    return scope &&
      currentScope.current === scope &&
      current?.verified &&
      !writeRef.current &&
      !frozenRef.current
      ? current
      : undefined;
  };
  const decidable = () => {
    const current = actionable();
    return current?.entered && url && raster?.own === current.own
      ? current
      : undefined;
  };

  async function write(operation: Write, current: Session) {
    if (
      !scope ||
      currentScope.current !== scope ||
      writeRef.current ||
      sessionRef.current !== current ||
      !current.verified ||
      !current.entered
    )
      return;
    const controller = new AbortController();
    writeRef.current = controller;
    frozenRef.current = operation;
    setFrozen(operation);
    setBusy(true);
    setWriteError(undefined);
    // Check the scope again after digest computation, before dispatching POST.
    const scopedRequest: ResearchRequest = (path, init, target) => {
      controller.signal.throwIfAborted();
      return scope.request(
        path,
        { ...init, signal: controller.signal },
        target,
      );
    };
    try {
      const saved =
        operation.action === "save"
          ? await saveOwnPageReview(
              scopedRequest,
              scope.page,
              current.own,
              operation.decisions,
              operation.key,
            )
          : (await cancelOwnPageReview(scopedRequest, scope.page, current.own),
            undefined);
      if (controller.signal.aborted || currentScope.current !== scope) return;
      consumed.current.add(current.own.reviewId);
      frozenRef.current = undefined;
      setFrozen(undefined);
      publish(undefined);
      if (saved) callbacks.current.onSaved(saved);
      callbacks.current.onRefresh();
      setRetry((n) => n + 1);
    } catch (error) {
      if (controller.signal.aborted || currentScope.current !== scope) return;
      setWriteError(
        researchError(error, "The recapture operation could not be confirmed."),
      );
      // Definitive access or conflict refusal: drop the draft and re-read. A
      // lost/malformed response may have committed; only retry identical bytes.
      if (
        error instanceof ResearchRequestError &&
        [400, 401, 403, 404, 409, 422].includes(error.status)
      ) {
        frozenRef.current = undefined;
        setFrozen(undefined);
        publish(undefined);
        callbacks.current.onRefresh();
        setRetry((n) => n + 1);
      }
    } finally {
      if (writeRef.current === controller) {
        writeRef.current = undefined;
        setBusy(false);
      }
    }
  }

  const view = session && {
    own: session.own,
    entered: session.entered,
    verified: session.verified,
    replacementState: url
      ? ("ready" as const)
      : rasterError
        ? ("unavailable" as const)
        : ("loading" as const),
    busy: busy || !!frozen,
    decisions: session.decisions,
    draft: session.draft,
    onStart: () => {
      const current = actionable();
      if (current && !current.entered) publish({ ...current, entered: true });
    },
    onRemove: (regionId: string, next: string | undefined) => {
      const current = decidable();
      if (!current) return;
      const decisions = setReviewDecision(current.own, current.decisions, {
        regionId,
        decision: "remove",
      });
      if (decisions === current.decisions) return;
      publish({ ...current, decisions, draft: undefined });
      callbacks.current.onNext(next);
    },
    onRedraw: (regionId: string) => {
      const current = decidable();
      if (current?.own.review.regions.some((r) => r.regionId === regionId))
        publish({ ...current, draft: { regionId } });
    },
    onConfirmDraft: () => {
      const current = decidable();
      if (!current?.draft) return;
      const decisions = confirmReviewDraft(
        current.own,
        current.decisions,
        current.draft,
      );
      if (decisions === current.decisions) return;
      const next = reviewDecisionState(
        current.own,
        earlier,
        decisions,
        current.draft.regionId,
      ).nextRegionId;
      publish({ ...current, decisions, draft: undefined });
      callbacks.current.onNext(next);
    },
    onCancelDraft: () => {
      const current = actionable();
      if (current?.draft) publish({ ...current, draft: undefined });
    },
    onSave: () => {
      const current = decidable();
      if (!current || current.draft) return;
      const state = reviewDecisionState(
        current.own,
        earlier,
        current.decisions,
      );
      if (state.complete)
        void write(
          {
            action: "save",
            decisions: structuredClone(state.decisions),
            key: crypto.randomUUID(),
          },
          current,
        );
    },
    onDiscard: () => {
      const current = actionable();
      if (current?.entered) void write({ action: "cancel" }, current);
    },
  };
  return {
    view,
    url,
    readError,
    rasterError,
    writeError,
    busy,
    frozen,
    retryRead: () => {
      setWriteError(undefined);
      setRetry((n) => n + 1);
    },
    retryRaster: () => {
      if (!actionable()) return;
      setRaster(undefined);
      setRasterRetry((n) => n + 1);
    },
    retryWrite: () => {
      const current = sessionRef.current;
      if (current && frozenRef.current) void write(frozenRef.current, current);
    },
    draw: (regionId: string, box: ReviewBox | undefined) => {
      const current = decidable();
      if (
        current?.draft?.regionId === regionId &&
        (!box || validReviewBox(box, current.own.review.capture))
      )
        publish({ ...current, draft: { regionId, ...(box ? { box } : {}) } });
    },
  };
}
