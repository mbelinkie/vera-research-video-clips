import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Notification,
  protocol,
  session,
  shell,
  utilityProcess,
  type OpenDialogOptions,
  type IpcMainInvokeEvent,
  type WebContents,
  type UtilityProcess,
} from "electron";

import { CognitoOAuthClient } from "@research-video/auth";
import {
  DesktopApiRequestSchema,
  DesktopApiResponseSchema,
  ApiErrorSchema,
  LibrarySourceSchema,
  LocalFilePickerRequestSchema,
  LocalFilePickRequestSchema,
  LocalFileSelectionReceiptSchema,
  LocalFileCommitRequestSchema,
  LocalFileDiscardRequestSchema,
  DesktopTimedTranscriptUploadRequestSchema,
  CreateManualTimedTranscriptImportRequestSchema,
  ManualTimedTranscriptImportUploadGrantSchema,
  DesktopAuthStatusSchema,
  DesktopNotificationNavigationTargetSchema,
  DesktopNotificationPreferencesSchema,
  DesktopNotificationSupportStatusSchema,
  NotificationFeedPageSchema,
  UpdateDesktopNotificationPreferencesSchema,
  DesktopServiceStatusSchema,
  DesktopStatusSchema,
  HealthResponseSchema,
  ModelDownloadProgressSchema,
  ReadinessReportSchema,
  RecommendedSetupPlanSchema,
  SetupActionSchema,
  SetupSelectionTargetSchema,
  SetupSnapshotSchema,
  type ComponentHealth,
  type DesktopAuthStatus,
  type DesktopServiceStatus,
  type ModelDownloadProgress,
  type SetupSelectionTarget,
} from "@research-video/contracts";

import { DesktopAuthenticationBroker } from "./auth/broker.ts";
import { DESKTOP_OAUTH_CALLBACK_URI } from "./auth/callback.ts";
import { EncryptedRefreshTokenStore } from "./auth/refresh-token-store.ts";
import { desktopReturnsBytes } from "./byte-responses.ts";
import {
  startLoopbackCloudCredentialProxy,
  type LoopbackCloudCredentialProxy,
} from "./cloud-proxy.ts";
import {
  electronSafeStorage,
  MainProcessRefreshTokenFile,
  managedLoginBrowser,
} from "./electron-auth-adapters.ts";
import {
  completeSetupSelection,
  createOutputRootPicker,
  DesktopSetupActionError,
  desktopIpcChannels,
  desktopLocalMediaTarget,
  isLocalFileProjectRequest,
  isCancelableAudioTranscriptRequest,
  isPrivateLocalFilePath,
  isLocalTranscriptWorkspaceRequest,
  isOfflineSourceTransportFailure,
  isPrivateDesktopSetupPath,
  requireTrustedRenderer,
  openYouTubeVideo,
} from "./ipc.ts";
import { serveDesktopLocalMedia } from "./desktop-local-media.ts";
import { OwnerFrontDoorWindow } from "./front-door-window.ts";
import { desktopProfilePath } from "./profile-path.ts";
import {
  applyModelPinAvailability,
  mergeDesktopReadiness,
  modelDownloadCanCancel,
  parseTrustedRuntimePaths,
  resolveWorkerConfiguration,
  setupActionRequiresRuntimeRestart,
  shouldRunExportSupervisor,
  shouldRunTranscriptionWorker,
} from "./desktop-setup-policy.ts";
import {
  LocalFileSelections,
  type SelectionScope,
} from "./local-file-selection.ts";
import { LocalAgentEndpointRegistry } from "./local-agent-endpoint.ts";
import { waitForLocalAgentReady } from "./local-agent-readiness.ts";
import {
  DesktopNotificationCoordinator,
  FileDesktopNotificationStore,
  type NotificationSession,
} from "./notification-coordinator.ts";
import {
  TimedTranscriptUploadGrantRegistry,
  uploadTimedTranscript,
} from "./timed-transcript-upload.ts";
import {
  ModelDownloadCanceledError,
  downloadPinnedModel,
} from "./model-download.ts";
import {
  hasCloudDesktopRuntimeConfiguration,
  loadDesktopLaunchProfile,
  loadDesktopRuntimeConfiguration,
  type DesktopRuntimeConfiguration,
} from "./runtime-config.ts";
import { desktopToolSearchPath } from "./tool-search-path.ts";
import {
  LocalServiceSupervisor,
  type ProcessExit,
  type ProcessLauncher,
  type RuntimeControl,
  type SupervisedProcess,
  type SupervisedServiceName,
} from "./supervision/index.ts";
import { installYouTubePlayerIdentification } from "./youtube-player-identification.ts";

const trustedRendererOrigin = "rvc://app";
const desktopRoot = __dirname;
const rendererRoot = resolve(desktopRoot, "../desktop-web");
const serviceRoot = resolve(desktopRoot, "services");
const sessionSecret = randomBytes(32).toString("base64url");
const nativeActionSecret = randomBytes(32).toString("base64url");
const pendingCallbacks: string[] = [];

protocol.registerSchemesAsPrivileged([
  {
    scheme: "rvc",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: false,
      corsEnabled: false,
      stream: true,
    },
  },
]);

