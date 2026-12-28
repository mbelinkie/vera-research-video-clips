import { randomUUID } from "node:crypto";
import type { IpcMainInvokeEvent, OpenDialogReturnValue } from "electron";
import {
  LocalFileNativeSelectionPath,
  LocalFileOriginalPath,
  SetupSnapshotSchema,
  type SetupSnapshot,
} from "@research-video/contracts";

export async function completeSetupSelection(
  selected: OpenDialogReturnValue,
  readSetup: () => Promise<SetupSnapshot>,
  apply: (path: string) => Promise<unknown>,
  restart: () => Promise<void>,
): Promise<SetupSnapshot> {
  if (selected.canceled || selected.filePaths.length !== 1) return readSetup();
  const snapshot = SetupSnapshotSchema.parse(
    await apply(selected.filePaths[0]!),
  );
  await restart();
  return snapshot;
}

export class DesktopSetupActionError extends Error {}

export function createOutputRootPicker(
  readSetup: () => Promise<SetupSnapshot>,
  apply: (path: string, selectionId: string) => Promise<unknown>,
  restart: () => Promise<void>,
) {
  let pending:
    { path: string; id: string; snapshot?: SetupSnapshot } | undefined;
  let inFlight: Promise<SetupSnapshot> | undefined;

  const choose = async (open: () => Promise<OpenDialogReturnValue>) => {
    if (!pending) {
      const selected = await open();
      if (selected.canceled || selected.filePaths.length !== 1)
        return readSetup();
      pending = { path: selected.filePaths[0]!, id: randomUUID() };
    }
    const selection = pending;
    if (!selection.snapshot) {
      const readSelection = async () =>
        SetupSnapshotSchema.parse(await apply(selection.path, selection.id));
      try {
        selection.snapshot = await readSelection().catch((error) => {
          if (error instanceof DesktopSetupActionError) throw error;
          // The first request may have committed before its reply was lost.
          return readSelection();
        });
      } catch (error) {
        if (error instanceof DesktopSetupActionError) {
          pending = undefined;
          throw error;
        }
        throw new Error("Desktop setup action failed.");
      }
    }
    await restart();
    pending = undefined;
    return selection.snapshot;
  };

  return (open: () => Promise<OpenDialogReturnValue>) =>
    (inFlight ??= choose(open).finally(() => {
      inFlight = undefined;
    }));
}

const LocalFilePlayablePath =
  /^\/api\/projects\/[0-9a-f-]{36}\/local-files\/[0-9a-f-]{36}\/playable$/iu;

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
  cancelAudioTranscript: "desktop:cancel-audio-transcript",
  openYouTubeVideo: "desktop:open-youtube-video",
  chooseLocalFile: "desktop:choose-local-file",
  pickLocalFile: "desktop:pick-local-file",
  commitLocalFile: "desktop:commit-local-file",
  discardLocalFile: "desktop:discard-local-file",
} as const;

export function isPrivateLocalFilePath(path: string) {
  const pathname = new URL(path, "https://desktop.invalid").pathname;
  return (
    LocalFileNativeSelectionPath.test(pathname) ||
    LocalFileOriginalPath.test(pathname) ||
    LocalFilePlayablePath.test(pathname)
  );
}

/** Only canonical, private media GETs may use the native streaming proxy. */
export function desktopLocalMediaTarget(url: string, method: string) {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return undefined;
  }
  const path = target.pathname + target.search;
  if (method !== "GET" || url !== `rvc://app${path}`) return undefined;
  if (LocalFileOriginalPath.test(target.pathname))
    return target.search ? undefined : target.pathname;
  if (!LocalFilePlayablePath.test(target.pathname)) return undefined;
  if (!target.search) return target.pathname;
  const start = target.searchParams.get("start");
  if (
    !/^\?start=[^&]+$/u.test(target.search) ||
    target.searchParams.size !== 1 ||
    start === null ||
    !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(start) ||
    !Number.isFinite(Number(start)) ||
    Number(start) < 0
  )
    return undefined;
  return path;
}

export function isCancelableAudioTranscriptRequest(input: {
  target: string;
  method: string;
  path: string;
}) {
  return (
    input.method === "POST" &&
    ((input.target === "local" &&
      /^\/api\/projects\/[a-f0-9-]{36}\/(?:audio|local-files)\/[a-f0-9-]{36}\/transcript(?:\?retry=true)?$/iu.test(
        input.path,
      )) ||
      (input.target === "cloud" &&
        /^\/api\/projects\/[a-f0-9-]{36}\/audio\/[a-f0-9-]{36}\/transcript$/iu.test(
          input.path,
        )))
  );
}

export function isLocalFileProjectRequest(input: {
  target: string;
  method: string;
  path: string;
}) {
  if (input.target !== "local") return false;
  const match =
    /^\/api\/projects\/[0-9a-f-]{36}\/local-files\/[0-9a-f-]{36}\/(availability|transcript(?:\?retry=true)?)$/iu.exec(
      input.path,
    );
  return (
    (match?.[1] === "availability" && input.method === "GET") ||
    (match?.[1]?.startsWith("transcript") === true && input.method === "POST")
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

/** Only an exact canonical watch address may leave the renderer. */
export async function openYouTubeVideo(
  event: IpcMainInvokeEvent,
  input: unknown,
  openExternal: (url: string) => Promise<void>,
): Promise<void> {
  requireTrustedRenderer(event);
  const match =
    typeof input === "string"
      ? /^https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})$/u.exec(
          input,
        )
      : null;
  if (!match || match[0] !== input) {
    throw new Error("Invalid YouTube video address.");
  }
  await openExternal(`https://www.youtube.com/watch?v=${match[1]}`);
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

/** Only a known connectivity failure of an exact cloud source-detail GET
 * may be converted into a transient response. Authentication and redirect,
 * TLS, malformed and other errors must retain their existing failure path. */
export function isOfflineSourceTransportFailure(
  input: { target: "cloud" | "local"; method: string; path: string },
  error: unknown,
): boolean {
  if (
    input.target !== "cloud" ||
    input.method !== "GET" ||
    !/^\/api\/projects\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/sources\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      input.path,
    ) ||
    !(error instanceof TypeError)
  )
    return false;
  const codes = new Set([
    "ENETUNREACH",
    "EHOSTUNREACH",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "UND_ERR_CONNECT_TIMEOUT",
  ]);
  const connectivity = (cause: unknown): boolean => {
    if (cause instanceof AggregateError)
      return cause.errors.length > 0 && cause.errors.every(connectivity);
    return (
      cause instanceof Error &&
      "code" in cause &&
      typeof cause.code === "string" &&
      codes.has(cause.code)
    );
  };
  return connectivity(error.cause);
}
