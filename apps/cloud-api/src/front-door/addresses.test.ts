import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { matchAuthoringAddress } from "./addresses.ts";

const addresses = JSON.parse(
  readFileSync(new URL("./authoring-routes.json", import.meta.url), "utf8"),
) as string[];
const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const pairingDeletions = [
  "/authoring/projects/:id/agent-pairing-offers/:id",
  "/authoring/projects/:id/agents/:id",
];
const dictionaryDeletion = "/authoring/projects/:id/dictionary/words/:id";

function methodsAtFrontDoor(address: string): string[] {
  const [, scope, section, project, tail] = address.split("/");
  if (scope === "authoring" && section === "projects" && project === ":id") {
    if (tail === "collaboration") return ["UPGRADE"];
    if (tail === "collaboration-ticket") return ["POST"];
    if (pairingDeletions.includes(address)) return ["DELETE"];
    const data = ["GET", "POST", "PUT", "PATCH"];
    return address === dictionaryDeletion ? [...data, "DELETE"] : data;
  }
  if (scope === "authoring" && section === "research" && project === ":id")
    return ["GET"];
  if (address === "/authoring/account") return ["GET"];
  if (
    address === "/authoring/account/sign-out" ||
    address === "/api/problem-reports"
  )
    return ["POST"];
  if (
    scope === "authoring" &&
    section &&
    !["account", "projects", "research", "session"].includes(section) &&
    (!project || (project === "undo" && !tail))
  )
    return address.endsWith("/") ? [] : ["POST"];
  if (
    address === "/contracts/browser/authoring-v2-json.js" ||
    (/\.(js|css)$/u.test(address) && !section)
  )
    return ["GET"];
  return [];
}

it("applies the front-door rules to Authoring's address inventory", () => {
  expect(addresses).toContain("/api/problem-reports");
  expect(addresses).toEqual(
    expect.arrayContaining([...pairingDeletions, dictionaryDeletion]),
  );
  const mismatches = addresses.flatMap((address) => {
    // Prefix checks and the generic asset patterns also track source drift.
    // Concrete page-file and upgrade examples are exercised in adapter.test.ts.
    if (address.startsWith("^")) return [];
    const path = address
      .replaceAll(":id", "92bc1832-bd6c-4abb-bcb1-22fbe211fdec")
      .replaceAll(":n", "1");
    const expected = methodsAtFrontDoor(address);
    return methods.flatMap((method) => {
      const match = matchAuthoringAddress(method, path);
      const actual =
        match?.kind === "live" ? "UPGRADE" : match ? method : undefined;
      const wanted =
        expected.includes("UPGRADE") && method === "GET"
          ? "UPGRADE"
          : expected.includes(method)
            ? method
            : undefined;
      return actual === wanted
        ? []
        : [
            `${method} ${address}: expected ${wanted ?? "refusal"}, got ${actual ?? "refusal"}`,
          ];
    });
  });
  expect(mismatches).toEqual([]);
});

const checkout = process.env.VERA_AUTHORING_CHECKOUT;
it.skipIf(!checkout)(
  "names every address added to or missing from the Authoring snapshot",
  () => {
    const script = fileURLToPath(
      new URL(
        "../../../../scripts/front-door/authoring-routes.mjs",
        import.meta.url,
      ),
    );
    const live = JSON.parse(
      execFileSync(process.execPath, [script, checkout!], { encoding: "utf8" }),
    ) as string[];
    const snapshot = new Set(addresses);
    const current = new Set(live);
    expect([
      ...live
        .filter((address) => !snapshot.has(address))
        .map((address) => `New in Authoring: ${address}`),
      ...addresses
        .filter((address) => !current.has(address))
        .map((address) => `Missing from Authoring: ${address}`),
    ]).toEqual([]);
  },
);