// Keep the legacy native data directory despite the visible package rename.
// The owner session uses a separate profile, before Chromium or the lock starts.
const profilePath = desktopProfilePath({
  appData: app.getPath("appData"),
  defaultPath: app.getPath("userData"),
  packaged: app.isPackaged,
  ownerConfigured:
    process.env.VERA_DESKTOP_OWNER_ORIGIN !== undefined ||
    process.env.VERA_DESKTOP_OWNER_HOME !== undefined,
  override: app.commandLine.getSwitchValue("user-data-dir") || undefined,
});
mkdirSync(profilePath, { recursive: true, mode: 0o700 });
app.setPath("userData", profilePath);
app.setPath("sessionData", profilePath);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let broker: DesktopAuthenticationBroker | undefined;
  let cloudProxy: LoopbackCloudCredentialProxy | undefined;
  let supervisor: LocalServiceSupervisor | undefined;
  let mainWindow: BrowserWindow | undefined;
  let ownerWindow: OwnerFrontDoorWindow | undefined;
  let reopenOwnerWindow: (() => Promise<void>) | undefined;
  let notificationCoordinator: DesktopNotificationCoordinator | undefined;
  const localAgentEndpoint = new LocalAgentEndpointRegistry();
  let publicApiOrigin: string | undefined;
  let quitAllowed = false;
  let quitInProgress = false;
  let startupAuthIssue:
    "configuration_required" | "protected_storage_unavailable" =
    "configuration_required";

  const acceptCallback = (candidate: string) => {
    if (ownerWindow) return;
    if (broker) broker.acceptNativeCallback(candidate);
    else if (pendingCallbacks.length < 8) pendingCallbacks.push(candidate);
  };

  app.on("open-url", (event, url) => {
    event.preventDefault();
    acceptCallback(url);
  });
  app.on("second-instance", (_event, argv) => {
    for (const candidate of argv.filter((value) =>
      value.startsWith("research-video-clips:"),
    )) {
      acceptCallback(candidate);
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else if (reopenOwnerWindow) {
      void reopenOwnerWindow().catch(startupFailed);
    }
  });

  app.on("before-quit", (event) => {
    notificationCoordinator?.stop();
    if (quitAllowed || !supervisor) return;
    event.preventDefault();
    if (quitInProgress) return;
    quitInProgress = true;
    void supervisor
      .shutdown()
      .then(() => cloudProxy?.close())
      .finally(() => {
        quitAllowed = true;
        app.quit();
      });
  });

  app.on("window-all-closed", () => {
    mainWindow = undefined;
    if (process.platform !== "darwin") app.quit();
  });

  void app.whenReady().then(async () => {
    // Choose the trust profile before configuring any native broker, services,
    // protocol handler or IPC. A bad explicit owner configuration is fatal.
    const launchProfile = await loadDesktopLaunchProfile().catch(() => {
      startupFailed();
      return undefined;
    });
    if (!launchProfile) return;
    if (launchProfile.kind === "owner") {
      ownerWindow = new OwnerFrontDoorWindow(
        launchProfile,
        startupFailed,
        (url) => shell.openExternal(url),
      );
      pendingCallbacks.splice(0);
      const openOwnerWindow = async () => {
        if (mainWindow || !ownerWindow) return;
        if (!ownerWindow.canOpen())
          throw new Error("Owner entry is not available.");
        mainWindow = createMainWindow("owner");
        await ownerWindow.open(mainWindow);
      };
      reopenOwnerWindow = openOwnerWindow;
      app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0)
          void openOwnerWindow().catch(startupFailed);
      });
      await openOwnerWindow().catch(startupFailed);
      return;
    }

    const userData = app.getPath("userData");
    notificationCoordinator = new DesktopNotificationCoordinator(
      new FileDesktopNotificationStore(userData),
      {
        supported: () => Notification.isSupported(),
        show: ({ title, body, onClick }) => {
          const notification = new Notification({ title, body });
          notification.once("click", onClick);
          notification.show();
        },
      },
      {
        focus: () => {
          if (!mainWindow) return;
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        },
        open: (target) =>
          mainWindow?.webContents.send(
            desktopIpcChannels.notificationNavigation,
            DesktopNotificationNavigationTargetSchema.parse(target),
          ),
      },
    );
    const configuration = await loadDesktopRuntimeConfiguration(
      userData,
      process.env,
      join(desktopRoot, "desktop-config.json"),
    );
    publicApiOrigin = configuration?.publicApiOrigin;
    const cloudConfiguration =
      configuration && hasCloudDesktopRuntimeConfiguration(configuration)
        ? configuration
        : undefined;

    const protectedStorageAvailable = await electronSafeStorage
      .isEncryptionAvailable()
      .catch(() => false);
    if (cloudConfiguration && protectedStorageAvailable) {
      const oauth = new CognitoOAuthClient({
        authority: cloudConfiguration.cognitoAuthority,
        clientId: cloudConfiguration.cognitoClientId,
        callbackUri: DESKTOP_OAUTH_CALLBACK_URI,
        logoutUri: "research-video-clips://oauth/logout",
      });
      broker = new DesktopAuthenticationBroker(
        oauth,
        new EncryptedRefreshTokenStore(
          electronSafeStorage,
          new MainProcessRefreshTokenFile(userData),
        ),
        managedLoginBrowser,
      );
      await broker.restore();
      for (const callback of pendingCallbacks.splice(0)) {
        broker.acceptNativeCallback(callback);
      }
      await broker.drainNativeCallbacks();
      cloudProxy = await startLoopbackCloudCredentialProxy({
        cloudOrigin: cloudConfiguration.publicApiOrigin,
        launchSecret: sessionSecret,
        tokenProvider: () => broker!.getAccessTokenForTrustedProxy(),
      });
    } else if (cloudConfiguration) {
      startupAuthIssue = "protected_storage_unavailable";
    }

    const runtimeControl: RuntimeControl = {
      requestDrain: () => callLocalRuntime("POST"),
      readQuiescence: () => callLocalRuntime("GET"),
    };
    supervisor = new LocalServiceSupervisor(
      ["local-agent", "transcription-worker"],
      {
        launcher: createElectronProcessLauncher({
          userData,
          workerCloudOrigin: cloudProxy?.origin,
          sessionSecret,
          nativeActionSecret,
          getLocalAgentPort: () => localAgentEndpoint.currentPort() ?? 0,
          reportLocalAgentPort: (port) => {
            localAgentEndpoint.activate(port);
          },
          clearLocalAgentPort: (port) => {
            localAgentEndpoint.clear(port);
          },
          configuration,
        }),
        runtimeControl,
      },
    );
    await supervisor.start("local-agent");
    if (broker?.getRendererStatus().state === "signed_in") {
      await setLocalExportSupervisorEnabled({
        port: localAgentEndpoint.currentPort() ?? 0,
        sessionSecret,
        nativeActionSecret,
        enabled: true,
      });
      await supervisor.start("transcription-worker");
    }

    await protocol.handle("rvc", (request) => {
      const path = desktopLocalMediaTarget(request.url, request.method);
      if (path)
        return serveDesktopLocalMedia(request, path, {
          port: localAgentEndpoint.currentPort(),
          getAccessToken: async () => broker?.getAccessTokenForTrustedProxy(),
          origin: trustedRendererOrigin,
          sessionSecret,
          nativeActionSecret,
        });
      return serveTrustedRenderer(request);
    });
    installYouTubePlayerIdentification(session.defaultSession);
    installIpcHandlers({
      getBroker: () => broker,
      getSupervisor: () => supervisor,
      getPublicApiOrigin: () => publicApiOrigin,
      getLocalAgentPort: () => localAgentEndpoint.currentPort() ?? 0,
      getStartupAuthIssue: () => startupAuthIssue,
      getWhisperModelPin: () => configuration?.whisperModelPin,
      getModelsDirectory: () => join(userData, "models"),
      sessionSecret,
      nativeActionSecret,
      getMainWindow: () => mainWindow,
      getNotificationCoordinator: () => notificationCoordinator,
    });
    mainWindow = createMainWindow();
    await mainWindow.loadURL("rvc://app/index.html");
    await notificationCoordinator.setSession(
      createNotificationSession({
        broker,
        publicApiOrigin,
        localAgentPort: localAgentEndpoint.currentPort() ?? 0,
        sessionSecret,
      }),
    );

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow();
        void mainWindow.loadURL("rvc://app/index.html");
      }
    });
  });

  async function callLocalRuntime(method: "GET" | "POST") {
    const port = localAgentEndpoint.currentPort();
    if (port === undefined) throw new Error("Local runtime is unavailable.");
    const path =
      method === "POST" ? "/api/runtime/drain" : "/api/runtime/quiescence";
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${sessionSecret}`,
        origin: trustedRendererOrigin,
        "x-research-video-session": sessionSecret,
      },
    });
    if (!response.ok) throw new Error("Local runtime control unavailable.");
    const value = (await response.json()) as {
      draining?: unknown;
      safeToStop?: unknown;
      quiescence?: { draining?: unknown; safeToStop?: unknown };
    };
    const candidate = value.quiescence ?? value;
    if (
      typeof candidate.draining !== "boolean" ||
      typeof candidate.safeToStop !== "boolean"
    ) {
      throw new Error("Local runtime control unavailable.");
    }
    return {
      draining: candidate.draining,
      safeToStop: candidate.safeToStop,
    };
  }
}

function startupFailed(): void {
  // Do not expose the launcher path or Electron load error in the UI/log.
  dialog.showErrorBox(
    "VERA",
    "VERA could not open. Check the launch configuration.",
  );
  app.quit();
}

function createMainWindow(kind: "native" | "owner" = "native"): BrowserWindow {
  const window = new BrowserWindow({
    title: "VERA — Research Video Clips",
    width: 1_440,
    height: 960,
    minWidth: 960,
    minHeight: 700,
    backgroundColor: "#111318",
    show: false,
    webPreferences: {
      ...(kind === "native"
        ? { preload: join(desktopRoot, "preload.cjs") }
        : {}),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.session.setPermissionRequestHandler(
    (_contents, _permission, callback) => callback(false),
  );
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-attach-webview", (event) =>
    event.preventDefault(),
  );
  if (kind === "native") {
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.webContents.on("will-redirect", (event) => {
      if (event.isMainFrame) event.preventDefault();
    });
  }
  window.once("ready-to-show", () => window.show());
  return window;
}

async function serveTrustedRenderer(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const screenRetry =
    /^\/assets\/(?:add-source-dialog|web-page-workspace)-[\w-]+\.js$/.test(
      url.pathname,
    ) && /^\?screen-retry=[1-9]\d*$/.test(url.search);
  if (
    request.method !== "GET" ||
    url.hostname !== "app" ||
    url.username ||
    url.password ||
    url.port ||
    (url.search && !screenRetry) ||
    url.hash
  ) {
    return new Response("Not found", { status: 404 });
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    return new Response("Not found", { status: 404 });
  }
  const relativePath =
    decodedPath === "/" ? "index.html" : decodedPath.slice(1);
  const filePath = resolve(rendererRoot, relativePath);
  const containment = relative(rendererRoot, filePath);
  if (
    containment.startsWith(`..${sep}`) ||
    containment === ".." ||
    containment.includes(`..${sep}`)
  ) {
    return new Response("Not found", { status: 404 });
  }
  try {
    return new Response(await readFile(filePath), {
      status: 200,
      headers: {
        "content-type": contentType(extname(filePath)),
        "content-security-policy":
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; frame-src https://www.youtube.com https://www.youtube-nocookie.com; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'",
        "x-content-type-options": "nosniff",
      },
    });
  } catch {
    return new Response("Not found", { status: 404 });
  }
}

function installIpcHandlers(options: {
  getBroker(): DesktopAuthenticationBroker | undefined;
  getSupervisor(): LocalServiceSupervisor | undefined;
  getPublicApiOrigin(): string | undefined;
  getLocalAgentPort(): number;
  getWhisperModelPin():
    | {
        name: string;
        url: string;
        byteSize: number;
        sha256: string;
      }
    | undefined;
  getModelsDirectory(): string;
  getMainWindow(): BrowserWindow | undefined;
  getNotificationCoordinator(): DesktopNotificationCoordinator | undefined;
  getStartupAuthIssue():
    "configuration_required" | "protected_storage_unavailable";
  sessionSecret: string;
  nativeActionSecret: string;
}) {
  const timedTranscriptUploadGrants = new TimedTranscriptUploadGrantRegistry();
  const localFileSelections = new LocalFileSelections();
  const audioRequests = new Map<string, AbortController>();
  const watchedFileSenders = new WeakSet<WebContents>();
  let localFileSignOutPending = false;
  const fileContext = (event: IpcMainInvokeEvent, projectId: string) => {
    requireTrustedRenderer(event);
    const broker = options.getBroker();
    if (
      localFileSignOutPending ||
      !broker ||
      broker.getRendererStatus().state !== "signed_in"
    )
      throw new Error("Sign in before registering or relinking a file.");
    const sender = event.sender;
    const scope: SelectionScope = {
      senderId: sender.id,
      account: broker.getNotificationAccountScope(),
      session: broker.getOfflineReviewCapability(),
      projectId,
    };
    if (!watchedFileSenders.has(sender)) {
      watchedFileSenders.add(sender);
      const senderId = sender.id;
      sender.on("did-start-navigation", (details) => {
        if (details.isMainFrame && !details.isSameDocument)
          localFileSelections.clearSender(senderId);
      });
      sender.on("render-process-gone", () =>
        localFileSelections.clearSender(senderId),
      );
      sender.once("destroyed", () => localFileSelections.clearSender(senderId));
    }
    const assertCurrent = () => {
      requireTrustedRenderer(event);
      if (
        localFileSignOutPending ||
        options.getBroker() !== broker ||
        broker.getRendererStatus().state !== "signed_in" ||
        broker.getNotificationAccountScope() !== scope.account ||
        broker.getOfflineReviewCapability() !== scope.session
      )
        throw new Error(
          "The active account changed. Open the file picker again.",
        );
    };
    return { broker, scope, assertCurrent };
  };

  const chooseNativeFile = async (
    event: IpcMainInvokeEvent,
    relink: boolean,
  ) => {
    const picker: OpenDialogOptions = {
      title: relink ? "Relink the original" : "Choose a file to register",
      properties: ["openFile"],
      ...(relink
        ? {}
        : {
            filters: [
              {
                name: "Media files",
                extensions: [
                  "mp4",
                  "mov",
                  "mkv",
                  "webm",
                  "jpg",
                  "jpeg",
                  "png",
                  "webp",
                  "mp3",
                  "wav",
                  "m4a",
                  "flac",
                  "ogg",
                ],
              },
            ],
          }),
    };
    const parent = BrowserWindow.fromWebContents(event.sender);
    const selected = parent
      ? await dialog.showOpenDialog(parent, picker)
      : await dialog.showOpenDialog(picker);
    return selected.canceled ? null : (selected.filePaths[0] ?? null);
  };

  const authorizeFilePick = async (
    context: ReturnType<typeof fileContext>,
    assertReady: () => void,
  ) => {
    const origin = options.getPublicApiOrigin();
    if (!origin) throw new Error("Cloud configuration is required.");
    const token = await context.broker.getAccessTokenForTrustedProxy();
    assertReady();
    const response = await fetch(
      new URL(
        `/api/projects/${context.scope.projectId}/source-write-access`,
        origin,
      ),
      {
        method: "HEAD",
        headers: { authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      },
    ).catch(() => {
      throw new Error("The project service could not be reached. Try again.");
    });
    assertReady();
    if (!response.ok)
      throw new Error("Sign in with write access to this project.");
  };

  // Only trusted native actions can reach this path. Registration and relink
  // retain the agent's existing writer, identity, idempotency and locator guards.
  const requestNativeSelection = async (
    context: ReturnType<typeof fileContext>,
    path: string,
    assertReady: () => void | Promise<void>,
    sourceId?: string,
  ) => {
    const port = options.getLocalAgentPort();
    if (!port) throw new Error("The local Research agent is unavailable.");
    const accessToken = await context.broker.getAccessTokenForTrustedProxy();
    await assertReady();
    context.assertCurrent();
    const projectId = context.scope.projectId;
    const response = await fetch(
      `http://127.0.0.1:${port}/api/projects/${projectId}/local-files/native-selection`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          origin: trustedRendererOrigin,
          "x-research-video-session": options.sessionSecret,
          "x-research-video-native-action": options.nativeActionSecret,
          "content-type": "application/json",
        },
        body: JSON.stringify({ path, sourceId }),
        redirect: "error",
      },
    );
    const payload: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error = ApiErrorSchema.safeParse(payload);
      throw new Error(
        error.success
          ? error.data.error.message
          : "Research could not register or relink this file.",
      );
    }
    const saved = LibrarySourceSchema.parse(payload);
    if (saved.projectId !== projectId || (sourceId && saved.id !== sourceId))
      throw new Error("Research returned a different source. Try again.");
    return saved;
  };

  let activeModelDownload:
    | {
        controller: AbortController;
        progress: ModelDownloadProgress;
      }
    | undefined;
  const updateModelDownloadProgress = (progress: ModelDownloadProgress) => {
    activeModelDownload = activeModelDownload
      ? { ...activeModelDownload, progress }
      : activeModelDownload;
    options
      .getMainWindow()
      ?.webContents.send(
        desktopIpcChannels.modelDownloadProgress,
        ModelDownloadProgressSchema.parse(progress),
      );
    return progress;
  };
  const requestSetup = async (
    path: string,
    init: { method: "GET" | "POST"; body?: unknown; native?: boolean },
  ): Promise<unknown> => {
    const port = options.getLocalAgentPort();
    if (port === 0) throw new Error("Desktop setup service is unavailable.");
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${options.sessionSecret}`,
        origin: trustedRendererOrigin,
        "x-research-video-session": options.sessionSecret,
        ...(init.native
          ? { "x-research-video-native-action": options.nativeActionSecret }
          : {}),
        ...(init.body === undefined
          ? {}
          : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      redirect: "error",
    });
    if (!response.ok) {
      const failure = (await response.json().catch(() => undefined)) as
        { error?: { code?: unknown } } | undefined;
      const code = failure?.error?.code;
      const message =
        code === "invalid_root" || code === "invalid_path"
          ? "The selected folder is not a canonical writable folder."
          : code === "invalid_tool" || code === "tool_probe_failed"
            ? "The selected executable is missing required capabilities or changed during validation."
            : code === "invalid_model" || code === "model_pin_invalid"
              ? "The selected Whisper model does not match the configured size and SHA-256."
              : code === "runtime_operation_conflict"
                ? "Local work is still active. Try again when it finishes."
                : "Desktop setup action failed.";
      if (response.status < 500) throw new DesktopSetupActionError(message);
      throw new Error(message);
    }
    return response.json();
  };
  const readSetup = async () =>
    SetupSnapshotSchema.parse(
      await requestSetup("/api/desktop-setup", { method: "GET" }),
    );
  const readLocalReadiness = async () =>
    ReadinessReportSchema.parse(
      await requestSetup("/api/readiness", { method: "GET" }),
    );
  const reconcileTranscriptionWorker = async () => {
    const supervisor = options.getSupervisor();
    const broker = options.getBroker();
    if (!supervisor || options.getLocalAgentPort() === 0) return;
    let shouldRun = false;
    try {
      const [snapshot, localReadiness] = await Promise.all([
        readSetup(),
        readLocalReadiness(),
      ]);
      shouldRun = shouldRunTranscriptionWorker({
        signedIn: broker?.getRendererStatus().state === "signed_in",
        snapshot,
        localReadiness,
      });
    } catch {
      shouldRun = false;
    }
    const worker = supervisor
      .getStatus()
      .find((status) => status.service === "transcription-worker");
    if (shouldRun) await supervisor.start("transcription-worker");
    else if (worker && worker.state !== "stopped") {
      await supervisor.stop("transcription-worker");
    }
  };
  const reconcileExportSupervisor = async () => {
    const broker = options.getBroker();
    if (options.getLocalAgentPort() === 0) return;
    let shouldRun = false;
    try {
      const [snapshot, localReadiness] = await Promise.all([
        readSetup(),
        readLocalReadiness(),
      ]);
      shouldRun = shouldRunExportSupervisor({
        signedIn: broker?.getRendererStatus().state === "signed_in",
        snapshot,
        localReadiness,
      });
    } catch {
      shouldRun = false;
    }
    await setLocalExportSupervisorEnabled({
      port: options.getLocalAgentPort(),
      sessionSecret: options.sessionSecret,
      nativeActionSecret: options.nativeActionSecret,
      enabled: shouldRun,
    });
  };
  const reconcileLocalWorkers = async () => {
    await reconcileExportSupervisor();
    await reconcileTranscriptionWorker();
  };
  const restartConfiguredRuntime = async () => {
    const supervisor = options.getSupervisor();
    if (!supervisor) return;
    await supervisor.stop("transcription-worker");
    const drain = (await requestSetup("/api/runtime/drain", {
      method: "POST",
    })) as { quiescence?: { draining?: unknown; safeToStop?: unknown } };
    let safe =
      drain.quiescence?.draining === true &&
      drain.quiescence.safeToStop === true;
    for (let attempt = 0; !safe && attempt < 40; attempt += 1) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
      const result = (await requestSetup("/api/runtime/quiescence", {
        method: "GET",
      })) as { draining?: unknown; safeToStop?: unknown };
      safe = result.draining === true && result.safeToStop === true;
    }
    if (!safe) {
      throw new Error(
        "Local work is still active; setup will apply after it drains.",
      );
    }
    await supervisor.stop("local-agent");
    await supervisor.start("local-agent");
    await reconcileLocalWorkers();
  };
  const chooseOutputRoot = createOutputRootPicker(
    readSetup,
    (path, selectionId) =>
      requestSetup("/api/desktop-setup/native-selection", {
        method: "POST",
        native: true,
        body: { target: "output_root", path, selectionId },
      }),
    restartConfiguredRuntime,
  );
  const readReadiness = async () => {
    const localReport = await readLocalReadiness();
    const checkedAt = new Date().toISOString();
    const local = applyModelPinAvailability(
      localReport,
      Boolean(options.getWhisperModelPin()),
      checkedAt,
    );
    const external = await desktopReadinessComponents({
      checkedAt,
      broker: options.getBroker(),
      supervisor: options.getSupervisor(),
      publicApiOrigin: options.getPublicApiOrigin(),
    });
    return mergeDesktopReadiness({
      checkedAt,
      local,
      external,
    });
  };
  const reconcileNotificationSession = async () => {
    const coordinator = options.getNotificationCoordinator();
    if (!coordinator) return;
    await coordinator.setSession(
      createNotificationSession({
        broker: options.getBroker(),
        publicApiOrigin: options.getPublicApiOrigin(),
        localAgentPort: options.getLocalAgentPort(),
        sessionSecret: options.sessionSecret,
      }),
    );
  };

  ipcMain.handle(desktopIpcChannels.openYouTubeVideo, (event, input: unknown) =>
    openYouTubeVideo(event, input, (url) => shell.openExternal(url)),
  );
  ipcMain.handle(desktopIpcChannels.getStatus, async (event) => {
    requireTrustedRenderer(event);
    const broker = options.getBroker();
    await broker?.drainNativeCallbacks();
    await reconcileLocalWorkers();
    await reconcileNotificationSession();
    return DesktopStatusSchema.parse({
      auth: rendererAuthStatus(broker, options.getStartupAuthIssue()),
      services: rendererServiceStatus(options.getSupervisor()),
    });
  });
  ipcMain.handle(desktopIpcChannels.signIn, async (event) => {
    requireTrustedRenderer(event);
    const broker = options.getBroker();
    if (!broker) return unavailableAuthStatus(options.getStartupAuthIssue());
    await broker.beginSignIn();
    await reconcileLocalWorkers();
    await reconcileNotificationSession();
    return DesktopAuthStatusSchema.parse(
      rendererAuthStatus(broker, options.getStartupAuthIssue()),
    );
  });
  ipcMain.handle(desktopIpcChannels.signOut, async (event) => {
    requireTrustedRenderer(event);
    const broker = options.getBroker();
    if (!broker) return unavailableAuthStatus(options.getStartupAuthIssue());
    if (localFileSignOutPending)
      throw new Error("Sign-out is already in progress.");
    localFileSignOutPending = true;
    for (const controller of audioRequests.values()) controller.abort();
    localFileSelections.clearAll();
    try {
      await options.getNotificationCoordinator()?.setSession(undefined);
      await setLocalExportSupervisorEnabled({
        port: options.getLocalAgentPort(),
        sessionSecret: options.sessionSecret,
        nativeActionSecret: options.nativeActionSecret,
        enabled: false,
      });
      await options.getSupervisor()?.stop("transcription-worker");
      await broker.signOut();
      return DesktopAuthStatusSchema.parse(
        rendererAuthStatus(broker, options.getStartupAuthIssue()),
      );
    } finally {
      localFileSelections.clearAll();
      localFileSignOutPending = false;
    }
  });
  ipcMain.handle(desktopIpcChannels.getSetup, async (event) => {
    requireTrustedRenderer(event);
    return readSetup();
  });
  ipcMain.handle(desktopIpcChannels.getReadiness, async (event) => {
    requireTrustedRenderer(event);
    return ReadinessReportSchema.parse(await readReadiness());
  });
  ipcMain.handle(desktopIpcChannels.updateSetup, async (event, rawAction) => {
    requireTrustedRenderer(event);
    const action = SetupActionSchema.parse(rawAction);
    const snapshot = SetupSnapshotSchema.parse(
      await requestSetup("/api/desktop-setup/actions", {
        method: "POST",
        body: action,
      }),
    );
    if (setupActionRequiresRuntimeRestart(action)) {
      await restartConfiguredRuntime();
    } else {
      await reconcileLocalWorkers();
    }
    return snapshot;
  });
  ipcMain.handle(desktopIpcChannels.checkRecommendedSetup, async (event) => {
    requireTrustedRenderer(event);
    const pin = options.getWhisperModelPin();
    if (!pin) throw new Error("Approved model setup is unavailable.");
    return RecommendedSetupPlanSchema.parse(
      await requestSetup("/api/desktop-setup/recommended/check", {
        method: "POST",
        native: true,
        body: {
          model: { displayName: pin.name, byteSize: pin.byteSize },
        },
      }),
    );
  });
  ipcMain.handle(desktopIpcChannels.applyRecommendedSetup, async (event) => {
    requireTrustedRenderer(event);
    const pin = options.getWhisperModelPin();
    if (!pin) throw new Error("Approved model setup is unavailable.");
    const plan = RecommendedSetupPlanSchema.parse(
      await requestSetup("/api/desktop-setup/recommended/apply", {
        method: "POST",
        native: true,
        body: {
          model: { displayName: pin.name, byteSize: pin.byteSize },
        },
      }),
    );
    await restartConfiguredRuntime();
    return plan;
  });
  ipcMain.handle(
    desktopIpcChannels.chooseSetupTarget,
    async (event, rawTarget) => {
      requireTrustedRenderer(event);
      const target = SetupSelectionTargetSchema.parse(rawTarget);
      const dialogOptions: OpenDialogOptions = {
        title: dialogTitleForSetupTarget(target),
        properties:
          target === "output_root" || target === "cache_root"
            ? ["openDirectory", "createDirectory", "noResolveAliases"]
            : ["openFile", "noResolveAliases"],
      };
      const parent = options.getMainWindow();
      const open = () =>
        parent
          ? dialog.showOpenDialog(parent, dialogOptions)
          : dialog.showOpenDialog(dialogOptions);
      if (target === "output_root") return chooseOutputRoot(open);
      // The dialog result is intentionally sent only over the authenticated
      // main-to-local-agent native action boundary. It never crosses IPC back
      // to the renderer, including on validation failure.
      return completeSetupSelection(
        await open(),
        readSetup,
        (path) => {
          const pin = options.getWhisperModelPin();
          if (target === "whisper_model" && !pin) {
            throw new Error("Whisper model selection is not configured.");
          }
          return requestSetup("/api/desktop-setup/native-selection", {
            method: "POST",
            native: true,
            body: {
              target,
              path,
              ...(target === "whisper_model" && pin
                ? { pin: localModelPin(pin) }
                : {}),
            },
          });
        },
        restartConfiguredRuntime,
      );
    },
  );
  ipcMain.handle(desktopIpcChannels.startModelDownload, async (event) => {
    requireTrustedRenderer(event);
    if (activeModelDownload) return activeModelDownload.progress;
    const pin = options.getWhisperModelPin();
    if (!pin) throw new Error("Whisper model download is not configured.");
    const controller = new AbortController();
    const initial = ModelDownloadProgressSchema.parse({
      target: "whisper_model",
      state: "preparing",
      bytesDownloaded: 0,
      expectedBytes: pin.byteSize,
    });
    activeModelDownload = { controller, progress: initial };
    void (async () => {
      try {
        const candidatePath = await downloadPinnedModel({
          modelsDirectory: options.getModelsDirectory(),
          pin,
          signal: controller.signal,
          onProgress: (update) => {
            updateModelDownloadProgress(
              ModelDownloadProgressSchema.parse({
                target: "whisper_model",
                state: "downloading",
                ...update,
              }),
            );
          },
        });
        if (controller.signal.aborted) throw new ModelDownloadCanceledError();
        updateModelDownloadProgress(
          ModelDownloadProgressSchema.parse({
            target: "whisper_model",
            state: "verifying",
            bytesDownloaded: pin.byteSize,
            expectedBytes: pin.byteSize,
          }),
        );
        if (controller.signal.aborted) throw new ModelDownloadCanceledError();
        // Promotion includes the local agent's second size/hash verification and
        // atomic activation. Once entered it is intentionally non-cancelable.
        updateModelDownloadProgress(
          ModelDownloadProgressSchema.parse({
            target: "whisper_model",
            state: "promoting",
            bytesDownloaded: pin.byteSize,
            expectedBytes: pin.byteSize,
          }),
        );
        await requestSetup("/api/desktop-setup/model-download/activate", {
          method: "POST",
          native: true,
          body: {
            target: "whisper_model",
            path: candidatePath,
            pin: localModelPin(pin),
          },
        });
        await restartConfiguredRuntime();
        updateModelDownloadProgress(
          ModelDownloadProgressSchema.parse({
            target: "whisper_model",
            state: "completed",
            bytesDownloaded: pin.byteSize,
            expectedBytes: pin.byteSize,
          }),
        );
      } catch (error) {
        const current = activeModelDownload?.progress;
        updateModelDownloadProgress(
          ModelDownloadProgressSchema.parse({
            target: "whisper_model",
            state:
              error instanceof ModelDownloadCanceledError
                ? "canceled"
                : "failed",
            bytesDownloaded: current?.bytesDownloaded ?? 0,
            expectedBytes: pin.byteSize,
          }),
        );
      } finally {
        activeModelDownload = undefined;
      }
    })();
    return initial;
  });
  ipcMain.handle(desktopIpcChannels.cancelModelDownload, async (event) => {
    requireTrustedRenderer(event);
    const active = activeModelDownload;
    if (!active) throw new Error("No model download is active.");
    if (!modelDownloadCanCancel(active.progress.state)) {
      throw new Error("Model activation has started and cannot be canceled.");
    }
    active.controller.abort();
    return updateModelDownloadProgress(
      ModelDownloadProgressSchema.parse({
        ...active.progress,
        state: "canceled",
      }),
    );
  });
  ipcMain.handle(
    desktopIpcChannels.timedTranscriptUpload,
    async (event, rawInput) => {
      requireTrustedRenderer(event);
      const input = DesktopTimedTranscriptUploadRequestSchema.parse(rawInput);
      return uploadTimedTranscript(input, fetch, timedTranscriptUploadGrants);
    },
  );
  ipcMain.handle(
    desktopIpcChannels.getNotificationPreferences,
    async (event) => {
      requireTrustedRenderer(event);
      const coordinator = options.getNotificationCoordinator();
      if (!coordinator)
        throw new Error("Desktop notifications are unavailable.");
      return DesktopNotificationPreferencesSchema.parse(
        await coordinator.preferences(),
      );
    },
  );
  ipcMain.handle(
    desktopIpcChannels.updateNotificationPreferences,
    async (event, rawInput) => {
      requireTrustedRenderer(event);
      const input = UpdateDesktopNotificationPreferencesSchema.parse(rawInput);
      const coordinator = options.getNotificationCoordinator();
      if (!coordinator)
        throw new Error("Desktop notifications are unavailable.");
      return DesktopNotificationPreferencesSchema.parse(
        await coordinator.updatePreferences(input.enabled),
      );
    },
  );
  ipcMain.handle(desktopIpcChannels.getNotificationSupport, async (event) => {
    requireTrustedRenderer(event);
    return DesktopNotificationSupportStatusSchema.parse(
      options.getNotificationCoordinator()?.supportStatus() ?? {
        available: false,
        reason: "unsupported_platform",
      },
    );
  });
  ipcMain.handle(
    desktopIpcChannels.chooseLocalFile,
    async (event, rawInput) => {
      requireTrustedRenderer(event);
      const { projectId, sourceId } =
        LocalFilePickerRequestSchema.parse(rawInput);
      // The legacy channel is relink-only. New registrations must use an
      // explicitly committed receipt, never the native picker itself.
      if (!sourceId)
        throw new Error("Choose a file before adding by reference.");
      const context = fileContext(event, projectId);
      return localFileSelections.exclusive(
        context.scope.senderId,
        async (assertReady) => {
          const path = await chooseNativeFile(event, true);
          assertReady();
          if (!path) return null;
          return requestNativeSelection(context, path, assertReady, sourceId);
        },
        context.assertCurrent,
      );
    },
  );
  ipcMain.handle(desktopIpcChannels.pickLocalFile, async (event, rawInput) => {
    requireTrustedRenderer(event);
    const { projectId } = LocalFilePickRequestSchema.parse(rawInput);
    const context = fileContext(event, projectId);
    const receipt = await localFileSelections.pick(
      context.scope,
      async (assertReady) => {
        await authorizeFilePick(context, assertReady);
        return chooseNativeFile(event, false);
      },
      context.assertCurrent,
    );
    return LocalFileSelectionReceiptSchema.nullable().parse(receipt);
  });
  ipcMain.handle(
    desktopIpcChannels.commitLocalFile,
    async (event, rawInput) => {
      requireTrustedRenderer(event);
      const { projectId, token } = LocalFileCommitRequestSchema.parse(rawInput);
      const context = fileContext(event, projectId);
      return localFileSelections.commit(
        context.scope,
        token,
        (path, assertReady) =>
          requestNativeSelection(context, path, assertReady),
        context.assertCurrent,
      );
    },
  );
  ipcMain.handle(
    desktopIpcChannels.discardLocalFile,
    async (event, rawInput) => {
      requireTrustedRenderer(event);
      const { projectId, token } =
        LocalFileDiscardRequestSchema.parse(rawInput);
      const context = fileContext(event, projectId);
      localFileSelections.discard(context.scope, token);
    },
  );
  ipcMain.handle(
    desktopIpcChannels.cancelAudioTranscript,
    (event, id: unknown) => {
      requireTrustedRenderer(event);
      if (typeof id === "string" && /^[a-f0-9-]{36}$/iu.test(id))
        audioRequests.get(event.sender.id + ":" + id)?.abort();
    },
  );
  ipcMain.handle(
    desktopIpcChannels.request,
    async (event, rawInput, cancelId?: unknown) => {
      requireTrustedRenderer(event);
      const input = DesktopApiRequestSchema.parse(rawInput);
      const key =
        typeof cancelId === "string" &&
        /^[a-f0-9-]{36}$/iu.test(cancelId) &&
        isCancelableAudioTranscriptRequest(input)
          ? event.sender.id + ":" + cancelId
          : undefined;
      if (key && audioRequests.has(key))
        throw new Error("Duplicate audio request.");
      const audioAbort = key ? new AbortController() : undefined;
      const onDestroyed = () => audioAbort?.abort();
      if (key && audioAbort) {
        audioRequests.set(key, audioAbort);
        event.sender.once("destroyed", onDestroyed);
      }
      try {
        const importsWebPage =
          input.target === "local" &&
          input.method === "POST" &&
          /^\/api\/projects\/[a-f0-9-]{36}\/web-page-sources$/iu.test(
            input.path,
          );
        const localFileRequest = isLocalFileProjectRequest(input);
        if (
          isPrivateDesktopSetupPath(input.path) ||
          isPrivateLocalFilePath(input.path)
        ) {
          return DesktopApiResponseSchema.parse({
            status: 403,
            body: JSON.stringify({
              error: {
                code: "forbidden",
                message:
                  "This desktop action requires the typed native bridge.",
              },
            }),
            contentType: "application/json",
          });
        }
        const broker = options.getBroker();
        let accessToken: string | undefined;
        let offlineReviewCapability: string | undefined;
        let notificationAccountScope: string | undefined;
        try {
          notificationAccountScope = broker?.getNotificationAccountScope();
        } catch {
          notificationAccountScope = undefined;
        }
        if (isLocalTranscriptWorkspaceRequest(input)) {
          try {
            offlineReviewCapability = broker?.getOfflineReviewCapability();
            if (!offlineReviewCapability) throw new Error("signed out");
          } catch {
            return DesktopApiResponseSchema.parse({
              status: 401,
              body: JSON.stringify({
                error: {
                  code: "authentication_required",
                  message:
                    "Sign in required before reviewing cached transcripts.",
                },
              }),
              contentType: "application/json",
            });
          }
        }
        if (input.target === "cloud" || importsWebPage || localFileRequest) {
          try {
            accessToken = await broker!.getAccessTokenForTrustedProxy();
          } catch {
            return DesktopApiResponseSchema.parse({
              status: 401,
              body: JSON.stringify({
                error: {
                  code: "authentication_required",
                  message: "Sign in required.",
                },
              }),
              contentType: "application/json",
            });
          }
        }
        const localPort = options.getLocalAgentPort();
        const base =
          input.target === "cloud"
            ? options.getPublicApiOrigin()
            : localPort === 0
              ? undefined
              : `http://127.0.0.1:${localPort}`;
        if (!base) {
          return DesktopApiResponseSchema.parse({
            status: 503,
            body: JSON.stringify({
              error: {
                code: "configuration_required",
                message: "Cloud configuration is required.",
              },
            }),
            contentType: "application/json",
          });
        }
        const target = new URL(input.path, `${base}/`);
        if (!target.pathname.startsWith("/api/")) {
          return DesktopApiResponseSchema.parse({
            status: 400,
            body: JSON.stringify({
              error: { code: "invalid_request", message: "Invalid API path." },
            }),
            contentType: "application/json",
          });
        }
        const response = await fetch(target, {
          method: input.method,
          headers: {
            accept: "application/json",
            authorization:
              input.target === "local" && !importsWebPage && !localFileRequest
                ? `Bearer ${options.sessionSecret}`
                : `Bearer ${accessToken!}`,
            ...(input.contentType ? { "content-type": input.contentType } : {}),
            ...(input.target === "local"
              ? {
                  origin: trustedRendererOrigin,
                  "x-research-video-session": options.sessionSecret,
                  ...(notificationAccountScope
                    ? {
                        "x-research-video-account-scope":
                          notificationAccountScope,
                      }
                    : {}),
                  ...(offlineReviewCapability
                    ? {
                        "x-research-video-offline-review":
                          offlineReviewCapability,
                      }
                    : {}),
                }
              : {}),
          },
          ...(input.bytes
            ? { body: new Uint8Array(input.bytes).buffer }
            : input.body !== undefined
              ? { body: input.body }
              : {}),
          redirect: "error",
          ...(audioAbort ? { signal: audioAbort.signal } : {}),
        }).catch((error: unknown) => {
          if (!isOfflineSourceTransportFailure(input, error)) throw error;
          return Response.json(
            {
              error: {
                code: "unavailable",
                message: "Cloud source is temporarily unavailable.",
                retryable: true,
              },
            },
            { status: 503 },
          );
        });
        const mediaType = response.headers
          .get("content-type")
          ?.split(";", 1)[0];
        if (desktopReturnsBytes(input, response.ok, mediaType)) {
          return DesktopApiResponseSchema.parse({
            status: response.status,
            body: "",
            bytes: new Uint8Array(await response.arrayBuffer()),
            contentType: mediaType,
          });
        }
        const body = await response.text();
        if (isTimedTranscriptCreateRequest(input) && response.ok) {
          try {
            timedTranscriptUploadGrants.register(
              ManualTimedTranscriptImportUploadGrantSchema.parse(
                JSON.parse(body),
              ),
              CreateManualTimedTranscriptImportRequestSchema.parse(
                JSON.parse(input.body ?? ""),
              ),
            );
          } catch {
            return DesktopApiResponseSchema.parse({
              status: 502,
              body: JSON.stringify({
                error: {
                  code: "invalid_upload_grant",
                  message:
                    "Timed transcript upload grant could not be verified.",
                },
              }),
              contentType: "application/json",
            });
          }
        }
        return DesktopApiResponseSchema.parse({
          status: response.status,
          body,
          ...(response.headers.get("content-type")
            ? { contentType: response.headers.get("content-type")! }
            : {}),
        });
      } finally {
        if (key) audioRequests.delete(key);
        if (audioAbort) event.sender.removeListener("destroyed", onDestroyed);
      }
    },
  );
}

