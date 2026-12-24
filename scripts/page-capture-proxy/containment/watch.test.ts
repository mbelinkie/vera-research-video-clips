import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  judgeStop,
  loadEnded,
  parseConnections,
  reportedPids,
} from "./watch.ts";

const good = {
  stoppedAt: 100,
  endedAt: undefined,
  proxied: 1,
  looks: 1,
  failures: [],
};

describe("stopping the proxy during a load (#873)", () => {
  it("accepts only a stop seen inside a load, with a look afterwards", () => {
    expect(judgeStop(good)).toEqual({ stoppedDuringLoad: true });
    expect(judgeStop({ ...good, endedAt: 101 })).toEqual({
      stoppedDuringLoad: true,
    });
  });

  it.each([
    [{ stoppedAt: undefined }, "never stopped"],
    [{ endedAt: 99 }, "already finished"],
    [{ endedAt: 100 }, "already finished"],
    [{ failures: ["nettop failed"] }, "could not inspect"],
    [{ proxied: 0 }, "no connection to the proxy"],
    [{ looks: 0 }, "no inspection succeeded"],
  ])("calls %o inconclusive", (change, reason) => {
    expect(judgeStop({ ...good, ...change }).error).toContain(reason);
  });

  it("reads the end of the load and the current processes", () => {
    const text =
      "pids 0 11 -1\npids 10 12 13\nnav failed NSURLErrorDomain -1005 at=250\n";
    expect(loadEnded(text)).toBe(250);
    expect(loadEnded("pids 0 11 -1\n")).toBeUndefined();
    expect(reportedPids(text)).toEqual(["10", "12", "13"]);
  });

  it("tells an empty connection table from a failed look", () => {
    expect(parseConnections(",state,\nprobe.12,,\n")).toEqual([]);
    expect(
      parseConnections(
        ",state,\nprobe.12,,\n   tcp4 127.0.0.1:5<->127.0.0.1:6,Established,\n   tcp4 *:*<->*:*,Closed,\n",
      ),
    ).toEqual(["tcp4 127.0.0.1:5<->127.0.0.1:6"]);
    expect(() => parseConnections("")).toThrow("no connection table");
  });
});

describe("harness file paths (#873)", () => {
  it.each(["run.mjs", "public.mjs"])(
    "%s never hands Node an escaped URL path",
    (name) => {
      const source = readFileSync(new URL(name, import.meta.url), "utf8");
      expect(source).not.toMatch(/import\.meta\.url\)\s*\.pathname/u);
    },
  );
});
