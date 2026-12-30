import { describe, expect, it, vi } from "vitest";
import type {
  CloudProviderDescriptor,
  CloudProviderSelectionPreference,
} from "@research-video/contracts";
import {
  createAccountReadingClient,
  enabledTranslationProviders,
  readingLanguageOptions,
  readingProviderOptions,
  type AccountReadingRequest,
} from "./account-reading-settings.ts";

const userId = "00000000-0000-4000-8000-000000000001";
const now = "2026-08-26T00:00:00.000Z";
const profile = {
  id: userId,
  externalSubject: "fixture:alice",
  handle: "alice",
  displayName: "Alice",
  preferredLanguage: "en",
  createdAt: now,
  updatedAt: now,
  platformAdministrator: false,
};
const provider: CloudProviderDescriptor = {
  id: "provider-aurora",
  service: "translation",
  displayName: "Aurora Translate",
  adapterContractVersion: 1,
  configurationRevision: "cfg-1",
  capabilityRevision: "cap-1",
  supportedLanguages: [
    { language: "es", roles: ["target"], supportsAutoDetection: false },
    { language: "pt-BR", roles: ["target"], supportsAutoDetection: false },
    { language: "ja", roles: ["source"], supportsAutoDetection: false },
  ],
  inputModes: ["text_segments"],
  disclosure: {
    version: 1,
    title: "Transcript text",
    summary: "Selected transcript text leaves this device.",
    dataCategories: ["transcript_text"],
    publishedAt: now,
  },
  pricing: {
    currency: "USD",
    unit: "characters",
    amountMicros: 1,
    quantity: 1,
    effectiveAt: now,
  },
  state: "enabled",
};
const previous: CloudProviderSelectionPreference = {
  service: "translation",
  providerId: "disabled-provider",
  version: 7,
  updatedAt: now,
};
const PREFS = "/api/account/cloud-provider-selection-preferences";
const newKey = () => "fixture-key";
const signal = () => new AbortController().signal;

function mockRequest(...payloads: unknown[]) {
  const request = vi.fn<AccountReadingRequest>();
  for (const payload of payloads) request.mockResolvedValueOnce(payload);
  return request;
}

