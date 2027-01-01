/** Local simulation of the Pages static routing and wildcard _headers contract.
 * Not a Cloudflare emulator. Serves only the generated Help artifact.
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

export function helpStaticHost(site: string) {
  const [rule, ...lines] = readFileSync(join(site, "_headers"), "utf8")
    .trimEnd()
    .split("\n");
  if (rule !== "/*") throw new Error("Expected a wildcard Help header rule");
  const headers = Object.fromEntries(
    lines.map((line) => {
      const match = /^  ([\w-]+): (.+)$/u.exec(line);
      if (!match) throw new Error(`Invalid Help header: ${line}`);
      return [match[1]!, match[2]!];
    }),
  );
  const missing = readFileSync(join(site, "404.html"));
  return createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const path = url.pathname;
    const article = /^\/([a-z0-9-]+)(?:\/index\.html|\/)?$/u.exec(path);
    const file =
      path === "/" || path === "/index.html"
        ? "index.html"
        : article
          ? `${article[1]}/index.html`
          : path === "/help.js" || path === "/help.css"
            ? path.slice(1)
            : undefined;
    let body: Buffer | undefined;
    if (file) {
      try {
        body = readFileSync(join(site, file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (!body) {
      response.writeHead(404, { ...headers, "Content-Type": "text/html" });
      return response.end(missing);
    }
    const directory = article ? `/${article[1]}/` : "/";
    if (file!.endsWith("index.html") && path !== directory) {
      response.writeHead(308, { ...headers, Location: directory + url.search });
      return response.end();
    }
    const type = file!.endsWith(".js")
      ? "text/javascript"
      : file!.endsWith(".css")
        ? "text/css"
        : "text/html";
    response.writeHead(200, { ...headers, "Content-Type": type });
    response.end(request.method === "HEAD" ? undefined : body);
  });
}
