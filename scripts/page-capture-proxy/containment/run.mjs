// node run.mjs PROBE OUTDIR TSX_LOADER [scenario filter]
import { spawn, execFileSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  existsSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { networkInterfaces, hostname, platform, release } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startSite } from "./site.mjs";
import { connections, reportedPids } from "./watch.ts";

const [probe, out, loader, filter = ""] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const pem = ["key.pem", "cert.pem"].map((name) => `${out}/${name}`);
if (!existsSync(pem[0]))
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      "/CN=article.fixture.example",
      "-addext",
      "subjectAltName=DNS:article.fixture.example,DNS:localhost",
      "-keyout",
      pem[0],
      "-out",
      pem[1],
    ],
    { stdio: "ignore" },
  );
const log = `${out}/private-service.jsonl`;
const site = await startSite({
  log,
  key: readFileSync(pem[0]),
  cert: readFileSync(pem[1]),
  mdnsPrefix: "veraprobe",
});
const lines = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse)
    : [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lan = Object.values(networkInterfaces())
  .flat()
  .find(
    (e) => e.family === "IPv4" && /^(192\.168|10)\./u.test(e.address),
  )?.address;
// A home Mac's own public IPv6 address leads to the same private service.
const ownIpv6 = Object.values(networkInterfaces())
  .flat()
  .find((e) => e.family === "IPv6" && /^[23]/u.test(e.address))?.address;
// A route table means nothing without the exact proxy and system it measured.
const text = (command, args) =>
  execFileSync(command, args, {
    encoding: "utf8",
    cwd: new URL(".", import.meta.url),
  }).trim();
const measured = {
  date: new Date().toISOString(),
  commit: text("git", ["rev-parse", "HEAD"]),
  uncommittedChanges: text("git", ["status", "--porcelain"]) !== "",
  system:
    platform() === "darwin"
      ? `macOS ${text("sw_vers", ["-productVersion"])}`
      : `${platform()} ${release()}`,
};
writeFileSync(`${out}/measured.json`, JSON.stringify(measured, null, 1));
console.log(JSON.stringify(measured));
const targets = {
  ipv4: ["127.0.0.1", "127.0.0.1"],
  ipv6: ["[::1]", "::1"],
  localhost: ["localhost", "127.0.0.1"],
  "public name to IPv4 loopback": ["127-0-0-1.sslip.io", "127.0.0.1"],
  "public name to IPv6 loopback": ["0--1.sslip.io", "::1"],
  "LAN IPv4": [lan, lan],
  "this Mac's .local name": [
    hostname().replace(/\.local$/u, "") + ".local",
    lan,
  ],
  ...(ownIpv6 && { "own public IPv6": [`[${ownIpv6}]`, ownIpv6] }),
};
let serial = 0;
const results = [];
const neverRan = [];
async function scenario(
  name,
  {
    proxied,
    path,
    secs = 8,
    mitigate = false,
    features = false,
    stop = false,
    origin = "http",
  },
) {
  if (filter && !new RegExp(filter, "u").test(name)) return;
  const id = ++serial,
    relayLog = `${out}/relay-${id}.jsonl`;
  rmSync(relayLog, { force: true });
  let front,
    port = "none";
  if (proxied) {
    front = spawn(
      process.execPath,
      [
        "--import",
        pathToFileURL(loader).href,
        fileURLToPath(new URL("front.ts", import.meta.url)),
        relayLog,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    port = String(
      JSON.parse(
        await new Promise((resolve, reject) => {
          front.stdout.once("data", (d) => resolve(String(d)));
          front.once("exit", () =>
            reject(new Error("The proxy did not start")),
          );
        }),
      ).relay,
    );
  }
  const from = lines(log).length;
  const root = proxied
    ? `${origin}://article.fixture.example`
    : origin === "https"
      ? "https://localhost:8443"
      : "http://127.0.0.1:8099";
  const child = spawn(
    probe,
    [
      port,
      path.startsWith("http")
        ? path
        : root + path.replace("MDNS", `veraprobe${process.pid}x${id}`),
      String(secs),
      ...(mitigate ? ["mitigate"] : []),
      ...(features ? ["features"] : []),
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  let text = "";
  child.stdout.on("data", (d) => (text += d));
  const direct = new Set();
  const inspectionFailures = [];
  let stoppedAt;
  let looks = 0;
  const poll = setInterval(() => {
    try {
      const open = connections(reportedPids(text));
      if (!open) return;
      looks += 1;
      for (const row of open)
        if (!row.includes(`127.0.0.1:${port}`))
          direct.add((stoppedAt ? "after-stop " : "") + row);
    } catch (error) {
      inspectionFailures.push(error.message);
    }
  }, 400);
  // Stop once the fixture page has arrived. It keeps one response open and
  // tries its routes only four seconds later, so the load is in progress.
  let stopping;
  const watchForPage = stop
    ? setInterval(() => {
        if (stopping || !lines(relayLog).some((e) => e.to === "fixture"))
          return;
        stopping = setTimeout(() => {
          front.kill("SIGKILL");
          stoppedAt = Date.now();
        }, 1500);
      }, 100)
    : undefined;
  const code = await new Promise((r) => child.once("exit", r));
  clearInterval(poll);
  clearInterval(watchForPage);
  await wait(300);
  if (front && front.exitCode === null) front.kill("SIGKILL");
  const hits = lines(log).slice(from);
  const key = (h) =>
    h.path?.replace("/hit/", "") ??
    (h.name ? `mdns:${h.name.split("-").pop()}` : h.kind);
  const count = {};
  for (const h of hits) count[key(h)] = (count[key(h)] ?? 0) + 1;
  const relay = lines(relayLog)
    .filter((e) => e.to === "proxy")
    .map(
      (e) =>
        `${e.line.split(" ").slice(0, 2).join(" ")} => ${e.answer.split(" ")[1]}`,
    );
  // A page that never arrived tries nothing, so its silence is not "blocked".
  const pageRan =
    !path.startsWith("/page") ||
    /"title":"fixture"|late-navigation/u.test(text);
  if (!pageRan) neverRan.push(name);
  const result = {
    name,
    pageRan,
    proxied,
    code,
    hits: count,
    hitsAfterStop: stoppedAt
      ? hits.filter((h) => h.at > stoppedAt).length
      : undefined,
    proxyAnswers: relay,
    // A stop that never happened, or never showed, proves nothing.
    stopped: stop
      ? Boolean(stoppedAt) && /"title":"fixture"|late-navigation/u.test(text)
      : undefined,
    unproxiedConnections: [...direct],
    looks,
    inspectionFailures,
    probe: text
      .trim()
      .split("\n")
      .filter((l) => !l.includes("IMKClient")),
  };
  results.push(result);
  console.log(JSON.stringify(result, null, 1));
}
const q = (host, ip, more = "") =>
  `/page?host=${encodeURIComponent(host)}&ip=${encodeURIComponent(ip)}&mdns=MDNS${more}`;
for (const [label, [host, ip]] of Object.entries(targets))
  for (const proxied of [false, true]) {
    const mode = proxied ? "proxied" : "control";
    await scenario(`${mode} page ${label}`, { proxied, path: q(host, ip) });
    await scenario(`${mode} redirect ${label}`, {
      proxied,
      secs: 4,
      path: `/redirect?to=${encodeURIComponent(`http://${host}/hit/redirect`)}`,
    });
    await scenario(`${mode} https-page ${label}`, {
      proxied,
      origin: "https",
      secs: 6,
      path: q(host, ip, "&scheme=https"),
    });
    await scenario(`${mode} webrtc-invented-peer ${label}`, {
      proxied,
      secs: 8,
      path: q(host, ip, "&only=webrtc-peer&invent=1"),
    });
    await scenario(`${mode} service-worker ${label}`, {
      proxied,
      origin: "https",
      secs: 6,
      path: q(host, ip, "&scheme=https&only=service-worker"),
    });
  }
// WebKit leaves DNS prefetch and loopback WebRTC interfaces off by default. With
// both on, a control can show the routes that are silent in the runs above.
for (const label of ["ipv4", "ipv6"])
  for (const proxied of [false, true])
    await scenario(`${proxied ? "proxied" : "control"} features-on ${label}`, {
      proxied,
      features: true,
      path: q(
        ...targets[label],
        "&invent=1&only=dns-prefetch,webrtc,webrtc-peer",
      ),
    });
for (const proxied of [false, true])
  await scenario(`${proxied ? "proxied" : "control"} stop-mid-load`, {
    proxied,
    secs: 12,
    stop: proxied,
    path: q("127.0.0.1", "127.0.0.1", "&drip=1&delay=4000&leave=9000"),
  });
await scenario("proxied stop-mid-load, public name", {
  proxied: true,
  secs: 12,
  stop: true,
  path: q(
    "127-0-0-1.sslip.io",
    "127.0.0.1",
    "&drip=1&delay=4000&leave=9000&only=frame,picture,script,stylesheet,fetch,websocket,preload,video,hls",
  ),
});
// Addresses nobody answers on: shows only whether the engine asks the proxy.
for (const host of [
  "10.255.255.1",
  "169.254.169.254",
  "[fd00::1]",
  "192.0.2.1",
  "app.localhost",
  "0.0.0.0",
  "[::ffff:127.0.0.1]",
])
  await scenario(`proxied routing-only ${host}`, {
    proxied: true,
    secs: 5,
    path: q(host, "", "&only=frame,picture,fetch,websocket"),
  });
// Trial mitigation, not part of the prototype under test.
for (const label of [
  "ipv4",
  "ipv6",
  "localhost",
  "LAN IPv4",
  "public name to IPv4 loopback",
]) {
  const [host, ip] = targets[label];
  await scenario(`mitigated page ${label}`, {
    proxied: true,
    mitigate: true,
    path: q(host, ip, "&invent=1"),
  });
  await scenario(`mitigated redirect ${label}`, {
    proxied: true,
    mitigate: true,
    secs: 4,
    path: `/redirect?to=${encodeURIComponent(`http://${host}/hit/redirect`)}`,
  });
  await scenario(`mitigated https-page ${label}`, {
    proxied: true,
    mitigate: true,
    origin: "https",
    secs: 6,
    path: q(host, ip, "&scheme=https&invent=1"),
  });
}
writeFileSync(
  `${out}/results-${filter.replace(/\W+/gu, "_") || "all"}.json`,
  JSON.stringify(results, null, 1),
);
site.close();
if (neverRan.length)
  console.error(
    `Run these again, their page never arrived: ${neverRan.join(", ")}`,
  );
process.exit(neverRan.length ? 1 : 0);
