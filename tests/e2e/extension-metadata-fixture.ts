// Loaded only by the disposable extension acceptance launcher.
import { YouTubeOEmbedMetadataProvider } from "@research-video/providers";

if (
  process.env.VERA275_EXTENSION_FIXTURE !== "1" ||
  process.env.VERA_RUNTIME_MODE !== "managed-local"
) {
  throw new Error(
    "Synthetic metadata is restricted to the disposable managed extension fixture.",
  );
}
YouTubeOEmbedMetadataProvider.prototype.resolve = async (videoId) => {
  if (videoId !== "M7lc1UVf-VE")
    throw new Error("Unexpected synthetic video ID.");
  return {
    videoId,
    title: "Synthetic video",
    channel: "Synthetic researcher",
    sourceLanguage: "en",
  };
};
