import { createHash } from "node:crypto";

import { articleIdentity } from "./article-identity.ts";
export { articleIdentity } from "./article-identity.ts";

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
