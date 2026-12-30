import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  PaidServicePolicySchema,
  type PaidService,
  type PaidServicePolicy,
  type ProjectPaidServices,
  type ProjectRole,
} from "@research-video/contracts";
import type { ProjectSettingsSource } from "./research-project-settings.tsx";
import {
  canEditSourceCaptions,
  type SourceCaptionsScope,
} from "./project-source-captions-settings.ts";
import {
  canConfigureService,
  dollars,
  parseDollars,
  readPaidServices,
  saveMonthlyLimit,
  savePaidService,
} from "./project-paid-service-settings.ts";

const cards = [
  ["svc-asr", "Online transcription", "transcription"],
  ["svc-mt", "Online translation", "translation"],
  ["svc-tts", "Narration voices", "narration"],
] as const;
const labels: Record<PaidServicePolicy, string> = {
  off: "Off",
  approval_required: "Approval required",
  producers: "Producers",
  producers_and_editors: "Producers and Editors",
  everyone_except_viewers: "Everyone except Viewers",
};
const roleReason = "Only Producers can change project settings.";
type Intent = { service: PaidService; policy: PaidServicePolicy };
const limitText = (amount: number | null) =>
  amount === null ? "No limit" : `$${dollars(amount)} a month`;
/** Lives with the Settings panel, even when the paid service cards are hidden. */
export function ProjectPaidServiceSettings({
  source,
  role,
  visible,
  children,
}: {
  source: ProjectSettingsSource;
  role: ProjectRole | undefined;
  visible: boolean;
  children: (cards: ReactNode) => ReactNode;
}) {
  const latest = useRef({ source, role });
  latest.current = { source, role };
  const scopeRef = useRef<SourceCaptionsScope | undefined>(undefined);
  const running = useRef(false);
  const started = useRef(false);
  const [snapshot, setSnapshot] = useState<ProjectPaidServices>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<{
    service?: PaidService | "limit";
    message: string;
  }>();
  const [conflict, setConflict] = useState<Intent>();
  const [saved, setSaved] = useState<PaidService | "limit">();
  // What is typed for the monthly limit, until it is saved or given up.
  const [amount, setAmount] = useState<string>();
  const [limitError, setLimitError] = useState<string>();
  const [limitConflict, setLimitConflict] = useState<{
    limitMicros: number | null;
  }>();
  const valid = (scope: SourceCaptionsScope) =>
    scopeRef.current === scope && !scope.signal.aborted && scope.isCurrent();
  async function load(scope: SourceCaptionsScope) {
    if (!valid(scope) || running.current) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    setSnapshot(undefined);
    try {
      const result = await readPaidServices(scope);
      if (valid(scope)) setSnapshot(result);
    } catch {
      if (valid(scope))
        setError({ message: "Could not read paid service settings." });
    } finally {
      if (valid(scope)) {
        running.current = false;
        setBusy(false);
      }
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    const scope: SourceCaptionsScope = {
      projectId: source.projectId,
      auth: {
        ...source.auth,
        onUnavailable: (reason) =>
          latest.current.source.auth.onUnavailable?.(reason),
      },
      signal: controller.signal,
      isCurrent: () =>
        !controller.signal.aborted &&
        latest.current.source.projectId === source.projectId &&
        latest.current.source.selfUserId === source.selfUserId &&
        latest.current.source.auth.authorization ===
          source.auth.authorization &&
        latest.current.source.auth.csrfToken === source.auth.csrfToken &&
        latest.current.role === role &&
        (latest.current.source.isCurrent?.() ?? true),
      currentRole: () => latest.current.role,
    };
    scopeRef.current = scope;
    return () => {
      controller.abort();
      scopeRef.current = undefined;
      running.current = false;
      started.current = false;
    };
    // The parent keys this component by identity, authorization and role.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const scope = scopeRef.current;
    if (scope && visible && !started.current) {
      started.current = true;
      void load(scope);
    }
    // The read shares the keyed scope above and starts on the first visit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);
  async function apply(intent: Intent) {
    const scope = scopeRef.current;
    const entry = snapshot?.services.find(
      (item) => item.service === intent.service,
    );
    if (
      !scope ||
      !snapshot ||
      !valid(scope) ||
      running.current ||
      !snapshot.canEdit ||
      !canEditSourceCaptions(scope.currentRole()) ||
      !entry ||
      !canConfigureService(entry)
    )
      return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    setConflict(undefined);
    setSaved(undefined);
    try {
      const result = await savePaidService(
        scope,
        snapshot,
        intent.service,
        intent.policy,
      );
      if (!valid(scope)) return;
      setSnapshot(result.current);
      if (result.kind === "conflict") setConflict(intent);
      else setSaved(intent.service);
    } catch {
      if (valid(scope)) {
        setSnapshot(undefined);
        setError({
          service: intent.service,
          message:
            "Could not confirm the change. Read the current settings before trying again.",
        });
      }
    } finally {
      if (valid(scope)) {
        running.current = false;
        setBusy(false);
      }
    }
  }
  async function applyLimit(limitMicros: number | null) {
    const scope = scopeRef.current;
    if (
      !scope ||
      !snapshot ||
      !valid(scope) ||
      running.current ||
      !snapshot.monthlyLimit?.canEdit ||
      !canEditSourceCaptions(scope.currentRole())
    )
      return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    setLimitError(undefined);
    setLimitConflict(undefined);
    setSaved(undefined);
    try {
      const result = await saveMonthlyLimit(scope, snapshot, limitMicros);
      if (!valid(scope)) return;
      setSnapshot(result.current);
      if (result.kind === "conflict") setLimitConflict({ limitMicros });
      else {
        setAmount(undefined);
        setSaved("limit");
      }
    } catch {
      if (valid(scope)) {
        setSnapshot(undefined);
        setError({
          service: "limit",
          message:
            "Could not confirm the change. Read the current settings before trying again.",
        });
      }
    } finally {
      if (valid(scope)) {
        running.current = false;
        setBusy(false);
      }
    }
  }
  function saveTypedLimit() {
    if (amount === undefined) return;
    const limitMicros = parseDollars(amount);
    if (limitMicros === undefined) {
      setLimitError("Enter an amount in dollars, such as 25 or 12.50.");
      return;
    }
    if (limitMicros === limit?.limitMicros) {
      setAmount(undefined);
      setLimitError(undefined);
      return;
    }
    void applyLimit(limitMicros);
  }
  const producer = canEditSourceCaptions(role) && snapshot?.canEdit === true;
  const limit = snapshot?.monthlyLimit;
  const limitRefusal =
    !canEditSourceCaptions(role) || (snapshot && !snapshot.canEdit)
      ? roleReason
      : !limit
        ? "Read the current settings first."
        : busy
          ? "Wait for the current operation."
          : conflict || limitConflict
            ? "Resolve the conflicting change first."
            : undefined;
  const capped = amount !== undefined || typeof limit?.limitMicros === "number";
  const savedAmount =
    typeof limit?.limitMicros === "number" ? dollars(limit.limitMicros) : "";
  if (!visible) return children(null);
  const content = (
    <>
      {cards.map(([id, label, service]) => {
        const entry = snapshot?.services.find(
          (item) => item.service === service,
        );
        const refusal =
          !canEditSourceCaptions(role) || (snapshot && !snapshot.canEdit)
            ? roleReason
            : !entry
              ? "Read the current settings first."
              : !canConfigureService(entry)
                ? "No provider is set up on this server."
                : busy
                  ? "Wait for the current operation."
                  : conflict || limitConflict
                    ? "Resolve the conflicting change first."
                    : undefined;
        return (
          <section key={id} className="ps-card" data-sub={id} tabIndex={-1}>
            <span className="ps-title">{label}</span>
            {entry && (
              <span className="ps-note">
                {entry.provider
                  ? `Provider: ${entry.provider.displayName}.`
                  : service === "narration"
                    ? "Narration providers are managed by Authoring, not this Research server. This setting controls project policy only."
                    : "No provider is set up on this server. This service cannot start a job here."}
              </span>
            )}
            <label className="ps-who">
              <span className="ps-label">Who can start a job</span>
              <select
                className="ps-select"
                aria-label={`Who can start a job: ${label.toLowerCase()}`}
                value={entry?.policy ?? ""}
                disabled={!!refusal}
                aria-description={refusal}
                onChange={(event) => {
                  if (refusal || !entry) return;
                  const policy = PaidServicePolicySchema.safeParse(
                    event.currentTarget.value,
                  );
                  if (policy.success && policy.data !== entry.policy)
                    void apply({ service, policy: policy.data });
                }}
              >
                {!entry && <option value="">Unavailable</option>}
                {PaidServicePolicySchema.options.map((policy) => (
                  <option key={policy} value={policy}>
                    {labels[policy]}
                  </option>
                ))}
              </select>
            </label>
            <span className="ps-note">
              {entry
                ? `Current setting: ${labels[entry.policy]}.`
                : "Current setting is not available."}
            </span>
            {refusal && <span className="ps-note">{refusal}</span>}
            {busy && id === "svc-asr" && (
              <span role="status" className="ps-note">
                {snapshot ? "Saving…" : "Reading paid service settings…"}
              </span>
            )}
            {saved === service && (
              <span role="status" className="ps-saved">
                Saved · {entry && labels[entry.policy]}
              </span>
            )}
            {error &&
              (error.service === service ||
                (!error.service && id === "svc-asr")) && (
                <div role="alert" className="ps-failed">
                  <span>{error.message}</span>
                  <button
                    className="ps-btn"
                    disabled={busy}
                    onClick={() => {
                      if (scopeRef.current) void load(scopeRef.current);
                    }}
                  >
                    Retry read
                  </button>
                </div>
              )}
            {conflict?.service === service && entry && (
              <div role="alert" className="ps-conflict">
                <span className="ps-conflict-title">
                  Changed by another session
                </span>
                <span>
                  Current: {labels[entry.policy]}. Your change:{" "}
                  {labels[conflict.policy]}.
                </span>
                <div className="ps-actions">
                  <button
                    className="ps-btn"
                    onClick={() => setConflict(undefined)}
                  >
                    Keep current
                  </button>
                  {producer && canConfigureService(entry) && (
                    <button
                      className="ps-btn ps-btn-gold"
                      onClick={() => void apply(conflict)}
                    >
                      Apply again
                    </button>
                  )}
                </div>
              </div>
            )}
          </section>
        );
      })}
      <section className="ps-card" data-sub="limit" tabIndex={-1}>
        <span className="ps-title">Monthly limit</span>
        <span className="ps-note">
          One limit for the whole project, across all three services. Running,
          queued and approved jobs hold their amount, so two people can’t both
          use the same dollars. At the limit, paid work pauses and VERA uses the
          free route wherever one exists; transcripts, translations and
          narration already made stay available.
        </span>
        <div className="ps-row" role="radiogroup" aria-label="Monthly limit">
          {/* Keeps a typed amount from saving on the way to "No limit". */}
          <label
            className="ps-choice"
            onMouseDown={(event) => event.preventDefault()}
          >
            <input
              type="radio"
              name="ps-limit"
              checked={!!limit && !capped}
              disabled={!!limitRefusal}
              aria-description={limitRefusal}
              onChange={() => {
                if (limitRefusal) return;
                setLimitError(undefined);
                setAmount(undefined);
                if (limit?.limitMicros !== null) void applyLimit(null);
              }}
            />
            No limit
          </label>
          <label className="ps-choice">
            <input
              type="radio"
              name="ps-limit"
              checked={!!limit && capped}
              disabled={!!limitRefusal}
              aria-description={limitRefusal}
              onChange={() => {
                if (limitRefusal || capped) return;
                setSaved(undefined);
                setAmount("");
              }}
            />
            Limit to
          </label>
          <span className="ps-row">
            <span className="ps-label">$</span>
            <input
              className="ps-number"
              type="text"
              inputMode="decimal"
              aria-label="Monthly limit in dollars"
              value={amount ?? savedAmount}
              disabled={!!limitRefusal || !capped}
              aria-description={
                limitRefusal ??
                (capped
                  ? undefined
                  : "Choose Limit to before typing an amount.")
              }
              aria-invalid={limitError ? true : undefined}
              onChange={(event) => {
                if (limitRefusal) return;
                setLimitError(undefined);
                setSaved(undefined);
                setAmount(event.currentTarget.value);
              }}
              onBlur={() => {
                if (!limitRefusal) saveTypedLimit();
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                saveTypedLimit();
              }}
            />
            <span className="ps-note">a month</span>
          </span>
        </div>
        {limitError && (
          <div role="alert" className="ps-failed">
            <span>{limitError}</span>
          </div>
        )}
        {saved === "limit" && limit && (
          <span role="status" className="ps-saved">
            Saved · {limitText(limit.limitMicros)}
          </span>
        )}
        {error?.service === "limit" && (
          <div role="alert" className="ps-failed">
            <span>{error.message}</span>
            <button
              className="ps-btn ps-start"
              disabled={busy}
              aria-description={
                busy ? "Wait for the current operation." : undefined
              }
              onClick={() => {
                if (scopeRef.current) void load(scopeRef.current);
              }}
            >
              Retry read
            </button>
          </div>
        )}
        {limitConflict && limit && (
          <div role="alert" className="ps-conflict">
            <span className="ps-conflict-title">
              Changed by another session
            </span>
            <span>
              Current: {limitText(limit.limitMicros)}. Your change:{" "}
              {limitText(limitConflict.limitMicros)}.
            </span>
            <div className="ps-actions">
              <button
                className="ps-btn"
                onClick={() => {
                  setAmount(undefined);
                  setLimitConflict(undefined);
                }}
              >
                Keep current
              </button>
              {producer && (
                <button
                  className="ps-btn ps-btn-gold"
                  onClick={() => void applyLimit(limitConflict.limitMicros)}
                >
                  Apply again
                </button>
              )}
            </div>
          </div>
        )}
        <span className="ps-note">
          {limitRefusal ??
            (limit?.limitMicros === null
              ? "No monthly limit is set."
              : `The monthly limit is ${limitText(limit!.limitMicros)}.`)}
        </span>
      </section>
    </>
  );
  return children(content);
}
