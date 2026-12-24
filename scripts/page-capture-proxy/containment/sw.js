const base = new URL(self.location).searchParams.get("base");
self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    fetch(`${base}/hit/service-worker`, { mode: "no-cors" }).catch(() => {}),
  );
});
