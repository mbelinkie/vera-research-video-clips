import { offReason, viewerReason, waitReason } from "./off-reason.ts";
import { useExpiryField } from "./project-expiry-drafts.tsx";
import {
  useLayoutEffect,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  BatchInputListSchema,
  BatchOptionsSchema,
  type BatchPreflightItem,
  type BatchPreflightResponse,
  type SourceSearchCandidate,
  type CloudTranslationConsent,
  type ProjectProviderConsent,
  type CreateTranscriptionBatchResponse,
  type TranscriptionExecutionPolicy,
} from "@research-video/contracts";
import { PaidEstimateLine, reviewPaidStart } from "./paid-estimate.tsx";
import {
  extractCsvInputs,
  MAX_CSV_BYTES,
  parseCsvImport,
  type CsvImportDocument,
} from "./csv-import.ts";
import {
  bulkInputs,
  bulkAdmissionAction,
  createBulkSources,
  isDefiniteBulkQuotaRefusal,
  preflightBulkSources,
  preflightSearchPicks,
  searchReviewStatus,
  searchReviewAddable,
  searchReviewName,
  canReturnToSearch,
} from "./source-bulk-intake.ts";
import type { ResearchRequest } from "./research-library-data.ts";
import { videoLength } from "./youtube-search-state.ts";

export type BulkIntakePolicy = {
  transcriptionExecutionPolicy?: TranscriptionExecutionPolicy;
  transcriptionConsent?: ProjectProviderConsent;
  translationConsent?: CloudTranslationConsent;
  providerSelector?: ReactNode;
};

/** What a person can change on Check and add, kept while Add a source is open. */
export type SearchReviewDraft = {
  /** Unset until renamed, so the name follows the latest search. */
  name?: string;
  sourcePolicy: string;
  worker: string;
  priority: string;
  showOptions: boolean;
};

export const defaultSearchReviewDraft: SearchReviewDraft = {
  sourcePolicy: "prefer-existing",
  worker: "local",
  priority: "normal",
  showOptions: false,
};

