import {
  webPageExtractionMessages,
  type LibrarySource,
} from "@research-video/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { WebPageQuote } from "./web-page-article-values.ts";
import {
  webPageFailedHeadValues,
  webPageFailedValues,
  failedArticleControlReason,
  safeFailedArticleUrl,
} from "./web-page-failed-values.ts";
import { LiftedWebPageFailed } from "./web-page-failed.generated.tsx";

const source: LibrarySource = {
  id: "source-a",
  projectId: "project-a",
  kind: "web_page",
  version: 1,
  bibliography: { title: { value: "Actual article" } },
  details: { extraction: { status: "failed", reason: "blocked" } },
};
const quote: WebPageQuote = {
  id: "actual-quote",
  sourceId: source.id,
  projectId: source.projectId,
  kind: "quote",
  content: {
    text: "Literal <quote>\n  text.",
    location: "p. 4",
    speaker: "Actual person",
    speakerTitle: "Editor",
  },
  version: 1,
  topics: [],
  notes: "",
  createdBy: "member",
  createdAt: "2026-11-19T00:00:00Z",
  updatedAt: "2026-11-19T00:00:00Z",
};

describe("failed article values", () => {
  it("uses the existing real extraction reason for every failure and no invented retry", () => {
    for (const reason of Object.keys(
      webPageExtractionMessages,
    ) as (keyof typeof webPageExtractionMessages)[]) {
      const values = webPageFailedValues({
        source: {
          ...source,
          details: { extraction: { status: "failed", reason } },
        },
        quotes: [],
        canWrite: true,
        onTypeQuote: vi.fn(),
        onEditQuote: vi.fn(),
      });
      expect(values.other).toMatchObject({
        pill: "Text not found",
        body: webPageExtractionMessages[reason],
        failed: true,
        canType: true,
        hasLogged: false,
        hasMoments: false,
      });
      expect(values.oRetry).toBeUndefined();
      expect(values.oRetryNote).toBe("");
    }
  });

  it("explains every extraction failure to a Viewer without suggesting writes", () => {
    for (const reason of Object.keys(
      webPageExtractionMessages,
    ) as (keyof typeof webPageExtractionMessages)[]) {
      const values = webPageFailedValues({
        source: {
          ...source,
          details: { extraction: { status: "failed", reason } },
        },
        quotes: [],
        quotesLoaded: true,
        canWrite: false,
        onTypeQuote: vi.fn(),
        onEditQuote: vi.fn(),
      });
      expect(values.other.body).not.toMatch(
        /typed quote|send the page|try again|check the address/i,
      );
      expect(values.other.body).toContain("Nothing was logged from it.");
      const html = renderToStaticMarkup(
        createElement(LiftedWebPageFailed, values),
      );
      expect(html).not.toMatch(
        /typed quote|send the page|Try reading it again/i,
      );
      expect(html).toContain("Open original");
    }
  });

  it("says nothing was logged once the quotes have loaded and there are none (r14)", () => {
    const data = {
      source,
      canWrite: true,
      onTypeQuote: vi.fn(),
      onEditQuote: vi.fn(),
    };
    const blocked = webPageExtractionMessages.blocked;
    expect(
      webPageFailedValues({ ...data, quotes: [], quotesLoaded: true }).other
        .body,
    ).toBe(`${blocked} Nothing was logged from it.`);
    expect(webPageFailedValues({ ...data, quotes: [] }).other.body).toBe(
      blocked,
    );
    expect(
      webPageFailedValues({ ...data, quotes: [quote], quotesLoaded: true })
        .other.body,
    ).toBe(blocked);
  });

  it("shows only real source-bound quotes and passes the same quote to existing actions", () => {
    const onTypeQuote = vi.fn(),
      onEditQuote = vi.fn(),
      onViewInLibrary = vi.fn();
    const values = webPageFailedValues({
      source,
      quotes: [
        quote,
        quote,
        { ...quote, id: "foreign", sourceId: "other" },
        { ...quote, id: "wrong-project", projectId: "other" },
      ],
      canWrite: true,
      userId: "member",
      onTypeQuote,
      onEditQuote,
      onViewInLibrary,
    });
    expect(values.other.logged).toHaveLength(1);
    expect(values.other.logged[0]).toMatchObject({
      id: quote.id,
      text: quote.content.text,
      meta: "p. 4 · You",
      whoText: "Actual person, Editor",
      editing: false,
    });
    values.oTyped?.(undefined as never);
    values.other.logged[0]?.edit?.(undefined as never);
    values.other.logged[0]?.lib?.(undefined as never);
    expect(onTypeQuote).toHaveBeenCalledOnce();
    expect(onEditQuote).toHaveBeenCalledWith(quote);
    expect(onViewInLibrary).toHaveBeenCalledWith(quote);
    const html = renderToStaticMarkup(
      createElement(LiftedWebPageFailed, values),
    );
    expect(html).toContain('data-lq="actual-quote"');
    expect(html).toContain("&lt;quote&gt;");
    expect(html).not.toContain("data-c=");
    expect(html).not.toContain("foreign");
    expect(html).not.toContain("wrong-project");
    expect(html).not.toContain("fixture");
  });

  it("missing extraction and unknown member stay honest; viewer has no write callback", () => {
    const values = webPageFailedValues({
      source: { ...source, details: {} },
      quotes: [{ ...quote, content: { text: "Typed only" } }],
      canWrite: false,
      onTypeQuote: vi.fn(),
      onEditQuote: vi.fn(),
    });
    expect(values.other).toMatchObject({
      pill: "Text unavailable",
      body: "Clean article text is unavailable for this source.",
      failed: false,
      canType: false,
      hasLogged: true,
    });
    expect(values.oTyped).toBeUndefined();
    expect(values.other.logged[0]).toMatchObject({
      meta: "",
      whoText: "No quoted person",
      edit: undefined,
    });
  });

  it("heads the page as r14 does, with an empty Why this? chip", () => {
    const onBack = vi.fn();
    const head = webPageFailedHeadValues("Actual article", "Web page", onBack);
    expect(head).toMatchObject({
      backLabel: "Sources",
      other: { title: "Actual article", kind: "Web page", hasWhy: false },
      oWhyLabel: "+ Why this?",
      oWhyOpenAttr: "false",
      oWhyAria: "Add a Why this? note",
      whyPopover: null,
    });
    expect(head.oWhyChip).toContain("border:1px solid #2f3540");
    head.capBack?.({} as never);
    expect(onBack).toHaveBeenCalledOnce();
  });
});