function isTimedTranscriptCreateRequest(input: {
  target: "cloud" | "local";
  method: string;
  path: string;
  contentType?: string | undefined;
  body?: string | undefined;
}) {
  return (
    input.target === "cloud" &&
    input.method === "POST" &&
    input.contentType === "application/json" &&
    input.body !== undefined &&
    /^\/api\/projects\/[0-9a-f-]+\/videos\/[0-9a-f-]+\/timed-transcript-imports$/iu.test(
      input.path,
    )
  );
}

function createNotificationSession(input: {
  broker: DesktopAuthenticationBroker | undefined;
  publicApiOrigin: string | undefined;
  localAgentPort: number;
  sessionSecret: string;
}): NotificationSession | undefined {
  if (
    input.broker?.getRendererStatus().state !== "signed_in" ||
    !input.publicApiOrigin ||
    input.localAgentPort === 0
  ) {
    return undefined;
  }
  let accountScope: string;
  try {
    accountScope = input.broker.getNotificationAccountScope();
  } catch {
    return undefined;
  }
  const read = async (
    target: "cloud" | "local",
    cursor: string | undefined,
    since: string,
  ) => {
    const parameters = new URLSearchParams({ limit: "50", since });
    if (cursor) parameters.set("cursor", cursor);
    const base =
      target === "cloud"
        ? input.publicApiOrigin!
        : `http://127.0.0.1:${input.localAgentPort}`;
    const token =
      target === "cloud"
        ? await input.broker!.getAccessTokenForTrustedProxy()
        : input.sessionSecret;
    const response = await fetch(`${base}/api/notifications?${parameters}`, {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        ...(target === "local"
          ? {
              origin: trustedRendererOrigin,
              "x-research-video-session": input.sessionSecret,
              "x-research-video-account-scope": accountScope,
            }
          : {}),
      },
      redirect: "error",
    });
    if (!response.ok) {
      throw new Error("Notification feed is unavailable.");
    }
    return NotificationFeedPageSchema.parse(await response.json());
  };
  return {
    accountScope,
    readCloud: (cursor, since) => read("cloud", cursor, since),
    readLocal: (cursor, since) => read("local", cursor, since),
  };
}

