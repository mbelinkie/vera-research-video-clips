import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { liftConfig, ROOT } from "../../../../scripts/design-lift.mjs";
import {
  liftRegion,
  lockedDesign,
} from "../../../../scripts/design-lift/core.mjs";
import {
  designStructure,
  markupStructure,
  sampleValues,
} from "../../../../scripts/design-lift/structure.mjs";
import { LiftedSourceHideStatus } from "./source-hide-status.generated.tsx";
import { liftedSourceHideStatusValues } from "./source-hide-status-values.ts";
import { LiftedSourcesListWithHideStatus } from "./sources-list-hide-status.generated.tsx";
import { hideNote } from "./sources-list-values.ts";

const title = "A real catalog source";
const onUndo = vi.fn();

function renderStatus(note: string, canUndo: boolean) {
  return renderToStaticMarkup(
    createElement(
      LiftedSourceHideStatus,
      liftedSourceHideStatusValues({ note, canUndo, onUndo }),
    ),
  );
}

async function lockedRegion(id: string) {
  const config = await liftConfig();
  const region = config.regions.find((entry) => entry.id === id);
  if (!region) throw new Error(`Missing lift region ${id}`);
  const { html } = await lockedDesign(
    ROOT,
    config.references,
    region.design,
    region.file,
  );
  return { region, html, sample: sampleValues(liftRegion(html, region).shape) };
}

describe("source hide acknowledgement (RS-DF-20)", () => {
  it("retains the design's empty footer without a status or Undo before a confirmed note", () => {
    expect(renderStatus("", false)).toBe("<div></div>");
    expect(renderStatus("", true)).toBe("<div></div>");
    expect(
      liftedSourceHideStatusValues({ note: "", canUndo: true, onUndo }).hasUndo,
    ).toBe(false);
  });

  it("shows the actual hide receipt note with Undo only when available", () => {
    const note = hideNote(title, true);
    const props = liftedSourceHideStatusValues({ note, canUndo: true, onUndo });
    expect(props).toEqual({
      hasNote: true,
      note,
      hasUndo: true,
      undoHide: onUndo,
    });
    const markup = renderStatus(note, true);
    expect(markup).toContain('role="status"');
    expect(markup).toContain(
      "“A real catalog source” is hidden from Sources. Its Library items stay in Library.",
    );
    expect(markup).toContain('data-f="undohide"');
    expect(renderStatus(note, false)).not.toContain('data-f="undohide"');
  });

  it("shows the restored-source receipt without Undo", () => {
    const markup = renderStatus(hideNote(title, false), false);
    expect(markup).toContain('role="status"');
    expect(markup).toContain("“A real catalog source” is back in Sources.");
    expect(markup).not.toContain('data-f="undohide"');
  });

  it("matches the entire locked r14 acknowledgement structure", async () => {
    const { region, html, sample } = await lockedRegion("source-hide-status");
    const markup = renderToStaticMarkup(
      createElement(
        LiftedSourceHideStatus,
        sample as Parameters<typeof LiftedSourceHideStatus>[0],
      ),
    );
    const expected = designStructure(html, region);
    expect(expected.join("\n")).toContain('role="status"');
    expect(expected.join("\n")).toContain('data-f="undohide"');
    expect(markupStructure(markup)).toEqual(expected);
  });

  it("replaces just the existing footer slot, preserving the full list structure", async () => {
    const original = await lockedRegion("sources-list");
    const variant = await lockedRegion("sources-list-hide-status");
    const status = await lockedRegion("source-hide-status");
    const sourceRows = createElement("lift-slot", { name: "sourceRows" });
    const hideStatus = createElement(
      LiftedSourceHideStatus,
      status.sample as Parameters<typeof LiftedSourceHideStatus>[0],
    );
    // The design has no PDF option; without a PDF the menu is its own (#836).
    const props = {
      ...variant.sample,
      hasPdf: false,
      sourceRows,
      hideStatus,
    } as Parameters<typeof LiftedSourcesListWithHideStatus>[0];
    const markup = renderToStaticMarkup(
      createElement(LiftedSourcesListWithHideStatus, props),
    );
    expect(markupStructure(markup)).toEqual(
      designStructure(original.html, original.region),
    );
    expect(markup.match(/data-f="undohide"/g)).toHaveLength(1);
  });
});
