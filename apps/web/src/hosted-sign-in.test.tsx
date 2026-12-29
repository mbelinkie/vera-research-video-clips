import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { HostedSignIn } from "./hosted-sign-in.tsx";
import {
  BrowserSessionSchema,
  discordResultNotice,
  discordSignInAvailable,
  hostedLoginUrl,
  showDiscordChoice,
  signInValues,
} from "./account-state.ts";
import {
  discordFailureMessage,
  type DiscordFailure,
} from "./discord-account-values.ts";
import { signInReturnTo } from "./project-address.ts";
import { renderPanel } from "./test-support/render-panel.ts";

const signedOut = BrowserSessionSchema.parse({
  authenticated: false,
  registered: false,
  discordSignInEnabled: true,
});
const registered = (id: string, connected: boolean, token = "a".repeat(43)) =>
  BrowserSessionSchema.parse({
    authenticated: true,
    registered: true,
    csrfToken: token,
    user: { id, displayName: "Fixture" },
    discordSignInEnabled: true,
    ownSignInMethods: {
      emailPassword: true,
      discordUsername: connected ? "fixture.discord" : null,
    },
  });

const failures: DiscordFailure[] = [
  "discord_invalid",
  "discord_expired",
  "discord_cancelled",
  "discord_unavailable",
  "discord_link_refused",
  "discord_not_approved",
];

describe("1045 hosted Discord sign-in", () => {
  it("mounts the enabled choices and independently invokes the two actions", async () => {
    const email = vi.fn();
    const discord = vi.fn();
    const ui = await renderPanel(
      <HostedSignIn
        values={signInValues("welcome", email)}
        onDiscord={discord}
      />,
    );
    try {
      await act(async () => vi.dynamicImportSettled());
      expect(ui.host.textContent).toContain("Sign in to VERA");
      expect(ui.host.textContent).not.toContain("Ask for an account");
      expect(ui.host.querySelector("a")).toBeNull();
      expect(
        ui
          .button("Continue with Discord")
          .querySelector("img")
          ?.getAttribute("src"),
      ).toBe("/discord-symbol-white.svg");
      await act(async () => ui.click(ui.button("Continue with Discord")));
      expect(discord).toHaveBeenCalledOnce();
      expect(email).not.toHaveBeenCalled();
      await act(async () => ui.click(ui.button("Use email and password")));
      expect(email).toHaveBeenCalledOnce();
      expect(discord).toHaveBeenCalledOnce();
    } finally {
      await ui.unmount();
    }
  });

  it("keeps the legacy email, checking, outage, and owner controls when disabled", async () => {
    const email = vi.fn();
    const ui = await renderPanel(
      <HostedSignIn values={signInValues("welcome", email)} />,
    );
    try {
      expect(ui.host.querySelector("[data-discord-signin]")).toBeNull();
      expect(ui.host.textContent).toContain("Amazon’s secure page");
      await act(async () => ui.click(ui.button("Sign in")));
      expect(email).toHaveBeenCalledOnce();
      await ui.rerender(
        <HostedSignIn values={signInValues("checking", email)} />,
      );
      expect(ui.host.querySelector("button")).toBeNull();
      await ui.rerender(
        <HostedSignIn values={signInValues("unavailable", email)} />,
      );
      expect(ui.host.textContent).toContain("VERA is unavailable");
      await act(async () => ui.click(ui.button("Try now")));
      expect(email).toHaveBeenCalledTimes(2);
      await ui.rerender(
        <HostedSignIn
          values={{
            ...signInValues("expired", email),
            siBtnOn: false,
            siBody: "Reopen VERA Research from the launcher.",
          }}
        />,
      );
      expect(ui.host.querySelector("button")).toBeNull();
      expect(ui.host.textContent).toContain("launcher");
    } finally {
      await ui.unmount();
    }
  });

  it("renders every static failure distinctly and keeps both retry choices", async () => {
    const email = vi.fn();
    const discord = vi.fn();
    const ui = await renderPanel(
      <HostedSignIn
        values={signInValues("welcome", email)}
        onDiscord={discord}
      />,
    );
    try {
      await act(async () => vi.dynamicImportSettled());
      for (const code of failures) {
        const notice = discordResultNotice(signedOut, false, code, undefined);
        await ui.rerender(
          <HostedSignIn
            values={signInValues("welcome", email)}
            onDiscord={discord}
            notice={notice?.message}
          />,
        );
        expect(ui.host.querySelector('[role="status"]')?.textContent).toBe(
          discordFailureMessage(code),
        );
        expect(ui.button("Continue with Discord")).toBeTruthy();
        expect(ui.button("Use email and password")).toBeTruthy();
      }
      expect(new Set(failures.map(discordFailureMessage)).size).toBe(
        failures.length,
      );
      await act(async () => ui.click(ui.button("Continue with Discord")));
      expect(discord).toHaveBeenCalledOnce();
    } finally {
      await ui.unmount();
    }
  });
});

