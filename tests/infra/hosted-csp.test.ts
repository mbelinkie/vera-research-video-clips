import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { withHostedYouTubeCsp } from "../../apps/web/hosted-csp.ts";

const source = readFileSync(
  new URL("../../apps/web/index.html", import.meta.url),
  "utf8",
);
const strict = "script-src 'self';";
const allowed = "script-src 'self' https://www.youtube.com;";

describe("hosted-only YouTube CSP", () => {
  it("changes precisely the script directive in the real strict HTML", () => {
    expect(source.match(/script-src 'self';/gu)).toHaveLength(1);
    expect(withHostedYouTubeCsp(source)).toBe(source.replace(strict, allowed));
  });

  it("leaves matching text outside the CSP meta untouched", () => {
    const extra = "<!-- script-src 'self'; -->";
    expect(withHostedYouTubeCsp(extra + source)).toBe(
      extra + source.replace(strict, allowed),
    );
  });

  it.each([
    source.replace("Content-Security-Policy", "other"),
    source + source,
    source +
      "<META content='script-src https:' HTTP-EQUIV='content-security-policy'>",
    source +
      "<meta http-equiv=Content-Security-Policy content='script-src https:'>",
    source.replace(
      'http-equiv="Content-Security-Policy"',
      "http-equiv='Content-Security-Policy'",
    ),
    source.replace(strict, allowed),
    source.replace(strict, "script-src 'self' https:;"),
    source.replace(strict, strict + " script-src https:;"),
    source.replace(strict, strict + " SCRIPT-SRC https:;"),
    source.replace(strict, strict + " script-src-elem https:;"),
    source.replace(strict, strict + " script-src-attr 'unsafe-inline';"),
    source.replace("connect-src 'self';", "connect-src https:;"),
  ])("fails closed on changed or ambiguous shared CSP %#", (html) => {
    expect(() => withHostedYouTubeCsp(html)).toThrow();
  });
});
