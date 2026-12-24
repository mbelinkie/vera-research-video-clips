# Public page reader

`packages/providers/src/public-egress.ts` is a pinned copy of the [Timeline public-page policy at 4472ddeb](https://github.com/mbelinkie/vera-script-to-timeline/blob/4472ddeb1c8b882e6aa1ee318f36ecf551710d8f/packages/public-page-capture/src/policy.ts). Timeline owns the common policy. When updating the pin, compare against the previous upstream revision and retain Research's local hardening:

- Check the absolute request deadline before and after DNS and pass its abort signal to the pinned transport. Resolve absolute DNS names, disable automatic address selection and require certificate verification.
- Require a dotted host name and restrict IPv6 admission to global unicast space outside special and transition ranges. Check the connected peer before consuming the response body. Reject common signed cloud-storage and OAuth query parameters.
- Never dial this computer's own addresses or its neighbours on the same network, even when they are public by number (`isOnOwnNetwork`). Use a name's outside address if it has one.
- Keep the optional `onBodyBytes` hook on the pinned transport, which lets the capture proxy charge bytes as they arrive.
- Keep `admitPublicConnection` and `assertAdmittedPeer` as shared exports. The experimental capture proxy uses them so there is one set of address rules.
- The page and still readers each set their own response and concurrency limits. Research uses one anonymous document request chain with at most five redirects, 1 MiB per response, a 12-second total deadline, and two active chains. The parser does not run JavaScript or load subresources.

The guard tests use injected resolution and transport with no sockets. Run them and the catalog integration fixtures when refreshing the policy. Avoid placing response bytes, DNS traces, raw URLs, or exception details in import receipts or logs.
