import { describe, expect, it } from "vitest";
import { extractArticle } from "./extract.ts";

const script = (data: unknown) =>
  `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
const page = (head: string) =>
  `<!doctype html><html><head><title>HTML title</title>${head}</head><body><article><p>Generated article text for a local metadata fixture. The researchers recorded their observations and checked them against their notes.</p></article></body></html>`;
const automatic = <T>(value: T) => ({ value, state: "automatic" });
const base = "https://fixture.example/story";
const graph = [
  {
    "@type": "NewsArticle",
    headline: "Graph title",
    author: [
      { "@id": "#ada" },
      { "@id": "#ben" },
      { "@id": "#missing" },
      { "@id": "#alias" },
      { "@id": "#ben", name: "Inline Person" },
      "Plain Person",
      { "@id": "#ada" },
    ],
    publisher: { "@id": "#publisher" },
    datePublished: "2026-01-03",
  },
  { "@id": "#ada", "@type": "Person", name: "Ada Example" },
  { "@id": "#ben", "@type": "Person", name: "Ben Example" },
  { "@id": "#alias", "@idRef": "#ada" },
  { "@id": "#publisher", "@type": "Organization", name: "Fixture Gazette" },
];

describe("article citation metadata", () => {
  it.each([{ "@graph": graph }, graph])(
    "resolves names in the local JSON-LD node collection",
    (data) => {
      expect(extractArticle(page(script(data)), base).bibliography).toEqual({
        title: automatic("Graph title"),
        authors: automatic([
          "Ada Example",
          "Ben Example",
          "Inline Person",
          "Plain Person",
        ]),
        publication: automatic("Fixture Gazette"),
        date: automatic("2026-01-03"),
      });
    },
  );

  it("does not follow missing or chained references or other metadata blocks", () => {
    const head =
      script({
        "@graph": [
          {
            "@type": "Article",
            author: [{ "@id": "#alias" }, { "@id": "#elsewhere" }],
            publisher: { "@id": "https://fixture.example/publisher" },
          },
          { "@id": "#alias", author: { "@id": "#person" } },
          { "@id": "#person", name: "Not an inline name" },
        ],
      }) + script({ "@id": "#elsewhere", name: "Other block" });
    const { bibliography } = extractArticle(page(head), base);
    expect(bibliography).not.toHaveProperty("authors");
    expect(bibliography).not.toHaveProperty("publication");
  });

  it("falls back to standard author tags regardless of ASCII case", () => {
    const head =
      script({ "@type": "Article", author: { "@id": "#missing" } }) +
      '<meta NAME="AUTHOR" content="Ada Example"><meta name="AuThOr" content="Ben Example"><meta name="author" content="Ada Example"><meta property="author" content="Not a standard author tag">';
    expect(extractArticle(page(head), base).bibliography.authors).toEqual(
      automatic(["Ada Example", "Ben Example"]),
    );
  });

  it("preserves inline names and supplied, Open Graph and JSON-LD precedence", () => {
    const head =
      '<meta name="author" content="Fallback"><meta property="og:title" content="OG title"><meta property="og:site_name" content="OG publication"><meta property="article:published_time" content="2026-02-01">' +
      script({
        "@type": "Article",
        author: { name: "Inline author" },
        publisher: { name: "Inline publisher" },
        headline: "Schema title",
        datePublished: "2026-01-01",
      });
    const html = page(head);
    expect(extractArticle(html, base).bibliography).toEqual({
      title: automatic("OG title"),
      authors: automatic(["Inline author"]),
      publication: automatic("OG publication"),
      date: automatic("2026-02-01"),
    });
    expect(
      extractArticle(html, base, {
        title: "Supplied title",
        authors: ["Supplied author"],
        publication: "Supplied publication",
        date: "2026-03-01",
      }).bibliography,
    ).toEqual({
      title: automatic("Supplied title"),
      authors: automatic(["Supplied author"]),
      publication: automatic("Supplied publication"),
      date: automatic("2026-03-01"),
    });
    expect(
      extractArticle(
        page(
          script({
            "@type": "Article",
            publisher: { name: "Inline publisher" },
          }),
        ),
        base,
      ).bibliography.publication,
    ).toEqual(automatic("Inline publisher"));
  });
});

it("records only readable article image references without altering article text", () => {
  const paragraph =
    "Generated article text for a local metadata fixture. The researchers recorded their observations and checked them against their notes.";
  const html = page("").replace(
    "</article>",
    '<figure><img src="/photo.jpg" alt="Field notes"><figcaption>Field notes</figcaption></figure></article>',
  );
  const result = extractArticle(html, base).extraction;
  expect(result.status).toBe("ready");
  if (result.status !== "ready") throw new Error("Expected article");
  expect(result.text).toContain(paragraph);
  expect(result.images).toEqual([
    {
      url: "https://fixture.example/photo.jpg",
      caption: "Field notes",
      after: expect.any(Number),
    },
  ]);
});
