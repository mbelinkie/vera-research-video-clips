import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  EnrollmentMembers,
  enrollmentStatus,
  useEnrollmentCapability,
} from "./project-enrollment-members.tsx";
import {
  DiscordEnrollmentPage,
  enrollmentDiscordResult,
} from "./project-enrollment.tsx";
import {
  EnrollmentNotice,
  useEnrollmentReview,
} from "./project-enrollment-review.tsx";
import { renderPanel } from "./test-support/render-panel.ts";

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
