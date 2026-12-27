import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import {
  readingViewOf,
  sameReaderScope,
  sourceViewNote,
  WebPageSourceView,
} from "./web-page-source-view.tsx";

describe("saved web page Source view", () => {
  it("retains a reader only for the exact request, project, source and actor", () => {
    const request = async () => new Response();
    const scope = {
      request,
      projectId: "project",
      sourceId: "source",
      userId: "member",
    };
    expect(sameReaderScope(scope, { ...scope })).toBe(true);
    expect(sameReaderScope(undefined, scope)).toBe(false);
    expect(
      sameReaderScope(scope, { ...scope, request: async () => new Response() }),
    ).toBe(false);
    expect(sameReaderScope(scope, { ...scope, projectId: "other" })).toBe(
      false,
    );
    expect(sameReaderScope(scope, { ...scope, sourceId: "other" })).toBe(false);
    expect(sameReaderScope(scope, { ...scope, userId: "other" })).toBe(false);
  });

  it("maps the legacy details reader to Text", () => {
    expect(readingViewOf("details")).toBe("text");
    expect(readingViewOf("picture")).toBe("picture");
    expect(readingViewOf("text")).toBe("text");
  });

  it("uses the r5 Text explanation and distinguishes real selectable words", () => {
    expect(sourceViewNote("text", "unconfirmed")).toBe(
      "Clean article text. Quotes are logged here. Highlights are drawn on the page picture.",
    );
    expect(sourceViewNote("picture", "words")).toContain(
      "Select words to log quotes",
    );
    expect(sourceViewNote("picture", "picture")).not.toContain("Select words");
    expect(sourceViewNote("picture", "unconfirmed")).toContain(
      "when a picture is available",
    );
  });

  for (const view of ["text", "picture"] as const) {
    for (const detailsOpen of [false, true]) {
      it(`shares one native reader switch and independent details for ${view}, open=${detailsOpen}`, () => {
        const { document } = parseHTML(
          renderToStaticMarkup(
            <WebPageSourceView
              view={view}
              picture="words"
              detailsOpen={detailsOpen}
              onView={() => undefined}
              onDetails={() => undefined}
              details={<input aria-label="Citation draft" />}
              comments={<button type="button">Comments</button>}
            />,
          ),
        );
        const groups = document.querySelectorAll(
          '[role="group"][aria-label="Source view"]',
        );
        expect(groups).toHaveLength(1);
        const buttons = Array.from(groups[0]!.querySelectorAll("button"));
        expect(
          buttons.map((button) => [
            button.textContent,
            button.getAttribute("aria-pressed"),
            button.getAttribute("type"),
          ]),
        ).toEqual([
          ["Text", String(view === "text"), "button"],
          ["Page picture", String(view === "picture"), "button"],
        ]);
        const strip = document.querySelector(".web-page-source-strip")!;
        const actions = Array.from(
          strip.querySelectorAll(".web-page-source-actions button"),
        );
        expect(actions.map((button) => button.textContent)).toEqual([
          "Source details",
          "Comments",
        ]);
        const panel = document.querySelector(
          '[role="dialog"][aria-label="Source details"]',
        )!;
        expect(actions[0]!.getAttribute("aria-controls")).toBe(panel.id);
        expect(actions[0]!.getAttribute("aria-expanded")).toBe(
          String(detailsOpen),
        );
        expect(panel.hasAttribute("hidden")).toBe(!detailsOpen);
        const close = panel.querySelector("button")!;
        expect(close.textContent).toBe("Close");
        expect(close.getAttribute("aria-label")).toBe("Close source details");
        expect(
          panel.querySelector('[aria-label="Citation draft"]'),
        ).not.toBeNull();
      });
    }
  }
});