function localModelPin(pin: {
  name: string;
  byteSize: number;
  sha256: string;
}) {
  return {
    displayName: pin.name,
    expectedBytes: pin.byteSize,
    expectedSha256: pin.sha256,
    version: pin.name,
  };
}

async function desktopReadinessComponents(input: {
  checkedAt: string;
  broker: DesktopAuthenticationBroker | undefined;
  supervisor: LocalServiceSupervisor | undefined;
  publicApiOrigin: string | undefined;
}): Promise<ComponentHealth[]> {
  const authentication: ComponentHealth =
    input.broker?.getRendererStatus().state === "signed_in"
      ? {
          component: "authentication",
          state: "ready",
          reason: "ready",
          remediation: "none",
          checkedAt: input.checkedAt,
        }
      : {
          component: "authentication",
          state: "needs_action",
          reason: "authentication_required",
          remediation: "sign_in",
          checkedAt: input.checkedAt,
        };
  const worker = input.supervisor
    ?.getStatus()
    .find((status) => status.service === "transcription-worker");
  const transcriptionWorker: ComponentHealth =
    worker?.state === "healthy"
      ? {
          component: "transcription_worker",
          state: "ready",
          reason: "ready",
          remediation: "none",
          checkedAt: input.checkedAt,
        }
      : {
          component: "transcription_worker",
          state: worker?.state === "backing_off" ? "degraded" : "needs_action",
          reason:
            worker?.state === "stopped"
              ? "worker_disabled"
              : "worker_unavailable",
          remediation: worker?.state === "stopped" ? "enable_worker" : "retry",
          checkedAt: input.checkedAt,
        };
  const desktop: ComponentHealth = {
    component: "desktop",
    state: "ready",
    reason: "ready",
    remediation: "none",
    checkedAt: input.checkedAt,
  };
  if (!input.publicApiOrigin) {
    return [
      desktop,
      authentication,
      {
        component: "network",
        state: "needs_action",
        reason: "configuration_required",
        remediation: "retry",
        checkedAt: input.checkedAt,
      },
      {
        component: "cloud_api",
        state: "needs_action",
        reason: "configuration_required",
        remediation: "retry",
        checkedAt: input.checkedAt,
      },
      transcriptionWorker,
    ];
  }
  try {
    const response = await fetch(new URL("/health", input.publicApiOrigin), {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
    });
    const health = HealthResponseSchema.safeParse(
      await response.json().catch(() => undefined),
    );
    const cloudReady =
      response.ok && health.success && health.data.service === "cloud-api";
    return [
      desktop,
      authentication,
      {
        component: "network",
        state: "ready",
        reason: "ready",
        remediation: "none",
        checkedAt: input.checkedAt,
      },
      cloudReady
        ? {
            component: "cloud_api",
            state: "ready",
            reason: "ready",
            remediation: "none",
            checkedAt: input.checkedAt,
          }
        : {
            component: "cloud_api",
            state: "blocked",
            reason: "cloud_unavailable",
            remediation: "retry",
            checkedAt: input.checkedAt,
          },
      transcriptionWorker,
    ];
  } catch {
    return [
      desktop,
      authentication,
      {
        component: "network",
        state: "blocked",
        reason: "network_unavailable",
        remediation: "retry",
        checkedAt: input.checkedAt,
      },
      {
        component: "cloud_api",
        state: "blocked",
        reason: "cloud_unavailable",
        remediation: "retry",
        checkedAt: input.checkedAt,
      },
      transcriptionWorker,
    ];
  }
}

