# Experimental capture proxy (#873)

**Verdict: not safe alone. Keep #868 gated.** With this proxy set as the page engine's only route and failover turned off, WebKit still connects directly to `127.0.0.1`, `::1`, `localhost` and the Mac's own network address, and never asks the proxy. A captured page could redirect to, frame or `fetch` a private service on the Mac and read its text. WebRTC goes around the proxy for every kind of address. Stopping the proxy does not stop these direct connections. The proxy does contain what WebKit sends to it: public names that lead to private addresses are refused. A second barrier around the engine, proven separately, is the subject of #877.

This is a developer-only prototype. Do not run it on arbitrary pages or put it into product capture.

## What the proxy does

`packages/providers/src/public-egress-proxy.ts` listens on loopback and admits each destination through the same `admitPublicConnection` and `assertAdmittedPeer` rules as `PublicEgressGuard`. There is no second set of address rules.

- Every DNS answer for a name must be public. The name is looked up once, the checked address is the one dialed, and the connected peer is compared with it. A name that changes its answer later cannot move the connection.
- IP addresses in any notation, local names, credentials in addresses and ports other than 80 and 443 are refused before any lookup. Headers over 16 KiB are refused.
- This computer's own addresses and its neighbours on the same network are never dialed, even when they are public by number, as a home Mac's IPv6 address usually is. A name that also has an outside address is reached through that one. A name with no other address is refused.
- Bytes of plain responses are charged as they arrive, so an oversized, broken or simultaneous response cannot slip past the limit.
- A refused or finished tunnel closes even if the client keeps its side open.

Known limits of the proxy itself:

- Tunnels are opaque, on port 80 as well as 443. The anonymous GET/HEAD rule and header filtering apply only to plain proxy requests, which the engine did not use in the Mac run.
- Only the first DNS answer is tried, so a dead first address fails the page.
- A home router's public address is not known to this computer, so a name pointing at it is admitted.
- There is no proxy password. Another program on the same computer can use the proxy or use up its limits, but gets no private access from it.
- A tunnel whose client closes first stays open until the server answers or the session deadline passes.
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

