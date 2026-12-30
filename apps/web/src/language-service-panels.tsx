import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type ComponentProps,
} from "react";

import {
  CloudProviderDescriptorSchema,
  CloudProviderSelectionPreferenceSchema,
  ProjectPaidServicesSchema,
  LocalModelCandidateSchema,
  LocalModelSourceSchema,
  LocalModelVersionSchema,
  SignedLocalModelCatalogReleaseSchema,
  type CloudProviderDescriptor,
  type CloudProviderSelectionPreference,
  type CloudTranslationConsent,
  type PaidServiceDecision,
  type ProjectPaidServices,
  type ProjectProviderConsent,
  type LocalModelCandidate,
  type LocalModelSource,
  type LocalModelVersion,
  type SignedLocalModelCatalogRelease,
  type TranscriptionExecutionPolicy,
} from "@research-video/contracts";

type Request = (
  path: string,
  options?: Pick<RequestInit, "body" | "method" | "signal">,
) => Promise<Response>;

export type AdminProvider = {
  descriptor: CloudProviderDescriptor;
  recommended: boolean;
  version: number;
  serverConfiguration?: { version: number; updatedAt: string };
};

export type LanguageServiceClient = ReturnType<
  typeof createLanguageServiceClient
>;

export function createLanguageServiceClient(request: Request) {
  async function read<T>(
    path: string,
    parse: (value: unknown) => T,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await request(path, signal ? { signal } : {});
    const payload = await response.json().catch(() => undefined);
    if (!response.ok) throw new Error(readError(payload, "Request failed."));
    return parse(payload);
  }

  async function command<T>(
    path: string,
    body: unknown,
    parse: (value: unknown) => T,
    method: "POST" | "PUT" | "DELETE" = "POST",
  ): Promise<T> {
    const response = await request(path, {
      method,
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => undefined);
    if (!response.ok) throw new Error(readError(payload, "Command failed."));
    return parse(payload);
  }

  return {
    listEnabledProviders: (signal?: AbortSignal) =>
      read(
        "/api/language-service-providers",
        (payload) => CloudProviderDescriptorSchema.array().parse(payload),
        signal,
      ),
    listProviderPreferences: (signal?: AbortSignal) =>
      read(
        "/api/account/cloud-provider-selection-preferences",
        (payload) =>
          CloudProviderSelectionPreferenceSchema.array().parse(payload),
        signal,
      ),
    readProjectPaidServices: (projectId: string, signal?: AbortSignal) =>
      read(
        `/api/projects/${encodeURIComponent(projectId)}/paid-services`,
        (payload) => ProjectPaidServicesSchema.parse(payload),
        signal,
      ),
    updateTranslationProviderPreference: (
      provider: CloudProviderDescriptor,
      current?: CloudProviderSelectionPreference,
    ) =>
      command(
        "/api/account/cloud-provider-selection-preferences/translation",
        {
          providerId: provider.id,
          expectedVersion: current?.version ?? 0,
          idempotencyKey: crypto.randomUUID(),
        },
        (payload) => CloudProviderSelectionPreferenceSchema.parse(payload),
        "PUT",
      ),
    clearTranslationProviderPreference: (
      current: CloudProviderSelectionPreference,
    ) =>
      command(
        "/api/account/cloud-provider-selection-preferences/translation",
        {
          expectedVersion: current.version,
          idempotencyKey: crypto.randomUUID(),
        },
        () => undefined,
        "DELETE",
      ),
    listAdminProviders: (signal?: AbortSignal) =>
      read(
        "/api/admin/language-service-providers",
        parseAdminProviders,
        signal,
      ),
    listModelSources: (signal?: AbortSignal) =>
      read(
        "/api/admin/local-model-sources",
        (payload) => LocalModelSourceSchema.array().parse(payload),
        signal,
      ),
    listModelCandidates: (signal?: AbortSignal) =>
      read(
        "/api/admin/local-model-candidates",
        (payload) => LocalModelCandidateSchema.array().parse(payload),
        signal,
      ),
    listModelVersions: (signal?: AbortSignal) =>
      read(
        "/api/admin/local-model-versions",
        (payload) => LocalModelVersionSchema.array().parse(payload),
        signal,
      ),
    getModelCatalog: async (signal?: AbortSignal) => {
      const response = await request(
        "/api/local-model-catalog",
        signal ? { signal } : {},
      );
      if (response.status === 204) return undefined;
      const payload = await response.json().catch(() => undefined);
      if (!response.ok)
        throw new Error(readError(payload, "Catalog request failed."));
      return SignedLocalModelCatalogReleaseSchema.parse(payload);
    },
    refreshSource: (source: LocalModelSource) =>
      command(
        `/api/admin/local-model-sources/${encodeURIComponent(source.id)}/refresh`,
        {
          expectedVersion: source.version,
          idempotencyKey: crypto.randomUUID(),
        },
        (payload) => payload,
      ),
    evaluateCandidate: (candidate: LocalModelCandidate) =>
      command(
        `/api/admin/local-model-candidates/${encodeURIComponent(candidate.id)}/evaluate`,
        {
          expectedVersion: candidate.version,
          expectedState: "discovered",
          idempotencyKey: crypto.randomUUID(),
        },
        (payload) => payload,
      ),
    updateSourceState: (
      source: LocalModelSource,
      state: LocalModelSource["state"],
    ) =>
      command(
        `/api/admin/local-model-sources/${encodeURIComponent(source.id)}/state`,
        {
          state,
          expectedVersion: source.version,
          idempotencyKey: crypto.randomUUID(),
        },
        (payload) => LocalModelSourceSchema.parse(payload),
      ),
    updateModelAvailability: (
      version: LocalModelVersion,
      state: "enabled" | "enabled_by_override" | "disabled" | "revoked",
      reason: string,
      overrideReason?: string,
    ) =>
      command(
        `/api/admin/local-model-versions/${encodeURIComponent(version.id)}/availability`,
        {
          state,
          expectedVersion: version.availability.version,
          reason,
          ...(state === "enabled_by_override"
            ? { overrideReason: overrideReason?.trim() }
            : {}),
          idempotencyKey: crypto.randomUUID(),
        },
        (payload) => payload,
      ),
    updateProviderState: (
      provider: AdminProvider,
      state: CloudProviderDescriptor["state"],
      recommended: boolean,
    ) =>
      command(
        `/api/admin/language-service-providers/${encodeURIComponent(provider.descriptor.id)}/state`,
        {
          state,
          recommended,
          expectedVersion: provider.version,
          idempotencyKey: crypto.randomUUID(),
        },
        parseAdminProvider,
      ),
    updateProviderConfiguration: (
      provider: AdminProvider,
      input: {
        region?: string;
        protectedCredentialReference?: string;
        reason: string;
      },
    ) =>
      command(
        `/api/admin/language-service-providers/${encodeURIComponent(provider.descriptor.id)}/configuration`,
        {
          ...(input.region?.trim() ? { region: input.region.trim() } : {}),
          ...(input.protectedCredentialReference?.trim()
            ? {
                protectedCredentialReference:
                  input.protectedCredentialReference.trim(),
              }
            : {}),
          reason: input.reason.trim(),
          expectedVersion: provider.version,
          idempotencyKey: crypto.randomUUID(),
        },
        parseAdminProvider,
      ),
  };
}

export function translationLanguageOptions(
  providers: readonly CloudProviderDescriptor[],
): readonly { value: string; label: string }[] {
  return uniqueLanguages(
    providers
      .filter(
        (provider) =>
          provider.service === "translation" && provider.state === "enabled",
      )
      .flatMap((provider) =>
        provider.supportedLanguages
          .filter((language) => language.roles.includes("target"))
          .map((language) => language.language),
      ),
  );
}

export function transcriptionProviderOptions(
  providers: readonly CloudProviderDescriptor[],
): readonly CloudProviderDescriptor[] {
  return providers.filter(
    (provider) =>
      provider.service === "transcription" && provider.state === "enabled",
  );
}

export function directProviderOptions(
  providers: readonly CloudProviderDescriptor[],
  service: "transcription" | "translation",
  decision: PaidServiceDecision | undefined,
): readonly CloudProviderDescriptor[] {
  return decision === "allowed"
    ? providers.filter(
        (provider) =>
          provider.service === service && provider.state === "enabled",
      )
    : [];
}

export const localTranscriptionPolicy: TranscriptionExecutionPolicy = {
  schemaVersion: 1,
  execution: "local",
  fallback: "local",
};

type ProjectLanguageRead = {
  providers: readonly CloudProviderDescriptor[];
  project: ProjectPaidServices;
  preferredTranslationProviderId?: string | undefined;
};

type SelectedProvider = {
  provider: CloudProviderDescriptor;
  policyVersion: number;
};
type ProjectLanguageSelection = {
  scope: object;
  transcription?: SelectedProvider | undefined;
  translation?: SelectedProvider | undefined;
  /** Free translation was picked here, over a saved provider. */
  freeTranslation?: boolean | undefined;
};

/** Current project decisions and disclosure versions determine whether an
 * existing explicit choice is still usable. Preferences never become consent. */
export function currentProjectProvider(
  read: ProjectLanguageRead | undefined,
  selected: SelectedProvider | undefined,
  service: "transcription" | "translation",
): CloudProviderDescriptor | undefined {
  if (!read || !selected) return undefined;
  const entry = read.project.services.find(
    (entry) => entry.service === service,
  );
  if (entry?.version !== selected.policyVersion) return undefined;
  return directProviderOptions(read.providers, service, entry?.forYou).find(
    (provider) =>
      provider.id === selected.provider.id &&
      provider.disclosure.version === selected.provider.disclosure.version,
  );
}

type ProjectLanguageResult = {
  identity: object;
  read?: ProjectLanguageRead;
  status: string;
};

/** One failed background check must not undo an accepted choice and its
 * reviewed estimate. Start checks the project's current settings again. */
export function afterFailedLanguageRead(
  prior: ProjectLanguageResult | undefined,
  identity: object,
  status: string,
): ProjectLanguageResult {
  return prior?.identity === identity && prior.read
    ? prior
    : { identity, status };
}

export function useProjectLanguageServices(
  client: LanguageServiceClient,
  projectId: string | undefined,
  identity: object,
  refresh: number,
  /** Show the account's saved provider as selected. It still needs accepting. */
  selectSaved = false,
) {
  const [result, setResult] = useState<ProjectLanguageResult>();
  const [selection, setSelection] = useState<ProjectLanguageSelection>();
  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    let inFlight = false;
    const load = async () => {
      if (inFlight || controller.signal.aborted) return;
      inFlight = true;
      try {
        const [project, providers, preferences] = await Promise.all([
          client.readProjectPaidServices(projectId, controller.signal),
          client.listEnabledProviders(controller.signal),
          client.listProviderPreferences(controller.signal).catch(() => []),
        ]);
        if (controller.signal.aborted) return;
        const read = {
          project,
          providers,
          preferredTranslationProviderId: preferences.find(
            (entry) => entry.service === "translation",
          )?.providerId,
        };
        setResult({
          identity,
          read,
          status: "Paid choices follow this project's settings.",
        });
        setSelection((prior) =>
          prior?.scope === identity
            ? {
                scope: identity,
                transcription: currentProjectProvider(
                  read,
                  prior.transcription,
                  "transcription",
                )
                  ? prior.transcription
                  : undefined,
                translation: currentProjectProvider(
                  read,
                  prior.translation,
                  "translation",
                )
                  ? prior.translation
                  : undefined,
                freeTranslation: prior.freeTranslation,
              }
            : undefined,
        );
      } catch (error) {
        if (controller.signal.aborted) return;
        const status = errorMessage(
          error,
          "Project language services are unavailable.",
        );
        setResult((prior) => afterFailedLanguageRead(prior, identity, status));
      } finally {
        inFlight = false;
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 5_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [client, projectId, identity, refresh]);
  const read =
    result?.identity === identity && projectId ? result.read : undefined;
  const scoped = selection?.scope === identity ? selection : undefined;
  const transcription = currentProjectProvider(
    read,
    scoped?.transcription,
    "transcription",
  );
  const translation = currentProjectProvider(
    read,
    scoped?.translation,
    "translation",
  );
  const savedTranslation =
    selectSaved && read && !translation && !scoped?.freeTranslation
      ? directProviderOptions(
          read.providers,
          "translation",
          read.project.services.find((entry) => entry.service === "translation")
            ?.forYou,
        ).find(
          (provider) => provider.id === read.preferredTranslationProviderId,
        )
      : undefined;
  const transcriptionId = transcription?.id;
  const transcriptionDisclosure = transcription?.disclosure.version;
  const translationId = translation?.id;
  const translationDisclosure = translation?.disclosure.version;
  const transcriptionExecutionPolicy = useMemo<TranscriptionExecutionPolicy>(
    () =>
      transcriptionId
        ? {
            schemaVersion: 1,
            execution: "cloud",
            providerId: transcriptionId,
            fallback: "local",
          }
        : localTranscriptionPolicy,
    [transcriptionId],
  );
  const transcriptionConsent = useMemo<ProjectProviderConsent | undefined>(
    () =>
      transcriptionId && transcriptionDisclosure
        ? {
            providerId: transcriptionId,
            service: "transcription",
            disclosureVersion: transcriptionDisclosure,
            consentAccepted: true,
          }
        : undefined,
    [transcriptionId, transcriptionDisclosure],
  );
  const translationConsent = useMemo<CloudTranslationConsent | undefined>(
    () =>
      translationId && translationDisclosure
        ? {
            provider: translationId,
            disclosureVersion: translationDisclosure,
            transcriptTextTransferAccepted: true,
          }
        : undefined,
    [translationId, translationDisclosure],
  );
  function choose(
    service: "transcription" | "translation",
    provider?: CloudProviderDescriptor,
  ) {
    const version = read?.project.services.find(
      (entry) => entry.service === service,
    )?.version;
    const selected =
      provider && version !== undefined
        ? { provider, policyVersion: version }
        : undefined;
    setSelection((prior) => ({
      ...(prior?.scope === identity ? prior : undefined),
      scope: identity,
      [service]: currentProjectProvider(read, selected, service)
        ? selected
        : undefined,
      ...(service === "translation" ? { freeTranslation: !provider } : {}),
    }));
  }
  return {
    read,
    status:
      result?.identity === identity
        ? result.status
        : "Loading project language services…",
    transcriptionExecutionPolicy,
    transcriptionConsent,
    translationConsent,
    /** Selected from the account's saved choice, and not accepted yet. */
    savedTranslation,
    choose,
  };
}

type AccountLanguageServicesPanelProps = {
  client: LanguageServiceClient;
  signedIn: boolean;
  preferredLanguage: string;
  disabled: boolean;
  message: string;
  onPreferredLanguageChange(language: string): void;
  onSavePreference(): void;
};

export function AccountLanguageServicesPanel({
  client,
  signedIn,
  preferredLanguage,
  disabled,
  message,
  onPreferredLanguageChange,
  onSavePreference,
}: AccountLanguageServicesPanelProps) {
  const [providers, setProviders] = useState<
    readonly CloudProviderDescriptor[]
  >([]);
  const [providerPreferences, setProviderPreferences] = useState<
    readonly CloudProviderSelectionPreference[]
  >([]);
  const [status, setStatus] = useState("Connect to inspect language services.");
  const [busyId, setBusyId] = useState<string>();
  const [loadedClient, setLoadedClient] = useState<LanguageServiceClient>();
  const options = useMemo(
    () => translationLanguageOptions(providers),
    [providers],
  );

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      if (!signedIn) {
        setProviders([]);
        setProviderPreferences([]);
        return;
      }
      setStatus("Loading language services…");
      try {
        const [nextProviders, nextPreferences] = await Promise.all([
          client.listEnabledProviders(signal),
          client.listProviderPreferences(signal),
        ]);
        if (signal?.aborted) return;
        setProviders(nextProviders);
        setProviderPreferences(nextPreferences);
        setLoadedClient(client);
        setStatus(
          nextProviders.length
            ? "Provider disclosures are current."
            : "No cloud language providers are enabled.",
        );
      } catch (error) {
        if (signal?.aborted) return;
        setProviders([]);
        setProviderPreferences([]);
        setLoadedClient(undefined);
        setStatus(errorMessage(error, "Language services are unavailable."));
      }
    },
    [client, signedIn],
  );

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  async function run(id: string, action: () => Promise<unknown>) {
    setBusyId(id);
    try {
      await action();
      await refresh();
    } catch (error) {
      setStatus(
        errorMessage(error, "Provider preference could not be updated."),
      );
    } finally {
      setBusyId(undefined);
    }
  }

  const selectedLanguageKnown = options.some(
    (option) => option.value === preferredLanguage,
  );
  const translationPreference = providerPreferences.find(
    (preference) => preference.service === "translation",
  );
  const translationProviders = providers.filter(
    (provider) =>
      provider.service === "translation" && provider.state === "enabled",
  );
  return (
    <section className="account-settings" aria-label="Language services">
      <label htmlFor="provider-preferred-language">
        Preferred translation language
      </label>
      <div className="loader-row">
        <select
          id="provider-preferred-language"
          value={preferredLanguage}
          disabled={disabled}
          onChange={(event) => onPreferredLanguageChange(event.target.value)}
        >
          {!selectedLanguageKnown ? (
            <option value={preferredLanguage}>
              {preferredLanguage} — saved preference
            </option>
          ) : null}
          <option value="en">English</option>
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <button type="button" disabled={disabled} onClick={onSavePreference}>
          Save preference
        </button>
      </div>
      <p className="form-message" role="status">
        {message}
      </p>
      <p className="form-message" role="status">
        {status}
      </p>
      <label htmlFor="cloud-translation-provider-preference">
        Cloud translation provider
      </label>
      <select
        id="cloud-translation-provider-preference"
        value={translationPreference?.providerId ?? ""}
        disabled={
          disabled ||
          loadedClient !== client ||
          Boolean(busyId) ||
          (!translationPreference && !translationProviders.length)
        }
        onChange={(event) => {
          if (!event.target.value && translationPreference) {
            void run("translation-local", () =>
              client.clearTranslationProviderPreference(translationPreference),
            );
            return;
          }
          const provider = translationProviders.find(
            (candidate) => candidate.id === event.target.value,
          );
          if (provider)
            void run(provider.id, () =>
              client.updateTranslationProviderPreference(
                provider,
                translationPreference,
              ),
            );
        }}
      >
        <option value="">Local Argos (default)</option>
        {translationPreference &&
          !translationProviders.some(
            (provider) => provider.id === translationPreference.providerId,
          ) && (
            <option value={translationPreference.providerId} disabled>
              {translationPreference.providerId} — saved, unavailable
            </option>
          )}
        {translationProviders.map((provider) => (
          <option key={provider.id} value={provider.id}>
            {provider.displayName}
          </option>
        ))}
      </select>
      <p>
        Saved preferences do not authorize paid work. Choose and consent to a
        provider in a project, review its estimate, then explicitly start.
      </p>
    </section>
  );
}

