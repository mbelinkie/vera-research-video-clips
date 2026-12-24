import { request } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { ProxyBudget, startPublicEgressProxy } from "./public-egress-proxy.ts";
import type { TransportResponse } from "./public-egress.ts";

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
