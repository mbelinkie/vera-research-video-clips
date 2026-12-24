import { request } from "node:http";
import { createConnection, Socket } from "node:net";
import { Duplex } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { ProxyBudget, startPublicEgressProxy } from "./public-egress-proxy.ts";
import type { TransportResponse } from "./public-egress.ts";

vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:net")>()),
  createConnection: vi.fn(),
}));

const limits = {
  maxConnections: 2,
  maxBytes: 8,
  maxDnsAnswers: 2,
  timeoutMilliseconds: 1000,
};

describe("capture proxy budget", () => {
  it("counts bytes and closes when the configured limit would be exceeded", () => {
    const budget = new ProxyBudget(limits);
    try {
      budget.chargeBytes(3);
      budget.chargeBytes(5);
      expect(budget.remainingBytes).toBe(0);
      expect(() => budget.chargeBytes(1)).toThrow();
      expect(budget.signal.aborted).toBe(true);
      expect(() => budget.reserveConnection()).toThrow();
    } finally {
      budget.close();
    }
  });
  it("counts each admission attempt and refuses further attempts", () => {
    const budget = new ProxyBudget(limits);
    try {
      budget.reserveConnection();
      budget.reserveConnection();
      expect(() => budget.reserveConnection()).toThrow();
      expect(budget.signal.aborted).toBe(true);
    } finally {
      budget.close();
    }
  });
  it("closes on the absolute session deadline", async () => {
    const budget = new ProxyBudget({ ...limits, timeoutMilliseconds: 10 });
    try {
      await new Promise<void>((resolve) =>
        budget.signal.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      expect(() => budget.reserveConnection()).toThrow();
    } finally {
      budget.close();
    }
  });
});

describe("capture proxy CONNECT (synthetic upstream only)", () => {
  const host = "article.fixture.example";
  const address = "93.184.216.34";
  const dial = vi.mocked(createConnection);

  function fixturePeer(body: Buffer): Socket {
    const peer = new Duplex({
      allowHalfOpen: false,
      read() {
        this.push(body);
        this.push(null);
      },
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    Object.defineProperty(peer, "remoteAddress", { value: address });
    queueMicrotask(() => peer.emit("connect"));
    return peer as Socket;
  }

  async function connectFixture(
    port: number,
    authority: string,
    slow = false,
  ): Promise<Buffer> {
    const client = new Socket();
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = [];
        client.on("data", (chunk: Buffer) => chunks.push(chunk));
        client.once("error", reject);
        client.once("end", () => resolve(Buffer.concat(chunks)));
        client.once("close", () => {
          if (!client.readableEnded) reject(new Error("Premature close"));
        });
        client.connect(port, "127.0.0.1", () => {
          client.write(
            `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`,
          );
          if (slow) {
            client.pause();
            setTimeout(() => client.resume(), 100);
          }
        });
      });
    } finally {
      client.destroy();
    }
  }

  it.each([443, 80])("delivers a public fixture on port %i", async (port) => {
    dial.mockReset();
    const body = Buffer.from("synthetic response");
    dial.mockImplementation(() => fixturePeer(body));
    const proxy = await startPublicEgressProxy({
      resolver: { resolve: async () => [{ address, family: 4 }] },
    });
    try {
      expect(await connectFixture(proxy.port, `${host}:${port}`)).toEqual(
        Buffer.concat([
          Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n"),
          body,
        ]),
      );
      expect(dial).toHaveBeenCalledExactlyOnceWith({
        host: address,
        port,
        family: 4,
        autoSelectFamily: false,
      });
    } finally {
      await proxy.close();
    }
  });

  it.each(["private.fixture.example:443", "127.0.0.1:80", `${host}:81`])(
    "refuses %s without dialing",
    async (authority) => {
      dial.mockReset();
      const proxy = await startPublicEgressProxy({
        resolver: {
          resolve: async () => [
            {
              address: authority.endsWith(":81") ? address : "127.0.0.1",
              family: 4,
            },
          ],
        },
      });
      try {
        const response = await connectFixture(proxy.port, authority);
        expect(response.toString()).toMatch(/^HTTP\/1\.1 403 Forbidden/);
        expect(dial).not.toHaveBeenCalled();
      } finally {
        await proxy.close();
      }
    },
  );

  it("delivers the complete buffered reply to a slow reader", async () => {
    dial.mockReset();
    const body = Buffer.alloc(8 * 1024 * 1024, 0x61);
    dial.mockImplementation(() => fixturePeer(body));
    const proxy = await startPublicEgressProxy({
      resolver: { resolve: async () => [{ address, family: 4 }] },
    });
    try {
      const response = await connectFixture(proxy.port, `${host}:443`, true);
      const header = Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n");
      expect(response.subarray(0, header.length)).toEqual(header);
      expect(response.length).toBe(header.length + body.length);
      expect(response.subarray(header.length).equals(body)).toBe(true);
    } finally {
      await proxy.close();
    }
  });
});

describe("capture proxy HTTP boundary (synthetic upstream)", () => {
  const host = "article.fixture.example";
  const destination = `http://${host}/story`;
  const address = "93.184.216.34";
  function fixture(): TransportResponse {
    return {
      status: 200,
      headers: {
        "content-type": "text/plain",
        "set-cookie": "synthetic=value",
      },
      body: Buffer.from("fixture"),
      remoteAddress: address,
      tls: {
        availability: "not_applicable",
        protocol: null,
        cipher: null,
        peerCertificateSha256: null,
        unavailableReason: "Synthetic",
      },
    };
  }
  it("forwards an anonymous request only to the admitted destination", async () => {
    const resolve = vi.fn(async () => [{ address, family: 4 as const }]);
    const upstream = vi.fn(async () => fixture());
    const proxy = await startPublicEgressProxy({
      resolver: { resolve },
      transport: { request: upstream },
    });
    try {
      const response = await new Promise<{
        status: number | undefined;
        body: string;
        cookie: unknown;
      }>((resolveResponse, reject) => {
        const client = request(
          {
            hostname: "127.0.0.1",
            port: proxy.port,
            path: destination,
            headers: { authorization: "synthetic", cookie: "synthetic=value" },
          },
          (incoming) => {
            const chunks: Buffer[] = [];
            incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
            incoming.once("error", reject);
            incoming.once("end", () =>
              resolveResponse({
                status: incoming.statusCode,
                body: Buffer.concat(chunks).toString(),
                cookie: incoming.headers["set-cookie"],
              }),
            );
          },
        );
        client.once("error", reject);
        client.end();
      });
      expect(response).toEqual({
        status: 200,
        body: "fixture",
        cookie: undefined,
      });
      expect(resolve).toHaveBeenCalledExactlyOnceWith(host);
      expect(upstream).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          pinnedAddress: address,
          port: 80,
          headers: {
            accept: "*/*",
            "user-agent": "VERA Public Page Capture/1",
          },
        }),
      );
    } finally {
      await proxy.close();
    }
  });
  it("closes the loopback listener without an upstream connection", async () => {
    const upstream = vi.fn(async () => fixture());
    const proxy = await startPublicEgressProxy({
      transport: { request: upstream },
    });
    await proxy.close();
    await proxy.close();
    await expect(
      new Promise<void>((resolve, reject) => {
        const client = request(
          {
            hostname: "127.0.0.1",
            port: proxy.port,
            path: destination,
            agent: false,
          },
          () => resolve(),
        );
        client.once("error", reject);
        client.end();
      }),
    ).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(upstream).not.toHaveBeenCalled();
  });
});
