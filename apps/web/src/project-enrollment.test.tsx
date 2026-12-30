import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  EnrollmentMembers,
  enrollmentStatus,
  useEnrollmentCapability,
} from "./project-enrollment-members.tsx";
import {
  DiscordEnrollmentPage,
  ProjectEnrollmentPage,
  enrollmentDiscordResult,
} from "./project-enrollment.tsx";
import {
  EnrollmentNotice,
  useEnrollmentReview,
} from "./project-enrollment-review.tsx";
import { renderPanel } from "./test-support/render-panel.ts";
import { ResearchFrameHeader } from "./research-frame-header.tsx";

afterEach(() => vi.unstubAllGlobals());

it("1048 distinguishes awaiting approval from approved and excludes terminal invitations", () => {
  expect(enrollmentStatus("awaiting_approval")).toBe("Waiting for Matthew");
  expect(enrollmentStatus("approved")).toBe("Approved, hasn’t joined yet");
  expect(enrollmentStatus("expired")).toBeUndefined();
  expect(enrollmentStatus("cancelled")).toBeUndefined();
});

it("1048 only interprets the supported Discord enrollment callback results", () => {
  expect(enrollmentDiscordResult("?signin=discord_enrollment_waiting")).toBe(
    "discord_enrollment_waiting",
  );
  expect(enrollmentDiscordResult("?signin=discord_wrong_account")).toBe(
    "discord_wrong_account",
  );
  expect(enrollmentDiscordResult("?signin=discord")).toBeUndefined();
  expect(enrollmentDiscordResult("?signin=unknown")).toBeUndefined();
});

it("1048 hides the Discord invite option when Discord is disabled", async () => {
  const request = vi.fn(async () => ({ invitations: [] }));
  const ui = await renderPanel(
    <EnrollmentMembers
      capability={{ enabled: true }}
      projectName="Harbor"
      request={request}
      onChanged={() => {}}
    />,
  );
  try {
    expect(ui.host.textContent).not.toContain("Discord");
    expect(request).toHaveBeenCalledWith(
      "/enrollment",
      expect.objectContaining({ signal: expect.anything() }),
    );
  } finally {
    await ui.unmount();
  }
});

it("1048 does not mount enrollment controls on disabled capability", async () => {
  const fetcher = vi.fn(async () => ({
    ok: true,
    json: async () => ({ enabled: false, discordEnabled: true }),
  }));
  vi.stubGlobal("fetch", fetcher);
  function Probe() {
    const capability = useEnrollmentCapability();
    return capability ? <div>Invite new people</div> : null;
  }
  const ui = await renderPanel(<Probe />);
  try {
    expect(ui.host.textContent).toBe("");
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally {
    await ui.unmount();
  }
});

it("1048 does not display owner controls after an authorization denial", async () => {
  const fetcher = vi.fn(async (url: string) =>
    url.endsWith("capability")
      ? { ok: true, json: async () => ({ enabled: true }) }
      : { ok: false, status: 403 },
  );
  vi.stubGlobal("fetch", fetcher);
  function Probe() {
    const review = useEnrollmentReview("csrf", "account", undefined);
    return review.data ? <div>New people</div> : null;
  }
  const ui = await renderPanel(<Probe />);
  try {
    expect(ui.host.textContent).toBe("");
    expect(fetcher).toHaveBeenCalledWith(
      "/cloud-api/api/enrollment/policy",
      expect.anything(),
    );
    expect(fetcher.mock.calls.some(([url]) => url.endsWith("/review"))).toBe(
      false,
    );
  } finally {
    await ui.unmount();
  }
});

it("1048 notice only appears with waiting requests", async () => {
  const onReview = vi.fn();
  const ui = await renderPanel(
    <EnrollmentNotice count={2} onReview={onReview} />,
  );
  try {
    expect(ui.host.textContent).toContain("2");
    await act(async () => ui.click(ui.find("button")));
    expect(onReview).toHaveBeenCalledOnce();
  } finally {
    await ui.unmount();
  }
});

it("1048 does not announce admission based on a callback URL alone", async () => {
  vi.stubGlobal("location", { hash: "", pathname: "/", search: "" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ enabled: true, discordEnabled: true }),
    })),
  );
  const ui = await renderPanel(
    <DiscordEnrollmentPage result="discord_enrollment_ready" proof="" />,
  );
  try {
    expect(ui.host.textContent).not.toContain("You’re in");
    expect(ui.host.textContent).toContain("Sign in with Discord again");
  } finally {
    await ui.unmount();
  }
});

const link = "T".repeat(43);
function serve(answers: Record<string, unknown>) {
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () =>
      url.endsWith("capability")
        ? { enabled: true, discordEnabled: true }
        : answers[url.slice("/cloud-api/auth/".length)],
  }));
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

it("1048 tells an invited person plainly to open the link again after adding VERA to Chrome", async () => {
  vi.stubGlobal("location", { hash: "", pathname: "/", search: "?enrollment" });
  serve({
    "enrollment/inspect": {
      state: "setup",
      target: { kind: "email", email: "new.person@example.test" },
    },
  });
  const ui = await renderPanel(<ProjectEnrollmentPage initialToken={link} />);
  try {
    // Said before anything is pressed, and never as a paste-the-link step.
    expect(ui.host.textContent).toContain(
      "Once VERA is in Chrome, open your invitation link again",
    );
    expect(ui.host.textContent).not.toContain("paste");
    const buttons = [...ui.host.querySelectorAll("button")].map((button) =>
      button.textContent?.trim(),
    );
    expect(buttons).toEqual([
      "Add to Chrome",
      "Set up your account without it",
    ]);
  } finally {
    await ui.unmount();
  }
});

it("1048 lets someone on the wrong Discord account switch with the same invitation", async () => {
  const assign = vi.fn();
  vi.stubGlobal("location", { hash: "", pathname: "/", search: "", assign });
  const fetcher = serve({
    "discord/enrollment": { authorizeUrl: "https://discord.example/authorize" },
  });
  const ui = await renderPanel(
    <DiscordEnrollmentPage
      result="discord_wrong_account"
      proof=""
      invitation={link}
    />,
  );
  try {
    expect(ui.host.textContent).toContain(
      "This invitation is for someone else",
    );
    await act(async () => ui.click(ui.find("button")));
    expect(fetcher).toHaveBeenCalledWith(
      "/cloud-api/auth/discord/enrollment",
      expect.objectContaining({ body: JSON.stringify({ token: link }) }),
    );
    expect(assign).toHaveBeenCalledWith("https://discord.example/authorize");
  } finally {
    await ui.unmount();
  }
});

it("1048 leaves the account menu as it was while invitations are off", async () => {
  const header = (newPeople?: { count: number; onReview(): void }) => (
    <ResearchFrameHeader
      projectName="Harbor"
      role="viewer"
      account={{ name: "Sam Example" }}
      accountReading={{ scopeKey: "scope", client: {} as never }}
      newPeople={newPeople}
      tab="sources"
      counts={{}}
      sync="synced"
      onSyncRetry={() => {}}
      onTab={() => {}}
      onSignOut={() => {}}
    />
  );
  const open = async (newPeople?: { count: number; onReview(): void }) => {
    const ui = await renderPanel(header(newPeople));
    await act(async () => ui.click(ui.find('[aria-label^="Account"]')));
    return ui;
  };
  const off = await open();
  expect(off.host.querySelector(".native-frame-account-menu")).toBeNull();
  await off.unmount();
  const on = await open({ count: 1, onReview: () => {} });
  expect(
    on.host.querySelector(".native-frame-account-menu")?.textContent,
  ).toContain("New people");
  await on.unmount();
});
