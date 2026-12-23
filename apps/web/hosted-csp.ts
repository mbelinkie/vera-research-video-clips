import type { Plugin } from "vite";

// This transform accepts only the repository's reviewed strict HTML policy.
// It is not a general-purpose HTML parser or a runtime-configurable allowlist.
const strictPolicy =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; frame-src https://www.youtube.com https://www.youtube-nocookie.com; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'";
const hostedPolicy = strictPolicy.replace(
  "script-src 'self';",
  "script-src 'self' https://www.youtube.com;",
);

export function withHostedYouTubeCsp(html: string): string {
  // Count CSP meta tags even if the attribute order, casing or quoting changed.
  // Only the canonical controlled template below is eligible for rewriting.
  const metas = [...html.matchAll(/<meta\b[^>]*>/giu)].filter(([tag]) =>
    /\shttp-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy(?=\s|\/?>))/iu.test(
      tag,
    ),
  );
  if (metas.length !== 1)
    throw new Error("Expected exactly one shared Content-Security-Policy meta");

  const meta = metas[0]!;
  const match =
    /^(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]*)("\s*\/?>)$/u.exec(
      meta[0],
    );
  if (!match || match[2] !== strictPolicy)
    throw new Error("Expected the reviewed strict shared CSP template");

  const start = meta.index;
  return (
    html.slice(0, start) +
    match[1] +
    hostedPolicy +
    match[3] +
    html.slice(start + meta[0].length)
  );
}

export function hostedYouTubeCspPlugin(): Plugin {
  return {
    name: "vera-hosted-youtube-csp",
    transformIndexHtml: {
      order: "pre",
      handler: withHostedYouTubeCsp,
    },
  };
}
