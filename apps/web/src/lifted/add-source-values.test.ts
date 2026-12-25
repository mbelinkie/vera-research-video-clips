import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { emptyTypedQuoteDraft } from "../typed-quote-model.ts";
import { LiftedAddSource } from "./add-source.generated.tsx";
import {
  liftedAddSourceValues,
  limitAddWhy,
  type AddSourceValuesState,
} from "./add-source-values.ts";

function state(
  overrides: Partial<AddSourceValuesState> = {},
): AddSourceValuesState {
  return {
    id: "project-add",
    kind: "link",
    compact: false,
    web: true,
    canWrite: true,
    busy: false,
    canChooseFile: false,
    url: "",
    why: "",
    whyOver: false,
    typedKind: "article",
    source: {
      subtype: "print_article",
      title: "",
      authors: "",
      publication: "",
      publisher: "",
      date: "",
      url: "",
      notes: "",
    },
    quote: emptyTypedQuoteDraft(),
    locationKind: "Page",
    desktopNote: "",
    files: [],
    selectedFileId: null,
    onKind: vi.fn(),
    onTypedKind: vi.fn(),
    onUrl: vi.fn(),
    onWhy: vi.fn(),
    onSourceField: vi.fn(),
    onQuoteField: vi.fn(),
    onLocationKind: vi.fn(),
    onFile: vi.fn(),
    onOpenDesktop: vi.fn(),
    onClose: vi.fn(),
    onSubmit: vi.fn(),
    ...overrides,
  };
}

