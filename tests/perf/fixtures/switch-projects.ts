import {
  OwnHomeOpeningModesSchema,
  ProjectSummarySchema,
} from "@research-video/contracts";
import { buildLargeProject } from "./large-project.ts";
import { createRouteModel } from "./routes.ts";

const base = "/cloud-api/api/projects";
export const switchProjects = () =>
  (
    [
      {
        name: "Switch fixture Alpha",
        role: "owner",
        fixture: buildLargeProject(),
      },
      {
        name: "Switch fixture Beta",
        role: "viewer",
        fixture: buildLargeProject(700, 100_000),
      },
    ] as const
  ).map((project) => ({
    ...project,
    id: project.fixture.sources[0]!.projectId,
  }));
export type SwitchProject = ReturnType<typeof switchProjects>[number];

export function createSwitchRoutes(
  projects: readonly SwitchProject[],
  origin: string,
) {
  const models = projects.map((p) => ({
    ...p,
    route: createRouteModel(p.fixture, origin, { name: p.name, role: p.role }),
  }));
  const summaries = models.flatMap((p) => {
    const reply = p.route({ url: origin + base, method: "GET" });
    if (reply.kind !== "json" || !Array.isArray(reply.json))
      throw new Error("Missing fixture summary");
    return ProjectSummarySchema.array().parse(reply.json);
  });
  return (
    request: Parameters<(typeof models)[number]["route"]>[0],
    revoked: ReadonlySet<string> = new Set(),
  ) => {
    const url = new URL(request.url);
    // Delegate URL/method validation to the original strict allowlist before
    // handling the additional project list or scoped read-only routes.
    if (url.origin !== origin || url.username || url.password)
      return models[0]!.route(request);
    if (url.pathname === base && request.method === "GET" && !url.search)
      return {
        kind: "json" as const,
        status: 200,
        json: summaries.filter((p) => !revoked.has(p.id)),
      };
    if (
      url.pathname === "/cloud-api/api/home/opening-modes" &&
      request.method === "GET" &&
      !url.search
    )
      return {
        kind: "json" as const,
        status: 200,
        json: OwnHomeOpeningModesSchema.parse({
          authoringGated: true,
          projects: summaries
            .filter((p) => !revoked.has(p.id))
            .map((p) => ({
              projectId: p.id,
              opensIn: "research",
            })),
        }),
      };
    const project = models.find((p) =>
      url.pathname.startsWith(`${base}/${p.id}/`),
    );
    if (!project) return models[0]!.route(request);
    if (
      revoked.has(project.id) &&
      (request.method === "GET" ||
        url.pathname === `${base}/${project.id}/sources/keyword-hits`)
    )
      return {
        kind: "json" as const,
        status: 403,
        json: { error: { code: "project_access_denied" } },
      };
    if (
      request.method === "POST" &&
      url.pathname === `${base}/${project.id}/library/seen` &&
      !url.search &&
      !revoked.has(project.id)
    )
      return {
        kind: "json" as const,
        status: 200,
        json: { previousSeenAt: null, seenAt: "2026-11-25T12:00:00.000Z" },
      };
    return project.route(request);
  };
}
