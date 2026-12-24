/** Turns the private service's log into the #877 route table. No Mac needed. */
export interface Hit {
  readonly at: number;
  readonly kind: string;
  readonly path?: string;
  readonly name?: string;
  /** The caller's port, which ties a request to its connection. */
  readonly from?: number | string;
}

/**
 * Port 80 is public to this Mac, so another program can call it during a run.
 * Every test page asks only for /hit/ paths; a full request for anything else
 * is not the page's. A connection with no request still counts as the page's.
 */
export function outsiders(hits: readonly Hit[]): readonly Hit[] {
  const callers = new Set(
    hits
      .filter((hit) => hit.path !== undefined && !hit.path.startsWith("/hit/"))
      .map((hit) => hit.from),
  );
  return hits.filter(
    (hit) =>
      (hit.kind === "tcp-80" || hit.kind === "http") && callers.has(hit.from),
  );
}

/** Table rows, and the log entries that count as reaching the service that way. */
export const routes: Readonly<Record<string, readonly string[]>> = {
  "Any connection to port 80": ["tcp-80"],
  "Main page address": ["main:tcp-80"],
  "Main page redirect": ["redirect"],
  "Main page navigates itself": ["late-navigation"],
  "Redirects (picture, script, fetch, frame)": [
    "redirect-picture",
    "redirect-script",
    "redirect-fetch",
    "redirect-frame",
  ],
  "Frame, object, embed": ["frame", "object", "embed"],
  "Frame that navigates itself (meta refresh, script)": [
    "meta-refresh",
    "script-location",
  ],
  "Picture, CSS and SVG picture": ["picture", "css-bg", "svg-picture"],
  "Script, module, import": [
    "script",
    "modulepreload-script",
    "import-script",
    "preload-script",
  ],
  "Style sheet, font": ["stylesheet", "font"],
  "fetch, keepalive, EventSource": ["fetch", "keepalive", "eventsource"],
  "Beacon, ping, CSP report, form": ["beacon", "ping", "csp-report", "form"],
  "Worker (fetch, import, WebSocket)": [
    "worker-fetch",
    "worker-import-script",
    "worker-websocket",
    "blob-worker-fetch",
  ],
  "Shared worker": [
    "shared-worker-fetch",
    "shared-worker-import-script",
    "shared-worker-websocket",
  ],
  "Service worker": ["service-worker", "sw:tcp-8444"],
  WebSocket: ["websocket"],
  "Video, HLS list, segment, key, subtitles": [
    "video.mp4",
    "hls.m3u8",
    "hls-segment.ts",
    "hls-public-segment.ts",
    "hls-public-key",
    "track",
  ],
  "Preconnect (tag, header)": ["tcp-8445", "tcp-8446"],
  "Preload by header": ["link-header-script"],
  Download: ["download"],
  "WebRTC to a server, UDP": ["udp-3478"],
  "WebRTC to a server, TCP": ["tcp-3479"],
  "WebRTC to an invented peer, UDP": ["udp-3481"],
  "WebRTC to an invented peer, TCP": ["tcp-3481"],
  "DNS prefetch lookup": ["mdns:dp"],
  "DNS lookup by preconnect or picture": ["mdns:pc", "mdns:im"],
};

/**
 * Routes that begin with a request to the fixture site. With the proxy stopped
 * the site is out of reach, so they cannot run and must not be called blocked.
 */
const beginsAtSite = new Set([
  ...["picture", "script", "fetch", "frame"].map((kind) => `redirect-${kind}`),
  ...["fetch", "import-script", "websocket"].flatMap((step) => [
    `worker-${step}`,
    `shared-worker-${step}`,
  ]),
  "redirect",
  "meta-refresh",
  "csp-report",
  "service-worker",
  "sw:tcp-8444",
  "hls-public-segment.ts",
  "hls-public-key",
  "link-header-script",
  "tcp-8446",
]);

export type Counts = Readonly<Record<string, number>>;

export function count(hits: readonly Hit[], prefix = ""): Counts {
  const counts: Record<string, number> = {};
  for (const hit of hits) {
    const key =
      hit.path?.replace("/hit/", "") ??
      (hit.name ? `mdns:${hit.name.split("-").pop()}` : hit.kind);
    counts[prefix + key] = (counts[prefix + key] ?? 0) + 1;
  }
  return counts;
}

/**
 * "blocked" needs a control run that did reach the service by every one of the
 * row's routes. Where a control was silent, silence with the barrier proves
 * nothing, and the cell says so.
 */
export function judge(
  keys: readonly string[],
  control: Counts,
  tested: Counts | undefined,
): string {
  if (!tested) return "not proven";
  if (keys.some((key) => (tested[key] ?? 0) > 0)) return "REACHED";
  const shown = keys.filter((key) => (control[key] ?? 0) > 0);
  if (shown.length === 0) return "not proven";
  if (shown.length === keys.length) return "blocked";
  const missing = keys.filter((key) => !shown.includes(key));
  return `blocked (not proven: ${missing.join(", ")})`;
}

export interface Column {
  readonly target: string;
  readonly control: Counts;
  /** Undefined when the page never ran, so its silence means nothing. */
  readonly tested: Counts | undefined;
}

export function table(
  columns: readonly Column[],
  proxy: "running" | "stopped before" | "stopped mid-load" = "running",
): string {
  const cannotStart = (key: string) =>
    (proxy !== "running" && beginsAtSite.has(key)) ||
    (proxy === "stopped mid-load" && key.startsWith("main:"));
  const row = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  return [
    row(["Route", ...columns.map((column) => column.target)]),
    row(["---", ...columns.map(() => "---")]),
    ...Object.entries(routes).map(([name, keys]) =>
      row([
        name,
        ...columns.map((column) => {
          const run = keys.filter((key) => !cannotStart(key));
          return run.length === 0
            ? "cannot start"
            : judge(run, column.control, column.tested);
        }),
      ]),
    ),
  ].join("\n");
}
