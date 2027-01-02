/**
 * Fetches Authoring's page files while Research is idle, so the browser has
 * them at the first switch (#1317). Every failure is silent: the switch then
 * loads them itself, as it did before. The Authoring page is never asked for.
 */
import { useEffect, useRef } from "react";

const LIST = "/next/bundle-files.js";
/** Page files under /next/ that the front door serves. A font or stylesheet
 * may say which version it is (`?v=`), as the Authoring page will ask. */
const PAGE_FILE =
  /^\/next\/(?:[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*\.(?:js|css)|fonts\/[A-Za-z-]+\.ttf)(?:\?v=[0-9a-f]{8,64})?$/u;
const MOST_FILES = 40;
const AT_ONCE = 2;
/** Lets the project's own first requests start before these. */
export const AHEAD_DELAY_MS = 2_000;

/** The list as published, or nothing if any part of it is not as expected. */
export function authoringFileList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MOST_FILES) return undefined;
  const files: unknown[] = value;
  return files.every(
    (file): file is string => typeof file === "string" && PAGE_FILE.test(file),
  )
    ? files
    : undefined;
}

export async function fetchAuthoringFiles(signal: AbortSignal): Promise<void> {
  try {
    const answer = await fetch(LIST, {
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
    if (answer.status !== 200) return;
    const files = authoringFileList(await answer.json());
    if (!files) return;
    const waiting = files.values();
    const next = async () => {
      // The takers share one iterator, so each file is asked for once.
      for (const file of waiting) {
        if (signal.aborted) return;
        try {
          // The default mode and credentials, as the Authoring page asks, so
          // that it can use the browser's copy. Reading the body keeps it.
          const init: RequestInit & { priority: "low" } = {
            priority: "low",
            signal,
          };
          await (await fetch(file, init)).arrayBuffer();
        } catch {
          // The next file may still arrive.
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, next));
  } catch {
    // No list: this Authoring does not publish one, or it did not arrive.
  }
}

/** Runs once the page is idle, a little after now. Returns how to cancel. */
function whenIdle(run: () => void): () => void {
  let idle: number | undefined;
  const timer = setTimeout(() => {
    if (typeof requestIdleCallback === "function")
      idle = requestIdleCallback(run, { timeout: 10_000 });
    else run();
  }, AHEAD_DELAY_MS);
  return () => {
    clearTimeout(timer);
    if (idle !== undefined) cancelIdleCallback(idle);
  };
}

/**
 * Once per page for the signed-in person, when `ready` says their admitted
 * project is shown and Authoring is open to them. Signing out stops it.
 */
export function useAuthoringFilesAhead(
  userId: string | undefined,
  ready: boolean,
): void {
  const started = useRef<
    { userId: string; controller: AbortController } | undefined
  >(undefined);
  useEffect(
    () => () => {
      started.current?.controller.abort();
    },
    [userId],
  );
  useEffect(() => {
    if (!userId || !ready || started.current?.userId === userId) return;
    const saveData = (
      navigator as Navigator & { connection?: { saveData?: boolean } }
    ).connection?.saveData;
    if (saveData) return;
    return whenIdle(() => {
      const controller = new AbortController();
      started.current = { userId, controller };
      void fetchAuthoringFiles(controller.signal);
    });
  }, [userId, ready]);
}
