import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SourceRowData } from "../source-row-data.ts";
import { LiftedSourceRow } from "./sources-row.generated.tsx";
import { liftedSourceRowValues } from "./sources-row-values.ts";

const row: SourceRowData = {
  id: "row",
  title: "A source",
  kindLabel: "Book",
  family: "book",
  sub: "",
  length: "",
  status: { text: "", tone: "none" },
  date: "",
  logged: "None yet",
};
const options = {
  wide: false,
  fresh: false,
  hidden: false,
  onOpen: () => undefined,
  onToggleHidden: () => undefined,
};

describe("Sources row added date", () => {
  it("omits both Added and its separator for an initially unknown date", () => {
    const r = liftedSourceRowValues(row, options);
    expect(r.hasDate).toBe(false);
    const markup = renderToStaticMarkup(
      createElement(LiftedSourceRow, { r, sWide: false, sNarrow: true }),
    );
    expect(markup).toContain("None yet");
    expect(markup).not.toContain("Added ");
    expect(markup).not.toContain(">·<");
  });

  it("keeps the known date and separator, and today for newly arrived sources", () => {
    for (const [input, fresh, date] of [
      [{ ...row, date: "13 Nov" }, false, "13 Nov"],
      [row, true, "today"],
    ] as const) {
      const r = liftedSourceRowValues(input, { ...options, fresh });
      expect(r.hasDate).toBe(true);
      expect(r.date).toBe(date);
      const markup = renderToStaticMarkup(
        createElement(LiftedSourceRow, { r, sWide: false, sNarrow: true }),
      );
      expect(markup).toContain("Added ");
      expect(markup).toContain(date);
      expect(markup).toContain(">·<");
    }
  });
});

describe("ordinary Sources row subtitles", () => {
  it.each([true, false])(
    "allows unbroken title and metadata to shrink without dropping text at wide=%s",
    (wide) => {
      const title = "W".repeat(360);
      const listSub = "M".repeat(240);
      const r = liftedSourceRowValues(
        { ...row, title, listSub },
        { ...options, wide },
      );
      const markup = renderToStaticMarkup(
        createElement(LiftedSourceRow, { r, sWide: wide, sNarrow: !wide }),
      );
      expect(markup).toContain("overflow-wrap:anywhere");
      expect(markup).toContain(`title="${title}"`);
      expect(markup).toContain(`aria-label="Hide source: ${title}"`);
      expect(markup).toContain(listSub);
    },
  );

  it.each([true, false])(
    "renders saved metadata and fallback at wide=%s",
    (wide) => {
      for (const [input, expected] of [
        [
          {
            ...row,
            sub: "Uploaded by you",
            listSub: "Uploaded by you · 2400 × 1600",
          },
          "Uploaded by you · 2400 × 1600",
        ],
        [
          {
            ...row,
            sub: "youtube.com · added by Jun Park",
            listSub: "youtube.com · Spanish captions · added by Jun Park",
          },
          "youtube.com · Spanish captions · added by Jun Park",
        ],
        [
          { ...row, sub: "R. Okafor · Riverside Press, 2019" },
          "R. Okafor · Riverside Press, 2019",
        ],
      ] as const) {
        const r = liftedSourceRowValues(input, { ...options, wide });
        expect(r.sub).toBe(expected);
        const markup = renderToStaticMarkup(
          createElement(LiftedSourceRow, { r, sWide: wide, sNarrow: !wide }),
        );
        expect(markup).toContain(expected);
      }
    },
  );
});

describe("Sources status badges", () => {
  it.each([true, false])(
    "renders the existing amber warning at wide=%s",
    (wide) => {
      const r = liftedSourceRowValues(
        { ...row, status: { text: "Confirm language", tone: "warn" } },
        { ...options, wide },
      );
      expect(r.statusStyle).toContain("#6b5a2c");
      expect(
        renderToStaticMarkup(
          createElement(LiftedSourceRow, {
            r,
            sWide: wide,
            sNarrow: !wide,
          }),
        ),
      ).toContain("Confirm language");
    },
  );
});

describe("Sources row pictures", () => {
  it.each([true, false])(
    "renders a picture or the original icon at wide=%s",
    (wide) => {
      for (const [family, kindLabel, pictures, fallback] of [
        ["foot", "YouTube", { poster: "blob:poster" }, "isFilm"],
        ["img", "Image", { img: "blob:image" }, "isImgIcon"],
      ] as const) {
        const input = { ...row, family, kindLabel };
        const r = liftedSourceRowValues(input, { ...options, wide, pictures });
        expect(r.t.isImg).toBe(true);
        expect(r.t[fallback]).toBe(false);
        expect(
          renderToStaticMarkup(
            createElement(LiftedSourceRow, {
              r,
              sWide: wide,
              sNarrow: !wide,
            }),
          ),
        ).toContain('src="' + r.t.img + '"');
        const absent = liftedSourceRowValues(input, { ...options, wide });
        expect(absent.t.isImg).toBe(false);
        expect(absent.t[fallback]).toBe(true);
        expect(
          renderToStaticMarkup(
            createElement(LiftedSourceRow, {
              r: absent,
              sWide: wide,
              sNarrow: !wide,
            }),
          ),
        ).not.toContain("<img");
      }
    },
  );
});
