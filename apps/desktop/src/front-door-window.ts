import type { BrowserWindow } from "electron";

import {
  decideOwnerNavigation,
  initialOwnerLauncher,
  type OwnerLaunchState,
} from "./front-door-launch.ts";
import type { DesktopLaunchProfile } from "./runtime-config.ts";

type OwnerProfile = Extract<DesktopLaunchProfile, { kind: "owner" }>;

/** One launch decision per application process, including Mac activation.
 * Only the main process calls open; no renderer can request a new file load. */
export class OwnerFrontDoorWindow {
  private state: OwnerLaunchState = "pending";

  /** `failed` runs when the owner service could not be reached during the first
   * entry. That failure comes after open has resolved, because the launcher
   * file itself did load, and would otherwise leave a blank window. */
  constructor(
    private readonly profile: OwnerProfile,
    private readonly failed: () => void,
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
}
