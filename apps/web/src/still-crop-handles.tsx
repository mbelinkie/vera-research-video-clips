import type { Corner, Point } from "./still-crop-geometry.ts";

const corners = {
  nw: "top left",
  ne: "top right",
  sw: "bottom left",
  se: "bottom right",
} as const;

export function cropKeyDelta(key: string): Point | undefined {
  switch (key) {
    case "ArrowLeft":
      return { x: -0.01, y: 0 };
    case "ArrowRight":
      return { x: 0.01, y: 0 };
    case "ArrowUp":
      return { x: 0, y: -0.01 };
    case "ArrowDown":
      return { x: 0, y: 0.01 };
    default:
      return undefined;
  }
}

export function StillCropHandles({
  disabled = false,
  onResize,
}: {
  disabled?: boolean;
  onResize: (corner: Corner, delta: Point) => void;
}) {
  return (Object.keys(corners) as Corner[]).map((corner) => (
    <span
      className="stills-crop-handle"
      data-crop-corner={corner}
      key={corner}
      role="group"
      tabIndex={disabled ? -1 : 0}
      aria-label={`Resize ${corners[corner]} crop corner with arrow keys`}
      aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown"
      aria-disabled={disabled}
      onKeyDown={(event) => {
        const delta = cropKeyDelta(event.key);
        if (!disabled && delta) {
          event.preventDefault();
          onResize(corner, delta);
        }
      }}
    />
  ));
}