describe("Add source template values", () => {
  it("shows the full link dialog with empty controlled values and stable accessible IDs", () => {
    const values = liftedAddSourceValues(state());
    expect(values.addKinds.map((k) => [k.key, k.on])).toEqual([
      ["addkind-link", true],
      ["addkind-search", false],
      ["addkind-file", false],
      ["addkind-typed", false],
      ["addkind-pdf", false],
    ]);
    expect(values.addOff).toBe(true);
    expect(values.addBoxStyle).toContain(
      "width:min(480px,92%);max-height:760px",
    );
    const markup = renderToStaticMarkup(createElement(LiftedAddSource, values));
    expect(markup).toContain(
      'role="dialog" aria-modal="true" aria-labelledby="add-project-add"',
    );
    expect(markup).toContain('data-f="addurl"');
    expect(markup).toContain('aria-describedby="addcount-project-add"');
    expect(markup).not.toContain('data-f="add-typed"');
    expect(markup).not.toContain("Fairmount walk.mov");
  });

  it("adds the approved top-level search tab without exposing the Link-only Why field", () => {
    const onKind = vi.fn();
    const values = liftedAddSourceValues(state({ kind: "search", onKind }));
    expect(values.addKinds.filter((k) => k.on).map((k) => k.key)).toEqual([
      "addkind-search",
    ]);
    expect(values.addBoxStyle).toContain("width:min(1080px,94%)");
    expect(values.addShowWhy).toBe(false);
    expect(values.addIsLink).toBe(false);
  });

  it("uses actual input and permits submit only for a writable, idle, nonempty link", () => {
    const onSubmit = vi.fn();
    const input = state({ url: "https://example.org/a", onSubmit });
    const values = liftedAddSourceValues(input);
    expect(values.addUrl).toBe(input.url);
    expect(values.addOff).toBe(false);
    const click = {} as Parameters<NonNullable<typeof values.submitAdd>>[0];
    values.submitAdd?.(click);
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(false);
    values.submitAddMore?.(click);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    for (const changes of [
      { canWrite: false },
      { busy: true },
      { url: "  " },
    ]) {
      const blocked = liftedAddSourceValues({ ...input, ...changes });
      expect(blocked.addOff).toBe(true);
      blocked.submitAdd?.(click);
    }
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("does not invent local file choices and distinguishes web, desktop and PDF", () => {
    const web = liftedAddSourceValues(state({ kind: "file" }));
    expect(web.addIsFileWeb).toBe(true);
    expect(web.addShowWhy).toBe(false);
    expect(web.addOff).toBe(true);
    const desk = liftedAddSourceValues(
      state({ kind: "file", web: false, canChooseFile: true }),
    );
    expect(desk.addIsFileDesk).toBe(true);
    expect(desk.addFiles).toEqual([]);
    expect(desk.addOff).toBe(true);
    expect(desk.addGoLabel).toBe("Add by reference");
    const actual = liftedAddSourceValues(
      state({
        kind: "file",
        web: false,
        canChooseFile: true,
        files: [{ id: "actual", name: "Interview.wav", meta: "Audio" }],
        selectedFileId: "actual",
      }),
    );
    expect(actual.addOff).toBe(false);
    for (const overrides of [
      { busy: true },
      { canWrite: false },
      { selectedFileId: "stale" },
      { selectedFileId: null },
    ]) {
      const blocked = liftedAddSourceValues(
        state({
          kind: "file",
          web: false,
          canChooseFile: true,
          files: [{ id: "actual", name: "Interview.wav", meta: "" }],
          selectedFileId: "actual",
          ...overrides,
        }),
      );
      expect(blocked.addOff).toBe(true);
    }
    expect(actual.addFiles[0]).toMatchObject({
      name: "Interview.wav",
      meta: "Audio",
      on: true,
    });
    // The design draws no PDF fields: off until the app's own panel is ready.
    expect(liftedAddSourceValues(state({ kind: "pdf" })).addOff).toBe(true);
    const pdf = liftedAddSourceValues(state({ kind: "pdf", ready: true }));
    expect(pdf.addIsPdf).toBe(true);
    expect(pdf.addOff).toBe(false);
    expect(pdf.addShowWhy).toBe(false);
    expect(pdf.addGoLabel).toBe("Add source");
    expect(
      liftedAddSourceValues(
        state({ kind: "pdf", ready: true, canWrite: false }),
      ).addOff,
    ).toBe(true);
    expect(
      liftedAddSourceValues(state({ kind: "pdf", ready: true, busy: true }))
        .addOff,
    ).toBe(true);
  });

  it("uses existing offline and quote drafts, independent author and speaker fields, and the typed size", () => {
    const base = state({
      kind: "typed",
      compact: true,
      locationKind: "Section",
    });
    const empty = liftedAddSourceValues(base);
    expect(empty.addOff).toBe(true);
    expect(empty.addTReq).toContain("title and quote");
    expect(empty.addBoxStyle).toContain(
      "width:min(560px,92%);max-height:728px",
    );
    const complete = liftedAddSourceValues({
      ...base,
      source: {
        ...base.source,
        title: "Actual story",
        authors: "Actual author",
        publication: "Actual publication",
      },
      quote: {
        ...base.quote,
        text: "  Actual quote  ",
        speaker: "Actual speaker",
        speakerTitle: "Actual role",
        page: "Opinion",
      },
    });
    expect(complete.addOff).toBe(false);
    expect(complete.addTypedFields.map((f) => f.key)).toEqual([
      "addt-title",
      "addt-pub",
      "addt-byline",
      "addt-date",
      "addt-url",
    ]);
    expect(complete.addTypedFields[2]?.value).toBe("Actual author");
    expect(complete.addTWho).toBe("Actual speaker");
    expect(complete.addTRole).toBe("Actual role");
    expect(complete.addTText).toBe("  Actual quote  ");
    expect(complete.addTLoc).toBe("Opinion");
    expect(complete.addTLocPh).toBe("Metro");
    complete.addTypedFields[2]?.change?.({
      target: { value: "New author" },
    } as never);
    complete.addTSet.who?.({ target: { value: "New speaker" } } as never);
    expect(base.onSourceField).toHaveBeenCalledWith("authors", "New author");
    expect(base.onQuoteField).toHaveBeenCalledWith("speaker", "New speaker");
    complete.submitAddMore?.({} as never);
    expect(base.onSubmit).toHaveBeenCalledWith(true);
    const book = liftedAddSourceValues({ ...base, typedKind: "book" });
    expect(book.addTypedFields.map((f) => f.key)).toEqual([
      "addt-title",
      "addt-author",
      "addt-publisher",
      "addt-year",
    ]);
  });

  it("limits actual notes and reports the design's count and overflow", () => {
    expect(limitAddWhy("a".repeat(201))).toEqual({
      why: "a".repeat(200),
      overflow: true,
    });
    const input = state({ why: "a".repeat(180) });
    const values = liftedAddSourceValues(input);
    expect(values.addCount).toBe("180 / 200");
    expect(values.addCountStyle).toContain("#e8cf95");
    values.setAddWhy?.({ target: { value: "b".repeat(201) } } as never);
    expect(input.onWhy).toHaveBeenCalledWith("b".repeat(200), true);
    const overflow = liftedAddSourceValues({ ...input, why: "a".repeat(201) });
    expect(overflow.addWhy).toHaveLength(200);
    expect(overflow.addCount).toContain("200-character limit");
    expect(overflow.addCountStyle).toContain("#efb0ad");
  });
});
