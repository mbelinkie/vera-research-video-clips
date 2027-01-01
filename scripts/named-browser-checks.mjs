// Shared selection contract for required Check discovery and actual execution.
// Expected identities are acceptance requirements, not derived from listing.
import { sourceDedupBrowserTitle } from "./check-source-dedup-browser-report.mjs";
import { suiteTitle, expectedCases } from "./research-276-report.mjs";

const auth = "playwright.auth.config.ts";
const authFile = "browser-auth.spec.ts";
const authProject = "chromium-auth";
const catalogFile = "research-catalog.spec.ts";
const attributionProject = "chromium-attribution";

function expected(project, file, titles, describe) {
  return titles.map((title) =>
    Object.freeze({ project, file, title, describe }),
  );
}

function descriptor(check) {
  return Object.freeze({ ...check, expected: Object.freeze(check.expected) });
}

export const namedChecks = Object.freeze([
  descriptor({
    id: "source-dedup",
    config: auth,
    grep: sourceDedupBrowserTitle + "$",
    workers: 1,
    expected: expected(authProject, authFile, [sourceDedupBrowserTitle]),
  }),
  descriptor({
    id: "research-276",
    config: auth,
    grep: suiteTitle,
    workers: 1,
    expected: expected(
      authProject,
      authFile,
      expectedCases.map(([title]) => title),
      suiteTitle,
    ),
  }),
  descriptor({
    id: "session-expiry",
    config: auth,
    grep: "RS-DF-22 rebuilt Capture Frame|#1025|RS-772|850 a brief connection failure|967 failed sign-out|#1072",
    expected: expected(authProject, authFile, [
      "RS-DF-22 rebuilt Capture Frame restores same-account edits and refuses different account",
      "RS-DF-22 rebuilt Capture Frame restores same-account edits and refuses revoked access",
      "#1025 expiry timing and replaced transcript recovery at 1280x800",
      "#1025 expiry timing and replaced transcript recovery at 1024x768",
      "RS-772 fresh sign-in, no-draft Library renewal, and source input recovery stay scoped to the original tab",
      "RS-772 an unsaved Library clip note and Topics edit come back after signing in again",
      "RS-772 a different person finds nothing of the earlier person's project on the page, in the address, in storage or in memory",
      "850 a brief connection failure keeps the range and note, and the page recovers by itself",
      "967 failed sign-out (offline) restores the capture draft only after fresh project admission",
      "967 failed sign-out (server error) restores the capture draft only after fresh project admission",
      "967 failed sign-out never restores a draft after confirmed sign-out",
      "967 failed sign-out never restores a draft after different account",
      "#1072 Sources reopens read-only after an Editor becomes a Viewer during a sign-in outage",
      "#1072 retry an unconfirmed image save with same image",
      "#1072 retry an unconfirmed image save with different bytes",
      "#1072 retry an unconfirmed image save with different person",
      "#1072 retry an unconfirmed image save with different project",
      "#1072 retry an unconfirmed image save with discarded draft",
    ]),
  }),
  descriptor({
    id: "research-293",
    config: auth,
    grep: "Research #293 imported provenance and exact origin navigation",
    workers: 1,
    expected: expected(authProject, authFile, [
      "Research #293 imported provenance and exact origin navigation at 1280x800",
      "Research #293 imported provenance and exact origin navigation at 1024x768",
    ]),
  }),
  descriptor({
    id: "attribution",
    config: "playwright.attribution.config.ts",
    // The config's grep remains the selection authority.
    expected: [
      ...expected(attributionProject, catalogFile, [
        "RS#292 exact imported Library view at 1280x800",
        "RS#292 exact imported Library view at 1024x768",
        "RS#292 exact imported Library view keeps nothing for signed out",
        "RS#292 exact imported Library view keeps nothing for another account",
        "#1217 project drafts follow verified membership and stay private across accounts",
        "#1217 downtime notice warns for either changed field until cancelled",
        "#1217 warns on reload and keeps the note when I stay",
        "#1217 warns on tab close and keeps the note when I stay",
        "#1217 Back to Sources keeps a note until saved, then reload is quiet",
        "#1217 switching quote editors keeps both drafts",
        "#1217 saving a citation preserves the new quote draft",
        "#1217 saving a citation preserves the existing quote draft",
        "#1217 a newer quote requires review before saving a returning draft",
        "Sources creator attribution and scoped roster at 1280x800",
        "Sources creator attribution and scoped roster at 1024x768",
        "notices a newly arrived source and dates it today for a signed-in member",
        "#852 no leftover interface for a member",
        "#852 no leftover interface for a downtime manager",
        "Sources standalone toolbar is compact and responsive (Web)",
        "#566 web Library export at 1440x900",
        "#566 web Library export at 900x800",
        "#820 Tab follows the header as it is on screen at 1280x800 (Web)",
        "#820 Tab follows the header as it is on screen at 1024x768 (Web)",
        "#820 Tab follows the header as it is on screen at 1600x900 (Web)",
        "#820 Tab follows the header as it is on screen at 760x768 (Web)",
        "#820 Tab follows the header as it is on screen at 760x768 at 125% (Web)",
        "#819 the header says when the project's reads fail and recovers by itself (Web)",
      ]),
      ...expected(
        attributionProject,
        catalogFile,
        [
          "Find highlights and seeks both Cyrillic transcript occurrences",
          "Find wraps, seeks and scrolls without changing capture at 1280x800",
          "Find wraps, seeks and scrolls without changing capture at 1024x768",
          "#714 finished captions appear in the open source",
          "#825 Open source on the Web opens the clip's range: the same transcript",
          "#825 Open source on the Web opens the clip's range: a later transcript",
          "#825 Open source on the Web opens the clip's range: no logged transcript",
          "#826 View in Library opens the exact clip just logged (Web)",
          "#825 edits to a clip opened from Library survive an expired session",
          "#825 Open source on the Web says when the clip's range no longer fits",
        ],
        "video source transcript column (RS-DF-13d)",
      ),
    ],
  }),
]);

export function getNamedCheck(id) {
  const check = namedChecks.find((c) => c.id === id);
  if (!check) throw new Error("Unknown named browser check: " + id);
  return check;
}

export function namedBrowserArgs(check) {
  return [
    "node_modules/@playwright/test/cli.js",
    "test",
    "--config",
    check.config,
    ...(check.grep === undefined ? [] : ["--grep", check.grep]),
    ...(check.workers === undefined ? [] : ["--workers=" + check.workers]),
  ];
}

export function namedBrowserEnv(check, base = process.env) {
  const env = { ...base };
  if (check.id === "source-dedup") env.CI = "true";
  if (check.id === "research-276") {
    delete env.VERA274_NATIVE;
    delete env.VERA48_TEST_PG_URL;
  }
  if (check.id === "attribution") env.VITE_MANAGED_RESEARCH = "false";
  return env;
}
