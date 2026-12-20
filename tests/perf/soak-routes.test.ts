import { expect, test } from "vitest";
import { buildLargeProject, projectId } from "./fixtures/large-project.ts";
import { createSoakRouteModel } from "./soak-routes.ts";
import { createRouteModel } from "./fixtures/routes.ts";

const origin = "http://127.0.0.1:43118";
const fixture = buildLargeProject();
const quote = fixture.quotes[0]!;
const path = `/cloud-api/api/projects/${projectId}/items/${quote.id}`;
const route = createSoakRouteModel(fixture, origin);
const get = (url: string) => route({ url, method: "GET" });

test("soak serves exact quote revision envelopes on initial and cached detail reads", () => {
  const request = { url: origin + path + "?known=", method: "GET" };
  expect(createRouteModel(fixture, origin)(request)).toEqual({
    kind: "blocked",
    reason: "Unexpected query",
  });
  const first = route(request);
  expect(first).toEqual({
    kind: "json",
    status: 200,
    json: [
      {
        id: quote.id,
        projectId,
        revision: expect.stringMatching(/^[0-9a-f]{32}$/u),
        row: quote,
      },
    ],
  });
  if (first.kind !== "json") throw new Error("Missing detail response");
  const [{ revision }] = first.json as [{ revision: string }];
  expect(get(origin + path + "?known=" + revision)).toEqual({
    kind: "json",
    status: 200,
    json: [{ id: quote.id, projectId, revision }],
  });
  const stale = revision === "0".repeat(32) ? "1".repeat(32) : "0".repeat(32);
  expect(get(origin + path + "?known=" + stale)).toEqual(first);
});

test("soak detail extension rejects invalid queries, unknown rows, wrong scope and nonlocal requests", () => {
  for (const url of [
    origin + path,
    origin + path + "?known=&known=",
    origin + path + "?known=&unexpected=1",
    origin + path + "?known=invalid",
    origin + path + "/extra?known=",
    origin + path.replace(quote.id, projectId) + "?known=",
    origin + path.replace(projectId, quote.id) + "?known=",
    "https://example.invalid" + path + "?known=",
    origin.replace("http://", "http://user@") + path + "?known=",
  ])
    expect(get(url)).toMatchObject({ kind: "blocked" });
  expect(
    route({ url: origin + path + "?known=", method: "POST" }),
  ).toMatchObject({ kind: "blocked" });
  expect(get(origin + "/cloud-api/api/session")).toMatchObject({
    kind: "json",
  });
});
