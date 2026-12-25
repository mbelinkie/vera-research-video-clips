// #746: synthetic extremes, deliberately within the public catalog limits.
export const stressTitle = "研究 — Café é — مرحبا — " + "W".repeat(360);
export const stressUrl = "https://example.invalid/" + "path".repeat(350);
export const stressMetadata = "M".repeat(240);
export const stressQuote =
  "stress-quote " + ("字é🙂" + "Q".repeat(180)).repeat(10);
export const stressStillTitle = "stress-still " + "S".repeat(280);
export const stressDenseCount = 24;

export type CatalogHorizontalMeasurement = {
  label: string;
  clientWidth: number;
  scrollWidth: number;
  left: number;
  right: number;
  containerLeft: number;
  containerRight: number;
};

/** Compare the rendered row/list boxes, not the width of deliberately clipped
 * text within them. One CSS pixel allows fractional border rounding. */
export function catalogHorizontalViolations(
  measurements: readonly CatalogHorizontalMeasurement[],
) {
  return measurements.flatMap((m) => {
    const overflow = Math.max(
      m.scrollWidth - m.clientWidth,
      m.containerLeft - m.left,
      m.right - m.containerRight,
    );
    return overflow > 1 ? [{ label: m.label, overflow }] : [];
  });
}
