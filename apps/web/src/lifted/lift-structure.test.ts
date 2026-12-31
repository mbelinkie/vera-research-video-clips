/**
 * RS-DF-04 (#252): the generated components render the design's page
 * structure. Each region is rendered with sample values (every branch shown,
 * every list once) and compared, line by line, with the locked design.
 */
import { createElement, Fragment, type ComponentType } from "react";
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
import { LiftedAddSourceLink } from "./add-source-link.generated.tsx";
import { LiftedAddSourceDesktopFile } from "./add-source-desktop-file.generated.tsx";
import { LiftedAddSourceWebFile } from "./add-source-web-file.generated.tsx";
import { LiftedAddSourceWhy } from "./add-source-why.generated.tsx";
import { LiftedAddSource } from "./add-source.generated.tsx";
import { LiftedCaptureFrame } from "./capture-frame.generated.tsx";
import { LiftedCaptureFrameTools } from "./capture-frame-tools.generated.tsx";
import { LiftedLocalFileAdd } from "./local-file-add.generated.tsx";
import { LiftedStillDetail } from "./still-detail.generated.tsx";
import { LiftedResearchApp } from "./research-app.generated.tsx";
import { LiftedOfflineSourceQuotes } from "./offline-source-quotes.generated.tsx";
import { LiftedPageWorkspace } from "./page-workspace.generated.tsx";
import { LiftedWebPageArticle } from "./web-page-article.generated.tsx";
import { LiftedWebPageFailed } from "./web-page-failed.generated.tsx";
import { LiftedAudioSelectionCard } from "./audio-selection-card.generated.tsx";
import { audioSelectionCardValues } from "./audio-selection-card-values.ts";

const components: Record<string, ComponentType<Record<string, unknown>>> = {
  "page-workspace": LiftedPageWorkspace as unknown as ComponentType<
    Record<string, unknown>
  >,
  "still-detail": LiftedStillDetail as unknown as ComponentType<
    Record<string, unknown>
  >,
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
      // Add retains the complete design structure in the generator; its
      // production slots substitute real operational controls for prototype ones.
      const fullRegion =
        id === "add-source" ? { ...region, slots: {} } : region;
      if (id === "add-source") {
        const original = sampleValues(liftRegion(html, fullRegion).shape);
        Object.assign(props, {
          linkPanel: createElement(LiftedAddSourceLink, original as never),
          desktopFilePanel: createElement(
            LiftedAddSourceDesktopFile,
            original as never,
          ),
          webFilePanel: createElement(
            LiftedAddSourceWebFile,
            original as never,
          ),
          whyPanel: createElement(LiftedAddSourceWhy, {
            ...original,
            whyHelp: createElement(
              "span",
              null,
              "Shown as “Why added” next to the title when teammates open the source. Owners and Editors can edit it. Viewers can read it.",
            ),
          } as never),
        });
      }
      const markup = renderToStaticMarkup(createElement(Component, props));
      let reference = html;
      // Fill substitutions keep the same design nodes with live text in place
      // of the prototype's hard-coded copy.
      // The approved import mark adds one operational slot after the source.
      // Include that precise configured fill while still comparing every node.
      if (id === "page-workspace" || id === "still-detail") {
        const fills = (
          region as typeof region & { fills: Record<string, string> }
        ).fills;
        for (const [literal, replacement] of Object.entries(fills))
          reference = reference.replace(literal, replacement);
      }
      const expected = designStructure(reference, fullRegion);
      expect(expected.length).toBeGreaterThan(100);
      expect(markupStructure(markup)).toEqual(expected);
    });
  }
});

test("capture-frame-tools matches only the conditional tools subtree", async () => {
  const config = await liftConfig();
  const region = config.regions.find(
    (entry) => entry.id === "capture-frame-tools",
  );
  if (!region) throw new Error("no capture-frame-tools region");
  const { html } = await lockedDesign(
    ROOT,
    config.references,
    region.design,
    region.file,
  );
  const lifted = liftRegion(html, region);
  const props = sampleValues(lifted.shape);
  const expected = designStructure(html, region);
  const markup = renderToStaticMarkup(
    createElement(LiftedCaptureFrameTools, props as never),
  );
  expect(expected.length).toBeGreaterThan(20);
  expect(markupStructure(markup)).toEqual(expected);
  expect(markup).toContain('data-f="tools"');
  expect(markup).toContain('data-f="logrow"');
  expect(markup).not.toContain('data-f="list"');
  expect(markup).not.toContain('data-f="scrub"');
  expect(
    renderToStaticMarkup(
      createElement(LiftedCaptureFrameTools, {
        ...props,
        showForm: false,
      } as never),
    ),
  ).toBe("");
});

