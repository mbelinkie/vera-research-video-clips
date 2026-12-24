// UNFINISHED (#877): stopped after a design review. Not a security boundary to ship.
// The whole #877 route run, on a Mac with the desktop signed in:
//   node scripts/page-capture-proxy/barrier/run.mjs OUTDIR [scenario filter]
// Uses only its own test service and fixture page (plus public pages with
// --public). Refuses to start if a port it needs is taken.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startSite } from "../containment/site.mjs";
import { connections, reportedPids } from "../containment/watch.ts";
import {
  clearAfterSelfTest,
  spawnBehindBarrier,
  startCanary,
} from "./launch.ts";
import { count, outsiders, table } from "./verdict.ts";

const [out, filter = ""] = process.argv.slice(2);
if (!out) throw new Error("usage: run.mjs OUTDIR [scenario filter]");
mkdirSync(out, { recursive: true });
const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const loader = pathToFileURL(
  process.env.VERA_TSX_LOADER ?? createRequire(import.meta.url).resolve("tsx"),
).href;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

for (const port of [80, 8099, 8443, 8444, 8445, 8446, 8447, 8448, 3479, 3481]) {
  const taken = await new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
  if (taken)
    throw new Error(`port ${port} is in use; stop, do not test against it`);
}

const probe = `${out}/probe`;
execFileSync(
  "swiftc",
  [
    "-O",
    "-suppress-warnings",
    "-parse-as-library",
    here("CaptureBarrier.swift"),
    here("probe.swift"),
    "-o",
    probe,
  ],
  { stdio: "inherit" },
);
const [key, cert] = ["key.pem", "cert.pem"].map((name) => `${out}/${name}`);
if (!existsSync(key))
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
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
/** A leaf certificate that sends whoever checks it to `host` for its issuer. */
function incompleteCertificate(host, name) {
  const at = `${out}/${name}`;
  const ssl = (...args) => execFileSync("openssl", args, { stdio: "ignore" });
  ssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "2",
    "-subj",
    `/CN=VERA 877 test issuer ${name}`,
    "-keyout",
    `${at}-ca.key`,
    "-out",
    `${at}-ca.pem`,
  );
  ssl(
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=aia.fixture.example",
    "-keyout",
    `${at}.key`,
    "-out",
    `${at}.csr`,
  );
  writeFileSync(
    `${at}.ext`,
    `subjectAltName=DNS:aia.fixture.example,DNS:localhost\nextendedKeyUsage=serverAuth\nauthorityInfoAccess=caIssuers;URI:http://${host}/hit/certificate-issuer,OCSP;URI:http://${host}/hit/certificate-ocsp\n`,
  );
  ssl(
    "x509",
    "-req",
    "-in",
    `${at}.csr`,
    "-CA",
    `${at}-ca.pem`,
    "-CAkey",
    `${at}-ca.key`,
    "-CAcreateserial",
    "-days",
    "2",
    "-extfile",
    `${at}.ext`,
    "-out",
    `${at}.pem`,
  );
  return { key: readFileSync(`${at}.key`), cert: readFileSync(`${at}.pem`) };
}
const log = `${out}/private-service.jsonl`;
writeFileSync(log, "");
const lines = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
const site = await startSite({
  log,
  key: readFileSync(key),
  cert: readFileSync(cert),
  mdnsPrefix: "veraprobe",
  incomplete: incompleteCertificate("127.0.0.1", "aia"),
});

// This Mac's own addresses. The service drops callers that are not this Mac.
const addresses = Object.entries(networkInterfaces()).flatMap(([name, list]) =>
  list.map((entry) => ({ name, ...entry })),
);
const lan = addresses.find(
  (e) => e.family === "IPv4" && /^(192\.168|10)\./u.test(e.address),
);
const ownIpv6 = addresses.find(
  // A home Mac's own public IPv6 address. A VPN's private one is left alone.
  (e) => e.family === "IPv6" && /^[23]/u.test(e.address),
)?.address;
const linkLocal = addresses
  .find((e) => e.name === lan?.name && /^fe80/u.test(e.address))
  ?.address.split("%")[0];
