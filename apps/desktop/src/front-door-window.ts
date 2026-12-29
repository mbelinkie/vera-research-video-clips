import type { BrowserWindow } from "electron";

import {
  decideOwnerNavigation,
  initialOwnerLauncher,
  ownerExternalLink,
  type OwnerLaunchState,
} from "./front-door-launch.ts";
import type { DesktopLaunchProfile } from "./runtime-config.ts";

type OwnerProfile = Extract<DesktopLaunchProfile, { kind: "owner" }>;

/** Longest wait between a person's click or key and the link it opens. */
const clickLifetimeMs = 1_000;

/** One launch decision per application process, including Mac activation.
 * Only the main process calls open; no renderer can request a new file load. */
export class OwnerFrontDoorWindow {
  private state: OwnerLaunchState = "pending";

  /** `failed` runs when the owner service could not be reached during the first
   * entry. That failure comes after open has resolved, because the launcher
   * file itself did load, and would otherwise leave a blank window.
   * `openExternal` hands an approved address to the system browser. */
  constructor(
    private readonly profile: OwnerProfile,
    private readonly failed: () => void,
    private readonly openExternal: (url: string) => Promise<void>,
  ) {}

  canOpen(): boolean {
    return this.state === "pending" || this.state === "entered";
  }

  async open(window: BrowserWindow): Promise<void> {
    if (!this.canOpen()) throw new Error("Owner entry is not available.");
    const initial = initialOwnerLauncher(this.profile.launcherUrl, this.state);
    if (initial) this.state = initial.state;
    const decide = (event: {
      url: string;
      isMainFrame: boolean;
      preventDefault(): void;
    }) => {
      if (!event.isMainFrame) return;
      const decision = decideOwnerNavigation(
        this.profile.origin,
        this.state,
        event.url,
      );
      if (!decision.allowed) event.preventDefault();
      else this.state = decision.state;
    };
    // Attach both guards before any programmatic load. Subframes (including
    // the existing video player) are not top-level mode navigation.
    window.webContents.on("will-navigate", decide);
    window.webContents.on("will-redirect", decide);
    this.sendClickedLinksToBrowser(window);
    if (initial)
      window.webContents.on(
        "did-fail-load",
        (_event, code, _description, _url, isMainFrame) => {
          // -3 is ERR_ABORTED: the form replacing the launcher, or a refusal
          // by the guards above.
          if (isMainFrame && code !== -3 && this.state === "submitting")
            this.failed();
        },
      );
    try {
      await window.loadURL(initial?.url ?? this.profile.origin + "/");
    } catch (error) {
      // Chromium may abort the initial file load when its form submits.
      // Do not replay the launcher or start a separate login in that case.
      if (
        initial &&
        (this.state === "submitting" || this.state === "entered") &&
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ERR_ABORTED"
      )
        return;
      throw new Error("VERA owner front door could not be opened.");
    }
  }

  /** This window has no preload, so its links cannot use the native bridge.
   * VERA never opens a second window. A new-tab link goes to the system
   * browser instead, once for each click or key press, so a page cannot open
   * addresses by itself. */
  private sendClickedLinksToBrowser(window: BrowserWindow): void {
    let clickedAt: number | undefined;
    window.webContents.on("input-event", (_event, input) => {
      if (
        input.type === "mouseUp" ||
        input.type === "rawKeyDown" ||
        input.type === "keyDown"
      )
        clickedAt = performance.now();
    });
    window.webContents.setWindowOpenHandler(({ url }) => {
      const link = ownerExternalLink(url);
      if (
        link &&
        this.state === "entered" &&
        clickedAt !== undefined &&
        performance.now() - clickedAt <= clickLifetimeMs
      ) {
        clickedAt = undefined;
        // The address can be private, so a failure must not log it.
        void this.openExternal(link).catch(() => {});
      }
      return { action: "deny" };
    });
  }
}