export function SourceBulkIntakePanel({
  request,
  projectId,
  canWrite,
  initialInputs,
  policy,
  onDraftChange,
  onClose,
  onCreated,
  singleReasonDraft,
  openDirectVideo = false,
  searchOrigin,
}: {
  request: ResearchRequest;
  projectId: string;
  canWrite: boolean;
  initialInputs: string;
  policy?: BulkIntakePolicy;
  onDraftChange?(text: string): void;
  onClose(): void;
  onCreated(
    response: CreateTranscriptionBatchResponse,
    signal: AbortSignal,
    confirmedInputs: readonly string[],
  ): void | Promise<void>;
  /** A Why draft belongs to this one confirmed input, not to a batch. */
  singleReasonDraft?: string | undefined;
  openDirectVideo?: boolean;
  searchOrigin?: {
    query: string;
    picks: readonly SourceSearchCandidate[];
    draft?: SearchReviewDraft;
    onDraft?(draft: SearchReviewDraft): void;
    onBack(): void;
  };
}) {
  const [text, setText] = useExpiryField(
    "bulk-intake:text",
    initialInputs,
    canWrite && !searchOrigin,
    "Bulk source inputs",
  );
  const [draft, setDraft] = useExpiryField(
    "bulk-intake:options",
    searchOrigin?.draft ?? defaultSearchReviewDraft,
    canWrite,
    "Batch options",
  );
  const { sourcePolicy, worker, priority, showOptions } = draft;
  const name =
    draft.name ??
    (searchOrigin ? searchReviewName(searchOrigin.query) : "Research batch");
  function edit(change: Partial<SearchReviewDraft>) {
    const next = { ...draft, ...change };
    setDraft(next);
    searchOrigin?.onDraft?.(next);
  }
  const [csv, setCsv] = useState<CsvImportDocument>();
  const [column, setColumn] = useState("");
  const [busy, setBusy] = useState<
    "preflight" | "create" | "handoff" | "csv"
  >();
  const [admission, setAdmission] = useState<{
    key: object;
    receipt: CreateTranscriptionBatchResponse;
    inputs: readonly string[];
  }>();
  const [message, setMessage] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const attemptedReview = useRef<object | undefined>(undefined);
  const backRef = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState<{
    key: object;
    result: BatchPreflightResponse;
    items: readonly BatchPreflightItem[];
    inputs: string[];
  }>();
  const inputs = useMemo(() => bulkInputs(text), [text]);
  const options = BatchOptionsSchema.parse({
    sourcePolicy,
    executionLocation: worker,
    priority,
    transcriptionExecutionPolicy: policy?.transcriptionExecutionPolicy,
    transcriptionConsent: policy?.transcriptionConsent,
    translationConsent: policy?.translationConsent,
  });
  const optionsKey = JSON.stringify(options);
  const key = useMemo(
    () => ({}),
    [request, projectId, canWrite, text, optionsKey],
  );
  const current = useRef(key);
  current.current = key;
  const operation = useRef<AbortController | undefined>(undefined);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    (searchOrigin ? backRef.current : inputRef.current)?.focus();
    return () => operation.current?.abort();
  }, []);
  useLayoutEffect(() => {
    operation.current?.abort();
    operation.current = undefined;
    attemptedReview.current = undefined;
    setBusy(undefined);
    setReview(undefined);
  }, [request, projectId, canWrite]);
  const nextAction = bulkAdmissionAction(admission, key);
  const checked = review?.key === key ? review : undefined;
  const reviewed = checked?.result;
  const paidStart =
    reviewed && reviewPaidStart(reviewed, options.transcriptionExecutionPolicy);
  const eligible = Boolean(paidStart?.canStart);
  const validInputs = BatchInputListSchema.safeParse(inputs).success;
  const canRetryOpen = Boolean(
    singleReasonDraft || (openDirectVideo && inputs.length === 1),
  );
  const validName = name.trim().length > 0 && name.trim().length <= 160;
  function changeText(next: string) {
    if (singleReasonDraft || searchOrigin) return;
    setText(next);
    setReview(undefined);
    onDraftChange?.(next);
  }
  async function perform(action: "preflight" | "create" | "handoff") {
    if (!canWrite || operation.current || uncertain) return;
    if (
      action === "handoff"
        ? nextAction !== "handoff"
        : nextAction !== "create" || !validInputs
    )
      return;
    if (
      action === "create" &&
      (!checked ||
        !eligible ||
        !validName ||
        (searchOrigin && !searchReviewAddable(checked.items)))
    )
      return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(action);
    setMessage("");
    let accepted = action === "handoff";
    try {
      if (action === "handoff" && admission) {
        controller.signal.throwIfAborted();
        if (current.current === key)
          await onCreated(
            admission.receipt,
            controller.signal,
            admission.inputs,
          );
      } else if (action === "preflight") {
        setReview(undefined);
        const check = searchOrigin
          ? await preflightSearchPicks(
              request,
              projectId,
              inputs,
              options,
              controller.signal,
            )
          : await preflightBulkSources(
              request,
              projectId,
              inputs,
              options,
              controller.signal,
            ).then((result) => ({ result, items: result.items, inputs }));
        if (!controller.signal.aborted && current.current === key)
          setReview({ key, ...check });
      } else if (checked) {
        const receipt = await createBulkSources(
          request,
          projectId,
          name,
          checked.inputs,
          options,
          checked.result,
          controller.signal,
        );
        if (!controller.signal.aborted && current.current === key) {
          accepted = true;
          const confirmedInputs = [...checked.inputs];
          setAdmission({ key, receipt, inputs: confirmedInputs });
          setReview(undefined);
          onDraftChange?.("");
          await onCreated(receipt, controller.signal, confirmedInputs);
        }
      }
    } catch (error) {
      if (!controller.signal.aborted && current.current === key) {
        const detail =
          error instanceof Error ? error.message : "Unable to prepare sources.";
        setMessage(
          accepted
            ? `Batch created. ${detail} ${singleReasonDraft ? "Retry linking the Why note" : "Retry opening the source"} without creating another batch.`
            : detail,
        );
        // Named batch creation is not server-idempotent. A lost receipt must
        // not be retried automatically or via the same confirmation.
        if (
          action === "create" &&
          !accepted &&
          !isDefiniteBulkQuotaRefusal(error)
        ) {
          setUncertain(true);
          setReview(undefined);
        }
      }
    } finally {
      if (operation.current === controller) {
        operation.current = undefined;
        setBusy(undefined);
      }
    }
  }
  async function loadCsv(file: File | undefined) {
    if (
      !file ||
      !canWrite ||
      operation.current ||
      uncertain ||
      admission ||
      singleReasonDraft ||
      searchOrigin
    )
      return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy("csv");
    setMessage("");
    try {
      if (file.size > MAX_CSV_BYTES)
        throw new Error("CSV files must be 2 MB or smaller.");
      const document = await parseCsvImport(await file.text());
      if (!controller.signal.aborted && current.current === key) {
        setCsv(document);
        setColumn(
          document.suggestedColumnIndex === undefined
            ? ""
            : String(document.suggestedColumnIndex),
        );
      }
    } catch (error) {
      if (!controller.signal.aborted && current.current === key) {
        setCsv(undefined);
        setMessage(
          error instanceof Error ? error.message : "Unable to read CSV.",
        );
      }
    } finally {
      if (operation.current === controller) {
        operation.current = undefined;
        setBusy(undefined);
      }
    }
  }
  const disabled =
    !canWrite || Boolean(busy) || uncertain || Boolean(admission);
  // A changed option set invalidates the old review; check exactly once per
  // key, with explicit retry on failure. Back/unmount aborts a pending check.
  useEffect(() => {
    if (
      !searchOrigin ||
      !canWrite ||
      !validInputs ||
      busy ||
      leaving ||
      uncertain ||
      admission ||
      attemptedReview.current === key
    )
      return;
    // StrictMode disposes its first effect before the microtask runs.
    let disposed = false;
    queueMicrotask(() => {
      if (
        disposed ||
        current.current !== key ||
        operation.current ||
        attemptedReview.current === key
      )
        return;
      attemptedReview.current = key;
      void perform("preflight");
    });
    return () => {
      disposed = true;
    };
  }, [
    searchOrigin,
    key,
    canWrite,
    validInputs,
    busy,
    leaving,
    uncertain,
    admission,
  ]);
  const backAllowed = canReturnToSearch(busy, uncertain, !!admission);
  const closeAllowed = busy !== "create" && busy !== "handoff";
  const addable = checked ? searchReviewAddable(checked.items) : 0;
  function requestClose() {
    if (!closeAllowed) return;
    if (searchOrigin && canWrite) setLeaving(true);
    else onClose();
  }
  return (
    <div
      className="research-bulk-overlay"
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          (searchOrigin ||
            busy === "create" ||
            busy === "handoff" ||
            (admission && singleReasonDraft))
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (searchOrigin && closeAllowed) {
            if (leaving) setLeaving(false);
            else requestClose();
          }
        }
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="research-bulk-title"
        className={
          "research-bulk-panel" + (searchOrigin ? " youtube-check-panel" : "")
        }
      >
        {searchOrigin ? (
          <div className="yt-check-header">
            <button
              ref={backRef}
              type="button"
              data-f="yt-back"
              disabled={!backAllowed || leaving || !canWrite}
              onClick={searchOrigin.onBack}
            >
              ← Back to search
            </button>
            <h3 id="research-bulk-title">Check and add</h3>
          </div>
        ) : (
          <h3 id="research-bulk-title">Add a source — Bulk add</h3>
        )}
        <fieldset disabled={disabled || leaving}>
          <label>
            {searchOrigin ? "Name for this group" : "Batch name"}
            <input
              value={name}
              maxLength={160}
              onChange={(event) => edit({ name: event.target.value })}
            />
          </label>
          {!searchOrigin && (
            <>
              <label>
                YouTube URLs or video IDs, one per line
                <textarea
                  ref={inputRef}
                  rows={5}
                  value={text}
                  readOnly={!!singleReasonDraft}
                  onChange={(event) => changeText(event.target.value)}
                />
              </label>
              <label>
                Import CSV
                <input
                  type="file"
                  disabled={!!singleReasonDraft}
                  accept=".csv,text/csv"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    void loadCsv(file);
                  }}
                />
              </label>
              {csv && (
                <div className="action-row">
                  <label>
                    YouTube URL column
                    <select
                      value={column}
                      onChange={(event) => setColumn(event.target.value)}
                    >
                      <option value="">Choose a column</option>
                      {csv.columns.map((label, index) => (
                        <option key={index} value={index}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    disabled={column === ""}
                    onClick={() => {
                      try {
                        changeText(
                          extractCsvInputs(csv, Number(column)).inputs.join(
                            "\n",
                          ),
                        );
                        setMessage("");
                      } catch (error) {
                        setMessage(
                          error instanceof Error
                            ? error.message
                            : "Unable to apply CSV.",
                        );
                      }
                    }}
                  >
                    Use CSV values
                  </button>
                </div>
              )}
            </>
          )}
          {searchOrigin && checked && (
            <div
              role="list"
              aria-label="Videos to add"
              className="yt-check-list"
            >
              {[...checked.items]
                .sort((a, b) => a.inputIndex - b.inputIndex)
                .map((item) => {
                  const pick = searchOrigin.picks[item.inputIndex];
                  const status = searchReviewStatus(item);
                  return (
                    <div
                      role="listitem"
                      className="yt-check-row"
                      key={item.inputIndex}
                    >
                      {pick?.thumbnailUrl ? (
                        <img src={pick.thumbnailUrl} alt="" />
                      ) : (
                        <span
                          className="yt-check-thumbnail"
                          aria-hidden="true"
                        />
                      )}
                      <div>
                        <strong>
                          {item.title ?? pick?.title ?? item.input}
                        </strong>
                        <span>
                          {[
                            item.channel ?? pick?.creator,
                            (item.durationMs ?? pick?.durationMs) !== undefined
                              ? videoLength(
                                  (item.durationMs ?? pick?.durationMs)!,
                                )
                              : undefined,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </div>
                      <div>
                        <strong data-tone={status.tone}>{status.label}</strong>
                        <span>{status.detail}</span>
                      </div>
                    </div>
                  );
                })}
            </div>
          )}
          {searchOrigin && (
            <button
              type="button"
              data-f="yt-options"
              aria-expanded={showOptions}
              className="yt-check-options"
              onClick={() => edit({ showOptions: !showOptions })}
            >
              {showOptions ? "Hide options" : "Options"}
            </button>
          )}
          {(!searchOrigin || showOptions) && (
            <>
              <div className="option-grid">
                <label>
                  Source policy
                  <select
                    value={sourcePolicy}
                    onChange={(event) =>
                      edit({ sourcePolicy: event.target.value })
                    }
                  >
                    <option value="prefer-existing">Prefer existing</option>
                    <option value="captions-then-generate">
                      Captions, then generate
                    </option>
                    <option value="force-generate">Force generation</option>
                  </select>
                </label>
                <label>
                  Worker
                  <select
                    value={worker}
                    onChange={(event) => edit({ worker: event.target.value })}
                  >
                    <option value="local">Local</option>
                    <option value="hosted">Hosted</option>
                  </select>
                </label>
                <label>
                  Priority
                  <select
                    value={priority}
                    onChange={(event) => edit({ priority: event.target.value })}
                  >
                    <option value="low">Low</option>
                    <option value="normal">Normal</option>
                    <option value="high">High</option>
                  </select>
                </label>
              </div>
              {policy?.providerSelector}
            </>
          )}
          {(!searchOrigin || (!reviewed && !busy && !!message)) && (
            <button
              type="button"
              disabled={!validInputs}
              aria-description={offReason([
                !validInputs,
                "Enter at least one link first, and at most 500.",
              ])}
              onClick={() => void perform("preflight")}
            >
              {searchOrigin
                ? "Retry check"
                : `Preflight ${inputs.length || ""}`}
            </button>
          )}
        </fieldset>
        {inputs.length > 0 && !validInputs && (
          <p role="alert">
            Enter at most 500 nonempty lines, each no longer than 2,000
            characters.
          </p>
        )}
        {searchOrigin && paidStart?.estimate && (
          <p role="status">
            {paidStart.estimate.estimateMicros === null
              ? "Paid estimate unavailable"
              : `Estimated cost: $${(paidStart.estimate.estimateMicros / 1_000_000).toFixed(2)}`}
            {!paidStart.estimate.fits && " — exceeds available budget."}
          </p>
        )}
        {paidStart?.notice && <p role="status">{paidStart.notice}</p>}
        {!searchOrigin && reviewed && (
          <div aria-label="Preflight results">
            <p role="status">
              {reviewed.summary.ready} to transcribe ·{" "}
              {reviewed.summary.existingTranscripts} reusable ·{" "}
              {reviewed.summary.duplicates} duplicates ·{" "}
              {reviewed.summary.unsupported + reviewed.summary.metadataFailed}{" "}
              blocked
            </p>
            {paidStart?.estimate && (
              <PaidEstimateLine estimate={paidStart.estimate} />
            )}
            <table>
              <thead>
                <tr>
                  <th>Video</th>
                  <th>Status</th>
                  <th>Need</th>
                </tr>
              </thead>
              <tbody>
                {reviewed.items.map((item) => (
                  <tr key={item.inputIndex}>
                    <td>{item.title ?? item.input}</td>
                    <td>
                      {item.status}
                      {item.error && `: ${item.error.message}`}
                    </td>
                    <td>{item.processingNeed}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {singleReasonDraft && (
          <label>
            Why this source? (shared after admission)
            <textarea readOnly value={singleReasonDraft} />
          </label>
        )}
        {message && (
          <p role="alert">
            {message}
            {uncertain &&
              " Check Sources and batch status before starting another batch; a request may have been accepted."}
          </p>
        )}
        {busy && (
          <p role="status">
            {busy === "create"
              ? "Creating batch…"
              : busy === "handoff"
                ? singleReasonDraft
                  ? "Linking Why to the admitted source…"
                  : "Opening the admitted source…"
                : busy === "preflight"
                  ? searchOrigin
                    ? "Checking your picks…"
                    : "Checking inputs…"
                  : "Reading CSV…"}
          </p>
        )}
        <div className="action-row">
          {searchOrigin && leaving ? (
            <>
              <span role="alert">
                Close without adding your{" "}
                {inputs.length === 1 ? "pick" : inputs.length + " picks"}?
              </span>
              <button type="button" data-f="yt-discard" onClick={onClose}>
                Close and lose picks
              </button>
              <button
                type="button"
                data-f="yt-stay"
                onClick={() => setLeaving(false)}
              >
                Keep picking
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={!closeAllowed}
                onClick={requestClose}
              >
                {admission && singleReasonDraft
                  ? "Discard unsaved Why and close"
                  : "Cancel"}
              </button>
              {nextAction === "handoff" && canRetryOpen && (
                <button
                  type="button"
                  disabled={!canWrite || !!busy}
                  onClick={() => void perform("handoff")}
                >
                  {singleReasonDraft
                    ? "Retry linking Why"
                    : "Retry opening source"}
                </button>
              )}
              <button
                type="button"
                className="primary-action"
                disabled={
                  disabled ||
                  !eligible ||
                  !validName ||
                  (searchOrigin ? addable === 0 : false)
                }
                aria-description={offReason(
                  [!canWrite, viewerReason],
                  [busy, waitReason],
                  [
                    uncertain,
                    "The last try may have gone through. Check that first.",
                  ],
                  [admission, "This batch was already created."],
                  [!reviewed, "Check the links first."],
                  [!eligible, "The paid estimate is over budget."],
                  [!validName, "Name the batch, in at most 160 characters."],
                  [
                    searchOrigin && addable === 0,
                    "None of these videos can be added.",
                  ],
                )}
                onClick={() => void perform("create")}
              >
                {searchOrigin
                  ? `Add ${addable} ${addable === 1 ? "video" : "videos"}`
                  : "Create batch"}
              </button>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
