import {
  SourceReasonResponseSchema,
  UpdateSourceReasonRequestSchema,
  type SourceReasonResponse,
  type LibrarySource,
} from "@research-video/contracts";
import { articleIdentity } from "@research-video/db-cloud/article-identity";
import { ProjectDraftContext } from "./project-expiry-drafts.tsx";
import {
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchRequestError,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";

function reasonPath(projectId: string, sourceId: string) {
  return (
    projectPath(projectId) +
    "/sources/" +
    encodeURIComponent(sourceId) +
    "/reason"
  );
}

function verifyReason(
  receipt: SourceReasonResponse,
  projectId: string,
  sourceId: string,
) {
  if (receipt.projectId !== projectId || receipt.sourceId !== sourceId)
    throw new ResearchScopeError("Why note belongs to another source.");
  return receipt;
}

export async function readSourceReason(
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
  signal: AbortSignal,
) {
  return verifyReason(
    await readResearch(
      request,
      reasonPath(projectId, sourceId),
      SourceReasonResponseSchema,
      { signal },
    ),
    projectId,
    sourceId,
  );
}

export async function saveSourceReason(
  request: ResearchRequest,
  base: SourceReasonResponse,
  draft: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const body = UpdateSourceReasonRequestSchema.parse({
    reason: draft,
    expectedReasonVersion: base.reasonVersion,
  });
  const result = verifyReason(
    await readResearch(
      request,
      reasonPath(base.projectId, base.sourceId),
      SourceReasonResponseSchema,
      { ...jsonWrite("PATCH", body), signal },
    ),
    base.projectId,
    base.sourceId,
  );
  signal.throwIfAborted();
  const expected =
    base.reasonVersion + (body.reason === (base.reason?.text ?? "") ? 0 : 1);
  if (
    result.reasonVersion !== expected ||
    (result.reason?.text ?? "") !== body.reason
  )
    throw new ResearchScopeError("The saved Why note did not match this edit.");
  return result;
}

/** Source creation receipts must identify the actual intended article, not just a project. */
export function verifyAddedWebPage(
  source: LibrarySource,
  projectId: string,
  url: string,
) {
  const locators = [
    source.bibliography.url?.value,
    "submittedUrl" in source.details ? source.details.submittedUrl : undefined,
  ];
  if (
    source.projectId !== projectId ||
    source.kind !== "web_page" ||
    !locators.some(
      (locator) => locator && articleIdentity(locator) === articleIdentity(url),
    )
  )
    throw new ResearchScopeError(
      "The added source does not match this web page.",
    );
  return source;
}

export type PendingSourceReason = {
  draft: string;
  error: string;
  reasonVersion?: number | undefined;
};

/** Only called after explicit Add and a verified, exact source receipt.
 * An existing different note is never overwritten as part of adding a source. */
export async function attachSourceReason(
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
  draft: string,
  signal: AbortSignal,
): Promise<PendingSourceReason | undefined> {
  const text = draft.trim();
  if (!text) return;
  signal.throwIfAborted();
  try {
    UpdateSourceReasonRequestSchema.parse({
      reason: text,
      expectedReasonVersion: 0,
    });
    const base = await readSourceReason(request, projectId, sourceId, signal);
    if (base.reason?.text === text) return;
    if (base.reason)
      return {
        draft: text,
        error:
          "This source already has a shared Why note. Review it before replacing it.",
      };
    await saveSourceReason(request, base, text, signal);
  } catch (error) {
    signal.throwIfAborted();
    return {
      draft: text,
      error:
        error instanceof Error
          ? error.message
          : "The Why note could not be saved.",
    };
  }
}

export type ReasonHeadState = {
  open: boolean;
  editing: boolean;
  draft: string;
  over: boolean;
};

type Snapshot = ReasonHeadState & {
  reasonVersion: number | undefined;
  confirmed?: SourceReasonResponse | undefined;
  busy: boolean;
  error: string;
  needsReload: boolean;
};

/** One controller per exact request/project/source/permission scope. */
export class SourceReasonController {
  private state: Snapshot;
  private listeners = new Set<() => void>();
  private operation: AbortController | undefined;
  private active = true;
  constructor(
    private request: ResearchRequest,
    private projectId: string,
    private sourceId: string,
    readonly canWrite: boolean,
    pending?: PendingSourceReason,
    private onSaved?: () => void,
    private onResolved?: () => void,
  ) {
    this.state = {
      open: Boolean(pending),
      editing: Boolean(pending),
      reasonVersion: pending?.reasonVersion,
      draft: pending?.draft ?? "",
      over: false,
      busy: false,
      error: pending?.error ?? "",
      needsReload: false,
    };
  }
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private set(next: Partial<Snapshot>) {
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) listener();
  }
  dispose = () => {
    this.active = false;
    this.operation?.abort();
    this.operation = undefined;
  };
  load = async () => {
    this.active = true;
    if (this.operation) return;
    const op = new AbortController();
    this.operation = op;
    this.set({ busy: true });
    try {
      const confirmed = await readSourceReason(
        this.request,
        this.projectId,
        this.sourceId,
        op.signal,
      );
      if (this.operation !== op || op.signal.aborted) return;
      // Only an explicit Reload shared note advances a returning stale draft.
      const stale =
        this.state.editing &&
        !this.state.needsReload &&
        this.state.reasonVersion !== undefined &&
        this.state.reasonVersion !== confirmed.reasonVersion;
      this.set({
        confirmed,
        reasonVersion: stale
          ? this.state.reasonVersion
          : confirmed.reasonVersion,
        needsReload: stale,
        ...(this.state.editing
          ? {
              error: this.state.needsReload
                ? "Review the current shared note before saving your draft."
                : this.state.error,
            }
          : {
              draft: confirmed.reason?.text ?? "",
              editing: this.state.open && this.canWrite && !confirmed.reason,
              error: "",
            }),
      });
    } catch (error) {
      if (this.operation !== op || op.signal.aborted) return;
      this.set({
        confirmed: undefined,
        needsReload: true,
        error:
          error instanceof Error
            ? error.message
            : "Unable to read the Why note.",
      });
    } finally {
      if (this.operation === op) {
        this.operation = undefined;
        this.set({ busy: false });
      }
    }
  };
  toggle = () => {
    if (!this.active || this.state.busy) return;
    if (this.state.open) {
      this.escape();
      return;
    }
    this.set({
      open: true,
      editing:
        this.canWrite && !!this.state.confirmed && !this.state.confirmed.reason,
      draft: this.state.confirmed?.reason?.text ?? "",
      over: false,
    });
  };
  edit = () => {
    if (
      !this.active ||
      !this.canWrite ||
      this.state.busy ||
      !this.state.confirmed ||
      this.state.needsReload
    )
      return;
    this.set({
      open: true,
      editing: true,
      draft: this.state.confirmed.reason?.text ?? "",
      over: false,
      error: "",
    });
  };
  change = (value: string) => {
    if (
      !this.active ||
      !this.canWrite ||
      !this.state.editing ||
      this.state.busy
    )
      return;
    this.set({ draft: value.slice(0, 200), over: value.length > 200 });
  };
  // Escape is not permission to discard an unsaved Add or edit draft. An
  // untouched box has nothing to lose, so it closes (#914).
  escape = () => {
    const { confirmed, draft, editing, over } = this.state;
    const untouched =
      !!confirmed && !over && draft === (confirmed.reason?.text ?? "");
    if (!editing || untouched) this.cancel();
  };
  cancel = () => {
    if (!this.active || this.state.busy) return;
    this.set({
      open: false,
      editing: false,
      draft: this.state.confirmed?.reason?.text ?? "",
      over: false,
      error: "",
    });
    this.onResolved?.();
  };
  save = async () => {
    const { confirmed, draft, editing, needsReload } = this.state;
    if (
      !this.active ||
      !this.canWrite ||
      !confirmed ||
      !editing ||
      needsReload ||
      this.operation
    )
      return;
    const op = new AbortController();
    this.operation = op;
    this.set({ busy: true, error: "" });
    try {
      const receipt = await saveSourceReason(
        this.request,
        confirmed,
        draft,
        op.signal,
      );
      if (this.operation !== op || op.signal.aborted) return;
      this.set({
        confirmed: receipt,
        reasonVersion: receipt.reasonVersion,
        editing: false,
        open: !!receipt.reason,
        draft: receipt.reason?.text ?? "",
        over: false,
      });
      this.onSaved?.();
      this.onResolved?.();
    } catch (error) {
      if (this.operation !== op || op.signal.aborted) return;
      const refused =
        error instanceof ResearchScopeError ||
        (error instanceof ResearchRequestError &&
          [401, 403, 404].includes(error.status));
      this.set({
        ...(refused ? { confirmed: undefined } : {}),
        needsReload: true,
        error:
          error instanceof Error
            ? error.message
            : "Unable to save the Why note.",
      });
    } finally {
      if (this.operation === op) {
        this.operation = undefined;
        this.set({ busy: false });
      }
    }
  };
}

