import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  createConnection,
  createServer,
  Socket,
  type AddressInfo,
  type Server,
} from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  startPublicEgressProxy,
  type ProxyLimits,
} from "./public-egress-proxy.ts";
import {
  NodePinnedTransport,
  type DnsAnswer,
  type PinnedTransport,
} from "./public-egress.ts";

// Real sockets end to end. The public address is a label: the dial is sent to a
// target on this computer, whose own log decides what reached it.
vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:net")>()),
  createConnection: vi.fn(),
}));
// This computer appears to have a public IPv6 address, as a home Mac does.
vi.mock("node:os", () => ({
  networkInterfaces: () => ({
    en0: [{ address: "2600:1700:abcd:1::25", cidr: "2600:1700:abcd:1::25/64" }],
  }),
}));
const address = "93.184.216.34";
const answers: readonly DnsAnswer[] = [{ address, family: 4 }];
const dial = vi.mocked(createConnection);
const cleanups: (() => unknown)[] = [];
const pause = (milliseconds: number) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

function dialTarget(port: number): void {
  dial.mockImplementation((() => {
    const socket = new Socket();
    Object.defineProperty(socket, "remoteAddress", { value: address });
    return socket.connect(port, "127.0.0.1");
  }) as unknown as typeof createConnection);
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  return (server.address() as AddressInfo).port;
}

/** A client that keeps its own side open, as a stalled page engine would. */
function open(port: number, head: string) {
  const socket = new Socket({ allowHalfOpen: true });
  const client = { socket, text: "", ended: false, closed: false };
  socket.on("data", (chunk) => (client.text += chunk.toString("latin1")));
  socket.on("end", () => (client.ended = true));
  socket.on("error", () => socket.destroy());
  socket.on("close", () => (client.closed = true));
  socket.connect(port, "127.0.0.1", () => socket.write(head));
  cleanups.push(() => socket.destroy());
  return client;
}
/** The other end is fully gone only if it answers more bytes with a reset. */
async function expectFullyClosed(client: ReturnType<typeof open>) {
  await vi.waitFor(() => expect(client.ended || client.closed).toBe(true));
  await vi.waitFor(() => {
    if (!client.closed) client.socket.write("x");
    expect(client.closed).toBe(true);
  });
}
const connectTo = (host: string) =>
  `CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`;

