import { EventEmitter } from "node:events";
import type { RequestOptions } from "node:https";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  admitPublicConnection,
  assertAdmittedPeer,
  CaptureDenied,
  classifyAddress,
  inspectPublicUrl,
  NodePinnedTransport,
  PublicEgressGuard,
  SystemDnsResolver,
  type AddressClass,
  type DnsAnswer,
  type TransportRequest,
  type TransportResponse,
} from "./public-egress.ts";

const mocks = vi.hoisted(() => ({
  http: vi.fn(),
  https: vi.fn(),
  lookup: vi.fn(),
  networkInterfaces: vi.fn(),
}));
vi.mock("node:http", () => ({ request: mocks.http }));
vi.mock("node:https", () => ({ request: mocks.https }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:os", () => ({ networkInterfaces: mocks.networkInterfaces }));

beforeEach(() => {
  vi.resetAllMocks();
  // Fail closed even if the implementation accidentally reaches another client.
  mocks.http.mockImplementation(() => {
    throw new Error("Unexpected HTTP request");
  });
  mocks.https.mockImplementation(() => {
    throw new Error("Unexpected HTTPS request");
  });
  mocks.lookup.mockRejectedValue(new Error("Unexpected system DNS lookup"));
  mocks.networkInterfaces.mockReturnValue({});
});

const public4 = { address: "93.184.216.34", family: 4 } as const;
const public6 = { address: "2606:4700::1111", family: 6 } as const;
const private4 = { address: "10.0.0.1", family: 4 } as const;
const host = "article.fixture.example";
const url = `https://${host}/story`;

function response(
  overrides: Partial<TransportResponse> = {},
): TransportResponse {
  return {
    status: 200,
    headers: {},
    body: Buffer.from("synthetic"),
    remoteAddress: public4.address,
    tls: {
      availability: "unavailable",
      protocol: null,
      cipher: null,
      peerCertificateSha256: null,
      unavailableReason: "Synthetic fixture",
    },
    ...overrides,
  };
}

async function denied(
  pending: Promise<unknown>,
  code: string,
  phase: CaptureDenied["phase"],
) {
  await expect(pending).rejects.toBeInstanceOf(CaptureDenied);
  await expect(pending).rejects.toMatchObject({
    code,
    phase,
    navigationStarted: false,
  });
}

describe("shared public connection admission", () => {
  it("returns a pinned public address and the canonical destination", async () => {
    const resolve = vi.fn(async () => [public4, public6]);
    const result = await admitPublicConnection(url, { resolve }, 2);
    expect(result).toMatchObject({
      pinnedAddress: public4.address,
      family: 4,
      port: 443,
    });
    expect(result.inspected.canonicalUrl).toBe(url);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(host);
    expect(() =>
      assertAdmittedPeer(result.pinnedAddress, public4.address),
    ).not.toThrow();
    expect(() => assertAdmittedPeer(result.pinnedAddress, undefined)).toThrow(
      CaptureDenied,
    );
    expect(() =>
      assertAdmittedPeer(result.pinnedAddress, public6.address),
    ).toThrow(CaptureDenied);
  });

  it("refuses a nonpublic answer using only injected DNS", async () => {
    await denied(
      admitPublicConnection(url, { resolve: async () => [private4] }, 2),
      "dns_not_public",
      "dns",
    );
  });
});

describe("this computer's own public addresses", () => {
  // A Mac on a home network usually has a public IPv6 address of its own. A
  // name can point there, or at a neighbour, without any private address.
  const interfaces = {
    lo0: [{ address: "::1", cidr: "::1/128" }],
    en0: [
      { address: "2600:1700:abcd:1::25", cidr: "2600:1700:abcd:1::25/64" },
      { address: "93.184.215.10", cidr: "93.184.215.10/24" },
    ],
    utun0: [{ address: "2600:1700:ffff::9", cidr: null }],
  };
  it.each([
    { address: "2600:1700:abcd:1::25", family: 6 as const },
    { address: "2600:1700:abcd:1:ffff::1", family: 6 as const },
    { address: "2600:1700:ffff:0::9", family: 6 as const },
    { address: "93.184.215.10", family: 4 as const },
    { address: "93.184.215.200", family: 4 as const },
  ])("refuses $address", async (answer) => {
    mocks.networkInterfaces.mockReturnValue(interfaces);
    await denied(
      admitPublicConnection(url, { resolve: async () => [answer] }, 2),
      "dns_not_public",
      "dns",
    );
  });
  it.each([
    public4,
    public6,
    { address: "2600:1700:abcd:2::25", family: 6 as const },
    { address: "2600:1700:ffff::a", family: 6 as const },
  ])("still admits $address", async (answer) => {
    mocks.networkInterfaces.mockReturnValue(interfaces);
    await expect(
      admitPublicConnection(url, { resolve: async () => [answer] }, 2),
    ).resolves.toMatchObject({ pinnedAddress: answer.address });
  });
  it.each([
    [public4, { address: "2600:1700:abcd:1::80", family: 6 as const }],
    [{ address: "2600:1700:abcd:1::80", family: 6 as const }, public4],
  ])("dials the outside answer when a name has both", async (...both) => {
    mocks.networkInterfaces.mockReturnValue(interfaces);
    await expect(
      admitPublicConnection(url, { resolve: async () => both }, 2),
    ).resolves.toMatchObject({ pinnedAddress: public4.address, family: 4 });
  });
});

describe("a site that also answers on this computer's own network", () => {
  const own4 = { address: "93.184.215.10", family: 4 } as const;
  const own6 = { address: "2600:1700:abcd:1::25", family: 6 } as const;
  beforeEach(() => {
    mocks.networkInterfaces.mockReturnValue({
      en0: [
        { address: own6.address, cidr: `${own6.address}/64` },
        { address: own4.address, cidr: `${own4.address}/24` },
      ],
    });
  });

  it.each([
    ["public IPv4 first, own IPv6 second", [public4, own6], public4],
    ["own IPv6 first, public IPv4 second", [own6, public4], public4],
    ["public IPv6 first, own IPv4 second", [public6, own4], public6],
    ["own IPv4 first, public IPv6 second", [own4, public6], public6],
    ["both of its own first", [own6, own4, public6, public4], public6],
  ] as const)("connects elsewhere: %s", async (_name, found, expected) => {
    const request = vi.fn(async (sent: TransportRequest) => ({
      ...response(),
      remoteAddress: sent.pinnedAddress,
    }));
    const guard = new PublicEgressGuard(
      { resolve: async () => found },
      { request },
    );
    const result = await guard.fetch(url);
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]![0]).toMatchObject({
      pinnedAddress: expected.address,
      family: expected.family,
    });
    expect(result.trace.peerConnections).toMatchObject([
      { address: expected.address },
    ]);
  });

  it.each([
    ["only its own network", [own4, own6]],
    ["a private answer first", [private4, public4]],
    ["a private answer last", [public4, own6, private4]],
    ["a loopback answer", [own6, public4, { address: "::1", family: 6 }]],
    ["a link-local answer", [public4, { address: "169.254.1.1", family: 4 }]],
  ] as const)("still refuses %s", async (_name, found) => {
    const request = vi.fn();
    await denied(
      new PublicEgressGuard(
        { resolve: async () => found },
        { request },
        { maxDnsAnswers: 4 },
      ).fetch(url),
      "dns_not_public",
      "dns",
    );
    expect(request).not.toHaveBeenCalled();
  });
});

