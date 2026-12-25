import {
  AudioMimeSchema,
  isDesktopAudioPlaybackPath,
  isDesktopPdfDocumentRead,
  isDesktopResearchImageRead,
  LocalFilePreviewPath,
  type DesktopApiRequest,
} from "@research-video/contracts";

/**
 * Whether the main process hands a cloud answer to the renderer as bytes.
 * Everything else is read as text, which destroys a picture, a PDF or audio.
 */
export function desktopReturnsBytes(
  request: Pick<DesktopApiRequest, "target" | "method" | "path">,
  ok: boolean,
  mediaType: string | undefined,
): mediaType is string {
  if (!ok || request.target !== "cloud" || request.method !== "GET")
    return false;
  if (!mediaType) return false;
  const { path } = request;
  return (
    (isDesktopResearchImageRead(path) &&
      ["image/png", "image/jpeg", "image/webp"].includes(mediaType)) ||
    (isDesktopPdfDocumentRead(path) && mediaType === "application/pdf") ||
    (isDesktopAudioPlaybackPath(path) &&
      AudioMimeSchema.safeParse(mediaType).success) ||
    (LocalFilePreviewPath.test(path) && mediaType === "video/mp4")
  );
}
