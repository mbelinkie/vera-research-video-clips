# Research Help static hosting (#840, #1320)

**Local preparation only.** This runbook does not authorize release. Help stays
switched off until the Producer approves the actual text (#841) and separately
authorizes publication and the app update. No site, account, DNS, pilot, tunnel,
Worker, Git integration or preview deployment is created by this code.

## Hosting boundary

Use the existing Cloudflare account/vendor from the
[#308 off-Mac plan](../design/308-off-mac-unavailable.md), but a **separate static
Cloudflare Pages Direct Upload site** with its own root HTTPS hostname. Do not
use the protected Research hostname, the Mac tunnel or #308's Worker route.
Help needs no origin, functions, credentials, sign-in, database or private data.
Verify the current account supports the free static option and the proposed
hostname before release. Stop if a new vendor, paid plan or account change is
needed; obtain Producer approval first. No automatic Git builds or previews.

Approved Help is public to anyone with its link. `noindex`, `nofollow` and
`noarchive` in HTML and `X-Robots-Tag` are crawler requests, not access controls.
Do not use `robots.txt` to prevent crawlers from reading these directives. Never
upload placeholder text, fixture text, Authoring Help, project data or secrets,
even to a preview hostname.

## Prepare the bundle (local, no provider access)

1. Use a clean checkout of the reviewed commit already on `main`, locked
   dependencies and supported Node version. Record the full SHA. Confirm the
   exact text and its status against #841; never promote text merely to obtain
   a build. Confirm the separately approved Help root URL and optional public
   VERA return URL (no credentials, query or fragment).
2. Before approval, verify the off behavior only:

   ```sh
   env -u VITE_RESEARCH_HELP npm run build:help:hosting
   test ! -e dist/help-hosting
   VITE_RESEARCH_HELP=off npm run build:help:hosting
   test ! -e dist/help-hosting
   env -u VITE_RESEARCH_HELP npm run build:help
   test ! -e dist/help
   ```

3. **Only with approved text and release authorization**, prepare a local upload
   directory using the actual approved URLs (these are examples, not real
   destinations):

   ```sh
   VITE_RESEARCH_HELP=https://help.example/ npm run build:help:hosting -- https://vera.example/
   ```

   Omit the argument if no Open VERA link is wanted. The command must report a
   positive public article count and create `dist/help-hosting`. If it is off,
   there are no approved Research pages, or the build fails, do not upload. A
   successful build replaces the dedicated directory; stale and partial builds
   are removed. This command does not publish or enable the app. The generic
   `npm run build:help` writes `dist/help`, which is not the hosting upload.

4. Inspect **only** `dist/help-hosting`: home, approved Research article
   directories with `index.html`, `help.js`, `help.css`, `_headers`, `404.html`.
   Review the generated HTML and search bundle against the approved corpus. No
   source Markdown, fixture content, Authoring, source maps, secrets, private
   assets, backend or deployment configuration. Verify every article and home
   have noindex metadata, and `_headers` has the wildcard robots, nosniff,
   no-referrer, CSP and no-store policies. Retain SHA, command, file inventory,
   article count and approval reference as release evidence.

## Local fixture verification (never upload)

`npm run test:help` runs the Help browser suite including a loopback-only
standalone static host, built from synthetic `tests/fixtures/help` via
`tests/help/build-web.ts`. It exercises directory redirects, actual generated
headers, search, direct navigation, the 404 page and excluded content without
VERA. At 1280 × 800 and 1024 × 768, verify reading and search from the
generated files with no Research service, sign-in or remote requests. For an
unknown or withdrawn article, including a nested missing path, verify an HTTP
404 with the robots header and a generic page containing the native
`Back to Help home` link (`href="/"`). With JavaScript disabled, Tab to that
link and press Enter: the same static site's root must return 200 and show Help
home, without a provider or Research address in the link.

For an independent plain-file smoke check, generate the synthetic bundle in a
fresh temporary directory with `node --import tsx tests/help/build-web.ts
<temporary-directory>/site` and serve only that directory with a loopback-bound
static file server. Check home, article reading and search with no VERA service.
An ordinary file server may not implement the `_headers` and custom 404
contract; use the suite's static host for those checks. This is local evidence,
not a Cloudflare or real outage receipt. Run with Help unset for the normal
production build. The test fixture must never be uploaded or exposed outside
loopback.

## Separate authorized release and live checklist

Only the authorized operator, after the approvals above, may use Cloudflare's
Dashboard **Workers & Pages / Direct Upload** to create the separate static
site, upload **only `dist/help-hosting`**, and configure the approved dedicated
hostname (or explicitly approved Pages hostname). Do not upload `dist`, the
repository or a fixture. No CLI login, account change or deployment is needed
for local development. Review every public alias, including the Pages hostname
and any deployment-specific URLs. Current provider instructions:
[Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/),
[headers](https://developers.cloudflare.com/pages/configuration/headers/),
[custom domains](https://developers.cloudflare.com/pages/configuration/custom-domains/),
[limits](https://developers.cloudflare.com/pages/platform/limits/).

Record the release SHA, site and aliases, exact test URLs, statuses, headers,
results, tester and time:

- From a fresh signed-out browser on an outside network, load home and an
  approved article at its directory URL. Verify explicit `index.html` and
  slashless article paths land on the directory URL; preserve feature anchors.
  Search, copy and paste the canonical link, reload, read without JavaScript,
  and verify both 1280 × 800 and 1024 × 768. Check local assets only, no remote
  scripts, cookies or session requirement. Open VERA is optional.
- Use `curl -I` on home, article directory, explicit index, `help.js`,
  `help.css`, unknown and unapproved/withdrawn slugs (including explicit index
  paths). Confirm 200 for served content, canonical redirect for index, real
  404 for missing pages (not SPA fallback), `X-Robots-Tag` on HTML, assets and
  errors, security headers and no-store. Inspect HTML for robots meta and the
  generic 404 without article content. From a nested missing URL, follow the
  root-relative Help home link with JavaScript disabled and confirm the same
  hostname serves Help home with status 200. Check all public aliases; verify
  the approved corpus only and no raw files.
- In a separately authorized maintenance window, with the Mac service/tunnel
  stopped by its operator, use a fresh outside browser to repeat reading,
  search, copy and assets. Open VERA may be unavailable; Help must still work.
  Verify the protected Research routes and APIs remain protected, not public
  through the Help site. Restore service and repeat the Help check. Do not stop
  a live pilot for local development or without maintenance authority.
- Only after successful live checks and separate pilot-update authorization,
  build the app from the approved revision with the same Help root URL and
  approved corpus. Check the panel link opens the matching public article.
  Producer acceptance is still required. Record the deployed revisions.

## Withdrawal and failure

If release checks fail, leave Help off in the app and withdraw the public
site. For later text withdrawal, return the affected file to `placeholder`,
review the change, rebuild from approved main and upload a replacement only
with release authority; if all text is withdrawn or the site must be disabled,
remove/disable the public deployment instead. Unsetting `VITE_RESEARCH_HELP`
and rebuilding removes local output and disables the app on its next approved
update; it **does not revoke a previously uploaded site**. Have the authorized
operator remove or disable all relevant public deployments and aliases,
including historical deployment URLs, and purge provider caches as applicable.
Verify fresh outside requests for withdrawn article URLs and search assets on
all aliases no longer expose the text. If revocation cannot be verified, report
it explicitly and keep the app off. Browser copies and third-party caches may
survive; noindex is not a guarantee of confidentiality. Do not restore an old
bundle containing withdrawn words. Record the withdrawal action and checks.

No live hosting, DNS/account change, real outage or app activation is claimed
by the #840/#1320 code changes.