function dialogTitleForSetupTarget(target: SetupSelectionTarget): string {
  switch (target) {
    case "output_root":
      return "Choose output folder";
    case "cache_root":
      return "Choose cache folder";
    case "ffmpeg":
      return "Choose FFmpeg executable";
    case "ffprobe":
      return "Choose FFprobe executable";
    case "yt_dlp":
      return "Choose yt-dlp executable";
    case "whisper_cli":
      return "Choose whisper-cli executable";
    case "whisper_model":
      return "Choose Whisper model";
  }
}

function rendererAuthStatus(
  broker: DesktopAuthenticationBroker | undefined,
  startupIssue: "configuration_required" | "protected_storage_unavailable",
): DesktopAuthStatus {
  if (!broker) return unavailableAuthStatus(startupIssue);
  const status = broker.getRendererStatus();
  return DesktopAuthStatusSchema.parse(
    status.state === "signed_in"
      ? {
          state: "signed_in",
          expiresAt: new Date(status.expiresAt).toISOString(),
        }
      : status,
  );
}

function unavailableAuthStatus(
  issue: "configuration_required" | "protected_storage_unavailable",
): DesktopAuthStatus {
  return DesktopAuthStatusSchema.parse({
    state: "unavailable",
    issue,
  });
}

function rendererServiceStatus(
  supervisor: LocalServiceSupervisor | undefined,
): DesktopServiceStatus[] {
  if (!supervisor) return [];
  return supervisor.getStatus().map((status) =>
    DesktopServiceStatusSchema.parse({
      service:
        status.service === "local-agent"
          ? "local_agent"
          : "transcription_worker",
      state:
        status.state === "unhealthy"
          ? "failed"
          : status.state === "shutting_down"
            ? "draining"
            : status.state === "backing_off"
              ? "backing_off"
              : status.state,
      restartCount: status.restartCount,
      ...(status.lastTransition === "restart_exhausted"
        ? { issue: "unexpected_exit" }
        : {}),
    }),
  );
}

