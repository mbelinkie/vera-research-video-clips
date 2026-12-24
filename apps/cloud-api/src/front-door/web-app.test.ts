import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { registerWebApp, researchRedirect } from "./web-app.ts";

const project = "11111111-1111-4111-8111-111111111111";
const source = "22222222-2222-4222-8222-222222222222";

it("moves only an old project address", () => {
  expect(researchRedirect(`/?projectId=${project}&sourceId=${source}`)).toBe(
    `/p/${project}/research?sourceId=${source}`,
  );
  expect(researchRedirect(`/?projectId=${project}`)).toBe(
    `/p/${project}/research`,
  );
  expect(researchRedirect(`/?signin=failed&projectId=${project}`)).toBe(
    `/p/${project}/research?signin=failed`,
  );
  for (const target of [
    "/",
    "/?chrome-pair",
    "/?projectId=//evil.example",
    "/?projectId=" + project + "/x",
    `/other?projectId=${project}`,
  ])
    expect(researchRedirect(target), target).toBeUndefined();
});

it("serves home and project addresses from the built app", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "vera-web-"));
  const app = Fastify();
  try {
    await writeFile(join(root, "index.html"), "<p>app</p>");
    await registerWebApp(app, root);
    for (const url of ["/", `/p/${project}/research?sourceId=${source}`]) {
      const page = await app.inject({ url });
      expect(page.statusCode, url).toBe(200);
      expect(page.body).toBe("<p>app</p>");
    }
    const moved = await app.inject({ url: `/?projectId=${project}` });
    expect(moved.statusCode).toBe(302);
    expect(moved.headers.location).toBe(`/p/${project}/research`);
    for (const url of ["/p/x/research", `/p/${project}/other`])
      expect((await app.inject({ url })).statusCode, url).toBe(404);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
