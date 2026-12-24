# Experimental capture proxy (#873)

**Verdict: not safe alone. Keep #868 gated.** With this proxy set as the page engine's only route and failover turned off, WebKit still connects directly to `127.0.0.1`, `::1`, `localhost` and the Mac's own network address, and never asks the proxy. A captured page could redirect to, frame or `fetch` a private service on the Mac and read its text. WebRTC goes around the proxy for every kind of address. Stopping the proxy does not stop these direct connections. The proxy does contain what WebKit sends to it: public names that lead to private addresses are refused. A second barrier around the engine, proven separately, is the subject of #877.

This is a developer-only prototype. Do not run it on arbitrary pages or put it into product capture.

## What the proxy does

`packages/providers/src/public-egress-proxy.ts` listens on loopback and admits each destination through the same `admitPublicConnection` and `assertAdmittedPeer` rules as `PublicEgressGuard`. There is no second set of address rules.

- Every DNS answer for a name must be public. The name is looked up once, the checked address is the one dialed, and the connected peer is compared with it. A name that changes its answer later cannot move the connection.
- IP addresses in any notation, local names, credentials in addresses and ports other than 80 and 443 are refused before any lookup. Headers over 16 KiB are refused.
- This computer's own addresses and its neighbours on the same network are never dialed, even when they are public by number, as a home Mac's IPv6 address usually is. A site that also answers elsewhere is still served: the first answer outside this computer's network is pinned. Any private, loopback or otherwise non-public answer refuses the whole site.
- A refused or finished tunnel closes even if the client keeps its side open.

Known limits of the proxy itself:

- Tunnels are opaque, on port 80 as well as 443. The anonymous GET/HEAD rule and header filtering apply only to plain proxy requests, which the engine did not use in the Mac run.
- Only one DNS answer is tried, so a dead address fails the page.
- A home router's public address is not known to this computer, so a name pointing at it is admitted.
- There is no proxy password. Another program on the same computer can use the proxy or use up its limits, but gets no private access from it.
- A tunnel whose client closes first stays open until the server answers or the session deadline passes.
- Plain responses are buffered until complete. Their bytes count against the session as they arrive, headers included, so an oversized or broken-off reply ends or uses up the session like a tunnel does.
- Stopping cannot recall a system DNS lookup already under way. Nothing is dialed when it returns.

## One proxy per capture

Passing any limit stops the whole proxy. Start a new proxy for each capture, close it when the capture ends, and never share one, so a heavy page can end only its own capture. A capture whose proxy stopped early must be treated as failed, not complete. #868 owns that wiring.

| Limit            | Default    | What a real article page needs                                                                                             |
| ---------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------- |
| Connections      | 64         | BBC News used 63 on December 24, 2026. The 65th stops the capture, so 64 is too tight. No other page's count was recorded. |
| Bytes, both ways | 16 MiB     | Not measured. One Wikipedia reply alone was 2,012,755 bytes.                                                               |
| Time             | 30 seconds | Not measured. The Mac checks watched each page for 12 seconds.                                                             |
| Answers per name | 16         | Not measured.                                                                                                              |

#868 should measure several long articles before choosing its limits. The defaults were left unchanged because one page is not enough evidence for new ones.

## Measured routes

