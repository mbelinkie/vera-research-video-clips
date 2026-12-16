import React from "react";
import { expect, it } from "vitest";
import { SignedOutPanel } from "./signed-out-panel.tsx";
import { renderPanel } from "./test-support/render-panel.ts";

it("renders launcher instructions without public sign-in for a local session", async () => {
  const panel = await renderPanel(
    <SignedOutPanel ownerEntry={true} returnTo="/" />,
  );
  try {
    expect(panel.host.textContent).toBe(
      "Your session ended. Reopen VERA Research from the launcher.",
    );
    expect(panel.host.querySelector("a, button, input")).toBeNull();
  } finally {
    await panel.unmount();
  }
});

it("retains the public invitation and source return URL without the owner marker", async () => {
  const panel = await renderPanel(
    <SignedOutPanel ownerEntry={false} returnTo="/?projectId=example" />,
  );
  try {
    expect(panel.host.textContent).toContain("administrator-invited Cognito");
    expect(panel.host.textContent).not.toContain("Reopen VERA Research");
    expect(panel.find("a").getAttribute("href")).toBe(
      "/cloud-api/auth/login?returnTo=%2F%3FprojectId%3Dexample",
    );
  } finally {
    await panel.unmount();
  }
});
