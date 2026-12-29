import type { BrowserWindow } from "electron";
import { describe, expect, it, vi } from "vitest";

import { OwnerFrontDoorWindow } from "./front-door-window.ts";
import type { DesktopLaunchProfile } from "./runtime-config.ts";

const origin = "http://127.0.0.1:42317";
const launcherUrl = "file:///tmp/synthetic/VERA%20Research.html" as Extract<
  DesktopLaunchProfile,
  { kind: "owner" }
>["launcherUrl"];
const profile = { kind: "owner", origin, launcherUrl } as const;
const noBrowser = async () => {
  throw new Error("No link should have been opened.");
};
type Navigation = {
  url: string;
  isMainFrame: boolean;
  preventDefault(): void;
};
function fakeWindow() {
  const listeners = new Map<string, (event: Navigation) => void>();
  const loadURL = vi.fn(async (_url: string) => {
    expect(listeners.has("will-navigate")).toBe(true);
    expect(listeners.has("will-redirect")).toBe(true);
  });
  let openHandler:
    ((details: { url: string }) => { action: string }) | undefined;
  const window = {
    webContents: {
      setWindowOpenHandler: (handler: typeof openHandler) => {
        openHandler = handler;
      },
      on: (name: string, listener: (event: Navigation) => void) =>
        listeners.set(name, listener),
    },
    loadURL,
  } as unknown as BrowserWindow;
  const navigate = (name: string, url: string, isMainFrame = true) => {
    const preventDefault = vi.fn();
    const listener = listeners.get(name);
    expect(listener).toBeDefined();
    listener?.({ url, isMainFrame, preventDefault });
    return !preventDefault.mock.calls.length;
  };
  const failLoad = (code: number, isMainFrame = true) =>
    (
      listeners.get("did-fail-load") as unknown as
        ((...args: unknown[]) => void) | undefined
    )?.({}, code, "synthetic", origin + "/auth/owner", isMainFrame);
  const input = (type: string) =>
    (
      listeners.get("input-event") as unknown as
        ((...args: unknown[]) => void) | undefined
    )?.({}, { type });
  const openLink = (url: string) => openHandler?.({ url }).action;
  return { window, loadURL, navigate, failLoad, input, openLink };
}

