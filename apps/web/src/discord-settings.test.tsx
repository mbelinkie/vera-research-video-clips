import { act, useEffect } from "react";
import { expect, it, vi } from "vitest";
import {
  DiscordSettings,
  type DiscordSettingsSource,
} from "./discord-settings.tsx";
import { renderPanel } from "./test-support/render-panel.ts";

it("1045 connects explicitly once, reports a refusal and allows retry", async () => {
  let reject!: (error: Error) => void;
  const connect = vi.fn(
    () =>
      new Promise<void>((_, fail) => {
        reject = fail;
      }),
  );
  const source: DiscordSettingsSource = {
    scopeKey: "a",
    methods: { emailPassword: true, discordUsername: null },
    connect,
  };
  const panel = await renderPanel(
    <DiscordSettings source={source} name="Alice" onClose={() => {}} />,
  );
  try {
    expect(panel.host.textContent).toContain("Email and password");
    const button = panel.button("Connect Discord");
    await act(async () => {
      panel.click(button);
      panel.click(button);
    });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(panel.button("Connecting…").disabled).toBe(true);
    await act(async () =>
      reject(new Error("That Discord account could not be connected.")),
    );
    expect(panel.host.querySelector('[role="alert"]')?.textContent).toContain(
      "could not be connected",
    );
    await act(async () => panel.click(panel.button("Connect Discord")));
    expect(connect).toHaveBeenCalledTimes(2);
  } finally {
    await panel.unmount();
  }
});

it("1045 shows confirmed methods only and never offers unlink", async () => {
  const connect = vi.fn(async () => {});
  const source: DiscordSettingsSource = {
    scopeKey: "a",
    methods: { emailPassword: false, discordUsername: "current.discord" },
    connect,
  };
  const panel = await renderPanel(
    <DiscordSettings source={source} name="Jordan" onClose={() => {}} />,
  );
  try {
    expect(panel.host.textContent).toContain("current.discord");
    expect(panel.host.textContent).not.toContain("Email and password");
    expect(panel.host.textContent).not.toMatch(/Disconnect|Connect Discord/);
    await panel.rerender(
      <DiscordSettings
        source={{
          ...source,
          methods: { emailPassword: true, discordUsername: "linked.discord" },
        }}
        name="Jordan"
        onClose={() => {}}
      />,
    );
    expect(panel.host.textContent).toContain("Email and password");
    expect(panel.host.textContent).toContain("linked.discord");
    expect(panel.host.textContent).not.toMatch(/Disconnect|Connect Discord/);
    expect(connect).not.toHaveBeenCalled();
  } finally {
    await panel.unmount();
  }
});

it("1045 closing settings aborts the pending link and invalidates navigation", async () => {
  let active!: () => boolean;
  let signal!: AbortSignal;
  const connect = vi.fn(async (s: AbortSignal, current: () => boolean) => {
    signal = s;
    active = current;
  });
  const close = vi.fn();
  const source: DiscordSettingsSource = {
    scopeKey: "a",
    methods: { emailPassword: true, discordUsername: null },
    connect,
  };
  const panel = await renderPanel(
    <DiscordSettings source={source} name="Alice" onClose={close} />,
  );
  try {
    await act(async () => panel.click(panel.button("Connect Discord")));
    expect(active()).toBe(true);
    await act(async () => panel.click(panel.button("Close")));
    expect(signal.aborted).toBe(true);
    expect(active()).toBe(false);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    await panel.unmount();
  }
});