test("local-file-add lifts the desktop panel with operational semantics and a picker slot", async () => {
  const config = await liftConfig();
  const region = config.regions.find((entry) => entry.id === "local-file-add");
  if (!region) throw new Error("no local-file-add region");
  const { html } = await lockedDesign(
    ROOT,
    config.references,
    region.design,
    region.file,
  );
  const lifted = liftRegion(html, region);
  const props = {
    ...sampleValues(lifted.shape),
    picker: createElement("lift-slot", { name: "picker" }),
  };
  // designStructure does not apply fills; transform only the declared, unique
  // literals in the locked design before comparing canonical structure.
  let filled = html;
  for (const [literal, replacement] of Object.entries(region.fills ?? {})) {
    if (typeof replacement !== "string")
      throw new Error(`invalid fill ${literal}`);
    expect(filled.split(literal)).toHaveLength(2);
    filled = filled.replace(literal, replacement);
  }
  const expected = designStructure(filled, region);
  expect(expected.length).toBe(10);
  const markup = renderToStaticMarkup(
    createElement(LiftedLocalFileAdd, props as never),
  );
  expect(markupStructure(markup)).toEqual(expected);
  expect(markup).toContain(
    'role="group" aria-label="Choose a file on this Mac"',
  );
  expect(markup).toContain('<lift-slot name="picker"');
  expect(markup).not.toContain('role="radio"');
  expect(
    renderToStaticMarkup(
      createElement(LiftedLocalFileAdd, {
        ...props,
        addIsFileDesk: false,
      } as never),
    ),
  ).toBe("");
});

test("web-page article reading region matches the locked article structure", async () => {
  const config = await liftConfig();
  const region = config.regions.find(
    (entry) => entry.id === "web-page-article",
  );
  if (!region) throw new Error("no web-page-article region");
  const { html } = await lockedDesign(
    ROOT,
    config.references,
    region.design,
    region.file,
  );
  const props = sampleValues(liftRegion(html, region).shape);
  // Literal hard-coded title/byline are fills in production; supplying the
  // locked literals as React fragments preserves the independent design markup.
  const markup = renderToStaticMarkup(
    createElement(LiftedWebPageArticle, {
      ...props,
      articleTitle: createElement(
        Fragment,
        null,
        "The block where the shade came back",
      ),
      articleByline: createElement(
        Fragment,
        null,
        "Priya Natarajan · Heat Island Weekly · 12 Aug 2026",
      ),
    } as never),
  );
  const expected = designStructure(html, region);
  expect(expected.length).toBeGreaterThan(12);
  expect(markupStructure(markup)).toEqual(expected);
  expect(markup).toContain("data-c=");
  expect(markup).not.toContain('data-f="player"');
  expect(markup).not.toContain('data-f="scrub"');
});

test("web-page failed region matches the independent status and logged layout", async () => {
  const config = await liftConfig();
  const region = config.regions.find((entry) => entry.id === "web-page-failed");
  if (!region) throw new Error("no web-page-failed region");
  const { html } = await lockedDesign(
    ROOT,
    config.references,
    region.design,
    region.file,
  );
  const props = sampleValues(liftRegion(html, region).shape);
  const expected = designStructure(html, region);
  const markup = renderToStaticMarkup(
    createElement(LiftedWebPageFailed, props as never),
  );
  expect(expected.length).toBeGreaterThan(30);
  expect(markupStructure(markup)).toEqual(expected);
  expect(markup).toContain('data-f="other-pill"');
  expect(markup).toContain('data-f="retry-extract"');
  expect(markup).toContain('data-f="type-quote"');
  expect(markup).toContain('data-f="other-logged"');
  expect(markup).not.toContain('data-f="tq"');
  expect(markup).not.toContain('data-text="1"');
});