// Few people administer the platform, so its panel loads apart from startup.
const PlatformPanel = lazy(() =>
  import("./platform-language-services-panel.tsx").then(
    ({ PlatformLanguageServicesPanel }) => ({
      default: PlatformLanguageServicesPanel,
    }),
    () => ({ default: PlatformPanelDidNotLoad }),
  ),
);

export function PlatformPanelDidNotLoad() {
  return (
    <p className="form-message" role="status">
      Platform language administration didn’t load. Reload VERA to try again.
    </p>
  );
}

export function PlatformLanguageServicesPanel(
  props: ComponentProps<typeof PlatformPanel>,
) {
  return (
    <Suspense fallback={null}>
      <PlatformPanel {...props} />
    </Suspense>
  );
}

/** What a provider receives, in words: "transcript text". */
const sentData = (provider: CloudProviderDescriptor) =>
  provider.disclosure.dataCategories.join(", ").replaceAll("_", " ");

export function BatchTranscriptionProviderPanel({
  choices,
  freeNote,
}: {
  choices: ReturnType<typeof useProjectLanguageServices>;
  /** What the free choices are, where they do not run on this computer. */
  freeNote?: string;
}) {
  const id = useId();
  const {
    read,
    status,
    transcriptionExecutionPolicy,
    translationConsent,
    savedTranslation,
    choose,
  } = choices;
  const providers = read?.providers ?? [];
  const decision = (service: "translation" | "transcription") =>
    read?.project.services.find((entry) => entry.service === service)?.forYou;
  const speech = directProviderOptions(
    providers,
    "transcription",
    decision("transcription"),
  );
  const translation = directProviderOptions(
    providers,
    "translation",
    decision("translation"),
  );
  function explanation(service: "translation" | "transcription") {
    switch (decision(service)) {
      case "approval_required":
        return "A Producer must approve paid work for this service.";
      case "off":
        return "Paid work is off for this service in this project.";
      case "not_for_viewers":
        return "Paid work is unavailable to viewers.";
      case "not_set_up":
        return "No paid provider is set up for this service.";
      case "allowed":
        return "Choose a provider to accept its disclosure. Review the estimate before starting.";
      default:
        return status;
    }
  }
  return (
    <>
      <fieldset className="cloud-translation-consent">
        <legend>Transcription provider</legend>
        <label>
          <input
            type="radio"
            name={`${id}-transcription`}
            checked={transcriptionExecutionPolicy.execution === "local"}
            onChange={() => choose("transcription")}
          />{" "}
          Local Whisper (default)
        </label>
        {speech.map((provider) => (
          <label key={provider.id}>
            <input
              type="radio"
              name={`${id}-transcription`}
              checked={
                transcriptionExecutionPolicy.execution === "cloud" &&
                transcriptionExecutionPolicy.providerId === provider.id
              }
              onChange={() => choose("transcription", provider)}
            />
            <span>
              {provider.displayName} — I accept disclosure v
              {provider.disclosure.version}: {provider.disclosure.summary} (
              {sentData(provider)}).
            </span>
          </label>
        ))}
        <small>{explanation("transcription")}</small>
      </fieldset>
      <fieldset className="cloud-translation-consent">
        <legend>Translation provider</legend>
        <label>
          <input
            type="radio"
            name={`${id}-translation`}
            checked={!translationConsent && !savedTranslation}
            onChange={() => choose("translation")}
          />{" "}
          Local Argos (default)
        </label>
        {translation.map((provider) => {
          const saved = savedTranslation?.id === provider.id;
          const disclosure = `I accept disclosure v${provider.disclosure.version}: ${provider.disclosure.summary} (${sentData(provider)}).`;
          return (
            <Fragment key={provider.id}>
              <label>
                <input
                  id={`${id}-${provider.id}`}
                  type="radio"
                  name={`${id}-translation`}
                  checked={
                    saved || translationConsent?.provider === provider.id
                  }
                  onChange={() => choose("translation", provider)}
                />
                <span>
                  {provider.displayName}
                  {read?.preferredTranslationProviderId === provider.id
                    ? " (saved preference)"
                    : ""}
                  {!saved && ` — ${disclosure}`}
                </span>
              </label>
              {saved && (
                <>
                  <label>
                    <input
                      type="checkbox"
                      checked={false}
                      onChange={() => {
                        // This box goes once accepted, so keep the keyboard here.
                        document
                          .getElementById(`${id}-${provider.id}`)
                          ?.focus();
                        choose("translation", provider);
                      }}
                    />
                    <span>{disclosure}</span>
                  </label>
                  <small>Free translation is used until you accept this.</small>
                </>
              )}
            </Fragment>
          );
        })}
        <small>{explanation("translation")}</small>
      </fieldset>
      {freeNote && <small>{freeNote}</small>}
    </>
  );
}

