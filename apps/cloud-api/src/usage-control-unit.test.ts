import Fastify from "fastify";
import { expect, it } from "vitest";
import { trackRequestWork, UsageControl } from "./usage-control.ts";
import { usageLimits } from "./usage-limits.ts";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
};

it("shares ordinary read and write slots without spending the write allowance on reads", async () => {
  const app = Fastify();
  const usage = new UsageControl({
    ...usageLimits.writes,
    inFlight: { perPerson: 1, perProject: 1 },
    count: { perPerson: 1, perProject: 1, windowMs: 60_000 },
  });
  const entered = deferred();
  const finish = deferred();
  trackRequestWork(app, usage, (request) => request.method === "GET");
  app.addHook("onRequest", async (request) => {
    const { person, project } = request.query as {
      person: string;
      project: string;
    };
    usage.admit(request, { person, read: request.method === "GET" });
    // This synthetic route has already established membership.
    usage.attachProject(request, project);
  });
  app.get("/read", async (request) => {
    if ((request.query as { hold?: string }).hold) {
      entered.resolve();
      await finish.promise;
    }
    return { ok: true };
  });
  app.post("/save", async () => ({ ok: true }));
  const held = app
    .inject("/read?person=alice&project=one&hold=yes")
    .then((r) => r);
  try {
    await entered.promise;
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/save?person=alice&project=two",
        })
      ).json().code,
    ).toBe("person_busy");
    expect((await app.inject("/read?person=bob&project=one")).json().code).toBe(
      "project_busy",
    );
    expect((await app.inject("/read?person=bob&project=two")).statusCode).toBe(
      200,
    );
    finish.resolve();
    expect((await held).statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/save?person=alice&project=one",
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await app.inject("/read?person=alice&project=one")).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/save?person=alice&project=one",
        })
      ).json().code,
    ).toBe("person_write_limit");
  } finally {
    finish.resolve();
    await held;
    await app.close();
  }
});
