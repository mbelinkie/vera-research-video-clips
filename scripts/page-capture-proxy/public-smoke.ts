import { startPublicEgressProxy } from "../../packages/providers/src/public-egress-proxy.ts";

// Disposable developer-only proxy. No product integration, stored data, or URLs in logs.
const proxy = await startPublicEgressProxy();
console.log(JSON.stringify({ port: proxy.port }));
process.once("SIGINT", () => {
  void proxy.close();
});
process.once("SIGTERM", () => {
  void proxy.close();
});
