// Starts the unmodified proxy under test, plus a thin relay in front of it.
// The relay serves only the fixture host itself (the guard rightly refuses to
// reach a local test site) and passes every other connection, byte for byte, to
// the proxy, logging the first request line and the proxy's answer.
import { appendFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { startPublicEgressProxy } from "../../../packages/providers/src/public-egress-proxy.ts";

const log = process.argv[2]!;
const note = (entry: object) =>
  appendFileSync(log, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
const proxy = await startPublicEgressProxy();
const fixture = new Map([
  ["article.fixture.example:80", 8099],
  ["article.fixture.example:443", 8443],
  ["aia.fixture.example:443", 8447],
  ["mtls.fixture.example:443", 8448],
]);
const quiet = (socket: Socket) => socket.on("error", () => socket.destroy());

const relay = createServer((client) => {
  quiet(client);
  let head = Buffer.alloc(0);
  const onData = (chunk: Buffer) => {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) return;
    client.off("data", onData);
    client.pause();
    const line = head.subarray(0, head.indexOf("\r\n")).toString("latin1");
    const [method, target = ""] = line.split(" ");
    const authority =
      method === "CONNECT"
        ? target
        : (() => {
            const url = new URL(target);
            return `${url.hostname}:${url.port || 80}`;
          })();
    const local = fixture.get(authority);
    const upstream = connect(local ?? proxy.port, "127.0.0.1", () => {
      if (local && method === "CONNECT") {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head.subarray(end + 4));
      } else upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    quiet(upstream);
    upstream.once("data", (answer: Buffer) =>
      note({
        line,
        to: local ? "fixture" : "proxy",
        answer: local ? "" : answer.toString("latin1").split("\r\n")[0],
      }),
    );
    upstream.once("close", () => client.destroy());
    client.once("close", () => upstream.destroy());
  };
  client.on("data", onData);
});
relay.listen(0, "127.0.0.1", () => {
  const address = relay.address();
  if (address && typeof address === "object")
    console.log(JSON.stringify({ relay: address.port, proxy: proxy.port }));
});