function parseAdminProvider(payload: unknown): AdminProvider {
  return parseAdminProviders([payload])[0]!;
}
function parseAdminProviders(payload: unknown): AdminProvider[] {
  if (!Array.isArray(payload))
    throw new Error("Invalid provider administration response.");
  return payload.map((value) => {
    if (!value || typeof value !== "object")
      throw new Error("Invalid provider administration response.");
    const record = value as Record<string, unknown>;
    return {
      descriptor: CloudProviderDescriptorSchema.parse(record.descriptor),
      recommended: record.recommended === true,
      version: positiveInteger(record.version),
      ...(record.serverConfiguration &&
      typeof record.serverConfiguration === "object"
        ? {
            serverConfiguration: parseConfigurationHealth(
              record.serverConfiguration,
            ),
          }
        : {}),
    };
  });
}
function parseConfigurationHealth(value: object): {
  version: number;
  updatedAt: string;
} {
  const record = value as Record<string, unknown>;
  if (typeof record.updatedAt !== "string")
    throw new Error("Invalid provider configuration response.");
  return {
    version: positiveInteger(record.version),
    updatedAt: record.updatedAt,
  };
}
function positiveInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
    throw new Error("Invalid provider administration response.");
  return value;
}
function uniqueLanguages(
  values: readonly string[],
): readonly { value: string; label: string }[] {
  return [...new Set(values)]
    .sort((left, right) => left.localeCompare(right))
    .map((value) => ({ value, label: value }));
}
function readError(value: unknown, fallback: string): string {
  if (value && typeof value === "object") {
    const message = (value as { error?: { message?: unknown } }).error?.message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return fallback;
}
function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}
