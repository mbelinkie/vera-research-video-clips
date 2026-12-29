import { useEffect, useRef, useState } from "react";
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
  readPaidServices,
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
export function ProjectPaidServiceCards({
  source,
  role,
}: {
  source: ProjectSettingsSource;
  role: ProjectRole | undefined;
}) {
  const latest = useRef({ source, role });
  latest.current = { source, role };
  const scopeRef = useRef<SourceCaptionsScope | undefined>(undefined);
  const running = useRef(false);
  const [snapshot, setSnapshot] = useState<ProjectPaidServices>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<{
    service?: PaidService;
    message: string;
  }>();
  const [conflict, setConflict] = useState<Intent>();
  const [saved, setSaved] = useState<PaidService>();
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
    void load(scope);
    return () => {
      controller.abort();
      scopeRef.current = undefined;
      running.current = false;
    };
    // The parent keys this component by identity, authorization and role.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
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
  const producer = canEditSourceCaptions(role) && snapshot?.canEdit === true;
  return (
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
                  : conflict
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
    </>
  );
}
