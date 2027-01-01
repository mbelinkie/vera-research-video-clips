import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";

import { ProjectLoading, ProjectLoadingBar } from "./project-loading.tsx";

test("1316 the loading page says one thing and names no screen", () => {
  const markup = renderToStaticMarkup(
    <>
      <ProjectLoadingBar />
      <ProjectLoading />
    </>,
  );
  expect(markup.match(/role="status"/g)).toHaveLength(1);
  expect(markup.replace(/<[^>]+>/g, "")).toBe("Loading project…");
  // The bar is not a second header: no title and no controls.
  expect(markup).not.toMatch(/<h1|<button|<a /);
});
