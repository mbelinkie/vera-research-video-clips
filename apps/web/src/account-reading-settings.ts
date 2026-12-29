import {
  CloudProviderDescriptorSchema,
  CloudProviderSelectionPreferenceSchema,
  SessionProfileSchema,
  UpdateSessionProfileRequestSchema,
  UpdateCloudProviderSelectionPreferenceRequestSchema,
  ClearCloudProviderPreferenceRequestSchema,
  type CloudProviderDescriptor,
  type CloudProviderSelectionPreference,
} from "@research-video/contracts";
import { translationLanguageOptions } from "./language-service-panels.tsx";

export type AccountReadingRequest = (
  path: string,
  init?: RequestInit,
  membershipRead?: boolean,
  readCurrent?: () => boolean,
) => Promise<unknown>;

const PROFILE = "/api/session/profile";
const PROVIDERS = "/api/language-service-providers";
const PREFS = "/api/account/cloud-provider-selection-preferences";

export function createAccountReadingClient(
  request: AccountReadingRequest,
  userId: string,
  accountCurrent: () => boolean,
  newKey: () => string = () => crypto.randomUUID(),
) {
  function requireCurrent(signal: AbortSignal) {
    if (signal.aborted || !accountCurrent())
      throw new DOMException("Account changed.", "AbortError");
  }
  async function send(
    path: string,
    signal: AbortSignal,
    init: RequestInit = {},
  ) {
    const current = () => !signal.aborted && accountCurrent();
    requireCurrent(signal);
    try {
      const payload = await request(path, { ...init, signal }, false, current);
      requireCurrent(signal);
      return payload;
    } catch (error) {
      requireCurrent(signal);
      throw error;
    }
  }
  async function profile(signal: AbortSignal, init?: RequestInit) {
    const payload = await send(PROFILE, signal, init);
    requireCurrent(signal);
    const result = SessionProfileSchema.parse(payload);
    if (result.id !== userId) throw new Error("Account changed.");
    return result.preferredLanguage;
  }
  return {
    readLanguage: (signal: AbortSignal) => profile(signal),
    saveLanguage: (language: string, signal: AbortSignal) =>
      profile(signal, {
        method: "PATCH",
        body: JSON.stringify(
          UpdateSessionProfileRequestSchema.parse({
            preferredLanguage: language,
          }),
        ),
      }),
    listProviders: async (signal: AbortSignal) => {
      const payload = await send(PROVIDERS, signal);
      requireCurrent(signal);
      return CloudProviderDescriptorSchema.array().parse(payload);
    },
    readPreference: async (signal: AbortSignal) => {
      const payload = await send(PREFS, signal);
      requireCurrent(signal);
      return CloudProviderSelectionPreferenceSchema.array()
        .parse(payload)
        .find((p) => p.service === "translation");
    },
    saveProvider: async (
      provider: CloudProviderDescriptor,
      previous: CloudProviderSelectionPreference | undefined,
      signal: AbortSignal,
    ) => {
      requireCurrent(signal);
      if (provider.service !== "translation" || provider.state !== "enabled")
        throw new Error("That translation provider is unavailable.");
      if (previous && previous.service !== "translation")
        throw new Error("Unexpected preference service.");
      if (previous?.providerId === provider.id) return previous;
      const expectedVersion = previous?.version ?? 0;
      const payload = await send(PREFS + "/translation", signal, {
        method: "PUT",
        body: JSON.stringify(
          UpdateCloudProviderSelectionPreferenceRequestSchema.parse({
            providerId: provider.id,
            expectedVersion,
            idempotencyKey: newKey(),
          }),
        ),
      });
      requireCurrent(signal);
      const next = CloudProviderSelectionPreferenceSchema.parse(payload);
      if (
        next.service !== "translation" ||
        next.providerId !== provider.id ||
        next.version !== expectedVersion + 1
      )
        throw new Error("Unexpected provider preference response.");
      return next;
    },
    clearProvider: async (
      previous: CloudProviderSelectionPreference | undefined,
      signal: AbortSignal,
    ) => {
      requireCurrent(signal);
      if (!previous) return;
      if (previous.service !== "translation")
        throw new Error("Unexpected preference service.");
      await send(PREFS + "/translation", signal, {
        method: "DELETE",
        body: JSON.stringify(
          ClearCloudProviderPreferenceRequestSchema.parse({
            expectedVersion: previous.version,
            idempotencyKey: newKey(),
          }),
        ),
      });
      requireCurrent(signal);
    },
  };
}

export type AccountReadingClient = ReturnType<
  typeof createAccountReadingClient
>;

export function enabledTranslationProviders(
  providers: readonly CloudProviderDescriptor[],
) {
  return providers.filter(
    (p) => p.service === "translation" && p.state === "enabled",
  );
}

/** The saved choice is never silently replaced by a different enabled provider. */
export function readingProviderOptions(
  providers: readonly CloudProviderDescriptor[],
  saved?: CloudProviderSelectionPreference,
) {
  const options = [
    { value: "", label: "None (free only)", disabled: false },
    ...enabledTranslationProviders(providers).map((provider) => ({
      value: provider.id,
      label: provider.displayName,
      disabled: false,
    })),
  ];
  if (
    saved?.service === "translation" &&
    !options.some((option) => option.value === saved.providerId)
  ) {
    const known = providers.find(
      (provider) =>
        provider.id === saved.providerId && provider.service === "translation",
    );
    options.push({
      value: saved.providerId,
      label: `${known?.displayName ?? saved.providerId} — saved, unavailable`,
      disabled: true,
    });
  }
  return options;
}

export function readingLanguageOptions(
  providers: readonly CloudProviderDescriptor[],
  saved?: string,
) {
  const options = new Map<string, string>([
    ["en", "English"],
    ["es", "Spanish"],
    ["pt", "Portuguese"],
    ["fr", "French"],
    ["kea", "Kriolu (Cape Verdean Creole)"],
  ]);
  const names = new Intl.DisplayNames(["en"], { type: "language" });
  for (const { value, label } of translationLanguageOptions(providers)) {
    if (options.has(value)) continue;
    let name = label;
    try {
      name = names.of(value) ?? label;
    } catch {
      /* retain tag */
    }
    options.set(value, name);
  }
  if (saved && !options.has(saved)) options.set(saved, saved + " — saved");
  return Array.from(options, ([value, label]) => ({ value, label }));
}
