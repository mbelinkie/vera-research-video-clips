import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectCountdownCard } from "./project-countdown-card.tsx";
import {
  loadAuthoringCountdown,
  type CountdownModule,
} from "./authoring-countdown-module.ts";
import { renderPanel, deferredResponse } from "./test-support/render-panel.ts";
import type { ProjectRole } from "@research-video/contracts";

vi.mock("./authoring-countdown-module.ts", () => ({
  loadAuthoringCountdown: vi.fn(),
}));
const load = vi.mocked(loadAuthoringCountdown);
const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const root = `/authoring/projects/${projectId}`;
const source = {
  projectId,
  projectName: "Synthetic project",
  authoringAvailable: true,
  selfUserId: "synthetic-user",
  openToJoin: false,
  auth: { authorization: "", csrfToken: "synthetic-csrf" },
};
let panel: Awaited<ReturnType<typeof renderPanel>> | undefined;
afterEach(async () => {
  await panel?.unmount();
  panel = undefined;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function fixture() {
  let access!: Parameters<CountdownModule["createCountdownSettings"]>[0];
  const dispose = vi.fn();
  const create = vi.fn((options: typeof access) => {
    access = options;
    return { dispose };
  });
  const mount = vi.fn((parent: HTMLElement) => {
    const row = parent.ownerDocument.createElement("div");
    row.className = "ps-card countdown-settings";
    row.dataset.sub = "wot";
    const heading = parent.ownerDocument.createElement("h4");
    heading.textContent = "Wall of Text countdown";
    row.append(heading);
    parent.append(row);
    return () => row.remove();
  });
  load.mockResolvedValue({
    createCountdownSettings: create,
    mountCountdownRow: mount,
  });
  return {
    get access() {
      return access;
    },
    create,
    mount,
    dispose,
  };
}

describe("Research countdown card bridge", () => {
  it.each([
    "owner",
    "administrator",
    "editor",
    "researcher",
    "viewer",
  ] as const)(
    "mounts the shared row in the right project for %s and gates writes",
    async (role: ProjectRole) => {
      const f = fixture();
      const fetch = vi.fn(async (_path: string, _init: RequestInit) =>
        Response.json({}),
      );
      vi.stubGlobal("fetch", fetch);
      panel = await renderPanel(
        <ProjectCountdownCard source={source} role={role} />,
      );
      expect(f.access.projectId).toBe(projectId);
      const producer = role === "owner" || role === "administrator";
      expect(f.access.role).toBe(producer ? "producer" : "reader");
      expect(panel.host.querySelectorAll('[data-sub="wot"]')).toHaveLength(1);
      expect(panel.find(".ps-title").textContent).toBe(
        "Wall of Text countdown",
      );
      await f.access.request(root + "/settings", { headers: f.access.headers });
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        root + "/settings",
        expect.objectContaining({
          credentials: "same-origin",
          headers: new Headers({
            "x-vera-authoring": "1",
            "x-vera-csrf": "synthetic-csrf",
          }),
        }),
      );
      const chunk = new Blob([new Uint8Array([1, 2, 3])]);
      const upload = () =>
        f.access.request(root + "/countdown/uploads/test/frames/1", {
          method: "PUT",
          body: chunk,
          headers: {
            ...f.access.headers,
            "content-type": "application/octet-stream",
            "x-vera-frame-name": "frame_1.png",
            "x-vera-frame-length": "3",
            "x-vera-frame-offset": "0",
          },
        });
      if (producer) {
        await upload();
        expect(fetch.mock.calls[1]?.[1].body).toBe(chunk);
        expect(
          new Headers(fetch.mock.calls[1]?.[1].headers).get(
            "x-vera-frame-offset",
          ),
        ).toBe("0");
      } else {
        await expect(upload()).rejects.toMatchObject({ name: "AbortError" });
        expect(fetch).toHaveBeenCalledTimes(1);
      }
      await expect(
        f.access.request("/authoring/projects/other/settings"),
      ).rejects.toMatchObject({ name: "AbortError" });
      const calls = fetch.mock.calls.length;
      await panel.unmount();
      panel = undefined;
      expect(f.dispose).toHaveBeenCalledOnce();
      await expect(f.access.request(root + "/settings")).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(fetch).toHaveBeenCalledTimes(calls);
    },
  );

  it("does not send a write for an archived project", async () => {
    const f = fixture();
    const fetch = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    panel = await renderPanel(
      <ProjectCountdownCard
        source={{ ...source, archived: true }}
        role="owner"
      />,
    );
    expect(f.access.role).toBe("reader");
    await expect(
      f.access.request(root + "/settings", { method: "PATCH" }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not start a request after project access is lost", async () => {
    const f = fixture();
    const fetch = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    let current = true;
    panel = await renderPanel(
      <ProjectCountdownCard
        source={{ ...source, isCurrent: () => current }}
        role="owner"
      />,
    );
    current = false;
    await expect(f.access.request(root + "/settings")).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not load an Authoring asset before verified admission", async () => {
    fixture();
    panel = await renderPanel(
      <ProjectCountdownCard
        source={{ ...source, authoringAvailable: false }}
        role="owner"
      />,
    );
    expect(load).not.toHaveBeenCalled();
    expect(panel.host.textContent).toContain("Authoring is unavailable.");
    expect(panel.host.querySelector("button")).toBeNull();
  });

  it("rejects a response from a project which is no longer current", async () => {
    const f = fixture();
    const response = deferredResponse();
    const fetch = vi.fn(() => response.promise);
    vi.stubGlobal("fetch", fetch);
    let current = true;
    panel = await renderPanel(
      <ProjectCountdownCard
        source={{ ...source, isCurrent: () => current }}
        role="owner"
      />,
    );
    const pending = f.access.request(root + "/settings");
    current = false;
    response.resolve(Response.json({}));
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(f.access.role).toBe("reader");
  });

  it("reports a failed module load instead of claiming the setting is empty", async () => {
    load.mockRejectedValue(new Error("unavailable"));
    panel = await renderPanel(
      <ProjectCountdownCard source={source} role="owner" />,
    );
    expect(panel.host.textContent).toContain("Authoring is unavailable.");
    expect(panel.host.textContent).not.toContain("Countdown not set");
  });
});
