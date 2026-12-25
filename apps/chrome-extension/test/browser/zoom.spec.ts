import {
  accepted,
  codes,
  expect,
  judge,
  test,
  withFaults,
  wordsOn,
} from "./harness.ts";

for (const density of [1, 2])
  for (const zoom of [50, 67, 80, 90, 100, 110, 125, 150, 200])
    test(
      `zoom ${zoom}% at density ${density}`,
      { annotation: { type: "density", description: String(density) } },
      async ({ lab }) => {
        const page = await lab.open("zoom", zoom / 100);
        const outcome = await lab.capture(page);
        const saved = accepted(outcome);
        expect(saved.scale).toBeCloseTo((density * zoom) / 100, 5);
        expect(saved.raster.width).toBe(1000 * density);
        const { wrong, missing } = await judge(saved, await wordsOn(page));
        // Letters under ten pixels tall leave the checker little color to read.
        const allowed = saved.scale < 1 ? saved.words.length * 0.05 : 0;
        expect(wrong).toBeLessThanOrEqual(allowed);
        expect(missing).toBeLessThanOrEqual(allowed);
        expect(codes(saved)).toEqual([]);
        expect(outcome.ms).toBeLessThan(30_000);
      },
    );

test("control: strips that aren't whole pixels are caught at 110%", async () => {
  await withFaults(
    [
      [
        "src/long-page.mjs",
        "Math.round(STRIP_POINTS * scale)",
        "STRIP_POINTS * scale",
      ],
    ],
    async (broken) => {
      const outcome = await broken.capture(await broken.open("zoom", 1.1));
      let refused = outcome.stopped !== undefined;
      try {
        accepted(outcome);
      } catch {
        refused = true;
      }
      expect(refused).toBe(true);
    },
  );
});
