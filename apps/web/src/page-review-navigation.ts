import type { DisplayPageRevision } from "./page-workspace-data.ts";

type RegionId = DisplayPageRevision["groups"][number]["regions"][number]["id"];

// The caller supplies unique earlier-region IDs in rail order and unresolved
// IDs scoped to the same review. One full wrap may reach the current region
// last if it is still unresolved. No match means there is no navigation target.
export function nextUnresolvedRegionId(
  orderedRegionIds: readonly RegionId[],
  currentRegionId: RegionId | null | undefined,
  unresolvedRegionIds: readonly RegionId[],
): RegionId | undefined {
  const unresolved = new Set(unresolvedRegionIds);
  const currentIndex =
    currentRegionId == null ? -1 : orderedRegionIds.indexOf(currentRegionId);
  for (let offset = 1; offset <= orderedRegionIds.length; offset++) {
    const candidate =
      orderedRegionIds[(currentIndex + offset) % orderedRegionIds.length];
    if (candidate !== undefined && unresolved.has(candidate)) return candidate;
  }
  return undefined;
}