function createElectronProcessLauncher(input: {
  userData: string;
  workerCloudOrigin: string | undefined;
  sessionSecret: string;
  nativeActionSecret: string;
  getLocalAgentPort(): number;
  reportLocalAgentPort(port: number): void;
  clearLocalAgentPort(port: number): void;
  configuration: DesktopRuntimeConfiguration | undefined;
}): ProcessLauncher {
  return {
    async launch(service: SupervisedServiceName): Promise<SupervisedProcess> {
      if (service === "export-worker") {
        throw new Error("Export execution is owned by the local agent.");
      }
      const environment: Record<string, string> = {
        NODE_ENV: "production",
        APP_RUNTIME_ROLE:
          service === "local-agent" ? "desktop-local" : "desktop-worker",
        DATA_DIR: join(input.userData, "data"),
        DESKTOP_APP_TOOLS_DIRECTORY: join(input.userData, "tools"),
        PUBLIC_API_ORIGIN: input.workerCloudOrigin ?? "https://invalid.local",
        LOCAL_MODEL_CATALOG_TRUST_ROOTS_JSON: JSON.stringify(
          input.configuration?.localModelCatalogTrustRoots ?? {},
        ),
        ARGOS_RUNTIME_VERSIONS: (
          input.configuration?.argosRuntimeVersions ?? ["1.9"]
        ).join(","),
      };
      if (input.configuration?.argosSidecarPath)
        environment.ARGOS_SIDECAR_PATH = input.configuration.argosSidecarPath;
      let modulePath: string;
      if (service === "local-agent") {
        modulePath = join(serviceRoot, "local-agent.mjs");
        environment.LOCAL_AGENT_HOST = "127.0.0.1";
        environment.LOCAL_AGENT_PORT = "0";
        environment.DESKTOP_SESSION_SECRET = input.sessionSecret;
        environment.DESKTOP_NATIVE_ACTION_SECRET = input.nativeActionSecret;
        if (input.configuration?.publicApiOrigin)
          environment.DESKTOP_FILE_CATALOG_ORIGIN =
            input.configuration.publicApiOrigin;
      } else {
        if (!input.workerCloudOrigin) {
          throw new Error("Worker credential proxy unavailable.");
        }
        const workerConfiguration = await readTrustedWorkerConfiguration(input);
        modulePath = join(serviceRoot, "transcription-worker.mjs");
        environment.DATA_DIR = join(
          workerConfiguration.cacheRoot,
          "Research Video Clips Cache",
        );
        environment.PUBLIC_API_ORIGIN = input.workerCloudOrigin;
        environment.WORKER_AUTHORIZATION = `Bearer ${input.sessionSecret}`;
        environment.WORKER_MODE = "continuous";
        environment.WORKER_EXECUTION_LOCATION = "local";
        environment.CAPTION_PROVIDER = workerConfiguration.captionProvider;
        environment.MEDIA_PROVIDER = workerConfiguration.mediaProvider;
        environment.SPEECH_TO_TEXT_PROVIDER = "whisper-cpp";
        environment.TRANSLATION_PROVIDER =
          workerConfiguration.translationProvider;
        environment.YT_DLP_PATH = workerConfiguration.ytDlp;
        environment.WHISPER_CPP_PATH = workerConfiguration.whisperCli;
        environment.WHISPER_CPP_MODEL_PATH = workerConfiguration.whisperModel;
        environment.WHISPER_CPP_MODEL_NAME =
          workerConfiguration.whisperModelName;
        environment.PATH = desktopToolSearchPath(
          [
            workerConfiguration.ytDlp,
            workerConfiguration.whisperCli,
            workerConfiguration.ffmpeg,
            workerConfiguration.ffprobe,
          ],
          process.env.PATH,
        );
      }
      const child = utilityProcess.fork(modulePath, [], {
        env: environment,
        stdio: "ignore",
        serviceName:
          service === "local-agent"
            ? "Research Video Clips Local Agent"
            : "Research Video Clips Transcription Worker",
      });
      let reportedLocalPort: number | undefined;
      const ready =
        service === "local-agent"
          ? waitForLocalAgentReady(
              child,
              (port) => {
                reportedLocalPort = port;
                input.reportLocalAgentPort(port);
              },
              input.clearLocalAgentPort,
            )
          : undefined;
      if (service === "local-agent") {
        const clearReportedPort = () => {
          if (reportedLocalPort !== undefined) {
            input.clearLocalAgentPort(reportedLocalPort);
            reportedLocalPort = undefined;
          }
        };
        child.once("exit", clearReportedPort);
        child.once("error", clearReportedPort);
      }
      return wrapUtilityProcess(child, ready);
    },
  };
}

