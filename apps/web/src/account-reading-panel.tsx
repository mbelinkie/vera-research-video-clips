import { useLayoutEffect, useRef, useState } from "react";
import type {
  CloudProviderDescriptor,
  CloudProviderSelectionPreference,
} from "@research-video/contracts";
import {
  enabledTranslationProviders,
  readingLanguageOptions,
  readingProviderOptions,
  type AccountReadingClient,
} from "./account-reading-settings.ts";

export type AccountReadingSource = {
  scopeKey: string;
  client: AccountReadingClient;
};

type Field<T> = {
  confirmed?: T;
  phase: "loading" | "ready" | "saving" | "saved" | "error";
};

type ProviderState = {
  providers: CloudProviderDescriptor[];
  preference: CloudProviderSelectionPreference | undefined;
};

export function AccountReadingPanel({
  source,
}: {
  source: AccountReadingSource;
}) {
  // The scope key at the dialog boundary remounts this panel for a new account.
  const latest = useRef(source);
  latest.current = source;
  const lifetime = useRef<AbortController | undefined>(undefined);
  const languageLock = useRef(false);
  const providerLock = useRef(false);
  const [language, setLanguage] = useState<Field<string>>({ phase: "loading" });
  const [provider, setProvider] = useState<Field<ProviderState>>({
    phase: "loading",
  });

  const current = (controller: AbortController) =>
    lifetime.current === controller &&
    !controller.signal.aborted &&
    latest.current.scopeKey === source.scopeKey;

  async function readLanguage(controller: AbortController) {
    if (!current(controller) || languageLock.current) return;
    languageLock.current = true;
    setLanguage((old) => ({ ...old, phase: "loading" }));
    try {
      const confirmed = await latest.current.client.readLanguage(
        controller.signal,
      );
      if (current(controller)) setLanguage({ confirmed, phase: "ready" });
    } catch {
      if (current(controller))
        setLanguage((old) => ({ ...old, phase: "error" }));
    } finally {
      if (current(controller)) languageLock.current = false;
    }
  }

  async function readProvider(controller: AbortController) {
    if (!current(controller) || providerLock.current) return;
    providerLock.current = true;
    setProvider((old) => ({ ...old, phase: "loading" }));
    try {
      // Wait for both reads to settle before permitting another read.
      const [catalog, saved] = await Promise.allSettled([
        latest.current.client.listProviders(controller.signal),
        latest.current.client.readPreference(controller.signal),
      ]);
      if (!current(controller)) return;
      if (catalog.status !== "fulfilled" || saved.status !== "fulfilled")
        throw new Error("Provider settings unavailable.");
      setProvider({
        confirmed: { providers: catalog.value, preference: saved.value },
        phase: "ready",
      });
    } catch {
      if (current(controller))
        setProvider((old) => ({ ...old, phase: "error" }));
    } finally {
      if (current(controller)) providerLock.current = false;
    }
  }

  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    languageLock.current = false;
    providerLock.current = false;
    setLanguage({ phase: "loading" });
    setProvider({ phase: "loading" });
    void readLanguage(controller);
    void readProvider(controller);
    return () => {
      controller.abort();
      lifetime.current = undefined;
    };
  }, [source.scopeKey]);

  async function saveLanguage(value: string) {
    const controller = lifetime.current;
    if (
      !controller ||
      !current(controller) ||
      languageLock.current ||
      !editable(language) ||
      !language.confirmed ||
      value === language.confirmed ||
      !readingLanguageOptions(
        provider.confirmed?.providers ?? [],
        language.confirmed,
      ).some((option) => option.value === value)
    )
      return;
    languageLock.current = true;
    setLanguage((old) => ({ ...old, phase: "saving" }));
    try {
      const confirmed = await latest.current.client.saveLanguage(
        value,
        controller.signal,
      );
      if (current(controller)) setLanguage({ confirmed, phase: "saved" });
    } catch {
      if (current(controller))
        setLanguage((old) => ({ ...old, phase: "error" }));
    } finally {
      if (current(controller)) languageLock.current = false;
    }
  }

  async function saveProvider(value: string) {
    const controller = lifetime.current;
    const previous = provider.confirmed;
    if (
      !controller ||
      !current(controller) ||
      providerLock.current ||
      !editable(provider) ||
      !previous ||
      value === (previous.preference?.providerId ?? "")
    )
      return;
    const selected = enabledTranslationProviders(previous.providers).find(
      (entry) => entry.id === value,
    );
    if (value && !selected) return;
    providerLock.current = true;
    setProvider((old) => ({ ...old, phase: "saving" }));
    try {
      let preference: CloudProviderSelectionPreference | undefined;
      if (selected) {
        preference = await latest.current.client.saveProvider(
          selected,
          previous.preference,
          controller.signal,
        );
      } else {
        await latest.current.client.clearProvider(
          previous.preference,
          controller.signal,
        );
      }
      if (current(controller))
        setProvider({ confirmed: { ...previous, preference }, phase: "saved" });
    } catch {
      if (current(controller))
        setProvider((old) => ({ ...old, phase: "error" }));
    } finally {
      if (current(controller)) providerLock.current = false;
    }
  }

  return (
    <section
      className="account-reading"
      aria-labelledby="account-reading-title"
    >
      <div>
        <h2 id="account-reading-title">Reading</h2>
        <p>The language you read transcripts in, on every project.</p>
      </div>
      <div className="account-reading-box">
        <label>
          Preferred transcript language
          <select
            value={language.confirmed ?? ""}
            disabled={!editable(language)}
            onChange={(event) => void saveLanguage(event.target.value)}
          >
            {!language.confirmed && <option value="">Not loaded</option>}
            {readingLanguageOptions(
              provider.confirmed?.providers ?? [],
              language.confirmed,
            ).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <p>
          The transcript in the language spoken is always kept. Your preference
          applies on every project, even when no translation route is available.
        </p>
        <p>
          Changing your language never starts paid work. Existing logged clips
          are unchanged.
        </p>
        <FieldFeedback
          field={language}
          name="language"
          retry={() => {
            if (lifetime.current) void readLanguage(lifetime.current);
          }}
        />
      </div>
      <div className="account-reading-box">
        <label>
          Saved translation provider
          <select
            value={provider.confirmed?.preference?.providerId ?? ""}
            disabled={!editable(provider)}
            onChange={(event) => void saveProvider(event.target.value)}
          >
            {!provider.confirmed ? (
              <option value="">Not loaded</option>
            ) : (
              readingProviderOptions(
                provider.confirmed.providers,
                provider.confirmed.preference,
              ).map((option) => (
                <option
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled}
                >
                  {option.label}
                </option>
              ))
            )}
          </select>
        </label>
        <p>
          Saving a provider never starts paid work. You still pick a project,
          see the estimate and press Start.
        </p>
        <FieldFeedback
          field={provider}
          name="provider"
          retry={() => {
            if (lifetime.current) void readProvider(lifetime.current);
          }}
        />
      </div>
    </section>
  );
}

function editable(field: Field<unknown>) {
  return field.phase === "ready" || field.phase === "saved";
}

function FieldFeedback({
  field,
  name,
  retry,
}: {
  field: Field<unknown>;
  name: string;
  retry(): void;
}) {
  if (field.phase === "error")
    return (
      <div>
        <p role="alert">
          Unable to confirm {name} settings. Reload before changing them again.
        </p>
        <button type="button" onClick={retry}>
          Retry {name}
        </button>
      </div>
    );
  if (field.phase === "loading") return <p role="status">Loading {name}…</p>;
  if (field.phase === "saving") return <p role="status">Saving {name}…</p>;
  if (field.phase === "saved")
    return <p role="status">Saved · applies on every project</p>;
  return null;
}
