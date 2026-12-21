/** Independent viewport geometry assertions for live transient-state evidence. */
export type OverlayRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export function overlayPlacementIssues(
  rect: OverlayRect | null,
  viewport: { width: number; height: number },
  centered = false,
): string[] {
  if (
    !rect ||
    ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return ["missing or invalid overlay"];
  }
  const issues: string[] = [];
  // One CSS pixel allows subpixel layout rounding, not clipping.
  if (rect.x < -1) issues.push("left edge clipped");
  if (rect.y < -1) issues.push("top edge clipped");
  if (rect.x + rect.width > viewport.width + 1)
    issues.push("right edge clipped");
  if (rect.y + rect.height > viewport.height + 1)
    issues.push("bottom edge clipped");
  if (centered) {
    if (Math.abs(rect.x + rect.width / 2 - viewport.width / 2) > 1)
      issues.push("not horizontally centered");
    if (Math.abs(rect.y + rect.height / 2 - viewport.height / 2) > 1)
      issues.push("not vertically centered");
  }
  return issues;
}
