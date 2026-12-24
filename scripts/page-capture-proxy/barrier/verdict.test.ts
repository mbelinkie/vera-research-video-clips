import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { count, judge, outsiders, routes, table } from "./verdict.ts";

describe("route verdicts (#877)", () => {
  it("counts web, raw and name-lookup contacts by route", () => {
    expect(
      count([
        { at: 1, kind: "http", path: "/hit/frame" },
        { at: 2, kind: "http", path: "/hit/frame" },
        { at: 3, kind: "tcp-8445" },
        { at: 4, kind: "mdns", name: "veraprobe1x2-dp" },
      ]),
    ).toEqual({ frame: 2, "tcp-8445": 1, "mdns:dp": 1 });
  });

  it("sets aside only other programs' full requests, never a bare connection", () => {
    const page = { at: 1, kind: "tcp-80", from: 5 };
    const visit = { at: 2, kind: "tcp-80", from: 6 };
    const request = { at: 3, kind: "http", path: "/api/state", from: 6 };
    const own = { at: 4, kind: "http", path: "/hit/frame", from: 7 };
    expect(outsiders([page, visit, request, own])).toEqual([visit, request]);
  });

  it("never calls a route blocked without a control that reached it", () => {
    expect(judge(["frame"], {}, {})).toBe("not proven");
    expect(judge(["frame"], { frame: 1 }, {})).toBe("blocked");
    expect(judge(["frame"], { frame: 1 }, undefined)).toBe("not proven");
    expect(judge(["frame", "embed"], { frame: 1 }, {})).toBe(
      "blocked (not proven: embed)",
    );
  });

  it("reports one contact as reached, even where the control was silent", () => {
    expect(judge(["frame", "embed"], {}, { embed: 1 })).toBe("REACHED");
  });

  it("puts every route in the table", () => {
    const text = table([{ target: "x", control: {}, tested: {} }]);
    for (const name of Object.keys(routes)) expect(text).toContain(name);
  });

  it("does not credit the barrier for routes a stopped proxy cannot start", () => {
    const columns = [{ target: "x", control: { redirect: 1 }, tested: {} }];
    const row = (text: string) =>
      text.split("\n").find((line) => line.startsWith("| Main page redirect"));
    expect(row(table(columns))).toBe("| Main page redirect | blocked |");
    expect(row(table(columns, "stopped before"))).toBe(
      "| Main page redirect | cannot start |",
    );
  });
});

describe("capture sandbox profile (#877)", () => {
  const rules = readFileSync(new URL("capture.sb", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("("));

  it("keeps the program away from the Keychain and name lookups", () => {
    const denied = rules.filter((line) => line.startsWith("(deny mach-lookup"));
    for (const service of [
      "com.apple.dnssd.service",
      "com.apple.SecurityServer",
      "com.apple.securityd.xpc",
    ])
      expect(denied.join()).toContain(service);
  });

  it("refuses all networking, then opens only the proxy", () => {
    const network = rules.filter((line) => line.includes("network"));
    expect(network).toEqual([
      "(deny network*)",
      '(allow network-outbound (remote tcp (param "PROXY")))',
    ]);
  });
});
