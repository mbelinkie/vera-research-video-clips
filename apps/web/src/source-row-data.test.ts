import type {
  LibraryItem,
  LibrarySource,
  ProjectMemberSummary,
} from "@research-video/contracts";
import { describe, expect, it } from "vitest";

import {
  addedDay,
  loggedText,
  sourceCreatorName,
  sourceRowData,
} from "./source-row-data.ts";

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
      addedBy: "actor",
      details: { subtype: "book" },
      bibliography: {
        authors: { value: ["R. Okafor"] },
        publisher: { value: "Riverside Press" },
        date: { value: "2019" },
      },
      addedAt: "2026-11-13T18:40:00.000Z",
    } as unknown as LibrarySource;
    expect(
      sourceRowData(book, "Shade: A Civic History", [item("quote")], "you"),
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

describe("persisted source attribution", () => {
  const source = {
    id: "source",
    projectId: "project",
    kind: "web_page",
    details: {},
    bibliography: {
      publication: { value: "The Ledger" },
      authors: { value: ["Bibliographic author"] },
    },
    addedBy: "creator",
  } as unknown as LibrarySource;
  const roster = [
    {
      projectId: "project",
      user: { id: "creator", displayName: "Maya Chen" },
    },
  ] as unknown as ProjectMemberSummary[];
  function subtitle(
    record: LibrarySource,
    userId: string | undefined,
    members: ProjectMemberSummary[] | undefined,
  ) {
    return sourceRowData(
      record,
      "Title",
      [item("quote")],
      sourceCreatorName(record, userId, members),
    ).sub;
  }
  it("uses only persisted creator and the current project's roster", () => {
    expect(subtitle(source, "creator", undefined)).toBe(
      "The Ledger · Bibliographic author · added by you",
    );
    expect(subtitle(source, "viewer", roster)).toBe(
      "The Ledger · Bibliographic author · added by Maya Chen",
    );
    expect(subtitle(source, "viewer", [])).toBe(
      "The Ledger · Bibliographic author · added by Former member",
    );
    expect(subtitle(source, "viewer", undefined)).toBe(
      "The Ledger · Bibliographic author",
    );
    expect(
      subtitle(source, "viewer", [{ ...roster[0]!, projectId: "other" }]),
    ).toBe("The Ledger · Bibliographic author");
  });
  it("never guesses historical null or omitted creators", () => {
    const { addedBy: _omitted, ...historical } = source;
    for (const record of [{ ...historical, addedBy: null }, historical]) {
      expect(subtitle(record, "creator", roster)).toBe(
        "The Ledger · Bibliographic author",
      );
      expect(sourceRowData(record, "Title", [], "you").sub).toBe(
        "The Ledger · Bibliographic author",
      );
    }
  });
  it("words uploaded image and audio rows 'Uploaded by' as r14 does", () => {
    const bare = { ...source, bibliography: {} };
    for (const kind of ["image", "audio"] as const) {
      const upload = { ...bare, kind } as unknown as LibrarySource;
      expect(subtitle(upload, "creator", roster)).toBe("Uploaded by you");
      expect(subtitle(upload, "viewer", roster)).toBe("Uploaded by Maya Chen");
    }
  });
  it("uses real URL host and omits dangling separators without bibliography", () => {
    const link = {
      ...source,
      bibliography: {
        url: {
          value: "https://www.example.org/news",
          state: "confirmed" as const,
        },
      },
    };
    expect(subtitle(link, "viewer", roster)).toBe(
      "example.org · added by Maya Chen",
    );
    const noBibliography = { ...source, bibliography: {} };
    expect(subtitle(noBibliography, "viewer", roster)).toBe(
      "added by Maya Chen",
    );
    expect(sourceRowData(noBibliography, "Title", [], " ").sub).toBe("");
    expect(subtitle(noBibliography, "viewer", undefined)).toBe("");
  });
});
