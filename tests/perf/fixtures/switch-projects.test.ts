import { expect, test } from "vitest";
import { createSwitchRoutes, switchProjects } from "./switch-projects.ts";
import { PERF_ORIGIN as origin } from "../measurement.ts";
import {
  ProjectSummarySchema,
  LibrarySourceSchema,
  LibraryItemSchema,
} from "@research-video/contracts";

const projects = switchProjects();
const [a, b] = projects;
const routes = createSwitchRoutes(projects, origin);
const base = "/cloud-api/api/projects";
const get = (path: string, revoked?: ReadonlySet<string>) =>
  routes({ url: origin + path, method: "GET" }, revoked);
function body(path: string) {
  const reply = get(path);
  if (reply.kind !== "json" || reply.status !== 200)
    throw new Error(`Unexpected route ${path}`);
  return reply.json;
}

test("distinct large authorized catalogs and roles use matching scoped IDs", () => {
  expect(
    ProjectSummarySchema.array()
      .parse(body(base))
      .map((p) => [p.id, p.currentUserRole]),
  ).toEqual([
    [a!.id, "owner"],
    [b!.id, "viewer"],
  ]);
  const ids = new Set(a!.fixture.sources.map((s) => s.id));
  for (const project of projects) {
    expect(project.fixture.sources).toHaveLength(2000);
    expect(project.fixture.quotes).toHaveLength(300);
    const sources = LibrarySourceSchema.array().parse(
      body(`${base}/${project.id}/sources?offset=0&limit=30`),
    );
    const items = LibraryItemSchema.array().parse(
      body(`${base}/${project.id}/items?offset=0&limit=30`),
    );
    expect(sources.map((s) => s.id)).toEqual(
      project.fixture.sources.slice(0, 30).map((s) => s.id),
    );
    expect(items.map((i) => i.id)).toEqual(
      project.fixture.quotes.slice(0, 30).map((i) => i.id),
    );
    expect(
      [...sources, ...items].every((row) => row.projectId === project.id),
    ).toBe(true);
    expect(body(`${base}/${project.id}/my-membership`)).toMatchObject({
      membership: { projectId: project.id, role: project.role },
    });
  }
  expect(b!.fixture.sources.some((s) => ids.has(s.id))).toBe(false);
  expect(
    get(`${base}/${b!.id}/sources/${a!.fixture.sources[0]!.id}`),
  ).toMatchObject({ kind: "blocked" });
});

test("1244 authoritative opening modes cover every admitted fixture project", () => {
  const path = "/cloud-api/api/home/opening-modes";
  expect(body(path)).toEqual({
    authoringGated: true,
    projects: projects.map(({ id }) => ({
      projectId: id,
      opensIn: "research",
    })),
  });
  expect(get(path, new Set([b!.id]))).toMatchObject({
    kind: "json",
    status: 200,
    json: { projects: [{ projectId: a!.id, opensIn: "research" }] },
  });
});

test("revocation refuses stale Home admission and all project reads without affecting the other project", () => {
  const revoked = new Set([b!.id]);
  expect(get(base, revoked)).toMatchObject({
    kind: "json",
    status: 200,
    json: [{ id: a!.id }],
  });
  for (const endpoint of ["my-membership", "sources", "items", "members"])
    expect(get(`${base}/${b!.id}/${endpoint}`, revoked)).toMatchObject({
      kind: "json",
      status: 403,
    });
  expect(get(`${base}/${a!.id}/my-membership`, revoked)).toMatchObject({
    kind: "json",
    status: 200,
  });
  expect(
    routes({ url: "https://external.invalid" + base, method: "GET" }),
  ).toMatchObject({ kind: "blocked" });
  expect(routes({ url: origin + base, method: "POST" })).toMatchObject({
    kind: "blocked",
  });
});

test("unsupported YouTube poster reads remain blocked across projects", () => {
  for (const project of projects) {
    const id = project.fixture.sources[0]!.id;
    const path = `${base}/${project.id}/library-reference-pictures/source/${id}/thumbnail`;
    expect(get(path)).toMatchObject({ kind: "blocked" });
    expect(get(path + "?unexpected=1")).toMatchObject({ kind: "blocked" });
    expect(get(path, new Set([project.id]))).toMatchObject({
      kind: "json",
      status: 403,
    });
  }
});
