import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { FastifyRequest } from "fastify";

export type PublicClientKey = (request: FastifyRequest) => string;

/** URL canonicalizes IPv6, including embedded IPv4, before grouping by /64. */
function network(address: string): string | undefined {
  if (isIP(address) === 4) return "v4:" + address;
  if (isIP(address) !== 6 || address.includes("%")) return undefined;
  const canonical = new URL("http://[" + address + "]/").hostname.slice(1, -1);
  const [left, right] = canonical.split("::");
  const first = left ? left.split(":") : [];
  const last = right ? right.split(":") : [];
  const words =
    right === undefined
      ? first
      : [
          ...first,
          ...Array<string>(8 - first.length - last.length).fill("0"),
          ...last,
        ];
  if (words.slice(0, 5).every((word) => word === "0") && words[5] === "ffff") {
    const high = Number.parseInt(words[6]!, 16);
    const low = Number.parseInt(words[7]!, 16);
    return "v4:" + [high >> 8, high & 255, low >> 8, low & 255].join(".");
  }
  return "v6:" + words.slice(0, 4).join(":");
}

/**
 * Only installed on the configured public tunnel listener. Cloudflare must
 * overwrite CF-Connecting-IP at the edge; verify that at authorized cutover.
 * Untrusted, ambiguous and missing headers share one allowance. Not identity.
 */
export function publicClientKey(
  trustedPeers: readonly string[],
): PublicClientKey {
  const trusted = new Set(trustedPeers);
  return (request) => {
    const peer = request.raw.socket.remoteAddress;
    const header = request.headers["cf-connecting-ip"];
    if (!peer || !trusted.has(peer) || typeof header !== "string")
      return "public:shared";
    const raw = request.raw.rawHeaders;
    let occurrences = 0;
    for (let i = 0; i < raw.length; i += 2)
      if (raw[i]?.toLowerCase() === "cf-connecting-ip") occurrences++;
    if (occurrences !== 1) return "public:shared";
    const value = network(header);
    return value
      ? "public:" + createHash("sha256").update(value).digest("hex")
      : "public:shared";
  };
}