describe("account Reading requests", () => {
  it("reads and patches only the current profile, returning normalized server truth", async () => {
    const request = mockRequest(profile, {
      ...profile,
      preferredLanguage: "PT-br",
    });
    const client = createAccountReadingClient(
      request,
      userId,
      () => true,
      newKey,
    );
    const s = signal();
    expect(await client.readLanguage(s)).toBe("en");
    expect(await client.saveLanguage("pt-BR", s)).toBe("pt-BR");
    expect(request.mock.calls).toEqual([
      ["/api/session/profile", { signal: s }, false, expect.any(Function)],
      [
        "/api/session/profile",
        {
          method: "PATCH",
          body: JSON.stringify({ preferredLanguage: "pt-BR" }),
          signal: s,
        },
        false,
        expect.any(Function),
      ],
    ]);
  });

  it.each(["read", "save"] as const)(
    "rejects another account's profile on %s",
    async (operation) => {
      const request = mockRequest({
        ...profile,
        id: "00000000-0000-4000-8000-000000000002",
      });
      const client = createAccountReadingClient(request, userId, () => true);
      await expect(
        operation === "read"
          ? client.readLanguage(signal())
          : client.saveLanguage("fr", signal()),
      ).rejects.toThrow("Account changed.");
    },
  );

  it("reads only account provider preferences and the provider catalog independently", async () => {
    const request = mockRequest(
      [provider],
      [{ ...previous, service: "transcription" }, previous],
      [],
    );
    const client = createAccountReadingClient(request, userId, () => true);
    const s = signal();
    expect(await client.listProviders(s)).toEqual([provider]);
    expect(await client.readPreference(s)).toEqual(previous);
    expect(await client.readPreference(s)).toBeUndefined();
    expect(request.mock.calls).toEqual([
      [
        "/api/language-service-providers",
        { signal: s },
        false,
        expect.any(Function),
      ],
      [PREFS, { signal: s }, false, expect.any(Function)],
      [PREFS, { signal: s }, false, expect.any(Function)],
    ]);
  });

  it("creates, replaces, and clears using exact selection-only commands", async () => {
    const created = { ...previous, providerId: provider.id, version: 1 };
    const replaced = { ...created, version: 8 };
    const request = mockRequest(created, replaced, undefined);
    let key = 0;
    const client = createAccountReadingClient(
      request,
      userId,
      () => true,
      () => `key-${++key}`,
    );
    const s = signal();
    expect(await client.saveProvider(provider, undefined, s)).toEqual(created);
    expect(await client.saveProvider(provider, previous, s)).toEqual(replaced);
    await client.clearProvider(previous, s); // even if its provider is no longer enabled
    expect(request.mock.calls).toEqual([
      [
        PREFS + "/translation",
        {
          method: "PUT",
          body: JSON.stringify({
            providerId: provider.id,
            expectedVersion: 0,
            idempotencyKey: "key-1",
          }),
          signal: s,
        },
        false,
        expect.any(Function),
      ],
      [
        PREFS + "/translation",
        {
          method: "PUT",
          body: JSON.stringify({
            providerId: provider.id,
            expectedVersion: 7,
            idempotencyKey: "key-2",
          }),
          signal: s,
        },
        false,
        expect.any(Function),
      ],
      [
        PREFS + "/translation",
        {
          method: "DELETE",
          body: JSON.stringify({ expectedVersion: 7, idempotencyKey: "key-3" }),
          signal: s,
        },
        false,
        expect.any(Function),
      ],
    ]);
  });

  it("makes no requests for unavailable, wrong-service, or unchanged choices", async () => {
    const request = mockRequest();
    const key = vi.fn(newKey);
    const client = createAccountReadingClient(request, userId, () => true, key);
    const s = signal();
    await expect(
      client.saveProvider({ ...provider, state: "disabled" }, previous, s),
    ).rejects.toThrow("unavailable");
    await expect(
      client.saveProvider(
        { ...provider, service: "transcription" },
        previous,
        s,
      ),
    ).rejects.toThrow("unavailable");
    const wrongService = { ...previous, service: "transcription" as const };
    await expect(
      client.saveProvider(provider, wrongService, s),
    ).rejects.toThrow("Unexpected preference service");
    await expect(client.clearProvider(wrongService, s)).rejects.toThrow(
      "Unexpected preference service",
    );
    const same = { ...previous, providerId: provider.id };
    expect(await client.saveProvider(provider, same, s)).toEqual(same);
    await client.clearProvider(undefined, s);
    expect(request).not.toHaveBeenCalled();
    expect(key).not.toHaveBeenCalled();
  });

  it.each([
    { service: "transcription" },
    { providerId: "wrong-provider" },
    { version: 7 },
  ])("rejects an inconsistent mutation receipt %j", async (bad) => {
    const request = mockRequest({
      ...previous,
      providerId: provider.id,
      version: 8,
      ...bad,
    });
    const client = createAccountReadingClient(
      request,
      userId,
      () => true,
      newKey,
    );
    await expect(
      client.saveProvider(provider, previous, signal()),
    ).rejects.toThrow("Unexpected provider preference response");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not retry or reinterpret a failed read or conflict", async () => {
    const error = new Error("stale; reload before changing it");
    const request = vi.fn<AccountReadingRequest>().mockRejectedValue(error);
    const client = createAccountReadingClient(
      request,
      userId,
      () => true,
      newKey,
    );
    await expect(client.readPreference(signal())).rejects.toBe(error);
    await expect(
      client.saveProvider(provider, previous, signal()),
    ).rejects.toBe(error);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not send commands when identity is retired or dialog aborted", async () => {
    const request = mockRequest();
    const key = vi.fn(newKey);
    let active = false;
    const client = createAccountReadingClient(
      request,
      userId,
      () => active,
      key,
    );
    await expect(client.saveLanguage("fr", signal())).rejects.toMatchObject({
      name: "AbortError",
    });
    await expect(
      client.saveProvider(provider, previous, signal()),
    ).rejects.toMatchObject({ name: "AbortError" });
    active = true;
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.clearProvider(previous, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(request).not.toHaveBeenCalled();
    expect(key).not.toHaveBeenCalled();
  });

  it.each(["account", "dialog"] as const)(
    "discards an in-flight mutation when the %s changes",
    async (kind) => {
      let active = true;
      const controller = new AbortController();
      let resolve!: (payload: unknown) => void;
      const request = vi.fn<AccountReadingRequest>(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      const client = createAccountReadingClient(
        request,
        userId,
        () => active,
        newKey,
      );
      const pending = client.saveProvider(
        provider,
        previous,
        controller.signal,
      );
      const current = request.mock.calls[0]![3]!;
      expect(current()).toBe(true);
      if (kind === "account") active = false;
      else controller.abort();
      expect(current()).toBe(false);
      resolve({ ...previous, providerId: provider.id, version: 8 });
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    },
  );
});

describe("account Reading options", () => {
  it("keeps the stable design choices and saved language, plus only enabled translation targets", () => {
    const disabled: CloudProviderDescriptor = {
      ...provider,
      id: "disabled-provider",
      state: "disabled",
      supportedLanguages: [
        { language: "de", roles: ["target"], supportsAutoDetection: false },
      ],
    };
    const speech: CloudProviderDescriptor = {
      ...provider,
      id: "speech-provider",
      service: "transcription",
      supportedLanguages: [
        { language: "it", roles: ["target"], supportsAutoDetection: false },
      ],
    };
    expect(enabledTranslationProviders([disabled, speech, provider])).toEqual([
      provider,
    ]);
    const options = readingLanguageOptions([disabled, speech, provider], "nl");
    expect(options.map((o) => o.value)).toEqual([
      "en",
      "es",
      "pt",
      "fr",
      "kea",
      "pt-BR",
      "nl",
    ]);
    expect(options.at(-1)).toEqual({ value: "nl", label: "nl — saved" });
    expect(readingLanguageOptions([], "en").map((o) => o.value)).toEqual([
      "en",
      "es",
      "pt",
      "fr",
      "kea",
    ]);
  });
});

it("shows a disabled or missing saved provider without hiding None", () => {
  const disabled: CloudProviderDescriptor = {
    ...provider,
    id: previous.providerId,
    displayName: "Old Translate",
    state: "disabled",
  };
  const none = { value: "", label: "None (free only)", disabled: false };
  const available = {
    value: provider.id,
    label: provider.displayName,
    disabled: false,
  };
  expect(readingProviderOptions([provider, disabled])).toEqual([
    none,
    available,
  ]);
  expect(readingProviderOptions([provider, disabled], previous)).toEqual([
    none,
    available,
    {
      value: previous.providerId,
      label: "Old Translate — saved, unavailable",
      disabled: true,
    },
  ]);
  expect(readingProviderOptions([], previous)).toEqual([
    none,
    {
      value: previous.providerId,
      label: "disabled-provider — saved, unavailable",
      disabled: true,
    },
  ]);
  expect(
    readingProviderOptions([provider], {
      ...previous,
      providerId: provider.id,
    }),
  ).toEqual([none, available]);
});

it("rejects a late read even if the request did not respect cancellation", async () => {
  let active = true;
  const request = vi.fn<AccountReadingRequest>(async () => {
    active = false;
    return [previous];
  });
  const client = createAccountReadingClient(request, userId, () => active);
  await expect(client.readPreference(signal())).rejects.toMatchObject({
    name: "AbortError",
  });
});

it("rejects invalid response payloads rather than inventing defaults", async () => {
  const request = mockRequest({}, null, [{ ...previous, version: 0 }]);
  const client = createAccountReadingClient(request, userId, () => true);
  await expect(client.readLanguage(signal())).rejects.toThrow();
  await expect(client.listProviders(signal())).rejects.toThrow();
  await expect(client.readPreference(signal())).rejects.toThrow();
});
