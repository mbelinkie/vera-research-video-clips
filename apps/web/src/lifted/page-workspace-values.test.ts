import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LiftedPageWorkspace } from "./page-workspace.generated.tsx";
import { pageWorkspaceValues } from "./page-workspace-values.ts";

describe("Page picture draft", () => {
  it("renders a real catalog group and the saved revision, not prototype content", () => {
    const values = pageWorkspaceValues({
      title: "Actual source",
      revision: {
        revision: 3,
        capture: { width: 640, height: 1200 },
        groups: [{ id: "real-group", name: "Actual highlight", regions: [] }],
      },
      picture: createElement("img", { alt: "Actual raster" }),
    });
    const markup = renderToStaticMarkup(
      createElement(LiftedPageWorkspace, values),
    );
    expect(markup).toContain("Actual highlight");
    expect(markup).toContain("revision 3");
    expect(markup).toContain("Actual raster");
    expect(markup).not.toContain("Fairmount");
  });
});

it("renders no picture without pretending a capture was attempted", () => {
  const values = pageWorkspaceValues({
    title: "Article",
    captureMessage: "Capture unavailable",
  });
  const markup = renderToStaticMarkup(
    createElement(LiftedPageWorkspace, values),
  );
  expect(markup).toContain("No page picture for this source");
  expect(markup).toContain("Capture unavailable");
  expect(markup).not.toContain("HTTP 403");
  expect(markup).not.toContain("all changes saved");
});

it("keeps the displayed revision separate from a newer saved head", () => {
  const onLatest = () => {};
  const revision = {
    revision: 2,
    capture: { width: 1000, height: 2000 },
    groups: [],
  };
  const values = pageWorkspaceValues({
    title: "Article",
    revision,
    latestRevision: 3,
    width: 500,
    onLatest,
  });
  expect(values).toMatchObject({
    recapBanner: true,
    szW: 500,
    szH: 1000,
    zoomLabel: "50%",
    startReview: onLatest,
  });
  expect(values.recaptureMessage).toContain("Saved revision 3");
  expect(values.saveStateText).toContain("revision 2");
  expect(
    pageWorkspaceValues({ title: "Article", revision, latestRevision: 2 })
      .recapBanner,
  ).toBe(false);
});
