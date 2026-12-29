import { describe, expect, it } from "vitest";
import {
  distribution,
  findings,
  minutesFrom,
  requestTable,
  summary,
  type Report,
  type RequestSample,
} from "../heavy-use/report.ts";

describe("Research heavy-use measurements", () => {
  it("uses nearest-rank percentiles and keeps missing samples distinct from zero", () => {
    expect(distribution([])).toEqual({
      count: 0,
      p50: null,
      p95: null,
      worst: null,
    });
    expect(distribution(Array.from({ length: 20 }, (_, i) => 20 - i))).toEqual({
      count: 20,
      p50: 10,
      p95: 19,
      worst: 20,
    });
  });

  it("groups by method and route, preserving status counts and aborted requests", () => {
    const base = { at: 0, method: "GET", route: "/api/items" };
    expect(
      requestTable([
        { ...base, status: 200, ms: 1 },
        { ...base, status: 500, ms: 10 },
        { ...base, status: null, ms: 3 },
        { ...base, method: "POST", status: 201, ms: 2 },
      ]),
    ).toEqual([
      {
        route: "GET /api/items",
        status: { 200: 1, 500: 1, aborted: 1 },
        count: 3,
        p50: 3,
        p95: 10,
        worst: 10,
      },
      {
        route: "POST /api/items",
        status: { 201: 1 },
        count: 1,
        p50: 2,
        p95: 2,
        worst: 2,
      },
    ]);
  });

  it("keeps a logged 500, a slow response and an error page in the evidence", () => {
    const failed: RequestSample = {
      at: 1,
      method: "GET",
      route: "/__heavy-use/failure",
      status: 500,
      ms: 3,
      reason: { code: "heavy_use_probe", stack: "at fixture" },
    };
    const slow: RequestSample = {
      at: 2,
      method: "GET",
      route: "/__heavy-use/slow",
      status: 200,
      ms: 5_250,
    };
    const atThreshold = { ...slow, ms: 5_000 };
    const pages = [
      {
        at: 1,
        actor: "person 1, tab 1",
        operation: "open source",
        url: "/p/a/research",
        ms: 4,
        error: "Transcript unavailable",
      },
      {
        at: 2,
        actor: "person 1, tab 2",
        operation: "reload",
        url: "/p/a/research",
        ms: 5_300,
      },
    ];
    const report: Report = {
      database: "embedded",
      loadMinutes: 1,
      requests: [failed, slow, atThreshold],
      pages,
      browserErrors: [],
      pool: [],
      postgres: [],
      worker: [],
      published: 1,
      eventLoop: null,
      memory: null,
      harnessErrors: [],
    };
    expect(findings(report.requests, pages)).toEqual({
      serverErrors: [failed],
      slowRequests: [slow],
      problemPages: pages,
    });
    expect(summary(report)).toContain(
      "500 × 1: GET /__heavy-use/failure — heavy_use_probe",
    );
    expect(summary(report)).toContain("Injected slow request: 5250.0 ms");
    expect(summary(report)).toContain(
      "slow or failed page actions / browser errors | 1 / 1 / 2 / 0",
    );
  });

  it("defaults to an hour and accepts only a duration that fits the workflow", () => {
    expect(minutesFrom()).toBe(60);
    expect(minutesFrom("1")).toBe(1);
    for (const bad of ["", "0", "-1", "1.5", "61", "Infinity", "NaN"])
      expect(() => minutesFrom(bad)).toThrow("HEAVY_USE_MINUTES");
  });
});
