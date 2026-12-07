import type { LibraryItem, LibrarySource } from "@research-video/contracts";
import { describe, expect, it } from "vitest";

import { addedDay, loggedText, sourceRowData } from "./source-row-data.ts";

const item = (kind: LibraryItem["kind"]) => ({ kind }) as LibraryItem;

describe("Sources row data", () => {
  it("prints the added day as the design does, and nothing when unknown", () => {
    expect(addedDay("2026-11-13T15:40:00.000Z")).toBe("13 Nov");
    expect(addedDay(null)).toBe("");
    expect(addedDay(undefined)).toBe("");
  });

  it("counts logged items by kind in first-logged order", () => {
    expect(loggedText([])).toBe("None yet");
    expect(loggedText([item("quote")])).toBe("1 quote");
    expect(loggedText([item("clip"), item("still"), item("clip")])).toBe(
      "2 clips, 1 still",
    );
  });

  it("shows a book as a Book with author, then press and year", () => {
    const book = {
      id: "s7",
      kind: "offline",
      details: { subtype: "book" },
      bibliography: {
        authors: { value: ["R. Okafor"] },
        publisher: { value: "Riverside Press" },
        date: { value: "2019" },
      },
      addedAt: "2026-11-13T18:40:00.000Z",
    } as unknown as LibrarySource;
    expect(
      sourceRowData(book, "Shade: A Civic History", [item("quote")]),
    ).toEqual({
      id: "s7",
      title: "Shade: A Civic History",
      kindLabel: "Book",
      family: "book",
      sub: "R. Okafor · Riverside Press, 2019",
      length: "",
      status: { text: "", tone: "none" },
      date: "13 Nov",
      logged: "1 quote",
    });
  });

  it("leads a web page with where it was published, and keeps its kind", () => {
    const page = {
      id: "s2",
      kind: "web_page",
      details: {},
      bibliography: {
        authors: { value: ["A. Reyes"] },
        publication: { value: "The Ledger" },
      },
      addedAt: null,
    } as unknown as LibrarySource;
    const row = sourceRowData(page, "Council hearing", []);
    expect(row).toMatchObject({
      kindLabel: "Web page",
      family: "page",
      sub: "The Ledger · A. Reyes",
      date: "",
      logged: "None yet",
    });
  });
});
