import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type SyntheticEvent,
} from "react";
import type { ResearchRequest } from "./research-library-data.ts";
import { useResearchImage } from "./research-catalog.tsx";
import {
  hasNewerSavedPage,
  pageRasterPath,
  sameDisplayedPage,
  type DisplayPage,
} from "./page-workspace-data.ts";
import { useCompact } from "./video-source-head.tsx";
import { LiftedPageWorkspace } from "./lifted/page-workspace.generated.tsx";
import {
  pageWorkspaceValues,
  regionRects,
} from "./lifted/page-workspace-values.ts";

const unavailable =
  '[data-f="m-words"], [data-f="m-box"], [data-edit], [data-move], [data-remove], [data-rename], [data-rmgroup], [data-addto], [data-rpick]';

function Raster({
  page,
  url,
  groupId,
  spot,
}: {
  page: DisplayPage;
  url: string;
  groupId: string | undefined;
  spot: boolean;
}) {
  const maskId = useId();
  const { capture, groups } = page.revision;
  const selected = groups.find((g) => g.id === groupId);
  const rects = selected?.regions.flatMap(regionRects) ?? [];
  return (
    <div style={{ position: "relative", width: "100%", height: "100%" }}>
      <img
        src={url}
        alt="Saved page picture"
        style={{ width: "100%", height: "100%", display: "block" }}
      />
      <svg
        aria-hidden="true"
        viewBox={`0 0 ${capture.width} ${capture.height}`}
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          pointerEvents: "none",
        }}
      >
        {spot && rects.length ? (
          <>
            <defs>
              <mask id={maskId}>
                <rect
                  width={capture.width}
                  height={capture.height}
                  fill="white"
                />
                {rects.map((r, i) => (
                  <rect key={i} {...r} fill="black" />
                ))}
              </mask>
            </defs>
            <rect
              width={capture.width}
              height={capture.height}
              fill="rgba(10,12,16,0.55)"
              mask={`url(#${maskId})`}
            />
          </>
        ) : (
          groups.flatMap((g) =>
            g.regions.flatMap((region) =>
              regionRects(region).map((r, i) => (
                <rect
                  key={region.id + ":" + i}
                  {...r}
                  fill="none"
                  stroke={g.id === groupId ? "#c49b50" : "#4a6fa5"}
                  strokeWidth={g.id === groupId ? 3 : 2}
                  vectorEffect="non-scaling-stroke"
                />
              )),
            ),
          )
        )}
      </svg>
    </div>
  );
}

export function PagePictureWorkspace({
  page,
  title,
  request,
  captureMessage,
  onBack,
  canWrite,
}: {
  page: DisplayPage | null;
  title: string;
  request: ResearchRequest;
  captureMessage?: string | undefined;
  onBack(): void;
  canWrite: boolean;
}) {
  // Keep a pinned, already displayed revision together with its raster and
  // groups when polling discovers another saved revision.
  const [pinned, setPinned] = useState(page);
  const samePage = pinned && page && sameDisplayedPage(pinned, page);
  const active = samePage ? pinned : page;
  const image = useResearchImage(
    request,
    active ? pageRasterPath(active) : undefined,
  );
  const compact = useCompact();
  const [fit, setFit] = useState(true);
  const [groupId, setGroupId] = useState<string>();
  const [open, setOpen] = useState<string[]>([]);
  const [spot, setSpot] = useState(false);
  const [available, setAvailable] = useState<number>();
  const pane = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<{ left: number; top: number }>();
  useEffect(() => {
    if (!samePage && pinned !== page) {
      setPinned(page);
      setGroupId(undefined);
      setOpen([]);
      setSpot(false);
    }
  }, [page, pinned, samePage]);
  useLayoutEffect(() => {
    const element = pane.current;
    if (!element) return;
    const resize = () => setAvailable(element.clientWidth);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    for (const el of root.current?.querySelectorAll(unavailable) ?? [])
      el.setAttribute("aria-disabled", "true");
  });
  function pointTo(event: SyntheticEvent) {
    const control = (event.target as Element).closest(unavailable);
    const frame = root.current?.getBoundingClientRect();
    if (!control || !frame) return setTip(undefined);
    const box = control.getBoundingClientRect();
    setTip({
      left: Math.max(0, Math.min(box.left - frame.left, frame.width - 160)),
      top: box.bottom - frame.top + 6,
    });
  }
  const values = pageWorkspaceValues({
    title,
    page: active,
    latestPage: page,
    pictureState: active
      ? !image
        ? "loading"
        : image.url
          ? "ready"
          : "unavailable"
      : undefined,
    picture: active && image?.url && (
      <Raster page={active} url={image.url} groupId={groupId} spot={spot} />
    ),
    captureMessage,
    fit,
    paneWidth: available,
    compact,
    canWrite,
    selectedGroup: groupId,
    openGroups: open,
    spotlight: spot,
    paneRef: pane,
    onBack,
    onFit: setFit,
    onGroup: (id) => {
      setGroupId(id);
      setOpen((current) =>
        current.includes(id)
          ? current.filter((item) => item !== id)
          : [...current, id],
      );
    },
    onSpotlight: () => setSpot((current) => !current),
    onLatest: () => {
      if (!active || !page || !hasNewerSavedPage(active, page)) return;
      setPinned(page);
      setGroupId(undefined);
      setOpen([]);
      setSpot(false);
    },
  });
  return (
    <div
      ref={root}
      className="research-page-workspace"
      onPointerOver={pointTo}
      onPointerLeave={() => setTip(undefined)}
      onFocus={pointTo}
      onBlur={() => setTip(undefined)}
    >
      <LiftedPageWorkspace {...values} />
      {tip && (
        <span role="tooltip" className="not-available-tip" style={tip}>
          Not available yet
        </span>
      )}
    </div>
  );
}
