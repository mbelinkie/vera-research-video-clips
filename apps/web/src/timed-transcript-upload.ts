import { browserMode, readBrowserSession } from "./browser-api.ts";

/**
 * Send one staged file to its signed upload link. Our own server also checks
 * the signed-in writer, so same-origin links carry the session and its CSRF
 * token. Links to external object storage must never receive that token.
 */
export async function uploadTimedTranscriptInBrowser(
  uploadUrl: string,
  file: Blob,
  contentType: "application/x-subrip" | "text/vtt",
) {
  const headers: Record<string, string> = { "content-type": contentType };
  if (
    browserMode &&
    new URL(uploadUrl, location.origin).origin === location.origin
  ) {
    const { session } = await readBrowserSession();
    if (!session.authenticated) throw new Error("Sign in to continue.");
    headers["x-vera-csrf"] = session.csrfToken;
  }
  const response = await fetch(uploadUrl, {
    method: "PUT",
    headers,
    body: file,
    credentials: "same-origin",
    redirect: "error",
  });
  if (!response.ok) throw new Error("Timed transcript upload failed.");
  const objectVersionId = response.headers.get("x-amz-version-id");
  if (!objectVersionId)
    throw new Error(
      "Timed transcript upload did not return an object version.",
    );
  return objectVersionId;
}
