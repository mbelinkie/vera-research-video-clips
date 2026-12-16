import { describe, expect, it } from "vitest";
import { articleIdentity, canonicalWebLink } from "./canonical-web-link.ts";

describe("canonical web link", () => {
  it("normalizes WHATWG URL spelling and removes only existing known tracking keys", () => {
    const raw =
      "https://EXAMPLE.org:443/a/../article?edition=2&%75tm_source=x&section=a&FBCLID=one&section=b&gclid=2#intro";
    const canonical =
      "https://example.org/article?edition=2&section=a&section=b#intro";
    expect(articleIdentity(raw)).toBe(canonical);
    const key = canonicalWebLink(raw);
    expect(key).toEqual({
      raw,
      canonical,
      digest: canonicalWebLink(canonical).digest,
    });
    expect(key.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(
      articleIdentity(
        "https://example.org/?dclid=1&gbraid=2&mc_cid=3&mc_eid=4&msclkid=5&ttclid=6&wbraid=7",
      ),
    ).toBe("https://example.org/");
  });
  it("preserves meaningful scheme, path case, query order, repetitions, spelling and fragments", () => {
    const base = "https://example.org/A?k=%61&k=b#Intro";
    for (const distinct of [
      "http://example.org/A?k=%61&k=b#Intro",
      "https://example.org/a?k=%61&k=b#Intro",
      "https://example.org/A?k=b&k=%61#Intro",
      "https://example.org/A?k=a&k=b#Intro",
      "https://example.org/A?k=%61&k=b#intro",
      "https://example.org/A?k=%61&k=b&ref=x#Intro",
    ])
      expect(canonicalWebLink(distinct).digest).not.toBe(
        canonicalWebLink(base).digest,
      );
  });
  it("keeps exact long canonical text and bounded digest; rejects malformed/non-web legacy links", () => {
    const raw = "https://example.org/" + "x".repeat(4000);
    expect(canonicalWebLink(raw)).toMatchObject({
      raw,
      canonical: raw,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    for (const invalid of ["not a url", "ftp://example.org/x"])
      expect(() => canonicalWebLink(invalid)).toThrow();
  });
});
