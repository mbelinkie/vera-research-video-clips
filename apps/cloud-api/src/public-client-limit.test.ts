import type { FastifyRequest } from "fastify";
import { expect, it } from "vitest";
import { publicClientKey } from "./public-client-limit.ts";

const key = publicClientKey(["127.0.0.1", "::1"]);
function request(header?: string, peer = "127.0.0.1", duplicates = 1) {
  return {
    ip: "127.0.0.1", // Must not override the socket.
    headers: { "cf-connecting-ip": header, "x-forwarded-for": "203.0.113.1" },
    raw: {
      socket: { remoteAddress: peer },
      rawHeaders:
        header === undefined
          ? []
          : Array.from({ length: duplicates }, () => [
              "CF-Connecting-IP",
              header,
            ]).flat(),
    },
  } as unknown as FastifyRequest;
}
it("canonicalizes IPv4, mapped IPv6 and IPv6 /64 without storing raw addresses", () => {
  const v4 = key(request("203.0.113.9"));
  expect(v4).toMatch(/^public:[a-f0-9]{64}$/u);
  expect(key(request("::ffff:203.0.113.9"))).toBe(v4);
  expect(key(request("0:0:0:0:0:FFFF:CB00:7109"))).toBe(v4);
  expect(key(request("203.0.113.10"))).not.toBe(v4);
  expect(key(request("2001:0DB8:0:42::1"))).toBe(
    key(request("2001:db8:0:42:abcd::2")),
  );
  expect(key(request("2001:db8:0:43::1"))).not.toBe(
    key(request("2001:db8:0:42::1")),
  );
});
it("shares a fallback for missing, malformed, duplicate and untrusted headers", () => {
  for (const header of [
    undefined,
    "",
    "203.0.113.1, 203.0.113.2",
    "203.0.113.1:42",
    "fe80::1%eth0",
    "unknown",
    " 203.0.113.1",
  ])
    expect(key(request(header))).toBe("public:shared");
  expect(key(request("203.0.113.1", "192.0.2.1"))).toBe("public:shared");
  expect(key(request("203.0.113.1", "::1", 2))).toBe("public:shared");
});