test("offline quote list matches the complete conditional design subtree", async () => {
  const config = await liftConfig();
  const region = config.regions.find(
    (entry) => entry.id === "offline-source-quotes",
  );
  if (!region) throw new Error("no offline-source-quotes region");
  const { html } = await lockedDesign(
    ROOT,
    config.references,
    region.design,
    region.file,
  );
  const props = sampleValues(liftRegion(html, region).shape);
  const expected = designStructure(html, region);
  const markup = renderToStaticMarkup(
    createElement(LiftedOfflineSourceQuotes, props as never),
  );
  expect(expected.length).toBeGreaterThan(20);
  expect(markupStructure(markup)).toEqual(expected);
  expect(markup).toContain('data-f="other-logged"');
  expect(markup).toContain('tabindex="-1"');
});

test("audio-selection-card preserves the complete locked fixture with live text fills", async () => {
  const config = await liftConfig();
  const region = config.regions.find(
    (entry) => entry.id === "audio-selection-card",
  );
  if (!region) throw new Error("no audio-selection-card region");
  const { html } = await lockedDesign(
    ROOT,
    config.references,
    region.design,
    region.file,
  );
  const lifted = liftRegion(html, region);
  let filled = html;
  // The generator supports fills; its shared declaration omits this field.
  const fills = (region as typeof region & { fills: Record<string, string> })
    .fills;
  for (const [literal, replacement] of Object.entries(fills)) {
    expect(filled.split(literal)).toHaveLength(2);
    filled = filled.replace(literal, replacement);
  }
  const props = sampleValues(lifted.shape);
  const markup = renderToStaticMarkup(
    createElement(LiftedAudioSelectionCard, props as never),
  );
  expect(markupStructure(markup)).toEqual(designStructure(filled, region));
  expect(markup).toContain('id="card-audio"');
  expect(
    [...markup.matchAll(/<dt[^>]*>(.*?)<\/dt>/g)].map((match) => match[1]),
  ).toEqual(["Range", "Name", "Audio role", "Speaker", "Transcript"]);
  expect(markup.match(/<dd[ >]/g)).toHaveLength(5);

  const actual = renderToStaticMarkup(
    createElement(
      LiftedAudioSelectionCard,
      audioSelectionCardValues({
        durationMs: 12000,
        range: { startMs: 1000, endMs: 2500 },
        name: "Room tone",
        sourceRole: "ambience",
        role: undefined,
        transcript: "absent",
      }),
    ),
  );
  expect(actual).toContain("0:01.0 – 0:02.5");
  expect(actual).toContain("Room tone");
  expect(actual).toContain("Ambience");
  expect(actual).not.toMatch(
    /Uneven heat|Lena Ortiz|12:40|proposal P-B|design fixture/,
  );
});

test("Library detail Export lifts only the platform actions subtree", async () => {
  const config = await liftConfig();
  const region = config.regions.find(
    (entry) => entry.id === "library-detail-export",
  );
  expect(region).toBeDefined();
  if (!region) throw new Error("no library-detail-export region");
  const { html } = await lockedDesign(
    ROOT,
    config.references,
    region.design,
    region.file,
  );
  let filled = html;
  for (const [literal, replacement] of Object.entries(region.fills ?? {})) {
    expect(filled.split(literal)).toHaveLength(2);
    filled = filled.replace(literal, replacement);
  }
  const { LiftedLibraryDetailExport } =
    await import("./library-detail-export.generated.tsx");
  const props = sampleValues(liftRegion(html, region).shape);
  for (const name of Object.keys(region.slots ?? {}))
    props[name] = createElement("lift-slot", { name });
  const markup = renderToStaticMarkup(
    createElement(LiftedLibraryDetailExport, props as never),
  );
  expect(markupStructure(markup)).toEqual(designStructure(filled, region));
  expect(markup).toContain('data-f="export-sheet"');
  expect(markup).toContain('data-f="export-start"');
  expect(markup).not.toContain('data-f="opensrc"');
  expect(markup).not.toContain('data-f="qp-block"');
});
