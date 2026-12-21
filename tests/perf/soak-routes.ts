import { createHash } from "node:crypto";
import { CatalogKnownRowsSchema } from "@research-video/contracts";
import { type LargeProject, projectId } from "./fixtures/large-project.ts";
import { createRouteModel } from "./fixtures/routes.ts";

/** Extend only the soak fixture: the fresh-context benchmark never opens a
 * Library detail. Match the detail reader's revision-envelope contract. */
export function createSoakRouteModel(fixture: LargeProject, origin: string) {
  const base = createRouteModel(fixture, origin);
  const quotes = new Map(fixture.quotes.map((quote) => [quote.id, quote]));
  const prefix = `/cloud-api/api/projects/${projectId}/items/`;
  return (request: Parameters<typeof base>[0]): ReturnType<typeof base> => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return base(request);
    }
    if (
      url.origin !== origin ||
      url.username ||
      url.password ||
      request.method !== "GET" ||
      !url.pathname.startsWith(prefix)
    )
      return base(request);
    const quote = quotes.get(url.pathname.slice(prefix.length));
    if (!quote) return base(request);
    if (url.searchParams.size !== 1 || !url.searchParams.has("known"))
      return { kind: "blocked", reason: "Unexpected quote detail query" };
    const known = CatalogKnownRowsSchema.safeParse(
      url.searchParams.get("known"),
    );
    if (!known.success)
      return { kind: "blocked", reason: "Invalid quote detail revision" };
    const revision = createHash("md5")
      .update(JSON.stringify(quote))
      .digest("hex");
    return {
      kind: "json",
      status: 200,
      json: [
        {
          id: quote.id,
          projectId: quote.projectId,
          revision,
          ...(known.data.includes(revision) ? {} : { row: quote }),
        },
      ],
    };
  };
}
