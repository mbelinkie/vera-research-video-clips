// Tests only (#287): GitHub's own end of a problem report, and nothing before it.
// Loaded inside the real Authoring process, so its own code builds and sends the
// request; the request is kept in a file here instead of leaving this machine.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

export function keepReports(file) {
  const real = globalThis.fetch;
  let listingHasNotCaughtUp = false;
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    const target = new URL(url);
    if (target.hostname === "127.0.0.1") return real(input, init);
    if (
      target.origin !== "https://api.github.com" ||
      target.pathname !== "/repos/mbelinkie/vera-intake/issues"
    )
      throw new Error(
        "Unexpected external request in the synthetic Authoring host",
      );
    const authorization = new Headers(init.headers).get("authorization") ?? "";
    const filed = existsSync(file);
    if (init.method === "GET") {
      if (target.search !== "?state=all&per_page=100&page=1")
        throw new Error("Unexpected synthetic GitHub issue listing");
      if (listingHasNotCaughtUp) {
        listingHasNotCaughtUp = false;
        return Response.json([]);
      }
      return Response.json(
        filed
          ? readFileSync(file, "utf8")
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line).issue)
          : [],
      );
    }
    if (init.method !== "POST")
      throw new Error("Unexpected synthetic GitHub method");
    appendFileSync(
      file,
      JSON.stringify({
        url,
        method: init.method,
        // Never the key itself, not even a synthetic one.
        key: createHash("sha256")
          .update(authorization.replace(/^Bearer /u, ""))
          .digest("hex"),
        issue: JSON.parse(init.body),
      }) + "\n",
      { mode: 0o600 },
    );
    if (!filed) {
      listingHasNotCaughtUp = true;
      throw new Error("Synthetic GitHub lost the reply after filing");
    }
    return new Response("{}", { status: 201 });
  };
}
