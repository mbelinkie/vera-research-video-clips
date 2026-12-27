import { useCallback, useEffect, useState } from "react";

import type {
  LocalModelCandidate,
  LocalModelSource,
  LocalModelVersion,
  SignedLocalModelCatalogRelease,
} from "@research-video/contracts";
// Types only: importing code from the startup bundle would split it again.
import type {
  AdminProvider,
  LanguageServiceClient,
} from "./language-service-panels.tsx";

type PlatformLanguageServicesPanelProps = {
  client: LanguageServiceClient;
  signedIn: boolean;
};

export function PlatformLanguageServicesPanel({
  client,
  signedIn,
}: PlatformLanguageServicesPanelProps) {
  const [providers, setProviders] = useState<readonly AdminProvider[]>([]);
  const [sources, setSources] = useState<readonly LocalModelSource[]>([]);
  const [candidates, setCandidates] = useState<readonly LocalModelCandidate[]>(
    [],
  );
  const [catalog, setCatalog] = useState<SignedLocalModelCatalogRelease>();
  const [versions, setVersions] = useState<readonly LocalModelVersion[]>([]);
  const [status, setStatus] = useState(
    "Platform administration requires authorization.",
  );
  const [busyId, setBusyId] = useState<string>();
  const [overrideReasons, setOverrideReasons] = useState<
    Record<string, string>
  >({});
  const [configurationDrafts, setConfigurationDrafts] = useState<
    Record<
      string,
      { region: string; protectedCredentialReference: string; reason: string }
    >
  >({});

  const refresh = useCallback(async () => {
    if (!signedIn) return;
    setStatus("Loading platform language services…");
    try {
      const [
        nextProviders,
        nextSources,
        nextCandidates,
        nextVersions,
        nextCatalog,
      ] = await Promise.all([
        client.listAdminProviders(),
        client.listModelSources(),
        client.listModelCandidates(),
        client.listModelVersions(),
        client.getModelCatalog(),
      ]);
      setProviders(nextProviders);
      setSources(nextSources);
      setCandidates(nextCandidates);
      setVersions(nextVersions);
      setCatalog(nextCatalog);
      setStatus("Platform language-service records are current.");
    } catch (error) {
      setStatus(
        errorMessage(error, "Platform language administration is unavailable."),
      );
    }
  }, [client, signedIn]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function run(id: string, action: () => Promise<unknown>) {
    setBusyId(id);
    try {
      await action();
      await refresh();
    } catch (error) {
      setStatus(errorMessage(error, "Platform command failed."));
    } finally {
      setBusyId(undefined);
    }
  }

  return (
    <section
      className="account-settings"
      aria-label="Platform language administration"
    >
      <details>
        <summary>Platform language administration</summary>
        <p className="form-message" role="status">
          {status}
        </p>
        {providers.map((provider) => (
          <article key={provider.descriptor.id} className="provider-card">
            <strong>{provider.descriptor.displayName}</strong>
            <span>{provider.descriptor.service}</span>
            <p>
              {provider.descriptor.state} ·{" "}
              {provider.recommended ? "recommended" : "not recommended"} ·{" "}
              {provider.serverConfiguration
                ? `configuration healthy (v${provider.serverConfiguration.version})`
                : "configuration missing"}
            </p>
            <small>
              Adapter v{provider.descriptor.adapterContractVersion} · capability{" "}
              {provider.descriptor.capabilityRevision}
            </small>
            <div className="action-row">
              {(["enabled", "draining", "disabled", "suspended"] as const).map(
                (state) => (
                  <button
                    key={state}
                    type="button"
                    disabled={
                      busyId === provider.descriptor.id ||
                      provider.descriptor.state === state
                    }
                    onClick={() =>
                      void run(provider.descriptor.id, () =>
                        client.updateProviderState(
                          provider,
                          state,
                          provider.recommended,
                        ),
                      )
                    }
                  >
                    {state}
                  </button>
                ),
              )}
              <button
                type="button"
                disabled={busyId === provider.descriptor.id}
                onClick={() =>
                  void run(provider.descriptor.id, () =>
                    client.updateProviderState(
                      provider,
                      provider.descriptor.state,
                      !provider.recommended,
                    ),
                  )
                }
              >
                {provider.recommended ? "Remove recommendation" : "Recommend"}
              </button>
            </div>
            <div className="loader-row">
              <input
                aria-label={`Region for ${provider.descriptor.id}`}
                value={
                  configurationDrafts[provider.descriptor.id]?.region ?? ""
                }
                onChange={(event) =>
                  setConfigurationDrafts((current) => ({
                    ...current,
                    [provider.descriptor.id]: {
                      region: event.target.value,
                      protectedCredentialReference:
                        current[provider.descriptor.id]
                          ?.protectedCredentialReference ?? "",
                      reason: current[provider.descriptor.id]?.reason ?? "",
                    },
                  }))
                }
                placeholder="Region"
              />
              <input
                aria-label={`Protected credential reference for ${provider.descriptor.id}`}
                value={
                  configurationDrafts[provider.descriptor.id]
                    ?.protectedCredentialReference ?? ""
                }
                onChange={(event) =>
                  setConfigurationDrafts((current) => ({
                    ...current,
                    [provider.descriptor.id]: {
                      region: current[provider.descriptor.id]?.region ?? "",
                      protectedCredentialReference: event.target.value,
                      reason: current[provider.descriptor.id]?.reason ?? "",
                    },
                  }))
                }
                placeholder="Protected credential reference"
              />
              <input
                aria-label={`Configuration reason for ${provider.descriptor.id}`}
                value={
                  configurationDrafts[provider.descriptor.id]?.reason ?? ""
                }
                onChange={(event) =>
                  setConfigurationDrafts((current) => ({
                    ...current,
                    [provider.descriptor.id]: {
                      region: current[provider.descriptor.id]?.region ?? "",
                      protectedCredentialReference:
                        current[provider.descriptor.id]
                          ?.protectedCredentialReference ?? "",
                      reason: event.target.value,
                    },
                  }))
                }
                placeholder="Configuration audit reason"
              />
              <button
                type="button"
                disabled={
                  busyId === provider.descriptor.id ||
                  !(
                    configurationDrafts[provider.descriptor.id]?.reason ?? ""
                  ).trim() ||
                  !(
                    (
                      configurationDrafts[provider.descriptor.id]?.region ?? ""
                    ).trim() ||
                    (
                      configurationDrafts[provider.descriptor.id]
                        ?.protectedCredentialReference ?? ""
                    ).trim()
                  )
                }
                onClick={() =>
                  void run(provider.descriptor.id, () =>
                    client.updateProviderConfiguration(
                      provider,
                      configurationDrafts[provider.descriptor.id] ?? {
                        region: "",
                        protectedCredentialReference: "",
                        reason: "",
                      },
                    ),
                  )
                }
              >
                Save configuration
              </button>
            </div>
          </article>
        ))}
        <h3>Argos sources</h3>
        {sources.map((source) => (
          <article key={source.id} className="provider-card">
            <strong>{source.id}</strong>
            <span>{source.state}</span>
            <p>
              {source.adapter} · refresh every {source.refreshIntervalHours}h
            </p>
            <button
              type="button"
              disabled={busyId === source.id || source.state !== "enabled"}
              onClick={() =>
                void run(source.id, () => client.refreshSource(source))
              }
            >
              Refresh
            </button>
            <button
              type="button"
              disabled={busyId === source.id || source.state === "enabled"}
              onClick={() =>
                void run(source.id, () =>
                  client.updateSourceState(source, "enabled"),
                )
              }
            >
              Enable source
            </button>
            <button
              type="button"
              disabled={busyId === source.id || source.state === "disabled"}
              onClick={() =>
                void run(source.id, () =>
                  client.updateSourceState(source, "disabled"),
                )
              }
            >
              Disable source
            </button>
          </article>
        ))}
        <h3>Argos candidates</h3>
        {candidates.map((candidate) => (
          <article key={candidate.id} className="provider-card">
            <strong>
              {candidate.sourceLanguage} → {candidate.targetLanguage}
            </strong>
            <span>{candidate.state}</span>
            <p>
              {candidate.runtimeFamily} {candidate.runtimeVersion} · package{" "}
              {candidate.packageVersion}
            </p>
            <button
              type="button"
              disabled={
                busyId === candidate.id || candidate.state !== "discovered"
              }
              onClick={() =>
                void run(candidate.id, () =>
                  client.evaluateCandidate(candidate),
                )
              }
            >
              Evaluate
            </button>
          </article>
        ))}
        <h3>Approved Argos versions</h3>
        {versions.map((version) => (
          <article key={version.id} className="provider-card">
            <strong>
              {version.sourceLanguage} → {version.targetLanguage}
            </strong>
            <span>{version.availability.state}</span>
            <p>
              {version.runtimeFamily} ·{" "}
              {version.artifactByteSize.toLocaleString()} bytes
            </p>
            <div className="loader-row">
              <input
                aria-label={`Override reason for ${version.id}`}
                value={overrideReasons[version.id] ?? ""}
                onChange={(event) =>
                  setOverrideReasons((current) => ({
                    ...current,
                    [version.id]: event.target.value,
                  }))
                }
                placeholder="Override reason"
              />
              <button
                type="button"
                disabled={busyId === version.id}
                onClick={() =>
                  void run(version.id, () =>
                    client.updateModelAvailability(
                      version,
                      "enabled",
                      "Administrator enabled this evaluated local model.",
                    ),
                  )
                }
              >
                Enable
              </button>
              <button
                type="button"
                disabled={
                  busyId === version.id ||
                  !(overrideReasons[version.id] ?? "").trim()
                }
                onClick={() =>
                  void run(version.id, () =>
                    client.updateModelAvailability(
                      version,
                      "enabled_by_override",
                      "Administrator accepted the recommendation warning for this local model.",
                      overrideReasons[version.id],
                    ),
                  )
                }
              >
                Enable override
              </button>
              <button
                type="button"
                disabled={busyId === version.id}
                onClick={() =>
                  void run(version.id, () =>
                    client.updateModelAvailability(
                      version,
                      "disabled",
                      "Administrator disabled this local model.",
                    ),
                  )
                }
              >
                Disable
              </button>
              <button
                type="button"
                disabled={busyId === version.id}
                onClick={() =>
                  void run(version.id, () =>
                    client.updateModelAvailability(
                      version,
                      "revoked",
                      "Administrator revoked this local model.",
                    ),
                  )
                }
              >
                Revoke
              </button>
            </div>
          </article>
        ))}
      </details>
    </section>
  );
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}
