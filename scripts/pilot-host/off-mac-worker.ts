// Deploy only as a route on the existing protected front door, after the
// pilot checks in docs/design/308-off-mac-unavailable.md. No alternate origin.
const retryScript =
  'document.getElementById("try-now").addEventListener("click",()=>location.reload());';

// The page is deliberately self-contained: the Mac may be completely offline.
export const unavailablePage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30">
<title>VERA is unavailable</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:#0f1116;color:#e7e4dd;font-family:Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{min-height:100vh;display:grid;place-items:center;padding:24px}
.card{width:min(440px,100%);display:grid;gap:14px;justify-items:start}
.mark{height:30px;display:inline-flex;align-items:center;padding:0 10px;border:1px solid #4a5260;border-radius:6px;background:#1c2028;font:800 12px/1 Inter,system-ui,sans-serif;letter-spacing:.06em;color:#f4e1b9}
h1{margin:0;font:600 21px/1.3 Inter,system-ui,sans-serif;color:#f2efe8;overflow-wrap:anywhere}
p{margin:0;font:400 14px/1.55 Inter,system-ui,sans-serif;color:#c3c8d0;text-wrap:pretty}
button,a{height:30px;display:inline-flex;align-items:center;padding:0 12px;border:1px solid #d1ad67;border-radius:6px;background:#c49b50;color:#17120a;font:700 12.5px/1 Inter,system-ui,sans-serif;cursor:pointer;text-decoration:none}
:focus-visible{outline:2px solid #c49b50;outline-offset:2px}
.status{font:400 11.5px/1.4 ui-monospace,Menlo,monospace;color:#8d949e}
</style>
</head>
<body>
<main data-signin="1"><div class="card">
<span class="mark" aria-hidden="true">VERA</span>
<h1>VERA is unavailable</h1>
<p>The computer VERA runs on may be asleep or offline. This page checks again by itself, so you can leave it open.</p>
<button id="try-now" type="button">Try now</button>
<noscript><a href="">Try now</a></noscript>
<span role="status" class="status">Tries again every 30 seconds</span>
</div></main>
<script>${retryScript}</script>
</body>
</html>`;

function isPageNavigation(request: Request): boolean {
  const path = new URL(request.url).pathname;
  return (
    request.method === "GET" &&
    (path === "/" || /^\/p\/[^/]+\/(research|authoring)$/.test(path)) &&
    request.headers.get("sec-fetch-mode") === "navigate" &&
    request.headers.get("sec-fetch-dest") === "document" &&
    (request.headers.get("accept") ?? "").includes("text/html")
  );
}

// Keep the dependency injectable for deterministic local tests. The deployed
// entry uses the runtime's normal origin fetch, not a new destination.
type OriginFetch = (request: Request, init: RequestInit) => Promise<Response>;

function unavailable(): Response {
  return new Response(unavailablePage, {
    status: 503,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "30",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-aO+JcvtBXER2PslzPRESwXmMq4hSGi4qx05wTlgGWBw='; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}

export async function serveWithFallback(
  request: Request,
  originFetch: OriginFetch,
): Promise<Response> {
  const eligible = isPageNavigation(request);
  try {
    const response = await originFetch(request, { redirect: "manual" });
    if (eligible && [502, 504, 530].includes(response.status))
      return unavailable();
    return response;
  } catch (error) {
    if (!eligible) throw error;
    return unavailable();
  }
}

export default {
  fetch(request: Request): Promise<Response> {
    return serveWithFallback(request, fetch);
  },
};