describe("PublicEgressGuard", () => {
  it("refuses a private DNS answer before any transport call", async () => {
    const resolve = vi.fn(async () => [
      { address: "192.168.1.10", family: 4 as const },
    ]);
    const request = vi.fn();
    const guard = new PublicEgressGuard({ resolve }, { request });
    const pending = guard.fetch("https://article.fixture.example/");
    await expect(pending).rejects.toBeInstanceOf(CaptureDenied);
    await expect(pending).rejects.toMatchObject({
      code: "dns_not_public",
      phase: "dns",
      navigationStarted: false,
    });
    expect(resolve).toHaveBeenCalledExactlyOnceWith("article.fixture.example");
    expect(request).not.toHaveBeenCalled();
  });
});

describe("classifyAddress", () => {
  const cases: [string, 4 | 6, AddressClass, string?][] = [
    ["127.0.0.1", 4, "loopback"],
    ["127.255.255.255", 4, "loopback"],
    ["10.0.0.0", 4, "private"],
    ["10.255.255.255", 4, "private"],
    ["172.16.0.0", 4, "private"],
    ["172.31.255.255", 4, "private"],
    ["172.15.255.255", 4, "public"],
    ["172.32.0.0", 4, "public"],
    ["192.168.0.0", 4, "private"],
    ["192.168.255.255", 4, "private"],
    ["169.254.169.254", 4, "link_local"],
    ["0.0.0.0", 4, "unspecified"],
    ["100.64.0.1", 4, "private"],
    ["224.0.0.1", 4, "multicast"],
    ["192.0.2.1", 4, "reserved"],
    ["255.255.255.255", 4, "reserved"],
    [public4.address, 4, "public"],
    ["::", 6, "unspecified"],
    ["::1", 6, "loopback"],
    ["fc00::1", 6, "private"],
    ["fdff::1", 6, "private"],
    ["fe80::1", 6, "link_local"],
    ["febf::1", 6, "link_local"],
    ["ff02::1", 6, "multicast"],
    ["2001:db8::1", 6, "reserved"],
    ["2002::1", 6, "reserved"],
    [public6.address, 6, "public"],
    ["::ffff:127.0.0.1", 4, "loopback", "127.0.0.1"],
    ["::ffff:c0a8:1", 4, "private", "192.168.0.1"],
    ["::ffff:169.254.1.1", 4, "link_local", "169.254.1.1"],
    ["::ffff:93.184.216.34", 4, "public", public4.address],
  ];
  it.each(cases)(
    "classifies %s",
    (address, family, addressClass, normalized) => {
      expect(classifyAddress(address)).toEqual({
        address: normalized ?? address,
        family,
        addressClass,
      });
    },
  );

  it.each(["not-an-ip", "2130706433", "0177.0.0.1", "0x7f000001"])(
    "rejects invalid raw DNS address %s",
    (address) => {
      expect(() => classifyAddress(address)).toThrow(CaptureDenied);
      expect(() => classifyAddress(address)).toThrow(
        expect.objectContaining({
          code: "invalid_address",
          phase: "dns",
        }),
      );
    },
  );
});

