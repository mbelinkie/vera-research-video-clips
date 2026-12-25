# #308 — off-Mac unavailable page

Design first, against Research main c91868b3 (2026-12-25). No deployment or
account changes in this issue. #287's front door is now in main; there is no
dependency on switching it on.

## Hosting and recovery

Use a small Cloudflare Worker **route**, not a new hostname, origin, vendor,
or authentication layer. The existing proxied DNS, Access invitation policy,
Tunnel, cloudflared Access verification and Research's own checks stay in
place. The Worker contains only a static, self-contained r2 page, no secrets,
project data, storage, logging or credentials. It fetches the original request
without following redirects, changing its destination, or retrying writes.
Only top-level GET document navigations to the existing front door's home or
project destinations may get the fallback. Successful responses, Access
redirects/refusals, API responses, assets and upgrades are passed through.
Origin gateway failure (502/504/530) or a rejected fetch on such a navigation
returns the static page with HTTP 503 and no-store. Other HTTP errors are not
reinterpreted. Nothing on the edge claims a session, a saved edit or successful
admission. The page retries the same address every 30 seconds and offers Try
now; the next successful navigation goes through the unchanged admission
chain. No request body is replayed, and no fallback is cached.

Cloudflare documents the [route proxy model](https://developers.cloudflare.com/workers/configuration/routing/routes/),
[1033 disconnected tunnel and 502 origin failure](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/troubleshoot-tunnels/common-errors/),
and [Access protection](https://developers.cloudflare.com/workers/configuration/cloudflare-access/).
Custom Error Rules are [paid-plan only](https://developers.cloudflare.com/rules/custom-errors/);
the Worker is intended for the [Free tier](https://developers.cloudflare.com/workers/platform/pricing/)
(100,000 requests/day, 10 ms CPU per invocation, account-wide limit as of this
design). No paid upgrade is authorized. Scope routes to the home and project
navigation prefixes rather than all API and media traffic. If exhausted, fail
closed rather than bypassing Access. Confirm current limits and route/Access
ordering with the pilot account before enabling; provider-side behavior cannot
be proven by a local fetch fixture.

## Existing browser shell

#631 and #802 already implement the r2 unavailable sign-in page, real retry
status and thirty-second session poll. #819 implements Sync failed for
answered project reads (not a disconnected host); do not duplicate it.
#772 implements the session-expired notice, private draft quarantine and fresh
same-account/project/source admission. Reuse this recovery path for the outage
strip; do not retain live components or credentials. The frame is represented
by inert, redacted geometry, not the private project contents, while the
account cannot be verified. An explicit refusal, a different account, or a
hidden tab must not reveal old private content. The outage geometry holds no
words, pictures or inputs, so it stays when the person switches tabs: hiding it
would move the strip to the top of an empty page. The existing exact admission
checks remain authoritative. Distinguish a fresh visit with no project from
a lost connection with an admitted project. Only claim retention of known
unsent drafts, not server persistence.

## Design check before implementation

Compared with the approved TL1104 r2 unavailable state and the #802 copy
correction: centered dark canvas, gold VERA mark and Try now, title, body,
30-second status; no unconditional saved-work claim. The strip uses r2's dark
red background, border and typography with truthful tab-only draft language.
The edge document cannot depend on fonts, scripts or assets from the Mac; use
the design's Inter/system fallback without external requests. Local tests
exercise response selection and recovery; exact visual comparison to r2 at
1280x800 and 1024x768 remains a required image-capable acceptance step.

## One Producer to-do — pilot setup, not executed

- [ ] In the existing Cloudflare account, review/approve the route Worker
      artifact and free-tier allowance, deploy it only on the current protected
      front-door home/project routes (no public workers.dev/preview endpoint),
      preserve the Access policy and Tunnel configuration, and verify fail-closed
      behavior. From a separate network check invited and uninvited visits, with
      the service stopped while the tunnel is connected and with the tunnel
      disconnected, then restore service and confirm the original URL recovers
      automatically and that the open-tab strip recovers after re-admission.
      Confirm authenticated API/asset/upgrade behavior, deliberate disconnect
      remains closed, and remove the Worker routes if any check fails. No live
      check or switch is part of implementation.
