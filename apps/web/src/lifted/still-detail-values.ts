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
  /** The kept copy's alt text (its asset manifest), once loaded. */
  altText?: string | undefined;
};

/** An image source has no publication; r14 names its pixel size instead
 * ("2400 × 1600"). Who uploaded it is not in the source read model yet.
 */
function imageSize(source: StillDetailState["source"]) {
  if (source?.kind !== "image") return "";
  const { width, height } = source.details as {
    width?: number;
    height?: number;
  };
  return width && height ? `${width} × ${height}` : "";
}

/** The r14 still detail shares the Library detail layout and metadata.
 * Both pending and missing images use its placeholder; the live caller
 * reports the distinct status in the operational media slot.
 */
export function stillDetailValues(
  state: StillDetailState,
): Omit<
  LiftedStillDetailProps,
  | "importMark"
  | "itemMenu"
  | "pvFrame"
  | "qpEditor"
  | "platformActions"
  | "media"
  | "comments"
> &
  Pick<ReturnType<typeof liftedLibraryDetailValues>, "d"> {
  const values = liftedLibraryDetailValues({
    ...state,
    playback: { state: "none" },
    picture: state.asset.status === "ready" ? state.asset.url : undefined,
  });
  const size = imageSize(state.source);
  return {
    ...values,
    d: {
      ...values.d,
      alt: state.altText || values.d.alt,
      srcSub: size || values.d.srcSub,
    },
  };
}
