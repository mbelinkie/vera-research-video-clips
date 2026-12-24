// The front door's list against every address shared Authoring really answers
// (#287). Script to Timeline keeps that list and fails there when its service and
// the list differ; this copy fails here until the front door agrees with it.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { matchAuthoringAddress } from "./addresses.ts";

type Route = {
  path: string;
  methods: string[];
  frontDoor: "allow" | "refuse";
  why?: string;
};
const read = (path: string | URL) =>
  JSON.parse(readFileSync(path, "utf8")) as Route[];
const routes = read(new URL("./authoring-routes.json", import.meta.url));
const checkout = process.env.VERA_AUTHORING_CHECKOUT;
const example = (path: string) =>
  path.replace(/:id/gu, () => randomUUID()).replaceAll(":n", "7");
/** The page is asked for by its project's address, and an upgrade by a GET. */
const reaches = (method: string, path: string) => {
  const match = matchAuthoringAddress(
    method === "UPGRADE" ? "GET" : method,
    example(path),
  );
  return (
    match !== undefined && (match.kind === "live") === (method === "UPGRADE")
  );
};

it("passes on what a browser needs, and refuses the rest on purpose", () => {
  expect(routes.length).toBeGreaterThan(100);
  const wrong = routes.flatMap(({ path, methods, frontDoor }) =>
    methods
      .filter((method) => reaches(method, path) !== (frontDoor === "allow"))
      .map((method) => `${method} ${path} should be: ${frontDoor}`),
  );
  expect(wrong).toEqual([]);
  for (const { path, frontDoor, why } of routes)
    expect(frontDoor === "allow" || Boolean(why), path).toBe(true);
});

it("lets nothing be deleted except a pairing offer and a paired agent", () => {
  expect(
    routes.filter(({ path }) => reaches("DELETE", path)).map((r) => r.path),
  ).toEqual([
    "/authoring/projects/:id/agent-pairing-offers/:id",
    "/authoring/projects/:id/agents/:id",
  ]);
});

it.skipIf(!checkout)("is the list Script to Timeline has", () => {
  expect(routes).toEqual(
    read(
      join(checkout!, "packages/project-service-host/front-door-routes.json"),
    ),
  );
});
