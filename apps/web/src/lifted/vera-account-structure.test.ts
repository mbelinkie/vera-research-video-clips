import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import {
  lockedDesign,
  liftRegion,
} from "../../../../scripts/design-lift/core.mjs";
import {
  designStructure,
  markupStructure,
  sampleValues,
} from "../../../../scripts/design-lift/structure.mjs";
import { liftConfig, ROOT } from "../../../../scripts/design-lift.mjs";
import { LiftedVeraSignin } from "./vera-signin.generated.tsx";
import { LiftedVeraOnboarding } from "./vera-onboarding.generated.tsx";
import { LiftedVeraFirstProject } from "./vera-first-project.generated.tsx";

for (const [id, component] of [
  ["vera-signin", LiftedVeraSignin],
  ["vera-onboarding", LiftedVeraOnboarding],
  ["vera-first-project", LiftedVeraFirstProject],
] as const) {
  test(id + " preserves the approved shell's structure", async () => {
    const config = await liftConfig();
    const region = config.regions.find((r) => r.id === id);
    if (!region) throw new Error("Missing region");
    const { html } = await lockedDesign(
      ROOT,
      config.references,
      region.design,
      region.file,
    );
    const lifted = liftRegion(html, region);
    const markup = renderToStaticMarkup(
      createElement(
        component as unknown as ComponentType<Record<string, unknown>>,
        {
          ...sampleValues(lifted.shape),
          ...(id === "vera-onboarding"
            ? { onbActions: createElement("lift-slot", { name: "onbActions" }) }
            : {}),
        },
      ),
    );
    const expected = designStructure(html, region);
    expect(expected.length).toBeGreaterThan(5);
    expect(markupStructure(markup)).toEqual(expected);
  });
}