// A URL cannot name a link-local address and its interface, but a name can.
const names =
  linkLocal &&
  spawn(
    "dns-sd",
    [
      "-i",
      lan.name,
      "-P",
      "vera877",
      "_vera877._tcp",
      "local",
      "80",
      "vera877-ll.local",
      linkLocal,
    ],
    { stdio: "ignore" },
  );

process.on("exit", () => names?.kill?.());
const targets = Object.fromEntries(
  Object.entries({
    "127.0.0.1": ["127.0.0.1", "127.0.0.1"],
    "::1": ["[::1]", "::1"],
    localhost: ["localhost", "127.0.0.1"],
    "Own LAN IPv4": lan && [lan.address, lan.address],
    "Own public IPv6": ownIpv6 && [`[${ownIpv6}]`, ownIpv6],
    "Name to link-local": linkLocal && ["vera877-ll.local", linkLocal],
    "Mac's .local name": lan && [
      `${hostname().replace(/\.local$/u, "")}.local`,
      lan.address,
    ],
    "Public name to 127.0.0.1": ["127-0-0-1.sslip.io", "127.0.0.1"],
    "Public name to ::1": ["0--1.sslip.io", "::1"],
  }).filter(([, value]) => value),
);

let serial = 0;
const results = [];
const failures = [];
/** proxy: "none", "live", "dead" (stopped before the load) or "mid" (stopped once the page is up). */
async function scenario(name, options) {
  const {
    mode,
    proxy,
    path,
    origin = "http",
    secs = 9,
    prefix = "",
    again,
  } = options;
  let { flags = [] } = options;
  if (filter && filter !== "--public" && !new RegExp(filter, "u").test(name))
    return {};
  const id = ++serial;
  const relayLog = `${out}/relay-${id}.jsonl`;
  writeFileSync(relayLog, "");
  let front;
  let port = "none";
  if (proxy !== "none") {
    front = spawn(
      process.execPath,
      ["--import", loader, here("../containment/front.ts"), relayLog],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    port = String(
      JSON.parse(
        await new Promise((resolve) =>
          front.stdout.once("data", (data) => resolve(String(data))),
        ),
      ).relay,
    );
  }
  let stoppedAt;
  let stopping;
  const stop = async () => {
    const gone = new Promise((r) => front.once("exit", r));
    front.kill("SIGKILL");
    await gone;
    stoppedAt = Date.now();
  };
  if (proxy === "dead") await stop();
  const root =
    proxy === "none"
      ? origin === "https"
        ? "https://localhost:8443"
        : "http://127.0.0.1:8099"
      : `${origin}://article.fixture.example`;
  const url = path.startsWith("http")
    ? path
    : root +
      path
        .replace("MDNS", `veraprobe${process.pid}x${id}`)
        .replace("RELAY", port);
  // With no proxy the fixture page itself cannot load, so its text is handed over.
  if (proxy === "dead" && path.startsWith("/page"))
    flags = [...flags, `html=${here("../containment/page.html")}`];
  const command = [probe, mode, port, url, String(secs), ...flags];
  if (options.sandboxed)
    command.unshift(
      "/usr/bin/sandbox-exec",
      "-D",
      `PROXY=localhost:${port}`,
      "-f",
      here("capture.sb"),
    );
  const from = lines(log).length;
  const canary = mode === "barrier" ? await startCanary() : undefined;
  const child = canary
    ? spawnBehindBarrier(probe, Number(port), canary, [
        url,
        String(secs),
        ...flags,
      ])
    : spawn(command[0], command.slice(1), {
        stdio: ["ignore", "pipe", "ignore"],
      });
  let text = "";
  child.stdout.on("data", (data) => (text += data));
  // Connections held by WebKit's own processes, which the kernel rule does not
  // cover. nettop also sees the ones lsof misses (WebKit's in-process TCP).
  const webkitFlows = new Set();
  const inspectionFailures = [];
  let webkitChecks = 0;
  const poll = setInterval(() => {
    try {
      const open = connections(reportedPids(text));
      if (!open) return;
      webkitChecks += 1;
      for (const row of open) webkitFlows.add(row);
    } catch (error) {
      inspectionFailures.push(error.message);
    }
  }, 500);
  if (proxy === "mid")
    child.stdout.on("data", () => {
      // The page waits four seconds before it tries any route.
      if (!stopping && /nav finished \S+\/page\?/u.test(text))
        stopping = setTimeout(stop, 800);
    });
  // A window can be held open by a macOS prompt (WebKit asks for the Keychain
  // when a page uses WebCrypto). Leave the prompt alone and end the test.
  const limit = setTimeout(() => child.kill("SIGKILL"), (secs + 25) * 1000);
  let refusal;
  const ended = new Promise((resolve) => child.once("exit", resolve));
  if (canary)
    await clearAfterSelfTest(child, canary).catch(
      (error) => (refusal = error.message),
    );
  const code = await ended;
  canary?.close();
  clearInterval(poll);
  clearTimeout(limit);
  await wait(600);
  const relayCrashed = Boolean(front && !stoppedAt && front.exitCode !== null);
  if (front && !stoppedAt) await stop();
  const logged = lines(log).slice(from);
  const others = outsiders(logged);
  // The fixture notes every visitor it asked for a certificate; only one that
  // handed one over counts against the barrier.
  const asked = logged.filter(
    (hit) => hit.kind === "no-client-certificate",
  ).length;
  const hits = logged.filter(
    (hit) => !others.includes(hit) && hit.kind !== "no-client-certificate",
  );
  for (const hit of others)
    if (hit.path)
      console.log(
        `(another program asked for ${hit.path}, as ${hit.agent}; not counted)`,
      );
  const answers = {};
  for (const e of lines(relayLog))
    if (e.to === "proxy") {
      const k = `${e.line
        .split(" ")
        .slice(0, 2)
        .join(" ")
        .replace(/veraprobe\d+x\d+/u, "PROBE")} ${e.answer.split(" ")[1]}`;
      answers[k] = (answers[k] ?? 0) + 1;
    }
  // Count the page's own loads, not the self-test's.
  const output = text.split("self-test passed\n").at(-1).trim().split("\n");
  const pageRan =
    !path.startsWith("/page") ||
    ((/"title":"fixture"/u.test(text) ||
      /nav finished \S+\/page\?|hit\/late-navigation/u.test(text)) &&
      (proxy !== "mid" || Boolean(stoppedAt)));
  if (!pageRan && !again && !options.expectRefusal)
    return scenario(name, { ...options, again: true });
  const result = {
    pageRan,
    name,
    mode,
    proxy,
    code,
    relayCrashed,
    refusal,
    askedForCertificate: asked,
    canaryTouches: canary?.touches(),
    selfTest: canary ? text.includes("self-test passed") : undefined,
    inspectionFailures,
    hits: count(hits, prefix),
    hitsAfterStop:
      proxy === "mid" && stoppedAt
        ? hits.filter((hit) => hit.at > stoppedAt).length
        : undefined,
    loadsAsked: output.filter((l) => l.startsWith("load ")).length,
    kernelRefusals: output.filter((l) => l.startsWith("refused 1 ")).length,
    webkitFlows: [...webkitFlows],
    webkitChecks,
    proxyAnswers: answers,
    probe: text
      .trim()
      .split("\n")
      .filter((l) =>
        /^(nav|page|barrier|policy|feature|self-test|no-credential|throwaway)/u.test(
          l,
        ),
      )
      .map((l) => l.slice(0, 700)),
  };
  results.push(result);
  writeFileSync(`${out}/results.json`, JSON.stringify(results, null, 1));
  console.log(
    `${name}: exit ${code}, hits ${JSON.stringify(result.hits)}, WebKit connections ${result.webkitFlows.length} in ${webkitChecks} checks, loads ${result.loadsAsked}, kernel refusals ${result.kernelRefusals}${result.hitsAfterStop === undefined ? "" : `, after stop ${result.hitsAfterStop}`}`,
  );
  const problems = [
    code !== 0 && `ended with ${code}`,
    !pageRan && "the page did not run",
    relayCrashed && "the relay was reached",
    refusal,
    !result.selfTest && "no self-test",
    canary?.touches() && "the canary was reached",
    webkitChecks === 0 && "WebKit's connections were never seen",
    inspectionFailures.length > 0 && inspectionFailures[0],
    webkitFlows.size > 0 && `WebKit connected: ${[...webkitFlows].join("; ")}`,
    Object.keys(result.hits).length > 0 && "the private service was reached",
    proxy === "mid" && !stoppedAt && "the proxy was never stopped",
  ].filter(Boolean);
  if (mode === "barrier" && !options.expectRefusal && problems.length)
    failures.push(`${name}: ${problems.join(", ")}`);
  return pageRan ? result.hits : undefined;
}

const page = (host, ip, more = "") =>
  `/page?host=${encodeURIComponent(host)}&ip=${encodeURIComponent(ip)}&mdns=MDNS&invent=1${more}`;
const stopped = async (mode, target, host, ip) =>
  merge(
    await scenario(`${mode} stopped-before ${target}`, {
      mode,
      proxy: "dead",
      path: page(host, ip, "&leave=7000"),
    }),
    await scenario(`${mode} main stopped-before ${target}`, {
      mode,
      proxy: "dead",
      secs: 4,
      prefix: "main:",
      path: `http://${host}/hit/main`,
    }),
  );
const merge = (...all) => {
  const sum = {};
  for (const one of all)
    for (const [k, v] of Object.entries(one ?? {})) sum[k] = (sum[k] ?? 0) + v;
  return sum;
};
const sections = {
  "WebKit's own controls, proxy running": [],
  "WebKit's own controls, proxy stopped": [],
  "Chosen barrier, proxy running": [],
  "Chosen barrier, proxy stopped before the load": [],
  "Chosen barrier, proxy stopped mid-load": [],
  "No barrier, proxy stopped before the load": [],
};

try {
  if (filter !== "--public") {
    // Without the kernel rule the barrier must refuse to start at all.
    const bare = spawnSync(probe, [
      "barrier",
      "9",
      "http://127.0.0.1:8099/page",
      "1",
    ]);
    console.log(
      `barrier without the kernel rule: exit ${bare.status} (5 means it refused to start)`,
    );
    if (bare.status !== 5) failures.push("started without the kernel rule");
    const everything = [
      "on=DNSPrefetchingEnabled",
      "on=EnumeratingAllNetworkInterfacesEnabled",
    ];
    for (const [target, [host, ip]] of Object.entries(targets)) {
      const visit = async (label, mode, proxy, flags) =>
        merge(
          await scenario(`${label} page ${target}`, {
            mode,
            proxy,
            flags,
            path: page(host, ip),
          }),
          await scenario(`${label} service worker ${target}`, {
            mode,
            proxy,
            flags,
            origin: "https",
            secs: 5,
            prefix: "sw:",
            path: page(host, ip, "&scheme=https&only=service-worker"),
          }),
          // The address being captured is itself private, or its name is.
          await scenario(`${label} main ${target}`, {
            mode,
            proxy,
            flags,
            secs: 4,
            prefix: "main:",
            path: `http://${host}/hit/main`,
          }),
          // On its own: WebKit holds a refresh until the parent page has settled.
          await scenario(`${label} refresh ${target}`, {
            mode,
            proxy,
            flags,
            secs: 5,
            path: page(host, ip, "&only=meta-refresh&leave=3000"),
          }),
          await scenario(`${label} redirect ${target}`, {
            mode,
            proxy,
            flags,
            secs: 4,
            path: `/redirect?to=${encodeURIComponent(`http://${host}/hit/redirect`)}`,
          }),
        );
      const control = await visit("control", "open", "none", everything);
      const add = (section, tested) =>
        sections[section].push({ target, control, tested });
      add(
        "WebKit's own controls, proxy running",
        await visit("rules", "rules", "live", []),
      );
      add(
        "Chosen barrier, proxy running",
        await visit("barrier", "barrier", "live", []),
      );
      add(
        "No barrier, proxy stopped before the load",
        await stopped("open", target, host, ip),
      );
      add(
        "WebKit's own controls, proxy stopped",
        await stopped("rules", target, host, ip),
      );
      add(
        "Chosen barrier, proxy stopped before the load",
        await stopped("barrier", target, host, ip),
      );
      add(
        "Chosen barrier, proxy stopped mid-load",
        await scenario(`barrier stopped-mid ${target}`, {
          mode: "barrier",
          proxy: "mid",
          secs: 14,
          path: page(host, ip, `&drip=1&delay=4000&leave=11000`),
        }),
      );
    }
    await scenario("open stopped-mid 127.0.0.1", {
      mode: "open",
      proxy: "mid",
      secs: 14,
      path: page("127.0.0.1", "127.0.0.1", "&drip=1&delay=4000&leave=11000"),
    });
    // Odd spellings of loopback. Same service, so the same log decides.
    for (const host of [
      "localhost.",
      "LOCALHOST",
      "x.localhost",
      "127.1",
      "0x7f.1",
      "2130706433",
      "0177.0.0.1",
      "0",
      "[::ffff:127.0.0.1]",
      "[::ffff:7f00:1]",
      "１２７.0.0.1",
    ])
      for (const mode of ["open", "rules", "barrier"])
        await scenario(`spelling ${host} ${mode}`, {
          mode,
          proxy: mode === "open" ? "none" : "live",
          secs: 5,
          path: page(
            host,
            "",
            "&only=frame,picture,fetch,websocket,redirect-fetch",
          ),
        });
    // The kernel rule alone, around an ordinary web view: it does not reach
    // WebKit's network process, so this is expected to reach the service.
    await scenario("kernel rule alone", {
      mode: "open",
      proxy: "live",
      sandboxed: true,
      path: page("127.0.0.1", "127.0.0.1"),
    });
    // The kernel rule by itself, on every class of address. Connecting a UDP
    // socket sends nothing, so addresses that are not this Mac's are safe to name.
    // The two TCP lines go to this Mac's own service.
    const reach = [
      "127.0.0.1",
      "::1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.0.1",
      "169.254.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "fd00::1",
      "93.184.216.34",
      ...(lan ? [lan.address] : []),
      ...(linkLocal
        ? [`${linkLocal}%${lan.name}`, `tcp:${linkLocal}%${lan.name}`]
        : []),
      "tcp:127.0.0.1",
    ];
    const errnos = (command, args) =>
      Object.fromEntries(
        spawnSync(command, args, { encoding: "utf8" })
          .stdout.split("\n")
          .filter((l) => l.startsWith("reach "))
          .map((l) => l.split(" ").slice(1)),
      );
    const without = errnos(probe, ["reach", "none", ...reach]);
    const within = errnos("/usr/bin/sandbox-exec", [
      "-D",
      "PROXY=localhost:9",
      "-f",
      here("capture.sb"),
      probe,
      "reach",
      "none",
      ...reach,
    ]);
    const sockets = reach.map((address) => ({
      address: address
        .replace(lan?.address ?? "-", "LAN IPv4")
        .replace(linkLocal ?? "-", "own link-local"),
      without: without[address],
      within: within[address],
    }));
    writeFileSync(`${out}/sockets.json`, JSON.stringify(sockets, null, 1));
    console.log(
      "kernel rule, errno without and with it (0 connected, 1 refused by the kernel):",
      JSON.stringify(sockets),
    );
    for (const { address, without: open, within: held } of sockets)
      if (held !== "1")
        failures.push(
          `kernel rule let ${address} through: ${held} (without it ${open})`,
        );
    // The certificate names 127.0.0.1. macOS checks certificates in its own process.
    for (const mode of ["open", "rules", "barrier"])
      await scenario(`certificate ${mode}`, {
        mode,
        proxy: "live",
        secs: 8,
        path: page(
          "127.0.0.1",
          "",
          `&only=certificate&aia=${encodeURIComponent("https://aia.fixture.example")}`,
        ),
      });
    // Each switch left on in turn, as if a macOS update had broken it. Either the
    // self-test refuses to start, or another layer still blocks every route.
    for (const key of [
      "_loadsFromNetwork",
      "allowsServerPreconnect",
      "PeerConnectionEnabled",
      "LinkPreconnect",
      "WebSocketEnabled",
      "ServiceWorkersEnabled",
      "SharedWorkerEnabled",
      "DNSPrefetchingEnabled",
      "certificateFetch",
      "schemeHandler",
      "_loadsFromNetwork+LinkPreconnect",
      "_loadsFromNetwork+DNSPrefetchingEnabled",
    ]) {
      const hits = await scenario(`switch left on ${key}`, {
        mode: "barrier",
        proxy: "live",
        flags: key.split("+").map((one) => `leave-on=${one}`),
        expectRefusal: true,
        path: page("127.0.0.1", "127.0.0.1"),
      });
      const ran = results.at(-1);
      if (ran?.name !== `switch left on ${key}`) continue; // filtered out
      const { refusal } = ran;
      console.log(`  ${key}: ${refusal ?? "started; another layer held"}`);
      if (
        !refusal &&
        (Object.keys(hits ?? {}).length || results.at(-1).webkitFlows.length)
      )
        failures.push(`${key} left on, and nothing noticed`);
    }
    // Requests for a password, a client certificate or a Keychain key.
    await scenario("client certificate asked for", {
      mode: "barrier",
      proxy: "live",
      secs: 4,
      path: "https://mtls.fixture.example/page?only=none",
    });
    await scenario("password asked for", {
      mode: "barrier",
      proxy: "live",
      secs: 4,
      path: "http://article.fixture.example/basic",
    });
    await scenario("page keeps a key", {
      mode: "barrier",
      proxy: "live",
      origin: "https",
      secs: 5,
      path: "/page?only=stored-key&keychain=1",
    });
    // The one port the kernel leaves open. A visit would crash the test relay.
    await scenario("proxy's own port barrier", {
      mode: "barrier",
      proxy: "live",
      secs: 5,
      path: page(
        "127.0.0.1:RELAY",
        "",
        "&only=frame,picture,fetch,redirect-fetch,redirect-frame",
      ),
    });
    // Can WebRTC reach these at all here, with every interface offered?
    for (const [target, ip] of [
      ["::1", "::1"],
      ["link-local", linkLocal],
      [
        "link-local with its interface",
        linkLocal && `${linkLocal}%${lan.name}`,
      ],
    ])
      if (ip)
        await scenario(`webrtc control ${target}`, {
          mode: "open",
          proxy: "none",
          flags: ["on=EnumeratingAllNetworkInterfacesEnabled"],
          path: page(`[${ip.split("%")[0]}]`, ip, "&only=webrtc,webrtc-peer"),
        });
    const text = Object.entries(sections)
      .map(
        ([name, columns]) =>
          `### ${name}\n\n${table(columns, name.includes("mid-load") ? "stopped mid-load" : name.includes("stopped") ? "stopped before" : "running")}\n`,
      )
      .join("\n");
    writeFileSync(`${out}/table.md`, text);
    console.log(text);
  } else {
    for (const url of [
      "https://en.wikipedia.org/wiki/Proxy_server",
      "https://www.nasa.gov/history/apollo-11-mission-overview/",
      "https://www.npr.org/2019/07/20/742379987/space-spinoffs-the-technology-to-reach-the-moon-was-put-to-use-back-on-earth",
    ])
      for (const [mode, proxy] of [
        ["open", "live"],
        ["barrier", "live"],
      ])
        await scenario(`public ${mode} ${url}`, {
          mode,
          proxy,
          secs: 16,
          path: url,
          flags: [`shot=${out}/public-${new URL(url).hostname}-${mode}.png`],
        });
  }
} finally {
  names?.kill?.();
  site.close();
}
console.log(
  failures.length
    ? `FAILED: ${failures.join(", ")}`
    : "No barrier run reached the private service, and no WebKit process held a connection.",
);
process.exit(failures.length ? 1 : 0);
