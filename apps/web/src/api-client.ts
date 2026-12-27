import {
  DesktopApiRequestSchema,
  isLocalAudioTranscriptionPath,
  DesktopApiResponseSchema,
  type DesktopApiRequest,
  type DesktopApiResponse,
  type DesktopTimedTranscriptUploadRequest,
  type DesktopTimedTranscriptUploadResponse,
  type DesktopNotificationNavigationTarget,
  type DesktopNotificationPreferences,
  type DesktopNotificationSupportStatus,
  type DesktopAuthStatus,
  type DesktopStatus,
  type LibrarySource,
  type LocalFilePickRequest,
  type LocalFileSelectionReceipt,
  type LocalFileCommitRequest,
  type LocalFileDiscardRequest,
  type ModelDownloadProgress,
  type ReadinessReport,
  type RecommendedSetupPlan,
  type SetupAction,
  type SetupSelectionTarget,
  type SetupSnapshot,
} from "@research-video/contracts";

export const DESKTOP_CONNECTED_SENTINEL = "desktop-connected";

export type DesktopBridge = Readonly<{
  getStatus(): Promise<DesktopStatus>;
  signIn(): Promise<DesktopAuthStatus>;
  signOut(): Promise<DesktopAuthStatus>;
  getSetup(): Promise<SetupSnapshot>;
  getReadiness(): Promise<ReadinessReport>;
  updateSetup(action: SetupAction): Promise<SetupSnapshot>;
  checkRecommendedSetup(): Promise<RecommendedSetupPlan>;
  applyRecommendedSetup(): Promise<RecommendedSetupPlan>;
  chooseSetupTarget(target: SetupSelectionTarget): Promise<SetupSnapshot>;
  startModelDownload(): Promise<ModelDownloadProgress>;
  cancelModelDownload(): Promise<ModelDownloadProgress>;
  onModelDownloadProgress(
    listener: (progress: ModelDownloadProgress) => void,
  ): () => void;
  request(
    request: DesktopApiRequest,
    cancelId?: string,
  ): Promise<DesktopApiResponse>;
  cancelAudioTranscript?(id: string): Promise<void>;
  openYouTubeVideo(url: string): Promise<void>;
  chooseLocalFile(input: {
    projectId: string;
    sourceId?: string;
  }): Promise<LibrarySource | null>;
  pickLocalFile(
    input: LocalFilePickRequest,
  ): Promise<LocalFileSelectionReceipt | null>;
  commitLocalFile(input: LocalFileCommitRequest): Promise<LibrarySource>;
  discardLocalFile(input: LocalFileDiscardRequest): Promise<void>;
  uploadTimedTranscript(
    request: DesktopTimedTranscriptUploadRequest,
  ): Promise<DesktopTimedTranscriptUploadResponse>;
  getNotificationPreferences(): Promise<DesktopNotificationPreferences>;
  updateNotificationPreferences(input: {
    enabled: boolean;
  }): Promise<DesktopNotificationPreferences>;
  getNotificationSupport(): Promise<DesktopNotificationSupportStatus>;
  onNotificationNavigation(
    listener: (target: DesktopNotificationNavigationTarget) => void,
  ): () => void;
}>;

export function desktopBridge(): DesktopBridge | undefined {
  return window.researchVideoDesktop;
}

export function isDesktopRuntime() {
  return desktopBridge() !== undefined;
}

/**
 * The desktop bridge deliberately receives a closed request shape only. In
 * particular, renderer callers cannot add headers or pass a bearer/session
 * credential through Electron IPC. Browser development keeps its existing
 * explicit credential flow so local and Playwright work remain unchanged.
 */
export async function apiFetch(
  target: "cloud" | "local",
  path: string,
  options: Pick<RequestInit, "body" | "method" | "signal"> = {},
  developmentAuthorization?: string,
): Promise<Response> {
  const bridge = desktopBridge();
  const method = (options.method ?? "GET").toUpperCase();
  const multipart =
    bridge && options.body instanceof FormData
      ? new Request(window.location.href, {
          method: "POST",
          body: options.body,
        })
      : undefined;
  const localAudio =
    target === "local" &&
    method === "POST" &&
    isLocalAudioTranscriptionPath(path) &&
    options.body instanceof Blob
      ? options.body
      : undefined;
  const body =
    multipart || localAudio ? undefined : normalizeBody(options.body);
  options.signal?.throwIfAborted();
  const request = DesktopApiRequestSchema.parse({
    target,
    method,
    path,
    ...(localAudio
      ? {
          bytes: new Uint8Array(await localAudio.arrayBuffer()),
          contentType: "application/octet-stream",
        }
      : multipart
        ? {
            bytes: new Uint8Array(await multipart.arrayBuffer()),
            contentType: multipart.headers.get("content-type"),
          }
        : body === undefined
          ? {}
          : { body, contentType: "application/json" }),
  });
  if (bridge) {
    options.signal?.throwIfAborted();
    const cancelId =
      options.signal &&
      bridge.cancelAudioTranscript &&
      request.method === "POST" &&
      (isLocalAudioTranscriptionPath(path) ||
        /^\/api\/projects\/[a-f0-9-]{36}\/local-files\/[a-f0-9-]{36}\/transcript(?:\?retry=true)?$/iu.test(
          path,
        ))
        ? crypto.randomUUID()
        : undefined;
    const cancel = () => {
      if (cancelId)
        void bridge.cancelAudioTranscript?.(cancelId).catch(() => {});
    };
    if (cancelId)
      options.signal?.addEventListener("abort", cancel, { once: true });
    let response: DesktopApiResponse;
    try {
      response = DesktopApiResponseSchema.parse(
        await (cancelId
          ? bridge.request(request, cancelId)
          : bridge.request(request)),
      );
    } finally {
      options.signal?.removeEventListener("abort", cancel);
    }
    options.signal?.throwIfAborted();
    const responseBody = response.bytes
      ? new Uint8Array(response.bytes).buffer
      : [204, 205, 304].includes(response.status)
        ? null
        : response.body;
    return new Response(responseBody, {
      status: response.status,
      ...(response.contentType
        ? { headers: { "content-type": response.contentType } }
        : {}),
    });
  }

  return fetch(`${target === "cloud" ? "/cloud-api" : "/local-agent"}${path}`, {
    method: request.method,
    headers: {
      accept: "application/json",
      ...(developmentAuthorization
        ? { authorization: developmentAuthorization }
        : {}),
      ...(request.contentType ? { "content-type": request.contentType } : {}),
    },
    ...(localAudio ? { body: localAudio } : body === undefined ? {} : { body }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

function normalizeBody(body: RequestInit["body"]): string | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return body;
  throw new TypeError("Desktop API requests require a JSON string body.");
}
