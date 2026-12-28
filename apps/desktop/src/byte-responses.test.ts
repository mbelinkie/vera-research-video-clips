import { describe, expect, it } from "vitest";
import { desktopReturnsBytes } from "./byte-responses.ts";

const project = "/api/projects/019fbb95-cd76-7920-93fa-e23ba755ee77";
const id = "019fbb95-cd76-7920-93fa-e23ba755ee78";
const read = (path: string) => ({
  target: "cloud" as const,
  method: "GET" as const,
  path: `${project}/${path}`,
});

describe("which cloud answers Desktop passes on as bytes", () => {
  it.each([
    [`pdfs/${id}/document`, "application/pdf"],
    [`pdfs/${id}/pages/1/picture`, "image/png"],
    [`pdfs/${id}/pages/1/picture`, "image/jpeg"],
    [`pdfs/${id}/pages/1/picture`, "image/webp"],
    [`stills/${id}/assets/display`, "image/png"],
    [`sources/${id}/article-images/1/0`, "image/png"],
    [`sources/${id}/article-images/12/7`, "image/webp"],
    [`audio/${id}/playback`, "audio/wav"],
    [`local-files/${id}/preview`, "video/mp4"],
  ])("%s as %s", (path, mediaType) => {
    expect(desktopReturnsBytes(read(path), true, mediaType)).toBe(true);
    expect(desktopReturnsBytes(read(path), false, mediaType)).toBe(false);
    expect(desktopReturnsBytes(read(path), true, undefined)).toBe(false);
    expect(desktopReturnsBytes(read(path), true, "application/json")).toBe(
      false,
    );
    for (const change of [{ target: "local" }, { method: "POST" }] as const)
      expect(
        desktopReturnsBytes({ ...read(path), ...change }, true, mediaType),
      ).toBe(false);
  });

  it.each([
    [`pdfs/${id}/document`, "image/png"],
    [`pdfs/${id}/document`, "text/html"],
    [`pdfs/${id}/pages/1/picture`, "application/pdf"],
    [`pdfs/${id}/pages/1/picture`, "image/svg+xml"],
    [`stills/${id}/assets/display`, "application/pdf"],
    [`pdfs/${id}`, "application/pdf"],
    [`sources/${id}/article-images/0/0`, "image/png"],
    [`sources/${id}/article-images/1/8`, "image/png"],
    [`sources/${id}/article-images/1/0/extra`, "image/png"],
    [`sources/${id}/article-images/1/0`, "image/svg+xml"],
  ])("not %s as %s", (path, mediaType) => {
    expect(desktopReturnsBytes(read(path), true, mediaType)).toBe(false);
  });
});
