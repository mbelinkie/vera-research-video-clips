# Experimental capture proxy (#873)

This is a developer-only prototype, not a production capture engine or a security boundary. The provider shares address admission and peer checks with `PublicEgressGuard`, binds to loopback, and has an absolute session deadline and connection/byte budgets. Plain HTTP is restricted to anonymous GET/HEAD. HTTPS uses a pinned TCP tunnel: encrypted HTTP requests, paths, credentials and per-request counts inside that tunnel are not observable here. The proxy connection limit counts admissions, not encrypted HTTP requests. Buffered HTTP responses are limited per admission and checked against the cumulative forwarding budget before returning them; concurrent buffering is not a hard aggregate network-byte cap.

Apple's [HTTP CONNECT configuration](<https://developer.apple.com/documentation/network/proxyconfiguration/init(httpconnectproxy:tlsoptions:)>) is available on macOS 14+ and handles TCP only. [Data store proxy configurations](https://developer.apple.com/documentation/webkit/wkwebsitedatastore/proxyconfigurations-cdc1) and [disabled failover](https://developer.apple.com/documentation/network/proxyconfiguration/allowfailover) are configuration inputs, not independent evidence of comprehensive containment.

The Swift public-only smoke uses a fresh non-persistent store, disables failover, and navigates to `https://example.com/`. It does not establish that the connection was proxied or that other network paths are contained. The source is uncompiled on Linux. A native macOS compile of the Swift source at `8bceb67809433c5317962e164db9b8db86d5cd33` succeeded with `swiftc -parse-as-library scripts/page-capture-proxy/public-smoke.swift -o <output>` (exit 0); the SDK emitted actor-isolation warnings for the navigation delegate. This is compile evidence only. Do not run the prototype on arbitrary pages or integrate it into product capture.

Linux unit tests use injected DNS/transport and a loopback listener; they make no upstream network requests. The Swift smoke and native containment verdict are not covered by those tests.

## Independent Mac observations — December 24, 2026

[Claude's runtime report and high-risk review on #873](https://github.com/mbelinkie/vera-research-video-clips/issues/873#issuecomment-8027688857) supersede the earlier absence of runtime observations. These are reported results, not a rerun on the current branch:

- Ordinary public HTTPS pages loaded in the reported smoke checks.
- The engine made direct connections to local services despite the configured proxy and disabled failover. Additional engine-level mitigations did not establish complete containment.
- The independent review remains BLOCK: ordinary HTTP page loading fails, slow readers may receive truncated replies, and the tunnel path lacks ordinary automated regression coverage.

**Acceptance verdict: not safe alone; keep #868 gated.** A separate enforced default-deny network boundary and independent acceptance of that boundary are required before production integration. Successful public-page loading and compile/unit-test results are not evidence that private destinations are unreachable. The three review findings remain open on this retained branch.

## Second barrier (#877)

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