function wrapUtilityProcess(
  child: UtilityProcess,
  ready: Promise<void> | undefined,
): SupervisedProcess {
  const exited = new Promise<ProcessExit>((resolveExit) => {
    child.once("exit", (code) =>
      resolveExit({ kind: code === 0 ? "clean" : "unexpected" }),
    );
    child.once("error", () => resolveExit({ kind: "launch_failed" }));
  });
  const spawned = new Promise<void>((resolveSpawn, rejectSpawn) => {
    child.once("spawn", resolveSpawn);
    child.once("error", rejectSpawn);
  });
  const started = spawned.then(async () => {
    await ready;
  });
  return {
    started,
    exited,
    terminate: () => {
      child.kill();
    },
    kill: () => {
      const pid = child.pid;
      if (pid) process.kill(pid, "SIGKILL");
    },
  };
}

async function setLocalExportSupervisorEnabled(input: {
  port: number;
  sessionSecret: string;
  nativeActionSecret: string;
  enabled: boolean;
}): Promise<void> {
  if (input.port === 0) return;
  const response = await fetch(
    `http://127.0.0.1:${input.port}/api/desktop-setup/export-supervisor`,
    {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${input.sessionSecret}`,
        "content-type": "application/json",
        origin: trustedRendererOrigin,
        "x-research-video-session": input.sessionSecret,
        "x-research-video-native-action": input.nativeActionSecret,
      },
      body: JSON.stringify({ enabled: input.enabled }),
      redirect: "error",
    },
  );
  if (!response.ok) {
    throw new Error("Local export supervision is unavailable.");
  }
}

async function readTrustedWorkerConfiguration(input: {
  getLocalAgentPort(): number;
  sessionSecret: string;
  nativeActionSecret: string;
}) {
  const port = input.getLocalAgentPort();
  if (port === 0) throw new Error("Local setup is unavailable.");
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${input.sessionSecret}`,
    origin: trustedRendererOrigin,
    "x-research-video-session": input.sessionSecret,
  };
  const [snapshotResponse, runtimeResponse] = await Promise.all([
    fetch(`http://127.0.0.1:${port}/api/desktop-setup`, {
      headers,
      redirect: "error",
    }),
    fetch(`http://127.0.0.1:${port}/api/desktop-setup/runtime-config`, {
      headers: {
        ...headers,
        "x-research-video-native-action": input.nativeActionSecret,
      },
      redirect: "error",
    }),
  ]);
  if (!snapshotResponse.ok || !runtimeResponse.ok) {
    throw new Error("Local setup is unavailable.");
  }
  const snapshot = await snapshotResponse.json();
  const paths = parseTrustedRuntimePaths(await runtimeResponse.json());
  return resolveWorkerConfiguration(snapshot, paths);
}

function contentType(extension: string): string {
  switch (extension) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    default:
      return "application/octet-stream";
  }
}
