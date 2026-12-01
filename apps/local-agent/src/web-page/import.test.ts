import { describe, expect, it } from "vitest";
import { buildWebPageSource } from "./import.ts";

const url = "https://fixture.example/article";
const title = "Café report";
const author = "René Example";
const text =
  "Researchers recorded the café's décor in a field notebook. They compared their observations with photographs and confirmed that the original survey accurately described the building and its surroundings.";

function article(declaration = "") {
  return `<!doctype html><html><head>${declaration}<title>${title}</title><meta name="author" content="${author}"></head><body><main><article><p>${text}</p></article></main></body></html>`;
}

function read(body: Buffer, type = "text/html") {
  return async () => ({
    status: 200,
    headers: { "content-type": type },
    body,
    finalUrl: url,
    redactedFinalUrl: url,
    trace: {
      actualConnectionCount: 0,
      dnsAdmissions: [],
      peerConnections: [],
      redirectChain: [],
      tls: {
        availability: "not_applicable" as const,
        protocol: null,
        cipher: null,
        peerCertificateSha256: null,
        unavailableReason: null,
      },
    },
  });
}

const legacy = (declaration = "") =>
  Buffer.from(article(declaration), "latin1");
const utf8 = (declaration = "") => Buffer.from(article(declaration), "utf8");
const meta = '<meta charset="windows-1252">';

describe("public article byte decoding", () => {
  it.each([
    ["UTF-8 fallback", utf8(), "text/html"],
    ["legacy HTTP charset", legacy(), "text/html; charset=windows-1252"],
    ["legacy meta charset", legacy(meta), "text/html"],
    [
      "legacy meta pragma",
      legacy(
        '<META content="text/html; charset=windows-1252" HTTP-EQUIV="Content-Type">',
      ),
      "text/html",
    ],
    ["HTTP beats meta", utf8(meta), "text/html; charset=utf-8"],
    [
      "UTF-8 BOM beats HTTP and meta",
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8(meta)]),
      "text/html; charset=windows-1252",
    ],
    [
      "UTF-16LE BOM beats HTTP",
      Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from(article(meta), "utf16le"),
      ]),
      "text/html; charset=windows-1252",
    ],
    [
      "ignore comment and invalid declaration before valid meta",
      legacy(
        '<!-- <meta charset="utf-8"> --><meta charset="unknown-fixture">' +
          meta,
      ),
      "text/html",
    ],
    [
      "ignore late meta declaration",
      utf8(" ".repeat(1024) + meta),
      "text/html",
    ],
    [
      "ignore content attribute without charset pragma",
      utf8(
        '<meta name="description" content="text/html; charset=windows-1252">',
      ),
      "text/html",
    ],
  ] as const)(
    "%s preserves exact article text and metadata",
    async (_, body, type) => {
      const source = await buildWebPageSource(
        { mode: "public_url", url },
        read(body, type),
      );
      expect(source.bibliography).toEqual({
        title: { value: title, state: "automatic" },
        authors: { value: [author], state: "automatic" },
      });
      expect(source.details).toEqual({
        submittedUrl: url,
        extraction: { status: "ready", text },
      });
    },
  );

  it("preserves failure for unsupported explicit HTTP charset", async () => {
    const source = await buildWebPageSource(
      { mode: "public_url", url },
      read(utf8(), "text/html; charset=unknown-fixture"),
    );
    expect(source.details).toEqual({
      submittedUrl: url,
      extraction: { status: "failed", reason: "not_html" },
    });
  });
});
