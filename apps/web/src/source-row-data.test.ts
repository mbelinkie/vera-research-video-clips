import { execFileSync } from "node:child_process";
import type {
  ItemKind,
  LibrarySource,
  ProjectMemberSummary,
} from "@research-video/contracts";
import { LibrarySourceSchema } from "@research-video/contracts";
import { describe, expect, it } from "vitest";

import {
  addedDay,
  loggedText,
  sourceCreatorName,
  sourceRowData,
} from "./source-row-data.ts";

const expectedDay = (instant: string) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(
    new Date(instant),
  );

const count = (kind: ItemKind, count = 1) => ({ kind, count });

describe("Sources row data", () => {
  it("prints the added day as the design does, and nothing when unknown", () => {
    const instant = "2026-11-13T15:40:00.000Z";
    expect(addedDay(instant)).toBe(expectedDay(instant));
    for (let month = 0; month < 12; month++) {
      const day = new Date(2026, month, 15).toISOString();
      expect(addedDay(day)).toBe(expectedDay(day));
    }
    expect(addedDay(null)).toBe("");
    expect(addedDay(undefined)).toBe("");
  });

  it.each([
    ["UTC", ["8 Mar", "9 Mar", "13 Nov", "13 Nov"]],
    ["America/New_York", ["7 Mar", "9 Mar", "13 Nov", "13 Nov"]],
    ["Pacific/Chatham", ["8 Mar", "9 Mar", "13 Nov", "14 Nov"]],
  ] as const)(
    "formats fixed Library instants in %s across DST and quarter-hour midnight",
    (zone, expected) => {
      // Eastern midnight shifts from 05:00Z to 04:00Z during this DST week.
      // Chatham's midnight in November is 10:15Z, not a whole-hour offset.
      const instants = [
        "2026-03-08T04:30:00.000Z",
        "2026-03-09T04:30:00.000Z",
        "2026-11-13T10:14:00.000Z",
        "2026-11-13T10:15:00.000Z",
      ];
      const helper = new URL("./source-row-data.ts", import.meta.url).href;
      const actual = execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `import { addedDay } from ${JSON.stringify(helper)};
         console.log(JSON.stringify(${JSON.stringify(instants)}.map(addedDay)));`,
        ],
        { env: { ...process.env, TZ: zone }, encoding: "utf8" },
      );
      expect(JSON.parse(actual)).toEqual(expected);
    },
  );

  it("formats ordered server counts by kind", () => {
    expect(loggedText([])).toBe("None yet");
    expect(loggedText([count("quote")])).toBe("1 quote");
    expect(loggedText([count("clip", 2), count("still")])).toBe(
      "2 clips, 1 still",
    );
    expect(
      loggedText([
        count("audio", 3),
        count("quote", 2),
        count("still", 1),
        count("clip", 101),
      ]),
    ).toBe("3 audio, 2 quotes, 1 still, 101 clips");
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
      sourceRowData(book, "Shade: A Civic History", [count("quote")], "you"),
    ).toEqual({
      id: "s7",
      title: "Shade: A Civic History",
      kindLabel: "Book",
      family: "book",
      sub: "R. Okafor · Riverside Press, 2019",
      length: "",
      status: { text: "", tone: "none" },
      date: expectedDay(book.addedAt!),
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
      [count("quote")],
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

describe("saved Sources list metadata", () => {
  function savedSource(kind: LibrarySource["kind"], details: object) {
    return LibrarySourceSchema.parse({
      id: "00000000-0000-4000-8000-000000000001",
      projectId: "00000000-0000-4000-8000-000000000002",
      addedBy: "00000000-0000-4000-8000-000000000003",
      version: 1,
      kind,
      bibliography: {},
      details,
      ...(kind === "youtube" || kind === "provider_video"
        ? {
            sourceIdentity: {
              schemaVersion: 1,
              provider: kind === "youtube" ? "youtube" : "tiktok",
              providerMediaId: "saved-video",
              canonicalUrl:
                kind === "youtube"
                  ? "https://www.youtube.com/watch?v=saved-video"
                  : "https://www.tiktok.com/@creator/video/123",
            },
          }
        : {}),
    });
  }

  it.each(["print_article", "book"] as const)(
    "uses saved typed entry for the %s Sources subtitle only",
    (subtype) => {
      const record = LibrarySourceSchema.parse({
        ...savedSource("offline", { subtype, entry: "typed" }),
        bibliography: {
          authors: { value: ["Bibliographic author"], state: "confirmed" },
          publisher: { value: "Fixture Press", state: "confirmed" },
          date: { value: "2019", state: "confirmed" },
        },
      });
      const bare = "Bibliographic author · Fixture Press, 2019";
      const roster = [
        {
          projectId: record.projectId,
          user: { id: record.addedBy, displayName: "Maya Chen" },
        },
      ] as unknown as ProjectMemberSummary[];
      const row = (
        viewer: string | undefined,
        members: ProjectMemberSummary[] | undefined,
      ) =>
        sourceRowData(
          record,
          "Title",
          [],
          sourceCreatorName(record, viewer, members),
        );
      expect(row(record.addedBy!, undefined)).toMatchObject({
        sub: bare,
        listSub: bare + " · typed by you",
      });
      expect(row("viewer", roster).listSub).toBe(
        bare + " · typed by Maya Chen",
      );
      expect(row("viewer", []).listSub).toBe(
        bare + " · typed by Former member",
      );
      expect(
        sourceCreatorName(record, "viewer", [], {
          userId: record.addedBy!,
          displayName: "Robin Hale",
        }),
      ).toBe("Robin Hale");
      expect(row("viewer", undefined).listSub).toBeUndefined();
      expect(
        row("viewer", [{ ...roster[0]!, projectId: "other" }]).listSub,
      ).toBeUndefined();
      expect(sourceRowData(record, "Title", [], " ").listSub).toBeUndefined();
      const { addedBy: _creator, ...unknown } = record;
      for (const historical of [unknown, { ...unknown, addedBy: null }]) {
        const historicalRow = sourceRowData(historical, "Title", [], "you");
        expect(historicalRow.sub).toBe(bare);
        expect(historicalRow.listSub).toBeUndefined();
      }
      const unmarked = LibrarySourceSchema.parse({
        ...record,
        details: { subtype },
      });
      expect(sourceRowData(unmarked, "Title", [], "you").sub).toBe(bare);
      expect(
        sourceRowData(unmarked, "Title", [], "you").listSub,
      ).toBeUndefined();
      const minimal = savedSource("offline", { subtype, entry: "typed" });
      expect(sourceRowData(minimal, "Title", [], "you").listSub).toBe(
        "typed by you",
      );
      expect(sourceRowData(minimal, "Title", []).sub).toBe("");
      expect(sourceRowData(minimal, "Title", []).listSub).toBeUndefined();
    },
  );

  it.each(["interview", "letter", "document", "other", undefined] as const)(
    "does not add Article/Book wording to other offline entry types (%s)",
    (subtype) => {
      const source = savedSource("offline", { subtype, entry: "typed" });
      expect(sourceRowData(source, "Title", [], "you").listSub).toBeUndefined();
    },
  );

  it.each([
    [{}, { text: "Text pending", tone: "pend" }],
    [
      { extraction: { status: "ready", text: "A real paragraph." } },
      { text: "Text ready", tone: "ok" },
    ],
    ...[
      "blocked",
      "unavailable",
      "not_html",
      "too_large",
      "timed_out",
      "no_article",
    ].map(
      (reason) =>
        [
          { extraction: { status: "failed", reason } },
          { text: "Text not found", tone: "err" },
        ] as const,
    ),
  ] as const)("projects saved page extraction (%j)", (details, expected) => {
    expect(
      sourceRowData(savedSource("web_page", details), "Page", []).status,
    ).toEqual(expected);
  });

  it("reports blocked access without claiming a subscription or changing shared metadata", () => {
    const row = sourceRowData(
      savedSource("web_page", {
        extraction: { status: "failed", reason: "blocked" },
      }),
      "Page",
      [],
      "you",
    );
    expect(row.listSub).toBe("access blocked · added by you");
    expect(row.sub).toBe("added by you");
    expect(
      sourceRowData(
        savedSource("web_page", {
          extraction: { status: "failed", reason: "no_article" },
        }),
        "Page",
        [],
        "you",
      ).listSub,
    ).toBeUndefined();
  });

  it.each(["youtube", "provider_video", "audio"] as const)(
    "requires positive transcript evidence for %s",
    (kind) => {
      const source = savedSource(kind, {
        sourceLanguage: "es",
        durationMs: 1000,
      });
      expect(sourceRowData(source, "Media", []).status).toEqual({
        text: "",
        tone: "none",
      });
      expect(
        sourceRowData(source, "Media", [], undefined, { transcriptReady: true })
          .status,
      ).toEqual({ text: "Transcript ready", tone: "ok" });
    },
  );

  it("requires verified image evidence rather than dimensions and ignores unrelated evidence", () => {
    const image = savedSource("image", { width: 2400, height: 1600 });
    expect(sourceRowData(image, "Image", []).status).toEqual({
      text: "",
      tone: "none",
    });
    expect(
      sourceRowData(image, "Image", [], undefined, { transcriptReady: true })
        .status.tone,
    ).toBe("none");
    expect(
      sourceRowData(image, "Image", [], undefined, { imageReady: true }).status,
    ).toEqual({ text: "Ready", tone: "ok" });
    expect(
      sourceRowData(
        savedSource("offline", { subtype: "book" }),
        "Book",
        [],
        undefined,
        { imageReady: true, transcriptReady: true },
      ).status.tone,
    ).toBe("none");
  });

  it.each(["image", "local_video"] as const)(
    "adds saved %s dimensions after attribution without changing the shared subtitle",
    (kind) => {
      const source = savedSource(kind, { width: 2400, height: 1600 });
      const row = sourceRowData(source, "Media", [], "you");
      const attribution = kind === "image" ? "Uploaded by you" : "added by you";
      expect(row.sub).toBe(attribution);
      expect(row.listSub).toBe(`${attribution} · 2400 × 1600`);
      expect(sourceRowData(source, "Media", []).listSub).toBe("2400 × 1600");
    },
  );

  it.each([{}, { width: 2400 }, { height: 1600 }])(
    "preserves the image fallback for incomplete dimensions (%j)",
    (details) => {
      const row = sourceRowData(
        savedSource("image", details),
        "Image",
        [],
        "you",
      );
      expect(row.sub).toBe("Uploaded by you");
      expect(row.listSub).toBeUndefined();
    },
  );

  it.each([
    ["youtube", "youtube.com"],
    ["provider_video", "tiktok.com"],
  ] as const)("shows saved %s language before attribution", (kind, host) => {
    const source = savedSource(kind, { sourceLanguage: "es" });
    const row = sourceRowData(source, "Video", [], "Jun Park");
    expect(row.sub).toBe(`${host} · added by Jun Park`);
    expect(row.listSub).toBe(`${host} · Spanish captions · added by Jun Park`);
    expect(sourceRowData(source, "Video", []).listSub).toBe(
      `${host} · Spanish captions`,
    );
  });

  it.each([
    {},
    { sourceLanguage: "not a tag" },
    { sourceLanguage: "und" },
    { sourceLanguage: "mul" },
  ])(
    "keeps the existing video subtitle when no usable saved language exists (%j)",
    (details) => {
      const row = sourceRowData(
        savedSource("youtube", details),
        "Video",
        [],
        "you",
      );
      expect(row.sub).toBe("youtube.com · added by you");
      expect(row.listSub).toBeUndefined();
    },
  );

  it("does not call audio or local-video spoken language captions", () => {
    for (const kind of ["audio", "local_video"] as const) {
      const row = sourceRowData(
        savedSource(kind, { sourceLanguage: "es" }),
        "Media",
        [],
        "you",
      );
      expect(row.listSub).toBeUndefined();
    }
  });
});
