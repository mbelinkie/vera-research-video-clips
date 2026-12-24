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