beforeEach(() => {
  dial.mockReset();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("capture proxy stopped during a load", () => {
  async function loadInProgress(limits: Partial<ProxyLimits> = {}) {
    const requests: string[] = [];
    const connections = new Set<Socket>();
    let accepted = 0;
    const target = createHttpServer(
      (request: IncomingMessage, response: ServerResponse) => {
        requests.push(request.url ?? "");
        response.writeHead(200, { "content-type": "text/plain" });
        // Both responses stay unfinished for as long as the connection lives.
        const drip = setInterval(() => response.write("drip"), 10);
        response.once("close", () => clearInterval(drip));
      },
    );
    target.on("connection", (socket: Socket) => {
      accepted += 1;
      connections.add(socket);
      socket.on("error", () => socket.destroy());
      socket.once("close", () => connections.delete(socket));
    });
    const targetPort = await listen(target);
    cleanups.push(() => {
      target.closeAllConnections();
      target.close();
    });
    dialTarget(targetPort);

    const real = new NodePinnedTransport();
    const transport: PinnedTransport = {
      request: (request) =>
        real.request({
          ...request,
          url: new URL(`http://${request.host}:${targetPort}/slow`),
          pinnedAddress: "127.0.0.1",
        }),
    };
    const waiting: (() => void)[] = [];
    const proxy = await startPublicEgressProxy({
      limits,
      transport,
      resolver: {
        resolve: (host) =>
          host.startsWith("waiting")
            ? new Promise((resolve) => waiting.push(() => resolve(answers)))
            : Promise.resolve(answers),
      },
    });
    cleanups.push(() => proxy.close());

    const tunnel = open(proxy.port, connectTo("tunnel.fixture.example"));
    const slow = open(
      proxy.port,
      "GET http://slow.fixture.example/slow HTTP/1.1\r\nHost: slow.fixture.example\r\n\r\n",
    );
    const waitingTunnel = open(
      proxy.port,
      connectTo("waiting-tunnel.fixture.example"),
    );
    const waitingRequest = open(
      proxy.port,
      "GET http://waiting-request.fixture.example/ HTTP/1.1\r\nHost: waiting-request.fixture.example\r\n\r\n",
    );
    const idle = open(proxy.port, "");
    await vi.waitFor(() => expect(tunnel.text).toContain("200 Connection"));
    tunnel.socket.write(
      "GET /tunnel HTTP/1.1\r\nHost: tunnel.fixture.example\r\n\r\n",
    );
    await vi.waitFor(() => {
      expect(tunnel.text).toContain("drip");
      expect([...requests].sort()).toEqual(["/slow", "/tunnel"]);
      expect(waiting).toHaveLength(2);
    });
    const clients = [tunnel, slow, waitingTunnel, waitingRequest, idle];
    expect(clients.some(({ closed }) => closed)).toBe(false);
    expect(connections.size).toBe(2);
    return {
      proxy,
      clients,
      tunnel,
      waiting,
      requests,
      connections,
      accepted: () => accepted,
    };
  }

  async function expectStopped(
    load: Awaited<ReturnType<typeof loadInProgress>>,
  ): Promise<void> {
    await Promise.all(load.clients.map(expectFullyClosed));
    await vi.waitFor(() => expect(load.connections.size).toBe(0));
    // The names the waiting requests asked for resolve only now, and the page
    // tries again.
    for (const answer of load.waiting) answer();
    const late = open(
      load.proxy.port,
      connectTo("late.fixture.example") + "GET /late HTTP/1.1\r\n\r\n",
    );
    await vi.waitFor(() => expect(late.closed).toBe(true));
    await pause(200);
    expect(late.text).toBe("");
    expect(dial).toHaveBeenCalledTimes(1);
    expect(load.accepted()).toBe(2);
    expect([...load.requests].sort()).toEqual(["/slow", "/tunnel"]);
  }

  /** Four admissions are in use. A refusal takes the fifth; one more is over. */
  async function passConnectionLimit(
    load: Awaited<ReturnType<typeof loadInProgress>>,
  ): Promise<void> {
    const idle = load.clients.at(-1)!;
    idle.socket.write("GET / HTTP/1.1\r\nHost: fixture\r\n\r\n");
    await vi.waitFor(() => expect(idle.text).toContain("403 Forbidden"));
    await expectFullyClosed(idle);
    open(load.proxy.port, connectTo("sixth.fixture.example"));
  }

  it("closes every connection, accepts nothing new and sends nothing more", async () => {
    const load = await loadInProgress();
    await load.proxy.close();
    await expectStopped(load);
  });

  it("stops the same way when a limit is passed", async () => {
    const load = await loadInProgress({ maxConnections: 5 });
    await passConnectionLimit(load);
    await expectStopped(load);
  });

  it("stops the same way at the session deadline", async () => {
    const load = await loadInProgress({ timeoutMilliseconds: 1000 });
    await expectStopped(load);
  });

  it("leaves another capture's proxy alone when one passes its limit", async () => {
    const first = await loadInProgress({ maxConnections: 5 });
    const second = await startPublicEgressProxy({
      limits: { maxConnections: 4 },
      resolver: { resolve: async () => answers },
    });
    cleanups.push(() => second.close());
    const tunnel = open(second.port, connectTo("other.fixture.example"));
    await vi.waitFor(() => expect(tunnel.text).toContain("200 Connection"));
    await passConnectionLimit(first);
    await expectFullyClosed(first.tunnel);
    tunnel.socket.write(
      "GET /other HTTP/1.1\r\nHost: other.fixture.example\r\n\r\n",
    );
    await vi.waitFor(() => expect(tunnel.text).toContain("drip"));
    expect(tunnel.closed).toBe(false);
  });
});

describe("capture proxy half-open tunnels", () => {
  it("does not keep a refused tunnel whose client never closes", async () => {
    const proxy = await startPublicEgressProxy({
      resolver: {
        resolve: async () => [{ address: "127.0.0.1", family: 4 }],
      },
    });
    cleanups.push(() => proxy.close());
    const client = open(proxy.port, connectTo("private.fixture.example"));
    await vi.waitFor(() => expect(client.ended).toBe(true));
    expect(client.text).toMatch(/^HTTP\/1\.1 403 Forbidden/);
    await expectReleased(client);
    expect(dial).not.toHaveBeenCalled();
  });

  it("does not keep a finished tunnel whose client never closes", async () => {
    const target = createServer((socket) => {
      socket.on("error", () => socket.destroy());
      socket.end("complete reply");
    });
    dialTarget(await listen(target));
    cleanups.push(() => target.close());
    const proxy = await startPublicEgressProxy({
      resolver: { resolve: async () => answers },
    });
    cleanups.push(() => proxy.close());
    const client = open(proxy.port, connectTo("article.fixture.example"));
    await vi.waitFor(() => expect(client.ended).toBe(true));
    expect(client.text).toMatch(/complete reply$/);
    await expectReleased(client);
  });

  async function expectReleased(client: ReturnType<typeof open>) {
    await pause(2500);
    await expectFullyClosed(client);
  }
});

describe("capture proxy and this computer's own network", () => {
  const own: DnsAnswer = { address: "2600:1700:abcd:1::25", family: 6 };
  it.each([
    ["first", [own, ...answers]],
    ["last", [...answers, own]],
  ])("dials the public answer when its own is %s", async (_name, found) => {
    const target = createServer((socket) => {
      socket.on("error", () => socket.destroy());
      socket.end("public reply");
    });
    dialTarget(await listen(target));
    cleanups.push(() => target.close());
    const proxy = await startPublicEgressProxy({
      resolver: { resolve: async () => found },
    });
    cleanups.push(() => proxy.close());
    const client = open(proxy.port, connectTo("article.fixture.example"));
    await vi.waitFor(() => expect(client.text).toMatch(/public reply$/));
    expect(dial).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ host: address, family: 4 }),
    );
  });
});

