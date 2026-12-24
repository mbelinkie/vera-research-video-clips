// Tests only (#287): GitHub's own end of a problem report, and nothing before it.
// Loaded inside the real Authoring process, so its own code builds and sends the
// request; the request is kept in a file here instead of leaving this machine.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

export function keepReports(file) {
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    if (!url.startsWith("https://api.github.com/")) return real(input, init);
    const authorization = new Headers(init.headers).get("authorization") ?? "";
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
    return new Response("{}", { status: 201 });
  };
}
