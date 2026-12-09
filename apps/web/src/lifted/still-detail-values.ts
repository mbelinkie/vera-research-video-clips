import type { LibraryItem } from "@research-video/contracts";

import {
  liftedLibraryDetailValues,
  type LibraryDetailState,
} from "./library-detail-values.ts";
import type { LiftedStillDetailProps } from "./still-detail.generated.tsx";

type Still = Extract<LibraryItem, { kind: "still" }>;

export type StillPicture =
  | { status: "loading" }
  | { status: "missing" }
  | { status: "ready"; url: string };

/** Match only the requested asset; the caller must also scope receipts to
 * the current authenticated request context, not merely its path.
 */
export function stillPictureForPath(
  path: string | undefined,
  result: { path: string; url?: string | undefined } | undefined,
): StillPicture {
  if (!path || result?.path !== path) return { status: "loading" };
  return result.url
    ? { status: "ready", url: result.url }
    : { status: "missing" };
}

export type StillDetailState = Omit<
  LibraryDetailState,
  "item" | "picture" | "playback"
> & {
  item: Still;
  asset: StillPicture;
};

/** The r14 still detail shares the Library detail layout and metadata.
 * Both pending and missing images use its placeholder; the live caller
 * reports the distinct status in the operational media slot.
 */
export function stillDetailValues(
  state: StillDetailState,
): Omit<
  LiftedStillDetailProps,
  "itemMenu" | "pvFrame" | "qpEditor" | "platformActions" | "media" | "comments"
> {
  return liftedLibraryDetailValues({
    ...state,
    playback: { state: "none" },
    picture: state.asset.status === "ready" ? state.asset.url : undefined,
  });
}
