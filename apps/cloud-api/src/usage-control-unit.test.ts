import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { endTurn, trackRequestWork, UsageControl } from "./usage-control.ts";
import { InFlightLimit, usageLimits } from "./usage-limits.ts";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
};
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

/** Synthetic routes with the front door's order: person first, then project. */
function service(waiting = 0) {
  const app = Fastify();
  const usage = new UsageControl({
    ...usageLimits.writes,
    inFlight: { perPerson: 1, perProject: 1 },
    waiting: { perPerson: waiting },
    count: { perPerson: 1, perProject: 1, windowMs: 60_000 },
  });
  const held: (() => void)[] = [];
  trackRequestWork(app, usage, () => true);
  app.addHook("onRequest", async (request) => {
    const { person, project } = request.query as Record<string, string>;
    await usage.takePlace(request, person!);
    await usage.charge(request, {
      person: person!,
      project: project!,
      read: request.method === "GET",
      bytes: 0,
    });
  });
  app.get("/read", async (request) => {
    const { hold } = request.query as Record<string, string>;
    if (hold) {
      const finish = deferred();
      held.push(finish.resolve);
      await finish.promise;
      if (hold === "fail") throw new Error("failed late");
      if (hold === "early") endTurn(request);
    }
    return { ok: true };
  });
  app.post("/save", async () => ({ ok: true }));
  const get = (person: string, project: string, hold = "") =>
    app
      .inject(`/read?person=${person}&project=${project}&hold=${hold}`)
      .then((response) => response);
  const save = (person: string, project: string) =>
    app.inject({
      method: "POST",
      url: `/save?person=${person}&project=${project}`,
    });
  return { app, held, get, save };
}

it("shares running places between reads and saves, and never spends the change allowance on a read", async () => {
  const f = service();
  const reading = f.get("alice", "one", "yes");
  await vi.waitFor(() => expect(f.held).toHaveLength(1));
  expect((await f.save("alice", "two")).json().error ?? "").toBe(
    "Too Many Requests",
  );
  expect((await f.save("alice", "two")).json().code).toBe("person_busy");
  expect((await f.get("bob", "one")).json().code).toBe("project_busy");
  expect((await f.get("bob", "two")).statusCode).toBe(200);
  f.held[0]!();
  expect((await reading).statusCode).toBe(200);
  expect((await f.save("alice", "one")).statusCode).toBe(200);
  expect((await f.get("alice", "one")).statusCode).toBe(200);
  expect((await f.save("alice", "one")).json().code).toBe("person_write_limit");
  await f.app.close();
});

it("lets a request over the limit wait its turn, and refuses only past the queue", async () => {
  const f = service(2);
  const answers: string[] = [];
  const ask = (name: string, hold = "") =>
    f.get("alice", "one", hold).then(({ statusCode }) => {
      answers.push(`${name} ${statusCode}`);
    });
  const first = ask("first", "yes");
  await vi.waitFor(() => expect(f.held).toHaveLength(1));
  const second = ask("second");
  const third = ask("third");
  await nextTurn();
  await ask("fourth");
  expect(answers).toEqual(["fourth 429"]);
  // Somebody else is not behind Alice's queue.
  expect((await f.get("bob", "two")).statusCode).toBe(200);
  f.held[0]!();
  await Promise.all([first, second, third]);
  expect(answers).toEqual([
    "fourth 429",
    "first 200",
    "second 200",
    "third 200",
  ]);
  await f.app.close();
});

it.each(["yes", "fail", "early"])(
  "gives a place back exactly once (%s)",
  async (hold) => {
    const f = service();
    for (let round = 0; round < 3; round++) {
      const running = f.get("alice", "one", hold);
      await vi.waitFor(() => expect(f.held).toHaveLength(1));
      // One place, not two: an extra release would let this one in.
      expect((await f.get("alice", "one")).json().code).toBe("person_busy");
      f.held.shift()!();
      await running;
    }
    expect((await f.get("alice", "one")).statusCode).toBe(200);
    await f.app.close();
  },
);

it("forgets someone who stops waiting, and hands the place to the next", async () => {
  const running = new InFlightLimit();
  const release = running.enter([["a", 1]]) as () => void;
  let leave!: () => void;
  const enter = (onLeave: (left: () => void) => void = () => undefined) =>
    running.enterInTurn("a", 1, "alice", 2, onLeave);
  const gone = enter((left) => (leave = left));
  const next = enter();
  expect(await enter()).toBe("full");
  leave();
  leave();
  expect(await gone).toBe("left");
  const last = enter();
  release();
  release();
  const second = await next;
  expect(second).toBeTypeOf("function");
  // The double release above must not have let the last one in as well.
  let entered = false;
  void last.then(() => (entered = true));
  await nextTurn();
  expect(entered).toBe(false);
  (second as () => void)();
  expect(await last).toBeTypeOf("function");
});