it("1129 shows only the current own email and omits an unavailable address", async () => {
  const source: DiscordSettingsSource = {
    scopeKey: "a",
    methods: {
      emailPassword: true,
      discordUsername: null,
      verifiedEmail: "alice@example.test",
    },
    connect: vi.fn(async () => {}),
  };
  const panel = await renderPanel(
    <DiscordSettings source={source} name="Alice" onClose={() => {}} />,
  );
  try {
    const row = () =>
      [...panel.host.querySelectorAll(".discord-settings-row")].find(
        (element) =>
          element.querySelector("strong")?.textContent === "Email and password",
      );
    expect(row()?.firstElementChild?.querySelector("span")?.textContent).toBe(
      "alice@example.test",
    );
    expect(row()?.querySelector(".discord-settings-on")?.textContent).toBe(
      "On",
    );
    await panel.rerender(
      <DiscordSettings
        source={{
          ...source,
          scopeKey: "b",
          methods: {
            emailPassword: true,
            discordUsername: "linked.discord",
            verifiedEmail: "bob@example.test",
          },
        }}
        name="Bob"
        onClose={() => {}}
      />,
    );
    expect(row()?.firstElementChild?.querySelector("span")?.textContent).toBe(
      "bob@example.test",
    );
    expect(panel.host.textContent).not.toContain("alice@example.test");
    await panel.rerender(
      <DiscordSettings
        source={{
          ...source,
          scopeKey: "b",
          methods: {
            emailPassword: true,
            discordUsername: "linked.discord",
          },
        }}
        name="Bob"
        onClose={() => {}}
      />,
    );
    expect(row()).toBeDefined();
    expect(row()?.firstElementChild?.querySelector("span")).toBeNull();
    expect(row()?.querySelector(".discord-settings-on")?.textContent).toBe(
      "On",
    );
    expect(panel.host.textContent).not.toContain("bob@example.test");
    await panel.rerender(
      <DiscordSettings
        source={{
          ...source,
          scopeKey: "c",
          methods: {
            emailPassword: false,
            discordUsername: "standalone.discord",
          },
        }}
        name="Jordan"
        onClose={() => {}}
      />,
    );
    expect(row()).toBeUndefined();
    expect(panel.host.textContent).toContain("standalone.discord");
    expect(panel.host.textContent).not.toContain("@example.test");
  } finally {
    await panel.unmount();
  }
});

it("981 gives YouTube comments its own line after Reading, read only when chosen", async () => {
  const source: DiscordSettingsSource = {
    scopeKey: "account",
    methods: { emailPassword: true, discordUsername: null },
    connect: vi.fn(async () => {}),
  };
  const pending = () => new Promise<never>(() => {});
  const reading = {
    scopeKey: "account",
    client: {
      readLanguage: pending,
      saveLanguage: pending,
      listProviders: pending,
      readPreference: pending,
      saveProvider: pending,
      clearProvider: pending,
    },
  };
  const mounted = vi.fn();
  function Switch() {
    useEffect(() => mounted(), []);
    return <input type="checkbox" role="switch" />;
  }
  const settings = (withSource: boolean) => (
    <DiscordSettings
      source={withSource ? source : undefined}
      reading={reading}
      name="Alice"
      personalSettings={<Switch />}
      onClose={() => {}}
    />
  );
  const panel = await renderPanel(settings(true));
  const current = () =>
    panel.host.querySelector('nav [aria-current="page"]')?.textContent;
  try {
    expect(
      [...panel.host.querySelectorAll("nav button")].map(
        (button) => button.textContent,
      ),
    ).toEqual(["You", "Reading", "YouTube comments"]);
    expect(current()).toBe("You");
    expect(panel.host.querySelector('[role="switch"]')).toBeNull();
    expect(mounted).not.toHaveBeenCalled();
    await act(async () => panel.click(panel.button("YouTube comments")));
    expect(current()).toBe("YouTube comments");
    expect(panel.host.querySelector('[role="switch"]')).not.toBeNull();
    await act(async () => panel.click(panel.button("Reading")));
    expect(panel.host.querySelector('[role="switch"]')).toBeNull();
    // Losing the sign-in section keeps the person where they are.
    await panel.rerender(settings(false));
    expect(current()).toBe("Reading");
  } finally {
    await panel.unmount();
  }
});