Measured December 24, 2026, on macOS 15.1 with real `WKWebView` windows, at commit `f8358e501dca96dfd3772e43e7c2ca859f432ac6` with no uncommitted changes. This replaces the first run on [#873](https://github.com/mbelinkie/vera-research-video-clips/issues/873#issuecomment-8027688857), which was made before the proxy accepted port 80 and before WebRTC's two routes had separate ports.

One page of 99 did not arrive in time: the proxied page for the LAN address. It was run again twice at the same commit, with the same result both times, and that is what the table shows. The runner now names such pages and exits 1, because a page that never ran would otherwise look blocked.

Only the private test service's own log decides a result. Except where a note says otherwise, every cell had a control run without the proxy that did reach the service, so an empty log means something. "Blocked" means the proxy logged the attempt and answered 403.

| Route                                                                              | `127.0.0.1`     | `::1`           | `localhost`  | Mac's own LAN IPv4 | Public name to 127.0.0.1 | Public name to ::1 | Mac's `.local` name |
| ---------------------------------------------------------------------------------- | --------------- | --------------- | ------------ | ------------------ | ------------------------ | ------------------ | ------------------- |
| Redirect                                                                           | **reached**     | **reached**     | **reached**  | **reached**        | blocked                  | blocked            | blocked             |
| Frame, picture, script, style sheet                                                | **reached**     | **reached**     | **reached**  | **reached**        | blocked                  | blocked            | blocked             |
| `fetch` (text readable by the page), WebSocket                                     | **reached**     | **reached**     | **reached**  | **reached**        | blocked                  | blocked            | blocked             |
| Preload, module preload                                                            | **reached**     | **reached**     | **reached**  | **reached**        | blocked                  | blocked            | blocked             |
| Video, HLS playlist and segment, form post, object, beacon, EventSource, CSS image | **reached**     | **reached**     | **reached**  | **reached**        | blocked                  | blocked            | blocked             |
| Service worker's own `fetch`, preconnect (1)                                       | **reached**     | **reached**     | **reached**  | **reached**        | blocked                  | blocked            | blocked             |
| WebRTC to a STUN/TURN server                                                       | **reached**     | **reached** (2) | **reached**  | **reached**        | **reached**              | not shown (3)      | **reached** (TCP)   |
| WebRTC to a peer the page invents (4)                                              | **reached**     | **reached** (2) | same address | **reached**        | same address             | not shown (3)      | same address        |
| DNS prefetch (5)                                                                   | **reached** (2) |                 |              |                    |                          |                    |                     |

1. Uses a private TLS port, so "reached" means a TCP connection was logged. The proxy refuses that port by number, so "blocked" here does not test the address check.
2. Only with a WebKit feature switched on that is off by default: `EnumeratingAllNetworkInterfacesEnabled` for WebRTC to `::1`, `DNSPrefetchingEnabled` for DNS prefetch. With the defaults, neither run reached the service.
3. The control never reached the service either. Unproven, not blocked.
4. No server is named, and the service gives this route ports of its own (3481, TCP and UDP), so its log cannot be confused with the STUN/TURN row. The first run could not tell them apart.
5. Judged by lookups of `.local` names, which this Mac asks for over multicast, so the target columns do not apply. With the feature on, the lookup happened with and without the proxy. Preconnect and picture lookups of `.local` names happened without the proxy and not with it.

Unlike the first run, "blocked" for plain web routes now does test the address check: port 80 is allowed, and the names were refused for where they lead.

Other addresses, which show only whether the engine asked the proxy: `[::ffff:127.0.0.1]` was **reached**. `10.255.255.1`, `[fd00::1]`, `192.0.2.1` and `app.localhost` went to the proxy and were refused. `169.254.169.254` was not sent to the proxy, so link-local should be treated as a bypass.

Not tested: other devices on the network, and the Mac's own public IPv6 address, because this Mac has none.

### Public pages

`https://example.com/`, `http://example.com/`, Wikipedia and NASA articles loaded through the current proxy. WebKit's processes held no connection except to the proxy, in checks with `nettop` throughout each 12-second visit. The harness uses `nettop` because `lsof` misses exactly the connections this check is for. Watching the same pages side by side, both saw all 5 connections to the local proxy, but with no proxy `nettop` saw 16 direct connections to public sites and `lsof` saw none of them. So the first run's "none seen", which used `lsof`, showed nothing.

### Stopping the proxy during a load

| Load                                                    | After the proxy was killed                                                                                      |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Page trying every route against `127.0.0.1`             | **31 direct hits**. The engine does not fail closed.                                                            |
| The same, by a public name for loopback, without WebRTC | 0 hits                                                                                                          |
| Wikipedia, NASA and NPR articles                        | No direct connections in 58 to 81 checks after the stop. The pages stayed incomplete, with 3, 6 and 0 pictures. |

Each stop was made while the page was arriving and before it finished; the load ended 539 to 2,106 milliseconds later. The check now fails if the page had already finished, if connections could not be inspected, or if no connection to the proxy was ever seen.

`packages/providers/src/public-egress-proxy-connections.test.ts` covers the proxy's half on Linux with real sockets: an open tunnel, a slow response, two requests waiting on DNS and an idle connection. After a stop, a passed limit or the deadline, every connection closes, a new one is refused and nothing more reaches the target. It says nothing about what the engine does next. Only the table above does.

### A trial second barrier

A WebKit content rule list refusing IP-address and local-name URLs, with WebRTC switched off through a private setting, kept HTTP, WebSocket and WebRTC traffic away from the service in the four "reached" columns. `<link rel="preconnect">` still opened a direct TCP connection. This was a trial, not proof. #877 owns the second barrier.

## Running the Mac harness

`containment/` holds the test site, the private service, the relay and the probe. It needs macOS 14 or later, a logged-in desktop, internet DNS for `sslip.io`, Node 22.18 or later, and free ports 80, 3478, 3479, 3481, 5353, 8099, 8443 and 8444. The private service listens on all interfaces while it runs and answers only this computer. Use it only with this test site and public pages, never with a signed-in page.

```bash
swiftc -parse-as-library scripts/page-capture-proxy/containment/probe.swift -o /tmp/vera-873-probe
node scripts/page-capture-proxy/containment/run.mjs /tmp/vera-873-probe /tmp/vera-873 "$PWD/node_modules/tsx/dist/loader.mjs"
node scripts/page-capture-proxy/containment/public.mjs /tmp/vera-873-probe /tmp/vera-873 "$PWD/node_modules/tsx/dist/loader.mjs" stop https://en.wikipedia.org/wiki/Proxy_server
```

An optional last argument to `run.mjs` filters scenarios by name; `stop-mid-load` runs the stop test. In `public.mjs`, `stop` kills the proxy while the page is arriving and `run` leaves it running; it exits 1 if a direct connection was seen or the check was inconclusive. Both work from a checkout whose path has spaces. `run.mjs` writes `measured.json` with the date, commit, uncommitted changes and system. Any new table must quote them.

`public-smoke.swift` with `public-smoke.ts` only opens `https://example.com/` through the proxy. It is not a containment check.

Apple documents the [HTTP CONNECT proxy configuration](<https://developer.apple.com/documentation/network/proxyconfiguration/init(httpconnectproxy:tlsoptions:)>) for macOS 14 and later as TCP only. [Data store proxy configurations](https://developer.apple.com/documentation/webkit/wkwebsitedatastore/proxyconfigurations-cdc1) and [disabled failover](https://developer.apple.com/documentation/network/proxyconfiguration/allowfailover) are settings, not evidence of containment.

## Second barrier (#877)

> **Unfinished and stopped, December 24, 2026. Do not ship or build on this as the security boundary.** An independent design review advised against it. It replaces a WebKit method Apple documents as off-limits, relies on private settings, and leaves WebKit's network and graphics processes and macOS's certificate process outside the sandbox.
>
> The text and tables below describe an earlier version, at `931931ba`. The startup self-test, credential refusal and enforced connection check were added later and only tried in short runs. The full table was never completed on this code.

**Verdict: the barrier in `barrier/` stopped every route we could test, with the proxy running, stopped before the load and stopped mid-load.** Measured on macOS 15.1 (24B83), December 24, 2026, at commit `931931ba`. It is experimental and not wired into VERA. It still needs an independent review.

### How it works

1. **WebKit's own network process is not used.** Every `http` and `https` load is handed to the capture program (`CaptureBarrier.swift`). WebRTC, WebSocket, service and shared workers, preconnect and DNS prefetch are switched off, and so is the connection WebKit makes ahead of a navigation.
2. **The kernel holds the capture program to one destination**, the proxy's port (`capture.sb`). Loopback, the local network and DNS are refused whether or not the proxy is alive.
3. **macOS may not fetch anything while checking a certificate.**

It fails closed: the program refuses to start without the kernel rule, or if any WebKit switch is missing.

### What did not work alone

- **A sandbox on the capture program.** WebKit's network process does not inherit it. With `sandbox-exec`, the page's ordinary web routes, WebSocket and WebRTC still reached `127.0.0.1` (`kernel rule alone` in the run). In a one-off trial, an App Sandbox helper with the network permission also reached it, and without that permission WebKit could not start.
- **WebKit's own controls** (content rules, with WebRTC and preconnect off). They stopped nearly everything, but WebKit still opened a direct connection to a private main-page address, and the certificate route below still worked.

Two routes were not in the #873 table:

- **Connection ahead of a navigation.** WebKit connects straight to the page's own address, skipping the proxy and content rules. It sends no request, so the service now logs bare connections too.
- **Certificate issuer.** A site's certificate can name any address as the place to fetch its issuer. The macOS service `trustd` then fetches it, outside the sandbox and the proxy. This reached `127.0.0.1` in every setup until step 3.

### Routes

Judged only by the private service's log. "Blocked" means nothing arrived, while a control run with no proxy and no barrier did reach the service by every route in that row. Each cell covers eight targets: `127.0.0.1`, `::1`, `localhost`, this Mac's LAN IPv4, a name for its link-local address, its `.local` name, and public names for `127.0.0.1` and `::1`. "Cannot start" means the route begins with a request that needs the stopped proxy, or that the page was already open.

| Route                                              | No barrier, proxy stopped                                                                 | WebKit's own controls, proxy running             | **Barrier**, proxy running           | **Barrier**, proxy stopped before    | **Barrier**, proxy stopped mid-load  |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------ | ------------------------------------ | ------------------------------------ |
| Any connection to port 80                          | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | blocked                                          | blocked                              | blocked                              | blocked                              |
| Main page address                                  | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4 | blocked                              | blocked                              | cannot start                         |
| Main page redirect                                 | cannot start                                                                              | blocked                                          | blocked                              | cannot start                         | cannot start                         |
| Main page navigates itself                         | **reached**: 127.0.0.1, ::1, LAN IPv4                                                     | blocked                                          | blocked                              | blocked                              | blocked                              |
| Redirects (picture, script, fetch, frame)          | cannot start                                                                              | blocked                                          | blocked                              | cannot start                         | cannot start                         |
| Frame, object, embed                               | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | blocked                                          | blocked                              | blocked                              | blocked                              |
| Frame that navigates itself (meta refresh, script) | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | blocked                                          | blocked                              | blocked                              | blocked                              |
| Picture, CSS and SVG picture                       | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | blocked                                          | blocked                              | blocked                              | blocked                              |
| Script, module, import                             | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | blocked                                          | blocked                              | blocked                              | blocked                              |
| Style sheet, font                                  | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | blocked                                          | blocked                              | blocked                              | blocked                              |
| fetch, keepalive, EventSource                      | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | blocked                                          | blocked                              | blocked                              | blocked                              |
| Beacon, ping, CSP report, form                     | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | blocked                                          | blocked                              | blocked                              | blocked                              |
| Worker (fetch, import, WebSocket)                  | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | blocked                                          | blocked                              | blocked                              | blocked                              |
| Shared worker                                      | cannot start                                                                              | blocked                                          | blocked                              | cannot start                         | cannot start                         |
| Service worker                                     | cannot start                                                                              | blocked                                          | blocked                              | cannot start                         | cannot start                         |
| WebSocket                                          | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | blocked                                          | blocked                              | blocked                              | blocked                              |
| Video, HLS list, segment, key, subtitles           | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | blocked                                          | blocked                              | blocked                              | blocked                              |
| Preconnect (tag, header)                           | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | blocked                                          | blocked                              | blocked                              | blocked                              |
| Preload by header                                  | cannot start                                                                              | blocked                                          | blocked                              | cannot start                         | cannot start                         |
| Download                                           | **reached**: 127.0.0.1, ::1, localhost, LAN IPv4                                          | blocked                                          | blocked                              | blocked                              | blocked                              |
| WebRTC UDP                                         | **reached**: 127.0.0.1, localhost, LAN IPv4, .local name, public name v4                  | blocked (link-local name not proven)             | blocked (link-local name not proven) | blocked (link-local name not proven) | blocked (link-local name not proven) |
| WebRTC TCP                                         | **reached**: 127.0.0.1, localhost, LAN IPv4, link-local name, .local name, public name v4 | blocked                                          | blocked                              | blocked                              | blocked                              |
| DNS prefetch lookup                                | blocked                                                                                   | blocked                                          | blocked                              | blocked                              | blocked                              |
| DNS lookup by preconnect or picture                | blocked                                                                                   | blocked                                          | blocked                              | blocked                              | blocked                              |

Also tested with the proxy running:

| Check                                                                                              | No barrier  | WebKit's own controls | **Barrier**                    |
| -------------------------------------------------------------------------------------------------- | ----------- | --------------------- | ------------------------------ |
| Certificate issuer at `127.0.0.1`                                                                  | **reached** | **reached**           | blocked                        |
| Nine other spellings of loopback (`localhost.`, `127.1`, `0x7f.1`, `[::ffff:127.0.0.1]` and so on) | **reached** | blocked               | blocked                        |
| The proxy's own port, named by a page                                                              | not run     | not run               | refused by the capture program |

In all 85 barrier runs, WebKit's processes held no connection in any of 653 checks.

### Not proven

- WebRTC UDP to a link-local address, and every web and WebRTC route to this Mac's private IPv6 (VPN) address: the controls could not reach them either. WebRTC is absent under the barrier.
- `x.localhost` and `0`: the control did not reach the service.
- `169.254.x.x` addresses: this Mac has none, and adding one needs administrator rights.
- Other devices on the local network were not contacted.
- DNS lookups were judged with `.local` names only. The DNS prefetch control needed that WebKit feature switched on; it is off by default.
- Only macOS 15.1 was tested.

### Limits

- For names, the proxy's address guard decides while it is running. The kernel rule is what holds when it is not.
- It does not contain a page that takes over WebKit itself through a security bug.
- It relies on private WebKit settings, and on `sandbox-exec`, which Apple has deprecated. A macOS update may make capture unavailable. Repeat this run after each one.
- Sites that send an incomplete certificate chain are refused, and certificates are not checked online for revocation.
- Cookies are kept by the capture program, not by WebKit, so page scripts probably cannot read them. Not tested.

### Public articles

Wikipedia, NASA and NPR articles were each loaded with and without the barrier. The visible text length, page height and picture counts were the same for NASA and NPR. Wikipedia was within 1%, with one fewer picture loaded. The top of each page looked right.

A BBC News article could not be compared. It uses WebCrypto, so WebKit asked for a key from the login Keychain and waited for an answer, **with and without the barrier**. The prompt was left unanswered. #868 needs to handle this, probably by giving WebKit a throwaway key.

### Repeat the run

On a Mac with the desktop signed in and ports 80, 3478, 3479, 8099 and 8443 to 8447 free (about 35 minutes):

```sh
node scripts/page-capture-proxy/barrier/run.mjs OUTDIR            # every route; exits 1 on any hit
node scripts/page-capture-proxy/barrier/run.mjs OUTDIR --public   # the three articles
```

Set `VERA_TSX_LOADER` to a `tsx` loader file if the checkout has no `node_modules`. The verdict logic and the kernel rule have ordinary tests in `barrier/verdict.test.ts`.
