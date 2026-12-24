/** Experimental, anonymous, capture-scoped loopback proxy. Not an engine sandbox. */
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createConnection, type Socket } from "node:net";
import { Transform } from "node:stream";
import {
  admitPublicConnection,
  assertAdmittedPeer,
  CaptureDenied,
  NodePinnedTransport,
  SystemDnsResolver,
  type DnsResolver,
  type PinnedTransport,
} from "./public-egress.ts";

export interface ProxyLimits {
  readonly maxConnections: number;
  readonly maxBytes: number;
  readonly timeoutMilliseconds: number;
  readonly maxDnsAnswers: number;
}

const defaultLimits: ProxyLimits = {
  maxConnections: 64,
  maxBytes: 16 * 1024 * 1024,
  timeoutMilliseconds: 30_000,
  maxDnsAnswers: 16,
};

/** How long a finished tunnel may stay silent before its client is dropped. */
const releaseMilliseconds = 2_000;

/**
 * A tunnel that has sent its last byte must not outlive it. Unread client bytes
 * would turn the close into a reset and cost a slow reader the end of its reply,
 * so read and discard them until the client closes or goes quiet.
 */
function release(client: Socket): void {
  client.unpipe();
  client.resume();
  client.setTimeout(releaseMilliseconds, () => client.destroy());
}

const responseHeaderNames = new Set([
  "content-type",
  "content-encoding",
  "location",
  "cache-control",
  "etag",
  "last-modified",
  "expires",
  "content-language",
  "vary",
  "accept-ranges",
  "content-range",
  "content-security-policy",
  "content-security-policy-report-only",
  "x-content-type-options",
  "x-frame-options",
  "referrer-policy",
  "permissions-policy",
]);

export class ProxyBudget {
  private connections = 0;
  private bytes = 0;
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly deadline: ReturnType<typeof setTimeout>;

  constructor(readonly limits: ProxyLimits) {
    for (const value of Object.values(limits)) {
      if (!Number.isSafeInteger(value) || value <= 0)
        throw new Error("Invalid proxy limit");
    }
    this.signal = this.controller.signal;
    this.deadline = setTimeout(() => this.close(), limits.timeoutMilliseconds);
    this.deadline.unref();
  }

  get remainingBytes(): number {
    return this.limits.maxBytes - this.bytes;
  }

  reserveConnection(): void {
    this.signal.throwIfAborted();
    if (this.connections >= this.limits.maxConnections) {
      this.close();
      throw new Error("Proxy connection budget exhausted");
    }
    this.connections += 1;
  }

  chargeBytes(bytes: number): void {
    this.signal.throwIfAborted();
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > this.remainingBytes
    ) {
      this.close();
      throw new Error("Proxy byte budget exhausted");
    }
    this.bytes += bytes;
  }

  close(): void {
    clearTimeout(this.deadline);
    this.controller.abort();
  }
}

export interface PublicEgressProxy {
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Start one proxy for each capture and close it when that capture ends. Passing
 * any limit stops the whole proxy, which is meant to end that capture and must
 * never be shared with another one.
 *
 * Only a proof component. Native containment needs a separate enforced boundary.
 */
export async function startPublicEgressProxy(
  options: {
    readonly limits?: Partial<ProxyLimits>;
    readonly resolver?: DnsResolver;
    readonly transport?: PinnedTransport;
  } = {},
): Promise<PublicEgressProxy> {
  const limits = { ...defaultLimits, ...options.limits };
  const resolver = options.resolver ?? new SystemDnsResolver();
  const transport = options.transport ?? new NodePinnedTransport();
  const budget = new ProxyBudget(limits);
  const sockets = new Set<Socket>();
  function track(socket: Socket): void {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  }
  function refuse(response: ServerResponse, status = 403): void {
    if (!response.headersSent && !response.destroyed) {
      response.writeHead(status, {
        connection: "close",
        "content-length": "0",
      });
      response.end();
    } else response.destroy();
  }
  async function forward(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      budget.reserveConnection();
      if (
        (request.method !== "GET" && request.method !== "HEAD") ||
        request.headers["transfer-encoding"] !== undefined ||
        (request.headers["content-length"] !== undefined &&
          request.headers["content-length"] !== "0")
      ) {
        refuse(response, 405);
        return;
      }
      const admission = await admitPublicConnection(
        request.url ?? "",
        resolver,
        limits.maxDnsAnswers,
        budget.signal,
      );
      if (admission.inspected.url.protocol !== "http:") {
        refuse(response);
        return;
      }
      // Charged as it arrives, like a tunnel. A response that is rejected or
      // breaks off has still used the allowance.
      let received = 0;
      const result = await transport.request({
        url: admission.inspected.url,
        host: admission.inspected.url.hostname,
        port: admission.port,
        pinnedAddress: admission.pinnedAddress,
        family: admission.family,
        method: request.method,
        headers: { accept: "*/*", "user-agent": "VERA Public Page Capture/1" },
        maxBytes: budget.remainingBytes,
        timeoutMilliseconds: limits.timeoutMilliseconds,
        signal: budget.signal,
        onReceived: (bytes) => {
          received += bytes;
          budget.chargeBytes(bytes);
        },
      });
      assertAdmittedPeer(admission.pinnedAddress, result.remoteAddress);
      budget.chargeBytes(Math.max(0, result.body.byteLength - received));
      if (response.destroyed) return;
      const headers = Object.fromEntries(
        Object.entries(result.headers).filter(([name]) =>
          responseHeaderNames.has(name.toLowerCase()),
        ),
      );
      response.writeHead(result.status, { ...headers, connection: "close" });
      response.end(request.method === "HEAD" ? undefined : result.body);
    } catch (error) {
      // Passing the byte limit ends the capture, whoever noticed it first.
      if (error instanceof CaptureDenied && error.code === "response_too_large")
        budget.close();
      refuse(response, error instanceof CaptureDenied ? 403 : 502);
    }
  }

