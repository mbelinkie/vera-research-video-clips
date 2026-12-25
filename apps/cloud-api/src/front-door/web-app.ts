// The built Research app and its addresses (#287): `/` is home and
// `/p/<project>/research` is one project, with `?sourceId=` for one source.
import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

/** Where an old `/?projectId=…&sourceId=…` address lives now, if it is one. */
export function researchRedirect(target: string): string | undefined {
  const [path, query] = target.split("?", 2);
  if (path !== "/" || !query) return undefined;
  const parameters = new URLSearchParams(query);
  const project = parameters.get("projectId");
  if (!project || !uuid.test(project)) return undefined;
  parameters.delete("projectId");
  const rest = parameters.toString();
  return `/p/${project.toLowerCase()}/research${rest ? "?" + rest : ""}`;
}

export async function registerWebApp(
  app: FastifyInstance,
  root: string,
): Promise<void> {
  await app.register(fastifyStatic, { root, prefix: "/" });
  app.addHook("onRequest", async (request, reply) => {
    if (request.method !== "GET" && request.method !== "HEAD") return;
    const moved = researchRedirect(request.url);
    // Temporary, so a browser never remembers it past a rollback.
    if (moved) return reply.code(302).redirect(moved);
  });
  app.get<{ Params: { project: string } }>(
    "/p/:project/research",
    async (request, reply) => {
      if (!uuid.test(request.params.project))
        return reply
          .code(404)
          .send({ error: { code: "not_found", message: "Not found." } });
      return reply.sendFile("index.html");
    },
  );
}
