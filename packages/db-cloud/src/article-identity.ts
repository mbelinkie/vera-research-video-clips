const trackingKeys = new Set([
  "dclid",
  "fbclid",
  "gclid",
  "gbraid",
  "mc_cid",
  "mc_eid",
  "msclkid",
  "ttclid",
  "wbraid",
]);

export function articleIdentity(value: string): string {
  const url = new URL(value);
  const query = url.search.slice(1).split("&");
  const retained = query.filter((parameter) => {
    const key = new URLSearchParams(parameter).keys().next().value;
    const name = key?.toLowerCase();
    return (
      name === undefined ||
      (!name.startsWith("utm_") && !trackingKeys.has(name))
    );
  });
  // Preserve the spelling and order of non-tracking parameters, including repeated keys.
  if (retained.length !== query.length) url.search = retained.join("&");
  // Treat an ordinary terminal slash as equivalent; preserve root and repeated slashes.
  if (
    url.pathname.length > 1 &&
    url.pathname.endsWith("/") &&
    !url.pathname.endsWith("//")
  )
    url.pathname = url.pathname.slice(0, -1);
  return url.href;
}
