import { act } from "react";
import { expect, it, vi } from "vitest";
import type {
  CloudProviderDescriptor,
  CloudProviderSelectionPreference,
} from "@research-video/contracts";
import { AccountReadingPanel } from "./account-reading-panel.tsx";
import type { AccountReadingClient } from "./account-reading-settings.ts";
import { DiscordSettings } from "./discord-settings.tsx";
import { renderPanel } from "./test-support/render-panel.ts";

const now = "2026-12-28T00:00:00.000Z";
const enabled: CloudProviderDescriptor = {
  id: "enabled",
  service: "translation",
  displayName: "Fixture Translate",
  adapterContractVersion: 1,
  configurationRevision: "cfg-1",
  capabilityRevision: "cap-1",
  supportedLanguages: [
    { language: "es", roles: ["target"], supportsAutoDetection: false },
  ],
  inputModes: ["text_segments"],
  state: "enabled",
  disclosure: {
    version: 1,
    title: "Transcript text",
    summary: "Synthetic",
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
};
const retired: CloudProviderSelectionPreference = {
  service: "translation",
  providerId: "retired",
  version: 7,
  updatedAt: now,
};

function fixture() {
  return {
    readLanguage: vi.fn<AccountReadingClient["readLanguage"]>(async () => "en"),
    saveLanguage: vi.fn<AccountReadingClient["saveLanguage"]>(
      async (language) => language,
    ),
    listProviders: vi.fn<AccountReadingClient["listProviders"]>(async () => [
      enabled,
    ]),
    readPreference: vi.fn<AccountReadingClient["readPreference"]>(
      async () => undefined,
    ),
    saveProvider: vi.fn<AccountReadingClient["saveProvider"]>(
      async (p, previous) => ({
        service: "translation",
        providerId: p.id,
        version: (previous?.version ?? 0) + 1,
        updatedAt: now,
      }),
    ),
    clearProvider: vi.fn<AccountReadingClient["clearProvider"]>(async () => {}),
  };
}

function choose(select: HTMLSelectElement, value: string) {
  for (const option of select.querySelectorAll("option")) {
    if (option.value === value) option.setAttribute("selected", "");
    else option.removeAttribute("selected");
  }
  select.dispatchEvent(new window.Event("change", { bubbles: true }));
}
function selects(panel: Awaited<ReturnType<typeof renderPanel>>) {
  return Array.from(panel.host.querySelectorAll<HTMLSelectElement>("select"));
}

function selectPair(panel: Awaited<ReturnType<typeof renderPanel>>) {
  const [language, provider] = selects(panel);
  if (!language || !provider) throw new Error("Missing Reading controls");
  return [language, provider] as const;
}

it("saves language and clears a retired provider without replacing it silently", async () => {
  const client = fixture();
  client.readPreference.mockResolvedValue(retired);
  const panel = await renderPanel(
    <AccountReadingPanel source={{ scopeKey: "alice", client }} />,
  );
  try {
    const [language, provider] = selectPair(panel);
    expect(language.value).toBe("en");
    expect(provider.value).toBe("retired");
    expect(
      provider.querySelector('option[value="retired"]')?.textContent,
    ).toContain("saved, unavailable");
    expect(
      provider
        .querySelector('option[value="retired"]')
        ?.hasAttribute("disabled"),
    ).toBe(true);
    expect(panel.host.textContent).not.toMatch(
      /Request access|Withdraw access/,
    );
    await act(async () => choose(language, "es"));
    expect(client.saveLanguage).toHaveBeenCalledExactlyOnceWith(
      "es",
      expect.any(AbortSignal),
    );
    expect(language.value).toBe("es");
    await act(async () => choose(provider, ""));
    expect(client.clearProvider).toHaveBeenCalledExactlyOnceWith(
      retired,
      expect.any(AbortSignal),
    );
    expect(provider.value).toBe("");
    await act(async () => choose(provider, "enabled"));
    expect(client.saveProvider).toHaveBeenCalledExactlyOnceWith(
      enabled,
      undefined,
      expect.any(AbortSignal),
    );
    expect(provider.value).toBe("enabled");
    expect(panel.host.textContent).toContain(
      "Saving a provider never starts paid work.",
    );
  } finally {
    await panel.unmount();
  }
});

it("does not treat a failed preference read as None; language is independently usable", async () => {
  const client = fixture();
  client.readPreference.mockRejectedValueOnce(new Error("offline"));
  const panel = await renderPanel(
    <AccountReadingPanel source={{ scopeKey: "alice", client }} />,
  );
  try {
    const [language, provider] = selectPair(panel);
    expect(language.disabled).toBe(false);
    expect(provider.disabled).toBe(true);
    expect(provider.textContent).toBe("Not loaded");
    expect(panel.host.querySelector('[role="alert"]')?.textContent).toContain(
      "provider settings",
    );
    expect(client.clearProvider).not.toHaveBeenCalled();
    await act(async () => panel.click(panel.button("Retry provider")));
    expect(provider.disabled).toBe(false);
    expect(provider.querySelector('option[value=""]')?.textContent).toBe(
      "None (free only)",
    );
  } finally {
    await panel.unmount();
  }
});

it("blocks duplicate saves and requires authoritative reload after an ambiguous mutation", async () => {
  const client = fixture();
  let reject!: (error: Error) => void;
  let providerControl!: HTMLSelectElement;
  client.saveProvider.mockImplementationOnce(() => {
    // Re-enter before the first event can commit its disabled state.
    choose(providerControl, "enabled");
    return new Promise((_, fail) => {
      reject = fail;
    });
  });
  const panel = await renderPanel(
    <AccountReadingPanel source={{ scopeKey: "alice", client }} />,
  );
  try {
    const [, provider] = selectPair(panel);
    providerControl = provider;
    await act(async () => {
      choose(provider, "enabled");
      choose(provider, "enabled");
    });
    expect(client.saveProvider).toHaveBeenCalledTimes(1);
    expect(provider.disabled).toBe(true);
    await act(async () => reject(new Error("conflict")));
    expect(provider.disabled).toBe(true);
    expect(panel.host.querySelector('[role="alert"]')?.textContent).toContain(
      "Reload",
    );
    client.readPreference.mockResolvedValue(retired);
    await act(async () => panel.click(panel.button("Retry provider")));
    expect(provider.value).toBe("retired");
    expect(provider.disabled).toBe(false);
    expect(client.saveProvider).toHaveBeenCalledTimes(1);
  } finally {
    await panel.unmount();
  }
});

it("aborts a pending Reading save on close, and reopens from server truth", async () => {
  const client = fixture();
  let finish!: (language: string) => void;
  client.saveLanguage.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const close = vi.fn();
  const panel = await renderPanel(
    <DiscordSettings
      reading={{ scopeKey: "alice", client }}
      name="Alice"
      onClose={close}
    />,
  );
  try {
    expect(panel.host.textContent).not.toContain("Connect Discord");
    await act(async () => choose(selectPair(panel)[0], "fr"));
    const signal = client.saveLanguage.mock.calls[0]![1];
    await act(async () => panel.click(panel.button("Close")));
    expect(close).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(true);
    await act(async () => finish("fr"));
    expect(selects(panel)).toHaveLength(0);
    const other = fixture();
    other.readLanguage.mockResolvedValue("pt");
    await panel.rerender(
      <DiscordSettings
        key="bob"
        reading={{ scopeKey: "bob", client: other }}
        name="Bob"
        onClose={close}
      />,
    );
    expect(selectPair(panel)[0].value).toBe("pt");
  } finally {
    await panel.unmount();
  }
});

it("keeps Discord sign-in and Reading in one dialog", async () => {
  const client = fixture();
  const connect = vi.fn(async () => {});
  const panel = await renderPanel(
    <DiscordSettings
      source={{
        scopeKey: "alice",
        methods: { emailPassword: true, discordUsername: null },
        connect,
      }}
      reading={{ scopeKey: "alice", client }}
      name="Alice"
      onClose={() => {}}
    />,
  );
  try {
    expect(panel.host.querySelectorAll("dialog")).toHaveLength(1);
    expect(panel.button("Connect Discord")).toBeDefined();
    expect(client.readLanguage).not.toHaveBeenCalled();
    await act(async () => panel.click(panel.button("Reading")));
    expect(selects(panel)).toHaveLength(2);
    expect(
      panel.find('[aria-labelledby="discord-methods"]').hasAttribute("hidden"),
    ).toBe(true);
    await act(async () => panel.click(panel.button("You")));
    expect(
      panel.find('[aria-labelledby="discord-methods"]').hasAttribute("hidden"),
    ).toBe(false);
    expect(connect).not.toHaveBeenCalled();
  } finally {
    await panel.unmount();
  }
});

it("invalidates delayed reads across account changes", async () => {
  const old = fixture();
  let finish!: (language: string) => void;
  old.readLanguage.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const next = fixture();
  next.readLanguage.mockResolvedValue("kea");
  const panel = await renderPanel(
    <AccountReadingPanel source={{ scopeKey: "alice", client: old }} />,
  );
  try {
    const signal = old.readLanguage.mock.calls[0]![0];
    await panel.rerender(
      <AccountReadingPanel source={{ scopeKey: "bob", client: next }} />,
    );
    expect(signal.aborted).toBe(true);
    await act(async () => finish("fr"));
    expect(selectPair(panel)[0].value).toBe("kea");
    expect(old.saveLanguage).not.toHaveBeenCalled();
  } finally {
    await panel.unmount();
  }
});

it("retires an in-flight Discord link when Discord disappears and cannot revive it on re-enable", async () => {
  const client = fixture();
  let active: (() => boolean) | undefined;
  let signal: AbortSignal | undefined;
  const connect = vi.fn(async (s: AbortSignal, current: () => boolean) => {
    signal = s;
    active = current;
  });
  const reading = { scopeKey: "alice", client };
  const source = {
    scopeKey: "alice",
    methods: { emailPassword: true, discordUsername: null },
    connect,
  };
  const view = (discord: typeof source | undefined) => (
    <DiscordSettings
      source={discord}
      reading={reading}
      name="Alice"
      onClose={() => {}}
    />
  );
  const panel = await renderPanel(view(source));
  try {
    await act(async () => panel.click(panel.button("Connect Discord")));
    const oldActive = active!;
    const oldSignal = signal!;
    expect(oldActive()).toBe(true);
    await panel.rerender(view(undefined));
    expect(oldSignal.aborted).toBe(true);
    expect(oldActive()).toBe(false);
    await panel.rerender(view(source));
    expect(oldActive()).toBe(false);
    await act(async () => panel.click(panel.button("You")));
    await act(async () => panel.click(panel.button("Connect Discord")));
    expect(connect).toHaveBeenCalledTimes(2);
    expect(active!()).toBe(true);
    expect(oldActive()).toBe(false);
  } finally {
    await panel.unmount();
  }
});
