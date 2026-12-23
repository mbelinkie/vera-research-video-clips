import type { BrowserContext } from "@playwright/test";
import { providerMediaId } from "./large-project.ts";

const posterUrl = (mediaId: string) =>
  `https://i.ytimg.com/vi/${mediaId}/hqdefault.jpg`;
/** The one public image a Sources row loads for the fixture's YouTube video. */
export const fixturePosterUrl = posterUrl(providerMediaId);

const pixel = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

/**
 * Answers that exact poster locally, so the benchmarks stay offline. Install it
 * after the catch-all route: Playwright runs the newest matching route first.
 * Every other external request still reaches the catch-all and is blocked.
 */
export async function serveFixturePoster(
  context: BrowserContext,
  mediaId = providerMediaId,
) {
  await context.route(posterUrl(mediaId), (route) =>
    route.fulfill({ contentType: "image/gif", body: pixel }),
  );
}
