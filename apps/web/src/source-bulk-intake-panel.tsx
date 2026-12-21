import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  BatchInputListSchema,
  BatchOptionsSchema,
  type BatchPreflightResponse,
  type CloudTranslationConsent,
  type CreateTranscriptionBatchResponse,
  type TranscriptionExecutionPolicy,
} from "@research-video/contracts";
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
} from "./source-bulk-intake.ts";
import type { ResearchRequest } from "./research-library-data.ts";

export type BulkIntakePolicy = {
  transcriptionExecutionPolicy?: TranscriptionExecutionPolicy;
  translationConsent?: CloudTranslationConsent;
  providerSelector?: ReactNode;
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
}) {
  const [text, setText] = useState(initialInputs);
  const [name, setName] = useState("Research batch");
  const [sourcePolicy, setSourcePolicy] = useState("prefer-existing");
  const [worker, setWorker] = useState("local");
  const [priority, setPriority] = useState("normal");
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
  const [review, setReview] = useState<{
    key: object;
    result: BatchPreflightResponse;
  }>();
  const inputs = useMemo(() => bulkInputs(text), [text]);
  const options = BatchOptionsSchema.parse({
    sourcePolicy,
    executionLocation: worker,
    priority,
    transcriptionExecutionPolicy: policy?.transcriptionExecutionPolicy,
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
    inputRef.current?.focus();
    return () => operation.current?.abort();
  }, []);
  useLayoutEffect(() => {
    operation.current?.abort();
    operation.current = undefined;
    setBusy(undefined);
    setReview(undefined);
  }, [request, projectId, canWrite]);
  const nextAction = bulkAdmissionAction(admission, key);
  const reviewed = review?.key === key ? review.result : undefined;
  const eligible = Boolean(reviewed && reviewed.paidEstimate?.fits !== false);
  const validInputs = BatchInputListSchema.safeParse(inputs).success;
  const canRetryOpen = Boolean(
    singleReasonDraft || (openDirectVideo && inputs.length === 1),
  );
  const validName = name.trim().length > 0 && name.trim().length <= 160;
  function changeText(next: string) {
    if (singleReasonDraft) return;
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
    if (action === "create" && (!reviewed || !eligible || !validName)) return;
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
        const result = await preflightBulkSources(
          request,
          projectId,
          inputs,
          options,
          controller.signal,
        );
        if (!controller.signal.aborted && current.current === key)
          setReview({ key, result });
      } else if (reviewed) {
        const receipt = await createBulkSources(
          request,
          projectId,
          name,
          inputs,
          options,
          reviewed,
          controller.signal,
        );
        if (!controller.signal.aborted && current.current === key) {
          accepted = true;
          const confirmedInputs = [...inputs];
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
      singleReasonDraft
    )
      return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy("csv");
    setMessage("");
    try {
      if (file.size > MAX_CSV_BYTES)
        throw new Error("CSV files must be 2 MB or smaller.");
      const document = parseCsvImport(await file.text());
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
  return (
    <div
      className="research-bulk-overlay"
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          (busy === "create" ||
            busy === "handoff" ||
            (admission && singleReasonDraft))
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="research-bulk-title"
        className="research-bulk-panel"
      >
        <h3 id="research-bulk-title">Add a source — Bulk add</h3>
        <fieldset disabled={disabled}>
          <label>
            Batch name
            <input
              value={name}
              maxLength={160}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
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
                      extractCsvInputs(csv, Number(column)).inputs.join("\n"),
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
          <div className="option-grid">
            <label>
              Source policy
              <select
                value={sourcePolicy}
                onChange={(event) => setSourcePolicy(event.target.value)}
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
                onChange={(event) => setWorker(event.target.value)}
              >
                <option value="local">Local</option>
                <option value="hosted">Hosted</option>
              </select>
            </label>
            <label>
              Priority
              <select
                value={priority}
                onChange={(event) => setPriority(event.target.value)}
              >
                <option value="low">Low</option>
                <option value="normal">Normal</option>
                <option value="high">High</option>
              </select>
            </label>
          </div>
          {policy?.providerSelector}
          <button
            type="button"
            disabled={!validInputs}
            onClick={() => void perform("preflight")}
          >
            Preflight {inputs.length || ""}
          </button>
        </fieldset>
        {inputs.length > 0 && !validInputs && (
          <p role="alert">
            Enter at most 500 nonempty lines, each no longer than 2,000
            characters.
          </p>
        )}
        {reviewed && (
          <div aria-label="Preflight results">
            <p role="status">
              {reviewed.summary.ready} to transcribe ·{" "}
              {reviewed.summary.existingTranscripts} reusable ·{" "}
              {reviewed.summary.duplicates} duplicates ·{" "}
              {reviewed.summary.unsupported + reviewed.summary.metadataFailed}{" "}
              blocked
            </p>
            {reviewed.paidEstimate && (
              <p>
                {reviewed.paidEstimate.estimateMicros === null
                  ? "Paid estimate unavailable"
                  : `Estimated paid processing: $${(reviewed.paidEstimate.estimateMicros / 1_000_000).toFixed(2)}`}
                {!reviewed.paidEstimate.fits && " — exceeds available budget."}
              </p>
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
                  ? "Checking inputs…"
                  : "Reading CSV…"}
          </p>
        )}
        <div className="action-row">
          <button
            type="button"
            disabled={busy === "create" || busy === "handoff"}
            onClick={onClose}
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
              {singleReasonDraft ? "Retry linking Why" : "Retry opening source"}
            </button>
          )}
          <button
            type="button"
            className="primary-action"
            disabled={disabled || !eligible || !validName}
            onClick={() => void perform("create")}
          >
            Create batch
          </button>
        </div>
      </section>
    </div>
  );
}
