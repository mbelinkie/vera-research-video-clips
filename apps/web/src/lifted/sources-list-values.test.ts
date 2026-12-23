import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { LibrarySource } from "@research-video/contracts";
import {
  liftRegion,
  lockedDesign,
} from "../../../../scripts/design-lift/core.mjs";
import {
  designStructure,
  markupStructure,
  sampleValues,
} from "../../../../scripts/design-lift/structure.mjs";
import { liftConfig, ROOT } from "../../../../scripts/design-lift.mjs";
import { LiftedSourcesListWithHideStatus } from "./sources-list-hide-status.generated.tsx";
import { LiftedSourcesList } from "./sources-list.generated.tsx";
import {
  hideNote,
  kindQuery,
  liftedSourcesListValues,
  matchesKind,
  shownLabel,
} from "./sources-list-values.ts";

const offline = (subtype: string) =>
  ({ kind: "offline", details: { subtype } }) as unknown as LibrarySource;

describe("the Sources list values (RS-DF-11)", () => {
  it("maps the design's Kind options onto the catalog query", () => {
    expect(kindQuery("any")).toEqual({});
    expect(kindQuery("YouTube")).toEqual({ kind: "youtube" });
    expect(kindQuery("Web page")).toEqual({ kind: "web_page" });
    expect(kindQuery("Image")).toEqual({ kind: "image" });
    expect(kindQuery("Audio")).toEqual({ kind: "audio" });
    expect(kindQuery("Article")).toEqual({
      kind: "offline",
      subtype: "print_article",
    });
    expect(kindQuery("Book")).toEqual({ kind: "offline", subtype: "book" });
  });

  it.each([LiftedSourcesList, LiftedSourcesListWithHideStatus])(
    "#836 offers PDF in the Kind menu when there is one, and asks for PDFs",
    (List) => {
      const html = (hasPdf: boolean) =>
        renderToStaticMarkup(
          createElement(List as ComponentType<Record<string, unknown>>, {
            hasPdf,
          }),
        );
      expect(html(true)).toContain('<option value="PDF">PDF</option>');
      expect(html(false)).not.toContain("PDF");
      expect(kindQuery("PDF")).toEqual({ kind: "pdf" });
    },
  );

  it("keeps only the offline subtype the Kind names", () => {
    expect(matchesKind(offline("book"), "Book")).toBe(true);
    expect(matchesKind(offline("print_article"), "Book")).toBe(false);
    expect(matchesKind(offline("print_article"), "Article")).toBe(true);
    expect(matchesKind(offline("letter"), "Article")).toBe(false);
    expect(matchesKind(offline("letter"), "any")).toBe(true);
  });

  it("counts sources as the design's sShownLabel does", () => {
    const counts = { shown: 1, visible: 10, hidden: 2 };
    expect(shownLabel({ ...counts, filtered: false, showHidden: false })).toBe(
      "10 sources",
    );
    expect(shownLabel({ ...counts, filtered: true, showHidden: false })).toBe(
      "Showing 1 of 10 sources",
    );
    expect(shownLabel({ ...counts, filtered: false, showHidden: true })).toBe(
      "2 hidden sources",
    );
    expect(
      shownLabel({ ...counts, hidden: 1, filtered: false, showHidden: true }),
    ).toBe("1 hidden source");
    expect(shownLabel({ ...counts, filtered: true, showHidden: true })).toBe(
      "Showing 1 of 2 hidden",
    );
  });

  it("writes the design's hide and show notes, shortening long titles", () => {
    expect(hideNote("Shade: A Civic History", true)).toBe(
      "“Shade: A Civic History” is hidden from Sources. Its Library items stay in Library.",
    );
    expect(hideNote("Shade: A Civic History", false)).toBe(
      "“Shade: A Civic History” is back in Sources.",
    );
    expect(
      hideNote(
        "City council budget hearing on street-tree maintenance, watering contracts",
        false,
      ),
    ).toBe(
      "“City council budget hearing on street-tree maintenance,…” is back in Sources.",
    );
  });

  it("shows Show hidden only while sources are hidden, pressed when listing them", () => {
    const base = {
      sk: "any",
      filtered: false,
      shown: 3,
      visible: 3,
      hidden: 0,
      showHidden: true,
      note: "",
      canUndo: false,
      wide: true,
      onKind: () => undefined,
      onToggleHidden: () => undefined,
      onAdd: () => undefined,
      onUndo: () => undefined,
    };
    const none = liftedSourcesListValues(base);
    expect(none.hasHidden).toBe(false);
    expect(none.sShownLabel).toBe("3 sources");
    const some = liftedSourcesListValues({ ...base, hidden: 2 });
    expect(some.hasHidden).toBe(true);
    expect(some.showHiddenAttr).toBe("true");
    expect(some.showHiddenLabel).toBe("← Back to Sources");
    expect(some.showHiddenStyle).toContain("border:1px solid #c49b50");
    const off = liftedSourcesListValues({
      ...base,
      hidden: 2,
      showHidden: false,
    });
    expect(off.showHiddenLabel).toBe("Show hidden (2)");
    expect(off.showHiddenAttr).toBe("false");
    expect(off.sHeadStyle).toContain(
      "grid-template-columns:76px minmax(0,1fr) 132px 86px 128px",
    );
    expect(off.hasNote).toBe(false);
  });
});

it("the lifted Sources list matches the design's structure", async () => {
  const config = await liftConfig();
  const region = config.regions.find((entry) => entry.id === "sources-list");
  if (!region) throw new Error("no sources-list region");
  const { html } = await lockedDesign(
    ROOT,
    config.references,
    region.design,
    region.file,
  );
  const props = {
    ...(sampleValues(liftRegion(html, region).shape) as object),
    sourceRows: createElement("lift-slot", { name: "sourceRows" }),
    // The design has no PDF option; without a PDF the menu is exactly its own.
    hasPdf: false,
  } as Parameters<typeof LiftedSourcesList>[0];
  const markup = renderToStaticMarkup(createElement(LiftedSourcesList, props));
  const expected = designStructure(html, region);
  expect(expected.length).toBeGreaterThan(20);
  expect(markupStructure(markup)).toEqual(expected);
});