it("#836 never offers someone who can only read to add a note", () => {
  const head = (over: object) =>
    webPageFailedHeadValues("Actual article", "Web page", vi.fn(), {
      reason: null,
      open: false,
      readOnly: true,
      toggle: vi.fn(),
      popover: null,
      ...over,
    });
  expect(head({}).oWhyChip).toBe("display:none");
  expect(
    head({ reason: { text: "Evidence", updatedByName: "Editor" } }).oWhyChip,
  ).not.toBe("display:none");
  expect(head({ readOnly: false }).oWhyLabel).toBe("+ Why this?");
});

it("shows the same confirmed shared note and invokes the supplied popover toggle", () => {
  const toggle = vi.fn();
  const head = webPageFailedHeadValues("Actual article", "Web page", vi.fn(), {
    reason: { text: "Evidence", updatedByName: "Editor" },
    open: true,
    toggle,
    popover: "Shared editor",
  });
  expect(head).toMatchObject({
    other: { hasWhy: true, why: "Evidence", who: "Editor" },
    oWhyLabel: "Why added",
    oWhyOpenAttr: "true",
    whyPopover: "Shared editor",
  });
  head.oWhyToggle?.({} as never);
  expect(toggle).toHaveBeenCalledOnce();
});

it("explains unavailable actions but permits exact Library navigation", () => {
  expect(failedArticleControlReason("retry", true, true)).toContain("address");
  expect(failedArticleControlReason("original", true, true)).toContain(
    "web address",
  );
  expect(failedArticleControlReason("library", false, true)).toBeUndefined();
  expect(failedArticleControlReason("edit", false, true)).toContain(
    "Read-only",
  );
  expect(failedArticleControlReason("library", true, false)).toContain(
    "unavailable",
  );
});

it.each([true, false])(
  "shows original on failed pages without exposing Viewer writes (%s)",
  (canWrite) => {
    const render = (failed: boolean) =>
      renderToStaticMarkup(
        createElement(
          LiftedWebPageFailed,
          webPageFailedValues({
            source: failed ? source : { ...source, details: {} },
            quotes: [],
            canWrite,
            onTypeQuote: vi.fn(),
            onEditQuote: vi.fn(),
          }),
        ),
      );
    const failed = render(true);
    expect(failed).toContain("Open original");
    expect(failed.includes("Try reading it again")).toBe(canWrite);
    expect(failed.includes("Type a quote instead")).toBe(canWrite);
    const unavailable = render(false);
    expect(unavailable).not.toContain("Open original");
    expect(unavailable).not.toContain("Try reading it again");
    expect(unavailable.includes("Type a quote instead")).toBe(canWrite);
  },
);

it.each([true, false])(
  "permits a saved original regardless of write permission (%s)",
  (canWrite) => {
    expect(
      failedArticleControlReason(
        "original",
        canWrite,
        true,
        "https://example.org/article?q=1#section",
      ),
    ).toBeUndefined();
    expect(failedArticleControlReason("original", canWrite, true)).toContain(
      "web address",
    );
    expect(
      failedArticleControlReason(
        "original",
        canWrite,
        true,
        "https://example.org/article",
        true,
      ),
    ).toContain("web app");
    expect(failedArticleControlReason("retry", canWrite, true)).toContain(
      canWrite ? "address" : "Read-only",
    );
  },
);

it("accepts only absolute saved HTTP(S) addresses", () => {
  expect(safeFailedArticleUrl("https://example.org/article?q=1#section")).toBe(
    "https://example.org/article?q=1#section",
  );
  expect(safeFailedArticleUrl("http://example.org/article")).toBe(
    "http://example.org/article",
  );
  for (const value of [
    undefined,
    "",
    "  ",
    "not an address",
    "/relative",
    "mailto:reader@example.org",
    "ftp://example.org/article",
    "file:///tmp/article",
    "data:text/plain,article",
  ]) {
    expect(safeFailedArticleUrl(value)).toBeUndefined();
  }
});

it("wires the retry callback only for permitted idle writes", () => {
  const onRetry = vi.fn();
  const input = {
    source,
    quotes: [],
    canWrite: true,
    onRetry,
    onTypeQuote: vi.fn(),
    onEditQuote: vi.fn(),
  };
  expect(webPageFailedValues(input).oRetry).toBe(onRetry);
  expect(
    webPageFailedValues({ ...input, retryBusy: true }).oRetry,
  ).toBeUndefined();
  expect(
    webPageFailedValues({ ...input, canWrite: false }).oRetry,
  ).toBeUndefined();
  expect(
    failedArticleControlReason("retry", true, true, undefined, false, true),
  ).toBeUndefined();
});