describe("inspectPublicUrl", () => {
  const refusals: [string, string][] = [
    ["http://127.0.0.1/", "ip_literal_not_allowed"],
    ["http://10.0.0.1/", "ip_literal_not_allowed"],
    ["http://172.31.0.1/", "ip_literal_not_allowed"],
    ["http://192.168.1.1/", "ip_literal_not_allowed"],
    ["http://169.254.169.254/", "ip_literal_not_allowed"],
    ["http://0.0.0.0/", "ip_literal_not_allowed"],
    ["http://2130706433/", "ip_literal_not_allowed"],
    ["http://0177.0.0.1/", "ip_literal_not_allowed"],
    ["http://0x7f000001/", "ip_literal_not_allowed"],
    ["http://127.1/", "ip_literal_not_allowed"],
    ["http://[::1]/", "ip_literal_not_allowed"],
    ["http://[fc00::1]/", "ip_literal_not_allowed"],
    ["http://[fe80::1]/", "ip_literal_not_allowed"],
    ["http://[::ffff:127.0.0.1]/", "ip_literal_not_allowed"],
    [`https://${public4.address}/`, "ip_literal_not_allowed"],
    [`https://[${public6.address}]/`, "ip_literal_not_allowed"],
    ["http://LOCALHOST./", "local_name_not_allowed"],
    ["http://a.localhost/", "local_name_not_allowed"],
    ["http://workstation.local/", "local_name_not_allowed"],
    ["http://intranet/", "local_name_not_allowed"],
    ["file:///synthetic", "scheme_not_allowed"],
    ["ftp://article.fixture.example/", "scheme_not_allowed"],
    ["https://user:synthetic@article.fixture.example/", "userinfo_not_allowed"],
    ["https://user@article.fixture.example/", "userinfo_not_allowed"],
    ["https://article.fixture.example:8080/", "port_not_allowed"],
    [
      "https://article.fixture.example/?X-Amz-Signature=synthetic",
      "credential_shape_not_allowed",
    ],
    ["https://article.fixture.example/%0a", "control_character"],
    ["https://article.fixture.example/\\path", "ambiguous_url"],
  ];
  it.each(refusals)("refuses %s before DNS", async (input, code) => {
    expect(() => inspectPublicUrl(input)).toThrow(CaptureDenied);
    const resolve = vi.fn();
    const request = vi.fn();
    await denied(
      new PublicEgressGuard({ resolve }, { request }).fetch(input),
      code,
      "url_parse",
    );
    expect(resolve).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("canonicalizes a public DNS name and redacts every query value", () => {
    const inspected = inspectPublicUrl(
      "HTTPS://ARTICLE.FIXTURE.EXAMPLE.:443/story?z=one&a=two&z=three#fragment",
    );
    expect(inspected.canonicalUrl).toBe(`${url}?z=one&a=two&z=three`);
    expect(inspected.queryKeys).toEqual(["a", "z"]);
    const redacted = new URL(inspected.redactedUrl);
    expect(redacted.searchParams.getAll("z")).toEqual([
      "[REDACTED]",
      "[REDACTED]",
    ]);
    expect(redacted.searchParams.getAll("a")).toEqual(["[REDACTED]"]);
    expect(
      inspectPublicUrl("http://article.fixture.example/").url.protocol,
    ).toBe("http:");
  });
});

describe("DNS admission and redirects", () => {
  it.each([
    [public4, private4],
    [private4, public4],
    [public4, { address: "fc00::1", family: 6 as const }],
    [public6, { address: "169.254.1.1", family: 4 as const }],
  ])(
    "refuses any nonpublic answer regardless of position (%j, %j)",
    async (first, second) => {
      const resolve = vi.fn(async () => [first, second]);
      const request = vi.fn();
      await denied(
        new PublicEgressGuard({ resolve }, { request }).fetch(url),
        "dns_not_public",
        "dns",
      );
      expect(resolve).toHaveBeenCalledExactlyOnceWith(host);
      expect(request).not.toHaveBeenCalled();
    },
  );

  const invalidAnswers: [string, DnsAnswer[], string][] = [
    ["empty", [], "dns_no_answers"],
    ["over limit", [public4, public6], "dns_answer_limit"],
    [
      "family mismatch",
      [{ address: public4.address, family: 6 }],
      "dns_family_mismatch",
    ],
    [
      "mapped family mismatch",
      [{ address: "::ffff:127.0.0.1", family: 6 }],
      "dns_family_mismatch",
    ],
    ["malformed", [{ address: "bad", family: 4 }], "invalid_address"],
  ];
  it.each(invalidAnswers)(
    "refuses %s DNS answers",
    async (_label, answers, code) => {
      const request = vi.fn();
      await denied(
        new PublicEgressGuard(
          { resolve: async () => answers },
          { request },
          { maxDnsAnswers: 1 },
        ).fetch(url),
        code,
        "dns",
      );
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("rejects a mapped private address even with normalized IPv4 family metadata", async () => {
    const request = vi.fn();
    const resolve = vi.fn(async () => [
      public4,
      { address: "::ffff:192.168.0.1", family: 4 as const },
    ]);
    await denied(
      new PublicEgressGuard({ resolve }, { request }).fetch(url),
      "dns_not_public",
      "dns",
    );
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects a transport response from a different public peer", async () => {
    const request = vi.fn(async () =>
      response({ remoteAddress: "93.184.216.35" }),
    );
    await denied(
      new PublicEgressGuard(
        { resolve: async () => [public4] },
        { request },
      ).fetch(url),
      "peer_mismatch",
      "connect",
    );
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not open another connection past the redirect budget", async () => {
    const resolve = vi.fn(async () => [public4]);
    const request = vi.fn(async () =>
      response({ status: 302, headers: { location: "/next" } }),
    );
    await denied(
      new PublicEgressGuard(
        { resolve },
        { request },
        { maxRedirects: 0 },
      ).fetch(url),
      "redirect_limit",
      "redirect",
    );
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("uses absolute DNS lookup with all answers", async () => {
    mocks.lookup.mockResolvedValue([public4, public6]);
    await expect(new SystemDnsResolver().resolve(host)).resolves.toEqual([
      public4,
      public6,
    ]);
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith(`${host}.`, {
      all: true,
      verbatim: true,
    });
  });

  it("pins the first admitted address without another resolution", async () => {
    const resolve = vi
      .fn()
      .mockResolvedValueOnce([public6, public4])
      .mockResolvedValue([private4]);
    const request = vi.fn(async () =>
      response({ remoteAddress: "2606:4700:0:0:0:0:0:1111" }),
    );
    const signal = new AbortController().signal;
    const result = await new PublicEgressGuard({ resolve }, { request }).fetch(
      url,
      "HEAD",
      signal,
    );
    expect(resolve).toHaveBeenCalledExactlyOnceWith(host);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        host,
        port: 443,
        family: 6,
        pinnedAddress: public6.address,
        method: "HEAD",
        signal,
      }),
    );
    expect(result.trace.dnsAdmissions).toEqual([
      {
        host,
        admitted: true,
        answers: [
          { ...public6, addressClass: "public" },
          { ...public4, addressClass: "public" },
        ],
      },
    ]);
    expect(result.trace.actualConnectionCount).toBe(1);
    expect(result.trace.peerConnections).toEqual([
      {
        host,
        address: "2606:4700:0:0:0:0:0:1111",
        port: 443,
        matchedAdmission: true,
      },
    ]);
  });

  it.each([
    ["http://127.0.0.1/", "ip_literal_not_allowed", "url_parse", 1],
    ["https://private.fixture.example/", "dns_not_public", "dns", 2],
  ] as const)(
    "refuses redirect to %s before second connection",
    async (location, code, phase, dnsCalls) => {
      const resolve = vi
        .fn()
        .mockResolvedValueOnce([public4])
        .mockResolvedValue([private4]);
      const request = vi.fn(async () =>
        response({ status: 302, headers: { location } }),
      );
      await denied(
        new PublicEgressGuard({ resolve }, { request }).fetch(url),
        code,
        phase,
      );
      expect(resolve).toHaveBeenCalledTimes(dnsCalls);
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it("rechecks DNS for a relative redirect, even on the same host", async () => {
    const resolve = vi
      .fn()
      .mockResolvedValueOnce([public4])
      .mockResolvedValue([private4]);
    const request = vi.fn(async () =>
      response({ status: 302, headers: { location: "/next" } }),
    );
    await denied(
      new PublicEgressGuard({ resolve }, { request }).fetch(url),
      "dns_not_public",
      "dns",
    );
    expect(resolve.mock.calls).toEqual([[host], [host]]);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

function fakeNodeExchange(
  remoteAddress: string | undefined,
  protocol: "http" | "https",
) {
  const incoming = Object.assign(new EventEmitter(), {
    socket: { remoteAddress },
    statusCode: 200,
    headers: { "Content-Type": "text/plain", "x-values": ["one", "two"] },
    destroy: vi.fn(),
  });
  const on = vi.spyOn(incoming, "on");
  const outgoing = Object.assign(new EventEmitter(), {
    setTimeout: vi.fn(),
    end: vi.fn(),
    destroy: vi.fn(),
  });
  const client = mocks[protocol];
  client.mockImplementation(
    (
      _url: URL,
      _options: RequestOptions,
      receive: (value: typeof incoming) => void,
    ) => {
      outgoing.end.mockImplementation(() => receive(incoming));
      return outgoing;
    },
  );
  return { incoming, on, outgoing, client };
}

function transportRequest(
  protocol: "http" | "https",
  pin: DnsAnswer = public4,
): TransportRequest {
  return {
    url: new URL(`${protocol}://${host}/story`),
    host,
    port: protocol === "https" ? 443 : 80,
    pinnedAddress: pin.address,
    family: pin.family,
    method: "GET",
    headers: { accept: "text/plain" },
    maxBytes: 32,
    timeoutMilliseconds: 123,
    signal: new AbortController().signal,
  };
}

describe("NodePinnedTransport (no sockets)", () => {
  it.each(["http", "https"] as const)(
    "pins actual %s lookup and preserves the original hostname",
    async (protocol) => {
      const input = transportRequest(
        protocol,
        protocol === "https" ? public6 : public4,
      );
      const { incoming, outgoing, client } = fakeNodeExchange(
        input.pinnedAddress,
        protocol,
      );
      const pending = new NodePinnedTransport().request(input);
      expect(client).toHaveBeenCalledTimes(1);
      expect(
        mocks[protocol === "http" ? "https" : "http"],
      ).not.toHaveBeenCalled();
      const [destination, options] = client.mock.calls[0] as [
        URL,
        RequestOptions,
        unknown,
      ];
      expect(destination).toBe(input.url);
      expect(options).toMatchObject({
        agent: false,
        autoSelectFamily: false,
        rejectUnauthorized: true,
        headers: input.headers,
        signal: input.signal,
        method: "GET",
      });
      expect(options.servername).toBe(protocol === "https" ? host : undefined);
      const callback = vi.fn();
      expect(options.lookup).toBeTypeOf("function");
      options.lookup!(host, { family: input.family, all: false }, callback);
      expect(callback).toHaveBeenCalledExactlyOnceWith(
        null,
        input.pinnedAddress,
        input.family,
      );
      expect(mocks.lookup).not.toHaveBeenCalled();
      expect(outgoing.setTimeout).toHaveBeenCalledExactlyOnceWith(
        123,
        expect.any(Function),
      );
      incoming.emit("data", Buffer.from("hello"));
      incoming.emit("end");
      await expect(pending).resolves.toMatchObject({
        status: 200,
        remoteAddress: input.pinnedAddress,
        headers: { "content-type": "text/plain", "x-values": "one, two" },
        body: Buffer.from("hello"),
      });
    },
  );

  it.each([private4.address, "93.184.216.35", undefined])(
    "rejects mismatched or missing peer %s before reading body",
    async (peer) => {
      const { incoming, on } = fakeNodeExchange(peer, "https");
      await denied(
        new NodePinnedTransport().request(transportRequest("https")),
        "peer_mismatch",
        "connect",
      );
      expect(incoming.destroy).toHaveBeenCalledTimes(1);
      expect(on).not.toHaveBeenCalledWith("data", expect.any(Function));
    },
  );

  it("rejects a streamed response beyond its byte budget", async () => {
    const { incoming } = fakeNodeExchange(public4.address, "http");
    incoming.destroy.mockImplementation((error: Error) =>
      incoming.emit("error", error),
    );
    const pending = new NodePinnedTransport().request(transportRequest("http"));
    const assertion = denied(pending, "response_too_large", "response");
    incoming.emit("data", Buffer.alloc(16));
    expect(incoming.destroy).not.toHaveBeenCalled();
    incoming.emit("data", Buffer.alloc(17));
    await assertion;
    expect(incoming.destroy).toHaveBeenCalledTimes(1);
  });

  it("rejects the request on timeout", async () => {
    const { outgoing } = fakeNodeExchange(public4.address, "http");
    outgoing.destroy.mockImplementation((error: Error) =>
      outgoing.emit("error", error),
    );
    const pending = new NodePinnedTransport().request(transportRequest("http"));
    const assertion = denied(pending, "connection_timeout", "connect");
    const callback = outgoing.setTimeout.mock.calls[0]![1] as () => void;
    callback();
    await assertion;
    expect(outgoing.destroy).toHaveBeenCalledTimes(1);
  });
});
