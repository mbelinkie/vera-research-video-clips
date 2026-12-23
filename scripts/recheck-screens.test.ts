import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
// @ts-expect-error -- plain script, no types
import { states as addSource } from "./capture-recheck-796.mjs";
// @ts-expect-error -- plain script, no types
import { states as signInAndHome } from "./capture-recheck-797.mjs";
// @ts-expect-error -- plain script, no types
import { reportCapture, separateAreas } from "./recheck-screens.mjs";
// @ts-expect-error -- plain script, no types
import { profiles } from "./research-composition.mjs";

type Area = {
  states: string[];
  profiles: string[];
  status: string;
  capture: string;
  knownFindings?: {
    state: string;
    profile: string;
    finding: string;
    issue: string;
  }[];
};

test.each([
  [796, addSource],
  [797, signInAndHome],
])("every captured #%i state belongs to one pending area", (issue, states) => {
  const areas = separateAreas(issue) as Area[];
  expect(areas.flatMap((area) => area.states).sort()).toEqual(
    (states as { id: string }[]).map((state) => state.id).sort(),
  );
  for (const area of areas) {
    expect(area.status).toBe("pending");
    expect(area.profiles).toEqual(Object.keys(profiles));
    expect(() => readFileSync(area.capture)).not.toThrow();
    for (const item of area.knownFindings ?? []) {
      expect(area.states).toContain(item.state);
      expect(item.issue).toMatch(/vera-research-video-clips\/issues\/\d+$/u);
    }
  }
});

test("a finding nobody owns, a lost picture and an unlisted state all fail", () => {
  const known = {
    state: "a",
    profile: "narrow",
    finding: "page is wider than the window",
    issue: "x",
  };
  const areas = [{ states: ["a"], knownFindings: [known] }];
  const run = (record: object) =>
    reportCapture(areas, [{ area: "a", profile: "narrow", ...record }]);
  expect(run({ findings: [known.finding] })).toBe(false);
  expect(run({ findings: [known.finding], profile: "wide" })).toBe(true);
  expect(run({ findings: ["controls overlap: A / B"] })).toBe(true);
  expect(run({ error: "Timeout" })).toBe(true);
  expect(run({ area: "b", findings: [] })).toBe(true);
});