describe("owner front-door window lifecycle", () => {
  it("binds guards before the private launcher, then only permits the approved origin", async () => {
    const owner = new OwnerFrontDoorWindow(profile, () => {}, noBrowser);
    const first = fakeWindow();
    await owner.open(first.window);
    expect(first.loadURL.mock.calls).toEqual([[launcherUrl]]);
    expect(owner.canOpen()).toBe(false);
    expect(first.navigate("will-navigate", launcherUrl)).toBe(false);
    expect(first.navigate("will-navigate", origin + "/")).toBe(false);
    expect(first.navigate("will-navigate", origin + "/auth/owner")).toBe(true);
    expect(first.navigate("will-redirect", "https://example.invalid/")).toBe(
      false,
    );
    expect(first.navigate("will-redirect", origin + "/")).toBe(true);
    expect(owner.canOpen()).toBe(true);
    const project = "019fbb95-cd76-7920-93fa-e23ba755ee42";
    for (const mode of ["research", "authoring"]) {
      expect(
        first.navigate("will-navigate", origin + "/p/" + project + "/" + mode),
      ).toBe(true);
    }
    for (const event of ["will-navigate", "will-redirect"]) {
      for (const url of [
        launcherUrl,
        "rvc://app/index.html",
        "https://example.invalid/",
        "http://127.0.0.1:42318/",
        "data:text/plain,fixture",
      ])
        expect(first.navigate(event, url)).toBe(false);
      expect(
        first.navigate(event, "https://www.youtube.com/embed/fixture", false),
      ).toBe(true);
    }
    expect(first.loadURL.mock.calls).toEqual([[launcherUrl]]);
    const reopened = fakeWindow();
    await owner.open(reopened.window);
    expect(reopened.loadURL.mock.calls).toEqual([[origin + "/"]]);
    expect(reopened.navigate("will-navigate", launcherUrl)).toBe(false);
  });

  it("never retries a consumed launcher if the window closes before entry", async () => {
    const owner = new OwnerFrontDoorWindow(profile, () => {}, noBrowser);
    await owner.open(fakeWindow().window);
    const second = fakeWindow();
    await expect(owner.open(second.window)).rejects.toThrow("Owner entry");
    expect(second.loadURL).not.toHaveBeenCalled();
  });

  it("tolerates only Chromium's expected initial abort after the permitted submission", async () => {
    const owner = new OwnerFrontDoorWindow(profile, () => {}, noBrowser);
    const first = fakeWindow();
    first.loadURL.mockImplementationOnce(async () => {
      expect(first.navigate("will-navigate", origin + "/auth/owner")).toBe(
        true,
      );
      throw Object.assign(new Error("initial navigation interrupted"), {
        code: "ERR_ABORTED",
      });
    });
    await owner.open(first.window);
    expect(owner.canOpen()).toBe(false);
    expect(first.navigate("will-redirect", origin + "/")).toBe(true);
    expect(owner.canOpen()).toBe(true);
  });

  it("does not expose private load errors or retry an unsuccessful launch", async () => {
    const owner = new OwnerFrontDoorWindow(profile, () => {}, noBrowser);
    const first = fakeWindow();
    first.loadURL.mockRejectedValueOnce(new Error("private launcher path"));
    await expect(owner.open(first.window)).rejects.toThrow(
      "VERA owner front door could not be opened.",
    );
    expect(owner.canOpen()).toBe(false);
  });

  it("reports a stopped owner service instead of leaving a blank window", async () => {
    const failed = vi.fn();
    const owner = new OwnerFrontDoorWindow(profile, failed, noBrowser);
    const first = fakeWindow();
    await owner.open(first.window);
    first.navigate("will-navigate", origin + "/auth/owner");
    first.failLoad(-3); // the form replacing the launcher
    first.failLoad(-102, false); // a frame, not the page
    expect(failed).not.toHaveBeenCalled();
    first.failLoad(-102);
    expect(failed).toHaveBeenCalledTimes(1);

    const later = vi.fn();
    const entered = new OwnerFrontDoorWindow(profile, later, noBrowser);
    const second = fakeWindow();
    await entered.open(second.window);
    second.navigate("will-navigate", origin + "/auth/owner");
    second.navigate("will-redirect", origin + "/");
    second.failLoad(-102);
    expect(later).not.toHaveBeenCalled();
  });

  describe("external links", () => {
    async function entered() {
      const openExternal = vi.fn(async (_url: string) => {});
      const owner = new OwnerFrontDoorWindow(profile, () => {}, openExternal);
      const view = fakeWindow();
      await owner.open(view.window);
      view.navigate("will-navigate", origin + "/auth/owner");
      view.navigate("will-redirect", origin + "/");
      return { ...view, openExternal };
    }
    const video = "https://www.youtube.com/watch?v=abcdefghijk";

    it("sends a clicked https link to the system browser and opens no window", async () => {
      const view = await entered();
      for (const type of ["mouseUp", "rawKeyDown"]) {
        view.input(type);
        expect(view.openLink(video)).toBe("deny");
      }
      expect(view.openExternal.mock.calls).toEqual([[video], [video]]);
    });

    it("refuses every address that is not a plain https page", async () => {
      const view = await entered();
      for (const url of [
        "http://example.invalid/",
        origin + "/",
        launcherUrl,
        "rvc://app/index.html",
        "research-video-clips://oauth/callback",
        "mailto:person@example.invalid",
        "javascript:alert(1)",
        "data:text/html,fixture",
        "about:blank",
        "https://person:secret@example.invalid/",
        "not an address",
      ]) {
        view.input("mouseUp");
        expect(view.openLink(url)).toBe("deny");
      }
      expect(view.openExternal).not.toHaveBeenCalled();
    });

    it("refuses to navigate away, and does not open that address either", async () => {
      const view = await entered();
      view.input("mouseUp");
      expect(view.navigate("will-navigate", video)).toBe(false);
      expect(view.navigate("will-redirect", video)).toBe(false);
      expect(view.openExternal).not.toHaveBeenCalled();
    });

    it("opens one link for each click, never one the page opens by itself", async () => {
      const view = await entered();
      expect(view.openLink(video)).toBe("deny");
      view.input("mouseMove");
      view.openLink(video);
      expect(view.openExternal).not.toHaveBeenCalled();
      view.input("mouseUp");
      view.openLink(video);
      view.openLink(video);
      expect(view.openExternal).toHaveBeenCalledTimes(1);

      const now = vi.spyOn(performance, "now");
      try {
        now.mockReturnValue(10_000);
        view.input("mouseUp");
        now.mockReturnValue(11_001);
        view.openLink(video);
      } finally {
        now.mockRestore();
      }
      expect(view.openExternal).toHaveBeenCalledTimes(1);
    });

    it("opens nothing before the person is signed in", async () => {
      const openExternal = vi.fn(async (_url: string) => {});
      const view = fakeWindow();
      await new OwnerFrontDoorWindow(profile, () => {}, openExternal).open(
        view.window,
      );
      view.input("mouseUp");
      expect(view.openLink(video)).toBe("deny");
      expect(openExternal).not.toHaveBeenCalled();
    });
  });
});