  const server = createServer(
    { maxHeaderSize: 16 * 1024 },
    (request, response) => {
      void forward(request, response);
    },
  );
  server.maxConnections = limits.maxConnections;
  server.maxRequestsPerSocket = 1;
  server.on("connection", (socket) => {
    track(socket);
    if (budget.signal.aborted) socket.destroy();
  });
  server.on("upgrade", (_request, socket) => socket.destroy());
  server.on("connect", (request, stream, head) => {
    const client = stream as Socket;
    client.pause();
    void (async () => {
      let upstream: Socket | undefined;
      try {
        budget.reserveConnection();
        // Only the shared policy's two web ports are supported. Destination
        // classification and DNS pinning stay with that policy.
        const authority = request.url ?? "";
        if (!/^[a-zA-Z0-9.-]+:(80|443)$/u.test(authority))
          throw new Error("Invalid tunnel authority");
        const admission = await admitPublicConnection(
          `${authority.endsWith(":80") ? "http" : "https"}://${authority}/`,
          resolver,
          limits.maxDnsAnswers,
          budget.signal,
        );
        budget.signal.throwIfAborted();
        if (client.destroyed || !client.writable) return;
        upstream = createConnection({
          host: admission.pinnedAddress,
          port: admission.port,
          family: admission.family,
          autoSelectFamily: false,
        });
        const peer = upstream;
        track(peer);
        const teardown = () => {
          client.destroy();
          peer.destroy();
        };
        client.once("close", teardown);
        peer.once("close", (hadError) => {
          // On orderly EOF, the incoming pipe ends the client after its
          // buffered writes drain. Destroying it here can truncate that reply.
          if (hadError || !peer.readableEnded) teardown();
        });
        peer.once("connect", () => {
          try {
            budget.signal.throwIfAborted();
            assertAdmittedPeer(admission.pinnedAddress, peer.remoteAddress);
            budget.chargeBytes(head.byteLength);
            client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head.byteLength) peer.write(head);
            const meter = () =>
              new Transform({
                transform(chunk: Buffer, _encoding, callback) {
                  try {
                    budget.chargeBytes(chunk.byteLength);
                    callback(null, chunk);
                  } catch (error) {
                    callback(
                      error instanceof Error
                        ? error
                        : new Error("Proxy budget exhausted"),
                    );
                  }
                },
              });
            const outgoing = meter();
            const incoming = meter();
            outgoing.on("error", teardown);
            incoming.on("error", teardown);
            client.once("finish", () => release(client));
            client.pipe(outgoing).pipe(peer);
            peer.pipe(incoming).pipe(client);
            client.resume();
          } catch {
            teardown();
          }
        });
      } catch {
        upstream?.destroy();
        client.end(
          "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
        release(client);
      }
    })();
  });
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
    budget.close();
    return closing;
  };
  budget.signal.addEventListener(
    "abort",
    () => {
      void close();
    },
    { once: true },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string" || budget.signal.aborted)
      throw new Error("Proxy failed to start");
    return { port: address.port, close };
  } catch (error) {
    await close();
    throw error;
  }
}
