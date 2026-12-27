import { describe, expect, it, vi } from "vitest";
import { createPendingPdfLinks } from "./pending-pdf-links.ts";

const a = "https://fixture.example/report.pdf";
const b = "https://fixture.example/report.pdf?edition=2";

function keys() {
  let n = 0;
  return vi.fn(
    () => `019fbb95-cd76-7920-93fa-${String(++n).padStart(12, "0")}`,
  );
}

describe("pending PDF link intents", () => {
  it("reuses unanswered links independently, ignoring outer whitespace", () => {
    const newKey = keys();
    const registry = createPendingPdfLinks(newKey);
    const first = registry.keyFor(a);
    const second = registry.keyFor(b);
    expect(second).not.toBe(first);
    // A cancelled or failed operation does not confirm its receipt.
    expect(registry.keyFor("  " + a + "\t")).toBe(first);
    expect(registry.keyFor(b)).toBe(second);
    expect(registry.keyFor(a)).toBe(first);
    expect(newKey).toHaveBeenCalledTimes(2);
  });

  it("retires only a matching URL and key and ignores stale confirmations", () => {
    const registry = createPendingPdfLinks(keys());
    const first = registry.keyFor(a);
    const other = registry.keyFor(b);
    registry.confirm(b, first);
    expect(registry.keyFor(b)).toBe(other);
    registry.confirm(" " + a + " ", first);
    const next = registry.keyFor(a);
    expect(next).not.toBe(first);
    registry.confirm(a, first);
    expect(registry.keyFor(a)).toBe(next);
    expect(registry.keyFor(b)).toBe(other);
  });

  it("isolates pending intents and confirmations across scope instances", () => {
    const newKey = keys();
    const projectA = createPendingPdfLinks(newKey);
    const projectB = createPendingPdfLinks(newKey);
    const accountB = createPendingPdfLinks(newKey);
    const original = projectA.keyFor(a);
    const projectKey = projectB.keyFor(a);
    const accountKey = accountB.keyFor(a);
    expect(new Set([original, projectKey, accountKey]).size).toBe(3);
    projectA.confirm(a, original);
    expect(projectB.keyFor(a)).toBe(projectKey);
    expect(accountB.keyFor(a)).toBe(accountKey);
    expect(projectA.keyFor(a)).not.toBe(original);
  });

  it("does not collapse different submitted spellings, fragments or queries", () => {
    const registry = createPendingPdfLinks(keys());
    const urls = [a, b, a + "#page=2", a.replace("fixture", "FIXTURE")];
    const allocated = urls.map((url) => registry.keyFor(url));
    expect(new Set(allocated).size).toBe(urls.length);
    expect(urls.map((url) => registry.keyFor(url))).toEqual(allocated);
  });

  it("rejects invalid URLs before allocating a key", () => {
    const newKey = keys();
    const registry = createPendingPdfLinks(newKey);
    for (const url of [
      "",
      "not a link",
      "ftp://fixture.example/a.pdf",
      "https://user:secret@fixture.example/a.pdf",
      "https://fixture.example/" + "a".repeat(4096),
    ]) {
      expect(() => registry.keyFor(url)).toThrow("PDF URL");
    }
    expect(newKey).not.toHaveBeenCalled();
    expect(registry.keyFor(a)).toBe(registry.keyFor(a));
    expect(newKey).toHaveBeenCalledTimes(1);
  });

  it("uses fresh random UUIDs by default after confirmation", () => {
    const registry = createPendingPdfLinks();
    const first = registry.keyFor(a);
    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    registry.confirm(a, first);
    expect(registry.keyFor(a)).not.toBe(first);
  });
});
