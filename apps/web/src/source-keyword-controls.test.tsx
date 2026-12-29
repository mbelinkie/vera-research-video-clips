import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
  SourceKeywordCell,
  SourceKeywordControls,
} from "./source-keyword-controls.tsx";
import { keywordId } from "./test-support/keyword-fixtures.ts";

const totals = [
  { keywordId: keywordId(1), label: "Canopy", occurrenceCount: 3 },
].map((total) => ({ ...total, sourceCount: 1 }));

function controls(page: typeof totals, canEdit: boolean) {
  return renderToStaticMarkup(
    <SourceKeywordControls
      page={{
        totals: page,
        visiblePendingSourceCount: 0,
        visibleErrorSourceCount: 0,
      }}
      error={undefined}
      selected={[]}
      canEdit={canEdit}
      onEdit={() => {}}
      onToggle={() => {}}
      onClear={() => {}}
      onRetry={() => {}}
      clearRef={{ current: null }}
    />,
  );
}

it("offers Add keywords to a Producer and says who can to everyone else (#1046)", () => {
  expect(controls([], true)).toContain("Add keywords</button>");
  const others = controls([], false);
  expect(others).toContain(
    "None yet. A Producer can add them in Project settings, and VERA will count them in every source.",
  );
  expect(others).not.toContain("<button");
});

it("shows Edit keywords only to a Producer (#1046)", () => {
  expect(controls(totals, true)).toContain("Edit keywords");
  expect(controls(totals, false)).not.toContain("Edit keywords");
});

it("says why there is nothing to count, and shows 0 only for searched text (#1046)", () => {
  const cell = (state: "pending" | "no_text" | "no_speech") =>
    renderToStaticMarkup(
      <SourceKeywordCell
        totals={totals}
        hits={{ state, total: null, counts: [], identity: null }}
      />,
    );
  expect(cell("pending")).toContain("Counting…");
  expect(cell("no_text")).toContain("No text");
  expect(cell("no_speech")).toContain("No speech");
  expect(
    renderToStaticMarkup(
      <SourceKeywordCell
        totals={totals}
        hits={{
          state: "complete",
          total: 0,
          counts: [],
          identity: {
            kind: "web_page",
            contentKey: "a".repeat(64),
            matcherVersion: 1,
          },
        }}
      />,
    ),
  ).toContain(">0</span>");
});
