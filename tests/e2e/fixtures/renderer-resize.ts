/** Geometry independent of pixel baselines: CSS-pixel window and control bounds. */
export interface ResizeGeometry {
  viewport: { width: number; height: number };
  documentWidth: number;
  regions: { name: string; x: number; width: number }[];
  controls: {
    name: string;
    x: number;
    y: number;
    width: number;
    height: number;
  }[];
}

export function resizeViolations(sample: ResizeGeometry): string[] {
  const { viewport, documentWidth, regions, controls } = sample;
  const failures: string[] = [];
  // One CSS pixel accommodates fractional layout/scrollWidth rounding only.
  if (documentWidth > viewport.width + 1)
    failures.push("document horizontal overflow");
  for (const region of regions) {
    if (
      region.width <= 0 ||
      region.x < -1 ||
      region.x + region.width > viewport.width + 1
    )
      failures.push(`${region.name}: horizontal containment`);
  }
  for (const control of controls) {
    if (
      control.width <= 0 ||
      control.height <= 0 ||
      control.x < -1 ||
      control.y < -1 ||
      control.x + control.width > viewport.width + 1 ||
      control.y + control.height > viewport.height + 1
    )
      failures.push(`${control.name}: control outside window`);
  }
  return failures;
}

// Cross the real r14 compact threshold in both directions in one mounted renderer.
export const resizeSteps = [
  { width: 1280, height: 800 },
  { width: 1200, height: 780 },
  { width: 1025, height: 768 },
  { width: 1024, height: 768 },
  { width: 1024, height: 768 },
  { width: 1025, height: 768 },
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
] as const;
