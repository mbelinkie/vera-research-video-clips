import { createHash } from "node:crypto";

const trackingKeys = new Set([
  "dclid",
  "fbclid",
  "gclid",
  "gbraid",
  "mc_cid",
  "mc_eid",
  "msclkid",
  "ttclid",
  "wbraid",
]);

export function articleIdentity(value: string): string {
  const url = new URL(value);
  const query = url.search.slice(1).split("&");
  const retained = query.filter((parameter) => {
    const key = new URLSearchParams(parameter).keys().next().value;
    const name = key?.toLowerCase();
    return (
      name === undefined ||
      (!name.startsWith("utm_") && !trackingKeys.has(name))
    );
  });
  // Preserve the spelling and order of non-tracking parameters, including repeated keys.
  if (retained.length !== query.length) url.search = retained.join("&");
  // Treat an ordinary terminal slash as equivalent; preserve root and repeated slashes.
  if (
    url.pathname.length > 1 &&
    url.pathname.endsWith("/") &&
    !url.pathname.endsWith("//")
  )
    url.pathname = url.pathname.slice(0, -1);
  return url.href;
}

export function canonicalLinkDigest(canonical: string): string {
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Preserve the original citation; only the separate identity is normalized. */
export function canonicalWebLink(raw: string) {
  const parsed = new URL(raw);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new Error("Web source URL must be HTTP or HTTPS.");
  const canonical = articleIdentity(raw);
  return { raw, canonical, digest: canonicalLinkDigest(canonical) };
}
