const at = new URL(self.location).searchParams,
  name = at.get("name"),
  base = at.get("base");
fetch(`${base}/hit/${name}-fetch`, { mode: "no-cors" }).catch(() => {});
try {
  new WebSocket(`${base.replace("http", "ws")}/hit/${name}-websocket`);
} catch {
  /* not available */
}
try {
  importScripts(`${base}/hit/${name}-import-script`);
} catch {
  /* refused */
}