describe("1045 capability, callback and return state", () => {
  it("fails closed before a successful capability read and for owner or outage", () => {
    expect(discordSignInAvailable(undefined, false)).toBe(false);
    expect(
      discordSignInAvailable(
        BrowserSessionSchema.parse({ authenticated: false, registered: false }),
        false,
      ),
    ).toBe(false);
    expect(discordSignInAvailable(signedOut, false)).toBe(true);
    expect(discordSignInAvailable(signedOut, true)).toBe(false);
    for (const screen of ["checking", "unavailable"] as const)
      expect(showDiscordChoice(true, screen, false)).toBe(false);
    for (const screen of ["welcome", "refused", "expired"] as const) {
      expect(showDiscordChoice(true, screen, false)).toBe(true);
      expect(showDiscordChoice(false, screen, false)).toBe(false);
      expect(showDiscordChoice(true, screen, true)).toBe(false);
    }
  });

  it("keeps signed-out notices through fresh reads and retires them on sign-in, capability off or owner entry", () => {
    for (const code of failures) {
      const notice = discordResultNotice(signedOut, false, code, undefined);
      expect(notice?.message).toBe(discordFailureMessage(code));
      expect(discordResultNotice(signedOut, false, undefined, notice)).toEqual(
        notice,
      );
      expect(
        discordResultNotice(registered("a", false), false, undefined, notice),
      ).toBeUndefined();
      expect(
        discordResultNotice(signedOut, true, undefined, notice),
      ).toBeUndefined();
      expect(
        discordResultNotice(
          { ...signedOut, discordSignInEnabled: false },
          false,
          undefined,
          notice,
        ),
      ).toBeUndefined();
    }
  });

  it("never promotes a URL to linked state and never keeps a notice for a different admission", () => {
    const a = registered("a", true);
    expect(
      discordResultNotice(signedOut, false, "discord_linked", undefined),
    ).toBeUndefined();
    expect(
      discordResultNotice(
        registered("a", false),
        false,
        "discord_linked",
        undefined,
      ),
    ).toBeUndefined();
    const linked = discordResultNotice(a, false, "discord_linked", undefined);
    expect(linked?.message).toBe("Discord is connected.");
    expect(discordResultNotice(a, false, undefined, linked)).toEqual(linked);
    expect(
      discordResultNotice(registered("a", false), false, undefined, linked),
    ).toBeUndefined();
    expect(
      discordResultNotice(registered("b", true), false, undefined, linked),
    ).toBeUndefined();
    expect(
      discordResultNotice(
        registered("a", true, "b".repeat(43)),
        false,
        undefined,
        linked,
      ),
    ).toBeUndefined();
    const refused = discordResultNotice(
      a,
      false,
      "discord_link_refused",
      undefined,
    );
    expect(refused?.message).toBe(
      discordFailureMessage("discord_link_refused"),
    );
    expect(
      discordResultNotice(signedOut, false, undefined, refused),
    ).toBeUndefined();
  });

  it("uses the same sanitized return path for either provider without forwarding callback data", () => {
    const address = new URL(
      "https://research.example.test/p/11111111-1111-1111-1111-111111111111/research?signin=discord_cancelled&returnTo=https://evil.test",
    );
    const returnTo = signInReturnTo(address);
    expect(returnTo).toBe(address.pathname);
    expect(hostedLoginUrl("discord", returnTo)).toBe(
      "/cloud-api/auth/discord/login?returnTo=" +
        encodeURIComponent(address.pathname),
    );
    expect(hostedLoginUrl("email", returnTo)).toBe(
      "/cloud-api/auth/login?returnTo=" + encodeURIComponent(address.pathname),
    );
  });
});

it("shows Ask for an account only after the capability explicitly enables registration", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({ enabled: true }) })),
  );
  const ui = await renderPanel(
    <HostedSignIn values={signInValues("welcome", vi.fn())} />,
  );
  try {
    await act(async () => vi.dynamicImportSettled());
    expect(ui.host.textContent).toContain("Ask for an account");
    expect(ui.host.querySelector('a[href="/?account-request"]')).not.toBeNull();
  } finally {
    await ui.unmount();
    vi.unstubAllGlobals();
  }
});
