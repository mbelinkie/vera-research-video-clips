import type { ResearchTab } from "./research-project.tsx";

/**
 * Where a person was, so that reloading the browser returns there (#810).
 * It lives in this browser tab only and holds ids, never names or content.
 * It grants nothing: the project opens only after the same access check as a
 * link, and only for the person who left it.
 */
export type ReloadPlace = Readonly<{
  userId: string;
  projectId: string;
  tab: ResearchTab;
}>;

const KEY = "vera:reload-place";

export function parseReloadPlace(value: string | null) {
  try {
    const place = JSON.parse(value ?? "null") as Partial<ReloadPlace> | null;
    if (
      place &&
      typeof place.userId === "string" &&
      place.userId &&
      typeof place.projectId === "string" &&
      place.projectId &&
      (place.tab === "sources" || place.tab === "library")
    )
      return {
        userId: place.userId,
        projectId: place.projectId,
        tab: place.tab,
      } satisfies ReloadPlace;
  } catch {
    /* Not ours, or damaged: open Projects. */
  }
  return undefined;
}

/** A reload, or Back or Forward to VERA. Typing the address opens Projects. */
export function reloadedPlace(): ReloadPlace | undefined {
  const [navigation] = performance.getEntriesByType(
    "navigation",
  ) as PerformanceNavigationTiming[];
  if (navigation?.type !== "reload" && navigation?.type !== "back_forward")
    return undefined;
  return placeInTab();
}

/** The project last open in this tab and who had it open, however the page was
 * reached. The address may still name it after someone else signs in. */
export function placeInTab(): ReloadPlace | undefined {
  try {
    return parseReloadPlace(sessionStorage.getItem(KEY));
  } catch {
    return undefined;
  }
}

export function keepReloadPlace(place: ReloadPlace | undefined) {
  try {
    if (place) sessionStorage.setItem(KEY, JSON.stringify(place));
    else sessionStorage.removeItem(KEY);
  } catch {
    /* Without storage a reload opens Projects, as before. */
  }
}
