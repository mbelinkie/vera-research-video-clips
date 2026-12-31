import { MaxAudioBytes } from "@research-video/contracts";

export const acceptAudio = "audio/*,.wav,.mp3,.m4a,.ogg,.flac,.webm";

export async function originalChecksum(file: File) {
  if (file.size === 0 || file.size > MaxAudioBytes)
    throw new Error("Select a nonempty audio file of 50 MiB or less.");
  const hash = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
