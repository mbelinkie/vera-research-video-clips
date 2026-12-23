import { createElement } from "react";
import { expect, test, vi } from "vitest";
import { signInValues } from "../account-state.ts";
import { renderPanel } from "../test-support/render-panel.ts";
import { LiftedVeraSignin } from "./vera-signin.generated.tsx";

const invitation =
  "Accounts are by invitation. You’ll sign in on Amazon’s secure page, then come straight back here.";

test.each(["welcome", "checking"] as const)(
  "%s retains the invitation and exposes only its intended action",
  async (screen) => {
    const go = vi.fn();
    const props = signInValues(screen, go);
    expect(props).toMatchObject({
      siTitle: "Sign in to VERA",
      siBody: "VERA is where your team researches and writes its videos.",
      siFoot: invitation,
      siBtnOn: screen === "welcome",
      siChecking: screen === "checking",
      siFootOn: true,
      siAdminOut: false,
      siUnavail: false,
      siGo: go,
    });
    const panel = await renderPanel(createElement(LiftedVeraSignin, props));
    try {
      const main = panel.find("main[data-signin]");
      expect(main.querySelector("h1[data-si-title]")?.textContent).toBe(
        "Sign in to VERA",
      );
      expect(main.querySelector("p")?.textContent).toBe(props.siBody);
      expect(main.textContent).toContain(invitation);
      if (screen === "welcome") {
        expect(main.querySelector('[role="status"]')).toBeNull();
        const button = panel.find<HTMLButtonElement>("button[data-signin-go]");
        expect(button.type).toBe("button");
        expect(button.textContent).toBe("Sign in");
        panel.click(button);
        expect(go).toHaveBeenCalledTimes(1);
      } else {
        expect(main.querySelector("button, a, input")).toBeNull();
        expect(main.querySelectorAll('[role="status"]')).toHaveLength(1);
        expect(main.querySelector('[role="status"]')?.textContent).toBe(
          "Checking your invitation…",
        );
        expect(go).not.toHaveBeenCalled();
      }
    } finally {
      await panel.unmount();
    }
  },
);

test("refusal keeps neutral actionable copy and the native retry action", async () => {
  const go = vi.fn();
  const props = signInValues("refused", go);
  expect(props).toMatchObject({
    siTitle: "Sign-in didn’t finish",
    siBody:
      "Sign-in could not be completed. If you expected access, ask the person who invited you.",
    siBtn: "Try again",
    siBtnOn: true,
    siChecking: false,
    siFootOn: false,
    siAdminOut: false,
    siUnavail: false,
  });
  const panel = await renderPanel(createElement(LiftedVeraSignin, props));
  try {
    const main = panel.find("main[data-signin]");
    expect(main.querySelector("h1[data-si-title]")?.textContent).toBe(
      "Sign-in didn’t finish",
    );
    expect(main.querySelector("p")?.textContent).toBe(props.siBody);
    expect(main.querySelector('[role="status"]')).toBeNull();
    expect(main.textContent).not.toContain(invitation);
    expect(main.textContent).not.toContain("Amazon’s sign-in page reported");
    const button = panel.find<HTMLButtonElement>("button[data-signin-go]");
    expect(button.type).toBe("button");
    expect(button.textContent).toBe("Try again");
    panel.click(button);
    expect(go).toHaveBeenCalledTimes(1);
  } finally {
    await panel.unmount();
  }
});

test("unavailable keeps qualified copy and a single native retry, with truthful status updates", async () => {
  const go = vi.fn();
  const props = signInValues("unavailable", go);
  expect(props).toMatchObject({
    siTitle: "VERA is unavailable",
    siBody:
      "The computer VERA runs on may be asleep or offline. This page checks again by itself, so you can leave it open.",
    siBtn: "Try now",
    siBtnOn: true,
    siChecking: false,
    siUnavail: true,
    siFootOn: false,
    siAdminOut: false,
  });
  const panel = await renderPanel(createElement(LiftedVeraSignin, props));
  try {
    const main = panel.find("main[data-signin]");
    expect(main.querySelector("h1[data-si-title]")?.textContent).toBe(
      props.siTitle,
    );
    expect(main.querySelector("p")?.textContent).toBe(props.siBody);
    expect(main.textContent).not.toContain("kept in your browser");
    expect(main.textContent).not.toContain(invitation);
    expect(main.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(main.querySelector('[role="status"]')?.textContent).toBe(
      "Tries again every 30 seconds",
    );
    expect(main.querySelectorAll("button")).toHaveLength(1);
    const button = panel.find<HTMLButtonElement>("button[data-signin-go]");
    expect(button.type).toBe("button");
    expect(button.textContent).toBe("Try now");
    panel.click(button);
    expect(go).toHaveBeenCalledTimes(1);
    const first = {
      lastTriedAt: new Date(2026, 11, 4, 10, 24).getTime(),
      retried: false,
    };
    for (const [check, expected] of [
      [first, "Last tried 10:24 am · tries again every 30 seconds"],
      [
        { lastTriedAt: first.lastTriedAt + 60_000, retried: true },
        "Still unavailable · last tried 10:25 am · tries again every 30 seconds",
      ],
    ] as const) {
      await panel.rerender(
        createElement(LiftedVeraSignin, signInValues("unavailable", go, check)),
      );
      expect(main.querySelectorAll('[role="status"]')).toHaveLength(1);
      expect(main.querySelector('[role="status"]')?.textContent).toBe(expected);
      expect(main.querySelectorAll("button")).toHaveLength(1);
      expect(go).toHaveBeenCalledTimes(1);
    }
    await panel.rerender(
      createElement(LiftedVeraSignin, signInValues("welcome", go)),
    );
    expect(main.querySelector('[role="status"]')).toBeNull();
    expect(main.textContent).not.toContain("last tried");
  } finally {
    await panel.unmount();
  }
});