describe("capture proxy plain HTTP allowance", () => {
  const maxBytes = 200_000;
  /** Answers each path with exact bytes, so lengths can be wrong or missing. */
  async function start(replies: Record<string, readonly [string, number]>) {
    const requests: string[] = [];
    const target = createServer((socket) => {
      socket.on("error", () => socket.destroy());
      socket.once("data", (chunk) => {
        const path = chunk.toString("latin1").split(" ")[1]!;
        requests.push(path);
        const [header, size] = replies[path]!;
        socket.write(`HTTP/1.1 200 OK\r\n${header}Connection: close\r\n\r\n`);
        socket.end(Buffer.alloc(size, "x"));
      });
    });
    const port = await listen(target);
    cleanups.push(() => target.close());
    const real = new NodePinnedTransport();
    const proxy = await startPublicEgressProxy({
      limits: { maxBytes },
      resolver: { resolve: async () => answers },
      transport: {
        request: async (request) => ({
          ...(await real.request({
            ...request,
            url: new URL(
              `http://${request.host}:${port}${request.url.pathname}`,
            ),
            pinnedAddress: "127.0.0.1",
          })),
          remoteAddress: request.pinnedAddress,
        }),
      },
    });
    cleanups.push(() => proxy.close());
    const get = (path: string) =>
      open(
        proxy.port,
        `GET http://article.fixture.example${path} HTTP/1.1\r\nHost: article.fixture.example\r\n\r\n`,
      );
    return { get, requests };
  }
  const small = ["Content-Length: 5\r\n", 5] as const;
  const size = (count: number) => `Content-Length: ${count}\r\n`;

  it.each([
    ["an announced length", size(maxBytes + 1)],
    ["no length", ""],
  ])("ends the session on an oversized body with %s", async (_name, header) => {
    const { get, requests } = await start({
      "/large": [header, maxBytes + 1],
      "/small": small,
    });
    const large = get("/large");
    await expectFullyClosed(large);
    expect(large.text).not.toContain("200 OK");
    const later = get("/small");
    await vi.waitFor(() => expect(later.closed).toBe(true));
    expect(later.text).toBe("");
    expect(requests).toEqual(["/large"]);
  });

  it("never delivers bytes past the announced length, and charges them", async () => {
    const { get, requests } = await start({
      "/lying": [size(5), maxBytes * 20],
      "/small": small,
    });
    // Each visit costs at least the first chunk, far more than the five bytes.
    for (let visit = 0; visit < 20; visit += 1) {
      const client = get("/lying");
      await vi.waitFor(() => expect(client.ended || client.closed).toBe(true));
      expect(client.text).not.toContain("x".repeat(6));
    }
    const later = get("/small");
    await vi.waitFor(() => expect(later.closed).toBe(true));
    expect(later.text).toBe("");
    expect(requests.length).toBeLessThan(20);
  });

  it("charges a response that breaks off before its announced end", async () => {
    const { get, requests } = await start({
      "/broken": [size(maxBytes), maxBytes * 0.6],
      "/small": small,
    });
    const first = get("/broken");
    await vi.waitFor(() => expect(first.text).toContain("502"));
    await expectFullyClosed(get("/broken"));
    const later = get("/small");
    await vi.waitFor(() => expect(later.closed).toBe(true));
    expect(later.text).toBe("");
    expect(requests).toEqual(["/broken", "/broken"]);
  });

  it("counts a complete response once, with its headers", async () => {
    const { get, requests } = await start({
      "/part": [size(maxBytes * 0.49), maxBytes * 0.49],
    });
    for (let visit = 0; visit < 2; visit += 1) {
      const client = get("/part");
      await vi.waitFor(() => expect(client.ended).toBe(true));
      expect(client.text).toContain("200 OK");
    }
    // A little allowance is left, so the next request starts and uses it up.
    await expectFullyClosed(get("/part"));
    const later = get("/part");
    await vi.waitFor(() => expect(later.closed).toBe(true));
    expect(requests).toHaveLength(3);
  });

  it("keeps serving while the allowance lasts", async () => {
    const { get } = await start({
      "/half": [size(maxBytes / 2), maxBytes / 2],
      "/small": small,
    });
    for (const [path, length] of [
      ["/half", maxBytes / 2],
      ["/small", 5],
    ] as const) {
      const client = get(path);
      await vi.waitFor(() => expect(client.ended).toBe(true));
      expect(client.text).toContain("200 OK");
      expect(client.text.split("x")).toHaveLength(length + 1);
    }
  });
});
