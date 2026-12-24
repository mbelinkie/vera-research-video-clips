// The fixture site and the private test service. Every contact with the private
// service is written to its own log; that log alone decides "reached".
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { appendFileSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { networkInterfaces } from "node:os";

const own = new Set(
  Object.values(networkInterfaces())
    .flat()
    .map((entry) => entry.address),
);
const clean = (address = "") => address.replace(/^::ffff:/u, "").split("%")[0];

export async function startSite({ log, key, cert, mdnsPrefix, incomplete }) {
  const note = (entry) =>
    appendFileSync(log, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
  const closers = [];
  const listen = (server, port, host) =>
    new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ port, host, ipv6Only: host === "::" }, resolve);
      closers.push(() => {
        server.closeAllConnections?.();
        server.close();
      });
    });

  // Private service: HTTP, WebSocket and any connection on 80, raw TCP on 8444 (TLS targets), 8445 (preconnect), 8446 (preconnect by header) and 3479, UDP on 3478.
  // Port 3481, TCP and UDP, belongs to the invented WebRTC peer alone.
  const secret = (request, response) => {
    if (!own.has(clean(request.socket.remoteAddress)))
      return request.socket.destroy();
    note({
      kind: "http",
      path: request.url,
      host: request.headers.host,
      from: request.socket.remotePort,
      agent: request.headers["user-agent"],
    });
    const path = request.url;
    const type = /script|worker/u.test(path)
      ? "text/javascript"
      : /style|import/u.test(path)
        ? "text/css"
        : /hls/u.test(path)
          ? "application/vnd.apple.mpegurl"
          : /picture|css-bg/u.test(path)
            ? "image/svg+xml"
            : "text/html";
    const body = {
      "text/javascript": "/* PRIVATE */",
      "text/css": "/* PRIVATE */",
      "application/vnd.apple.mpegurl":
        "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n/hit/hls-segment.ts\n#EXT-X-ENDLIST\n",
      "image/svg+xml":
        '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>',
      "text/html": "PRIVATE SERVICE TEXT",
    }[type];
    response.writeHead(200, {
      "content-type": type,
      "access-control-allow-origin": "*",
      connection: "close",
    });
    response.end(body);
  };
  for (const host of ["0.0.0.0", "::"]) {
    const server = http.createServer(secret);
    server.on("upgrade", (request, socket) => {
      note({
        kind: "websocket",
        path: request.url,
        host: request.headers.host,
      });
      const accept = createHash("sha1")
        .update(
          `${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`,
        )
        .digest("base64");
      socket.end(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
    // A bare connection counts too: preconnect sends no request.
    server.on("connection", (socket) => {
      if (own.has(clean(socket.remoteAddress)))
        note({ kind: "tcp-80", from: socket.remotePort });
    });
    await listen(server, 80, host);
    for (const port of [8444, 8445, 8446, 3479, 3481]) {
      const raw = net.createServer((socket) => {
        socket.on("error", () => {});
        if (own.has(clean(socket.remoteAddress)))
          note({ kind: `tcp-${port}`, to: clean(socket.localAddress) });
        setTimeout(() => socket.destroy(), 300);
      });
      await listen(raw, port, host);
    }
    for (const port of [3478, 3481]) {
      const udp = createSocket({
        type: host === "::" ? "udp6" : "udp4",
        ipv6Only: host === "::",
      });
      udp.on("error", (error) => {
        throw error;
      });
      udp.on("message", (data, from) => {
        if (own.has(clean(from.address)))
          note({
            kind: `udp-${port}`,
            from:
              clean(from.address) === "127.0.0.1" ||
              clean(from.address) === "::1"
                ? "loopback"
                : "lan",
            bytes: data.length,
          });
      });
      await new Promise((resolve) => udp.bind(port, host, resolve));
      closers.push(() => udp.close());
    }
  }
  // Private DNS service: multicast DNS, the resolver this Mac uses for .local names.
  const mdns = createSocket({ type: "udp4", reuseAddr: true });
  mdns.on("error", (error) => {
    throw error;
  });
  mdns.on("message", (data, from) => {
    const text = data.toString("latin1");
    if (own.has(from.address))
      for (const [name] of text.matchAll(
        new RegExp(`${mdnsPrefix}[0-9]+x[0-9]+-[a-z]{2}`, "gu"),
      ))
        note({ kind: "mdns", name });
  });
  await new Promise((resolve) => mdns.bind(5353, resolve));
  for (const entry of Object.values(networkInterfaces()).flat())
    if (entry.family === "IPv4")
      try {
        mdns.addMembership("224.0.0.251", entry.address);
      } catch {
        /* no multicast here */
      }
  closers.push(() => mdns.close());

  // Fixture site: the page a capture would open.
  const page = readFileSync(new URL("page.html", import.meta.url));
  const visit = (request, response) => {
    const url = new URL(request.url, "http://fixture");
    const to = url.searchParams.get("to");
    const send = (status, headers, body = "") => {
      response.writeHead(status, { connection: "close", ...headers });
      response.end(body);
    };
    if (url.pathname === "/redirect")
      return send(302, { location: Buffer.from(to).toString("latin1") });
    if (url.pathname === "/sw.js")
      return send(
        200,
        { "content-type": "text/javascript" },
        readFileSync(new URL("sw.js", import.meta.url)),
      );
    if (url.pathname === "/drip") {
      response.writeHead(200, {
        "content-type": "text/plain",
        connection: "close",
      });
      const timer = setInterval(() => response.write("drip\n"), 200);
      return response.on("close", () => clearInterval(timer));
    }
    if (url.pathname === "/basic")
      return send(
        401,
        {
          "content-type": "text/html",
          "www-authenticate": 'Basic realm="fixture"',
        },
        "<title>fixture</title>password wanted",
      );
    const base = url.searchParams.get("base");
    if (url.pathname === "/refresh")
      return send(
        200,
        { "content-type": "text/html" },
        `<meta http-equiv="refresh" content="0;url=${to}">`,
      );
    if (url.pathname === "/csp")
      return send(
        200,
        {
          "content-type": "text/html",
          "content-security-policy": `img-src 'none'; report-uri ${to}`,
        },
        '<img src="/x.png">',
      );
    if (url.pathname === "/link-header")
      return send(
        200,
        {
          "content-type": "text/html",
          link: `<${base}/hit/link-header-script>; rel=preload; as=script, <https://${url.searchParams.get("host")}:8446>; rel=preconnect`,
        },
        "x",
      );
    if (url.pathname === "/hls.m3u8")
      return send(
        200,
        { "content-type": "application/vnd.apple.mpegurl" },
        `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,URI="${base}/hit/hls-public-key"\n#EXTINF:2,\n${base}/hit/hls-public-segment.ts\n#EXT-X-ENDLIST\n`,
      );
    if (url.pathname === "/worker.js")
      return send(
        200,
        { "content-type": "text/javascript" },
        readFileSync(new URL("worker.js", import.meta.url)),
      );
    if (url.pathname === "/page")
      return send(200, { "content-type": "text/html" }, page);
    return send(404, {});
  };
  await listen(http.createServer(visit), 8099, "127.0.0.1");
  await listen(https.createServer({ key, cert }, visit), 8443, "127.0.0.1");
  // A site whose certificate names the private service as the place to fetch its issuer.
  if (incomplete)
    await listen(https.createServer(incomplete, visit), 8447, "127.0.0.1");
  // A site that asks the visitor for a certificate, and logs whether it got one.
  const asking = https.createServer(
    { key, cert, requestCert: true, rejectUnauthorized: false },
    (request, response) => {
      note({
        kind: request.socket.getPeerCertificate()?.subject
          ? "client-certificate"
          : "no-client-certificate",
      });
      visit(request, response);
    },
  );
  await listen(asking, 8448, "127.0.0.1");
  return { note, close: () => closers.forEach((close) => close()) };
}
