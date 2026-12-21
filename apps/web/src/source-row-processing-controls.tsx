import { useLayoutEffect, useRef, useState } from "react";
import {
  CancelTranscriptionBatchItemResponseSchema,
  ProjectVideoLanguageDecisionResponseSchema,
  isTranscriptionItemCancelable,
  languagesEquivalent,
  type TranscriptionBatchItem,
} from "@research-video/contracts";
import { cancelBatchItem, payloadIdempotencyKey } from "./batch-item-cancel.ts";
import { cancelSourceBatch } from "./source-batch-cancel.ts";
import {
  retrySourceItem,
  sourceItemRetryable,
} from "./source-row-processing.ts";
import { immediateProgress } from "./immediate-transcript.ts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchScopeError,
  ResearchRequestError,
  type ResearchRequest,
} from "./research-library-data.ts";
import {
  normalizeSpokenLanguageChoice,
  suggestedSpokenLanguages,
} from "./spoken-language-choice.ts";

// A row owns its exact item/version. Batch-wide cancellation requires a
// separate explicit confirmation. No optimistic sibling updates.
export function SourceRowProcessingControls({
  item,
  projectId,
  request,
  canWrite,
  title,
  refresh,
}: {
  item: TranscriptionBatchItem;
  projectId: string;
  request: ResearchRequest;
  canWrite: boolean;
  title: string;
  refresh(): void;
}) {
  const gate = item.languageGate;
  const choices = [
    ...new Set(
      [
        gate?.creatorReportedLanguage,
        gate?.providerEvidence?.reportedLanguage,
        gate?.decision?.resolvedLanguage,
      ].filter((language): language is string => Boolean(language)),
    ),
  ];
  const [draft, setDraft] = useState(choices[0] ?? "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const operation = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => {
    setBusy(false);
    setAcknowledged(false);
    setMessage("");
    return () => {
      operation.current?.abort();
      operation.current = undefined;
    };
  }, [projectId, request, canWrite, item.id, item.version]);
  const language = normalizeSpokenLanguageChoice(draft);
  const unsupported = [
    gate?.speechCapability,
    gate?.translationCapability,
  ].some(
    (capability) =>
      capability?.state !== "supported" &&
      capability?.sourceLanguage &&
      language &&
      languagesEquivalent(capability.sourceLanguage, language),
  );
  const confirmable = Boolean(
    gate &&
    gate.state !== "ready" &&
    ["needs_language_confirmation", "blocked"].includes(item.state),
  );
  const retryable = sourceItemRetryable(item);
  async function perform(action: "cancel" | "batch" | "language" | "retry") {
    if (!canWrite || !item.catalogVideoId || operation.current || acknowledged)
      return;
    if (action === "retry" && !retryable) return;
    if (
      (action === "cancel" || action === "batch") &&
      !isTranscriptionItemCancelable(item.state)
    )
      return;
    if (
      action === "language" &&
      (!confirmable || !gate || !language || unsupported)
    )
      return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setMessage("");
    try {
      if (action === "retry") {
        await retrySourceItem(request, projectId, item, controller.signal);
        if (!controller.signal.aborted)
          setMessage("Retry queued. Refreshing processing status.");
      } else if (action === "cancel") {
        const result = await cancelBatchItem(
          (path, init) => {
            controller.signal.throwIfAborted();
            return readResearch(
              request,
              path,
              CancelTranscriptionBatchItemResponseSchema,
              { ...init, signal: controller.signal },
            );
          },
          projectId,
          item.batchId,
          item,
        );
        if (
          result.item.catalogVideoId !== item.catalogVideoId ||
          result.item.batchId !== item.batchId ||
          result.item.version < item.version ||
          !["canceling", "canceled"].includes(result.item.state)
        )
          throw new ResearchScopeError(
            "Cancellation belongs to another source.",
          );
        if (!controller.signal.aborted) setMessage(result.message);
      } else if (action === "batch") {
        const result = await cancelSourceBatch(
          request,
          projectId,
          item,
          controller.signal,
          (name, count) =>
            window.confirm(
              `Cancel incomplete work in batch “${name}” (${count} ${count === 1 ? "item" : "items"})? Completed work will be kept.`,
            ),
        );
        if (!result) return;
        if (!controller.signal.aborted)
          setMessage(
            "Batch cancellation requested. Refreshing processing status.",
          );
      } else {
        const payload = {
          expectedDecisionVersion: gate!.decision?.decisionVersion ?? 0,
          resolvedLanguage: language,
          basis: "user_confirmation",
          ...(gate!.providerEvidence?.id
            ? { evidenceId: gate!.providerEvidence.id }
            : {}),
          batchItemId: item.id,
          expectedBatchItemVersion: item.version,
        };
        const idempotencyKey = await payloadIdempotencyKey(
          "source-language-confirmation",
          { projectId, videoId: item.catalogVideoId, ...payload },
        );
        if (controller.signal.aborted) return;
        const result = await readResearch(
          request,
          projectPath(projectId) +
            "/videos/" +
            encodeURIComponent(item.catalogVideoId) +
            "/language-decisions",
          ProjectVideoLanguageDecisionResponseSchema,
          {
            ...jsonWrite("POST", { ...payload, idempotencyKey }),
            signal: controller.signal,
          },
        );
        if (
          result.decision.projectId !== projectId ||
          result.decision.videoId !== item.catalogVideoId ||
          result.decision.decisionVersion <= payload.expectedDecisionVersion ||
          result.decision.basis !== "user_confirmation" ||
          !result.decision.resolvedLanguage ||
          !language ||
          !languagesEquivalent(result.decision.resolvedLanguage, language)
        )
          throw new ResearchScopeError(
            "Language confirmation belongs to another source.",
          );
        if (!controller.signal.aborted)
          setMessage("Language confirmation recorded.");
      }
      if (!controller.signal.aborted) setAcknowledged(true);
    } catch (error) {
      if (!controller.signal.aborted)
        setMessage(
          error instanceof ResearchScopeError
            ? error.message
            : action === "retry" &&
                error instanceof ResearchRequestError &&
                [401, 403, 404, 409].includes(error.status)
              ? "Retry was refused. Refreshing processing status."
              : "Unable to apply the change. Refreshing processing status.",
        );
    } finally {
      if (operation.current === controller) {
        operation.current = undefined;
        setBusy(false);
        refresh();
      }
    }
  }
  const progress = immediateProgress(item);
  if (
    progress.kind !== "failed" &&
    !confirmable &&
    !(canWrite && isTranscriptionItemCancelable(item.state)) &&
    !message
  )
    return null;
  return (
    <span
      data-source-processing
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 6,
        marginTop: 4,
      }}
    >
      {progress.kind === "failed" && <span>{progress.message}</span>}
      {confirmable && (
        <span>
          Provider: {gate?.providerEvidence?.reportedLanguage ?? "Unknown"} ·
          Creator: {gate?.creatorReportedLanguage ?? "Unknown"}
        </span>
      )}
      {canWrite && confirmable && (
        <>
          <label>
            Spoken language{" "}
            <input
              aria-label={`Confirmed spoken language for ${title}`}
              list={`source-languages-${item.id}`}
              value={draft}
              maxLength={35}
              disabled={busy || acknowledged}
              onChange={(event) => setDraft(event.target.value)}
            />
            <datalist id={`source-languages-${item.id}`}>
              {[
                ...new Set([
                  ...choices,
                  ...suggestedSpokenLanguages.map(({ value }) => value),
                ]),
              ].map((value) => (
                <option key={value} value={value} />
              ))}
            </datalist>
          </label>
          <button
            type="button"
            disabled={busy || acknowledged || !language || unsupported}
            onClick={() => void perform("language")}
          >
            Confirm language and retry
          </button>
        </>
      )}
      {canWrite && retryable && (
        <button
          type="button"
          aria-label={`Retry transcription for ${title}`}
          disabled={busy || acknowledged}
          onClick={() => void perform("retry")}
        >
          Retry
        </button>
      )}
      {canWrite && isTranscriptionItemCancelable(item.state) && (
        <>
          <button
            type="button"
            aria-label={`Cancel transcription for ${title}`}
            disabled={busy || acknowledged}
            onClick={() => void perform("cancel")}
          >
            Cancel
          </button>
          <button
            type="button"
            aria-label={`Cancel batch containing ${title}`}
            disabled={busy || acknowledged}
            onClick={() => void perform("batch")}
          >
            Cancel batch…
          </button>
        </>
      )}
      {message && <span role="status">{message}</span>}
    </span>
  );
}
