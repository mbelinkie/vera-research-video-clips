import type { IpcMainInvokeEvent } from "electron";
import {
  LocalFileNativeSelectionPath,
  LocalFileOriginalPath,
} from "@research-video/contracts";

export const desktopIpcChannels = {
  getStatus: "desktop:get-status",
  signIn: "desktop:sign-in",
  signOut: "desktop:sign-out",
  getSetup: "desktop:get-setup",
  getReadiness: "desktop:get-readiness",
  updateSetup: "desktop:update-setup",
  checkRecommendedSetup: "desktop:check-recommended-setup",
  applyRecommendedSetup: "desktop:apply-recommended-setup",
  chooseSetupTarget: "desktop:choose-setup-target",
  startModelDownload: "desktop:start-model-download",
  cancelModelDownload: "desktop:cancel-model-download",
  modelDownloadProgress: "desktop:model-download-progress",
  timedTranscriptUpload: "desktop:timed-transcript-upload",
  getNotificationPreferences: "desktop:get-notification-preferences",
  updateNotificationPreferences: "desktop:update-notification-preferences",
  getNotificationSupport: "desktop:get-notification-support",
  notificationNavigation: "desktop:notification-navigation",
  request: "desktop:request",
  chooseLocalFile: "desktop:choose-local-file",
  pickLocalFile: "desktop:pick-local-file",
  commitLocalFile: "desktop:commit-local-file",
  discardLocalFile: "desktop:discard-local-file",
} as const;

export function isPrivateLocalFilePath(path: string) {
  const pathname = new URL(path, "https://desktop.invalid").pathname;
  return (
    LocalFileNativeSelectionPath.test(pathname) ||
    LocalFileOriginalPath.test(pathname)
  );
}

export function isLocalFileProjectRequest(input: {
  target: string;
  method: string;
  path: string;
}) {
  if (input.target !== "local") return false;
  const match =
    /^\/api\/projects\/[0-9a-f-]{36}\/local-files\/[0-9a-f-]{36}\/(availability|transcript)$/iu.exec(
      input.path,
    );
  return (
    (match?.[1] === "availability" && input.method === "GET") ||
    (match?.[1] === "transcript" && input.method === "POST")
  );
}

export function requireTrustedRenderer(event: IpcMainInvokeEvent): void {
  const frame = event.senderFrame;
  if (!frame || frame !== frame.top) {
    throw new Error("Untrusted desktop IPC sender.");
  }
  let url: URL;
  try {
    url = new URL(frame.url);
  } catch {
    throw new Error("Untrusted desktop IPC sender.");
  }
  if (
    url.protocol !== "rvc:" ||
    url.hostname !== "app" ||
    url.username ||
    url.password ||
    url.port
  ) {
    throw new Error("Untrusted desktop IPC sender.");
  }
}

export function isPrivateDesktopSetupPath(path: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(path, "https://desktop.invalid").pathname;
  } catch {
    return true;
  }
  return (
    pathname === "/api/desktop-setup/native-selection" ||
    pathname === "/api/desktop-setup/recommended/check" ||
    pathname === "/api/desktop-setup/recommended/apply" ||
    pathname === "/api/desktop-setup/model-download/activate" ||
    pathname === "/api/desktop-setup/working-files/clear" ||
    pathname === "/api/desktop-setup/runtime-config"
  );
}

/** Exact renderer request eligible for the main-only offline-review capability. */
export function isLocalTranscriptWorkspaceRequest(input: {
  target: "cloud" | "local";
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
}): boolean {
  if (input.target !== "local" || input.method !== "GET") return false;
  let target: URL;
  try {
    target = new URL(input.path, "https://desktop.invalid");
  } catch {
    return false;
  }
  if (
    target.origin !== "https://desktop.invalid" ||
    target.hash ||
    input.path !== `${target.pathname}${target.search}`
  ) {
    return false;
  }
  if (
    !/^\/api\/projects\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/videos\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/transcript$/iu.test(
      target.pathname,
    )
  ) {
    return false;
  }
  return (
    target.searchParams.size === 0 ||
    (target.searchParams.size === 1 &&
      target.searchParams.has("preferredLanguage"))
  );
}
