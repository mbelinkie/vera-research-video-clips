import { expect, it } from "vitest";
import { LibrarySourceSchema } from "@research-video/contracts";
import { citationLine } from "./web-page-workspace.tsx";

const confirmed = <T>(value: T) => ({ value, state: "confirmed" as const });
const source = (
  kind: "image" | "offline",
  bibliography: object,
  details: object = {},
) =>
  LibrarySourceSchema.parse({
    id: "10000000-0000-4000-8000-000000000001",
    projectId: "10000000-0000-4000-8000-000000000002",
    kind,
    version: 1,
    details,
    bibliography,
  });

it("cites a book as r14 does: author, title, publisher, year", () => {
  const book = {
    title: confirmed("Shade: A Civic History"),
    authors: confirmed(["Ana Whitcomb"]),
    publisher: confirmed("Northfield Press"),
    date: confirmed("2023"),
  };
  expect(citationLine(source("offline", book, { subtype: "book" }))).toBe(
    "Ana Whitcomb, Shade: A Civic History, Northfield Press, 2023",
  );
});

it("cites a print article with its quoted title and publication", () => {
  expect(
    citationLine(
      source(
        "offline",
        {
          title: confirmed("Shade came back"),
          publication: confirmed("Heat Island Weekly"),
        },
        { subtype: "print_article" },
      ),
    ),
  ).toBe(
    "“Shade came back”, Heat Island Weekly. Incomplete: no byline, date, URL.",
  );
});

it("says what is missing, even when nothing is known", () => {
  expect(
    citationLine(source("image", { title: confirmed("Thermal map.png") })),
  ).toBe("Thermal map.png. Incomplete: no author, publisher, year.");
  expect(citationLine(source("image", {}))).toBe(
    "Incomplete: no author, publisher, year.",
  );
});