export function useSourceReason(
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
  canWrite: boolean,
  pending?: PendingSourceReason,
  onSaved?: () => void,
  onResolved?: () => void,
) {
  const registry = useContext(ProjectDraftContext);
  const key = `why:${projectId}:${sourceId}`;
  const callbacks = useRef({ onSaved, onResolved });
  callbacks.current = { onSaved, onResolved };
  const controller = useMemo(
    () =>
      new SourceReasonController(
        request,
        projectId,
        sourceId,
        canWrite,
        (canWrite && registry?.peek<PendingSourceReason>(key)?.value) ||
          pending,
        () => callbacks.current.onSaved?.(),
        () => {
          if (pending) callbacks.current.onResolved?.();
        },
      ),
    [request, projectId, sourceId, canWrite, pending, registry, key],
  );
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.snapshot,
    controller.snapshot,
  );
  useLayoutEffect(() => {
    if (!canWrite || !registry) return;
    registry.consume(key);
    if (
      state.editing &&
      (!state.confirmed || state.draft !== (state.confirmed.reason?.text ?? ""))
    )
      return registry.bind(
        key,
        {
          draft: state.draft,
          reasonVersion: state.reasonVersion,
          error: "Review the current shared note before saving your draft.",
        },
        "Source reason",
      );
  }, [registry, key, canWrite, state]);
  useLayoutEffect(() => {
    void controller.load();
    return controller.dispose;
  }, [controller]);
  return { controller, state };
}
export type SourceReasonHead = ReturnType<typeof useSourceReason>;
