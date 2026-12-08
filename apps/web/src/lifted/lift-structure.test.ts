/**
 * RS-DF-04 (#252): the generated components render the design's page
 * structure. Each region is rendered with sample values (every branch shown,
 * every list once) and compared, line by line, with the locked design.
 */
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";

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
import { LiftedAddSource } from "./add-source.generated.tsx";
import { LiftedCaptureFrame } from "./capture-frame.generated.tsx";
import { LiftedResearchApp } from "./research-app.generated.tsx";

const components: Record<string, ComponentType<Record<string, unknown>>> = {
  "research-app": LiftedResearchApp as unknown as ComponentType<
    Record<string, unknown>
  >,
  "add-source": LiftedAddSource as unknown as ComponentType<
    Record<string, unknown>
  >,
  "capture-frame": LiftedCaptureFrame as unknown as ComponentType<
    Record<string, unknown>
  >,
};

describe("lifted regions match the design's page structure", async () => {
  const config = await liftConfig();
  for (const [id, Component] of Object.entries(components)) {
    test(id, async () => {
      const region = config.regions.find((entry) => entry.id === id);
      if (!region) throw new Error(`no region ${id}`);
      const { html } = await lockedDesign(
        ROOT,
        config.references,
        region.design,
        region.file,
      );
      const lifted = liftRegion(html, region);
      const props: Record<string, unknown> = sampleValues(lifted.shape);
      for (const name of Object.keys(region.slots ?? {}))
        props[name] = createElement("lift-slot", { name });
      for (const [name, type] of lifted.props)
        if (type.startsWith("ComponentType<"))
          props[name] = () => createElement("lift-import");
      const markup = renderToStaticMarkup(createElement(Component, props));
      const expected = designStructure(html, region);
      expect(expected.length).toBeGreaterThan(100);
      expect(markupStructure(markup)).toEqual(expected);
    });
  }
});