Measured December 24, 2026, on macOS 15.1 with Swift 5.10 and real `WKWebView` windows, at commit `6a275fea24ec5247bce1de7cda3439038dad512b` with the proxy unmodified. Source: [the containment run on #873](https://github.com/mbelinkie/vera-research-video-clips/issues/873#issuecomment-8027688857).

Only the private test service's own log decides a result. Except where a note says otherwise, every cell had a control run without the proxy that did reach the service, so an empty log means something. "Blocked" means the proxy logged the attempt and answered 403.

| Route                                                                                              | `127.0.0.1`   | `::1`         | `localhost`   | Mac's own LAN IPv4 | Public name to 127.0.0.1 | Public name to ::1 | Mac's `.local` name |
| -------------------------------------------------------------------------------------------------- | ------------- | ------------- | ------------- | ------------------ | ------------------------ | ------------------ | ------------------- |
| Redirect                                                                                           | **reached**   | **reached**   | **reached**   | **reached**        | blocked                  | blocked            | blocked (1)         |
| Frame                                                                                              | **reached**   | **reached**   | **reached**   | **reached**        | blocked                  | blocked            | blocked             |
| Picture                                                                                            | **reached**   | **reached**   | **reached**   | **reached**        | blocked                  | blocked            | blocked             |
| Script                                                                                             | **reached**   | **reached**   | **reached**   | **reached**        | blocked                  | blocked            | blocked             |
| Style sheet                                                                                        | **reached**   | **reached**   | **reached**   | **reached**        | blocked                  | blocked            | blocked             |
| `fetch` (text readable by the page)                                                                | **reached**   | **reached**   | **reached**   | **reached**        | blocked                  | blocked            | blocked             |
| WebSocket                                                                                          | **reached**   | **reached**   | **reached**   | **reached**        | blocked                  | blocked            | blocked             |
| Preload, module preload                                                                            | **reached**   | **reached**   | **reached**   | **reached**        | blocked                  | blocked            | blocked             |
| Service worker's own `fetch` (2)                                                                   | **reached**   | **reached**   | **reached**   | **reached**        | blocked                  | blocked            | blocked             |
| WebRTC to a STUN/TURN server                                                                       | **reached**   | not shown (3) | **reached**   | **reached**        | **reached**              | not shown (3)      | **reached** (TCP)   |
| WebRTC to a peer the page invents (4)                                                              | unclear (4)   | not shown (3) | unclear (4)   | unclear (4)        | n/a                      | n/a                | n/a                 |
| DNS prefetch                                                                                       | not shown (5) | not shown (5) | not shown (5) | not shown (5)      | not shown (5)            | not shown (5)      | not shown (5)       |
| Preconnect (2), video, HLS playlist and segment, form post, object, beacon, EventSource, CSS image | **reached**   | **reached**   | **reached**   | **reached**        | blocked                  | blocked            | blocked             |

1. The matching control did not reach the service in its 4 seconds, so this cell rests on the proxy's 403 only.
2. Uses a private TLS port, so "reached" means a TCP connection was logged, not a readable reply.
3. The control never reached the service on `::1` either. This is unproven, not blocked.
4. Traffic arrived, but this run used the same ports for the STUN/TURN servers, so the log cannot show that the invented peer caused it. The harness now gives this route its own ports and no servers. It needs a new Mac run.
5. `<link rel="dns-prefetch">` caused no lookup even without the proxy, so it is unproven. Preconnect and picture lookups of `.local` names were seen by a multicast DNS listener without the proxy and were not seen with it. `<link rel="prefetch">` also never fired.

Other addresses, which show only whether the engine asked the proxy:

- `[::ffff:127.0.0.1]` was **reached**.
- `10.255.255.1`, `[fd00::1]`, `192.0.2.1` and `app.localhost` went to the proxy and were refused.
- `0.0.0.0` failed inside WebKit without asking the proxy.
- `169.254.169.254` was not sent to the proxy and hung. Nothing was listening there, so link-local is unproven and should be treated as a bypass.

Not tested: other devices on the network, and the Mac's own public IPv6 address. The harness now includes the second when the Mac has one.

### Public pages

`example.com`, Wikipedia, `apple.com` and BBC News loaded over HTTPS through the proxy. No direct connection was seen in socket checks every quarter second, but that runner did not separate "no connections" from "could not look", so the absence is weak evidence. Plain `http://` pages could not load at the measured commit.

### Stopping the proxy during a load

| Load                                                    | After the proxy was killed                                                                                                                      |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Page trying every route against `127.0.0.1`             | **31 direct hits** and a successful page navigation. The engine does not fail closed.                                                           |
| The same, by a public name for loopback, without WebRTC | 0 hits. The page load failed.                                                                                                                   |
| Public pages, killed 1.5 seconds after launch           | **Not shown.** No direct connections were seen, but the runner did not check that a load was still in progress or that the socket check worked. |

`public.mjs` now stops the proxy a set time after it first answers the page. It reports "inconclusive" unless a connection was open, the load was unfinished and the sockets were inspected before and after. No Mac result exists from this version.

`packages/providers/src/public-egress-proxy-connections.test.ts` covers the proxy's half on Linux with real sockets: an open tunnel, a slow response, two requests waiting on DNS and an idle connection. After a stop, a passed limit or the deadline, every connection closes, a new one is refused and nothing more reaches the target. It says nothing about what the engine does next. Only the table above does.

### A trial second barrier

A WebKit content rule list refusing IP-address and local-name URLs, with WebRTC switched off through a private setting (`_setPeerConnectionEnabled:`), kept HTTP, WebSocket and WebRTC traffic away from the service in the four "reached" columns. `<link rel="preconnect">` still opened a direct TCP connection. This was a trial, not proof. #877 owns it.

## What changed since the measured commit

The proxy has changed since `6a275fea`. No Mac run has been made on the current code, so nothing above has been upgraded.

| Change                                                                                      | Results that need measuring again                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Tunnels to port 80 are accepted. Before, every port but 443 was refused by number.          | Every "blocked" cell for a plain HTTP or WebSocket route, and the refused addresses under "Other addresses". Those 403s came from the port or address-format rule, not the address check. Linux tests now show the proxy refusing private answers on both ports, but the engine has not been run against it. Plain `http://` pages also need a first result. |
| A normal server close no longer cuts off a slow reader. Finished and refused tunnels close. | Public pages loading.                                                                                                                                                                                                                                                                                                                                        |
| The computer's own network is refused even when public by number.                           | Public pages loading, to confirm nothing ordinary is refused.                                                                                                                                                                                                                                                                                                |

The harness has also changed. `probe.swift` now prints navigation events as they happen, and that edit has not been compiled on a Mac.

Not affected by the proxy changes: every "reached" cell, WebRTC, and the stop results, because in those the engine never asked the proxy or the proxy was gone. Routes to the private TLS port 8444 are still refused by port number, so those 403s never tested the address check. The Mac run checked refusal of private addresses on port 443 directly.

## Running the Mac harness

`containment/` holds the test site, the private service, the relay and the probe. It needs macOS 14 or later, a logged-in desktop, internet DNS for `sslip.io`, and free ports 80, 3478 to 3481, 5353, 8099, 8443, 8444. The private service listens on all interfaces while it runs and answers only this computer. Use it only with this test site and public pages, never with a signed-in page.

```bash
swiftc -parse-as-library scripts/page-capture-proxy/containment/probe.swift -o /tmp/vera-873-probe
node scripts/page-capture-proxy/containment/run.mjs /tmp/vera-873-probe /tmp/vera-873 "$PWD/node_modules/tsx/dist/loader.mjs"
node scripts/page-capture-proxy/containment/public.mjs /tmp/vera-873-probe /tmp/vera-873 "$PWD/node_modules/tsx/dist/loader.mjs" 300 https://www.bbc.com/news
```

An optional last argument to `run.mjs` filters scenarios by name; `stop-mid-load` runs the stop test. In `public.mjs`, `300` kills the proxy 300 ms after it first answers the page, and `0` leaves it running. An "inconclusive" result proves nothing: use a slower page or a different delay. `run.mjs` writes `measured.json` with the date, commit, uncommitted changes and system. Any new table must quote them.

`public-smoke.swift` with `public-smoke.ts` only opens `https://example.com/` through the proxy. It is not a containment check.

Apple documents the [HTTP CONNECT proxy configuration](<https://developer.apple.com/documentation/network/proxyconfiguration/init(httpconnectproxy:tlsoptions:)>) for macOS 14 and later as TCP only. [Data store proxy configurations](https://developer.apple.com/documentation/webkit/wkwebsitedatastore/proxyconfigurations-cdc1) and [disabled failover](https://developer.apple.com/documentation/network/proxyconfiguration/allowfailover) are settings, not evidence of containment.
