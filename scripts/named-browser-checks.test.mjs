import assert from "node:assert/strict";
import test from "node:test";
import {
  getNamedCheck,
  namedChecks,
  namedBrowserArgs,
  namedBrowserEnv,
} from "./named-browser-checks.mjs";
import {
  listedCases,
  requireNamedCases,
} from "./named-browser-discovery-report.mjs";

// Independent literal inventory from the required Check lanes.
const contracts = [
  {
    id: "source-dedup",
    argv: [
      "--config",
      "playwright.auth.config.ts",
      "--grep",
      "Research #275 simultaneous contributor adds and source navigation$",
      "--workers=1",
    ],
    project: "chromium-auth",
    file: "browser-auth.spec.ts",
    names: [
      ["Research #275 simultaneous contributor adds and source navigation"],
    ],
  },
  {
    id: "research-276",
    argv: [
      "--config",
      "playwright.auth.config.ts",
      "--grep",
      "Research #276 live arrivals",
      "--workers=1",
    ],
    project: "chromium-auth",
    file: "browser-auth.spec.ts",
    names: [
      [
        "open video receives another member's clips without disturbing draft; hidden observer sends no refreshes",
        "Research #276 live arrivals",
      ],
      [
        "Library arrivals Show targets the exact record and preserves docked detail across page churn",
        "Research #276 live arrivals",
      ],
      [
        "open audio selection list refreshes while its name and bounds remain unsaved",
        "Research #276 live arrivals",
      ],
      [
        "open still source receives a collaborator crop without resetting selected still or draft",
        "Research #276 live arrivals",
      ],
    ],
  },
  {
    id: "session-expiry",
    argv: [
      "--config",
      "playwright.auth.config.ts",
      "--grep",
      "RS-DF-22 rebuilt Capture Frame|#1025|RS-772|850 a brief connection failure|967 failed sign-out|#1072",
    ],
    project: "chromium-auth",
    file: "browser-auth.spec.ts",
    names: [
      [
        "RS-DF-22 rebuilt Capture Frame restores same-account edits and refuses different account",
      ],
      [
        "RS-DF-22 rebuilt Capture Frame restores same-account edits and refuses revoked access",
      ],
      ["#1025 expiry timing and replaced transcript recovery at 1280x800"],
      ["#1025 expiry timing and replaced transcript recovery at 1024x768"],
      [
        "RS-772 fresh sign-in, no-draft Library renewal, and source input recovery stay scoped to the original tab",
      ],
      [
        "RS-772 an unsaved Library clip note and Topics edit come back after signing in again",
      ],
      [
        "RS-772 a different person finds nothing of the earlier person's project on the page, in the address, in storage or in memory",
      ],
      [
        "850 a brief connection failure keeps the range and note, and the page recovers by itself",
      ],
      [
        "967 failed sign-out (offline) restores the capture draft only after fresh project admission",
      ],
      [
        "967 failed sign-out (server error) restores the capture draft only after fresh project admission",
      ],
      ["967 failed sign-out never restores a draft after confirmed sign-out"],
      ["967 failed sign-out never restores a draft after different account"],
      [
        "#1072 Sources reopens read-only after an Editor becomes a Viewer during a sign-in outage",
      ],
      ["#1072 retry an unconfirmed image save with same image"],
      ["#1072 retry an unconfirmed image save with different bytes"],
      ["#1072 retry an unconfirmed image save with different person"],
      ["#1072 retry an unconfirmed image save with different project"],
      ["#1072 retry an unconfirmed image save with discarded draft"],
    ],
  },
  {
    id: "research-293",
    argv: [
      "--config",
      "playwright.auth.config.ts",
      "--grep",
      "Research #293 imported provenance and exact origin navigation",
      "--workers=1",
    ],
    project: "chromium-auth",
    file: "browser-auth.spec.ts",
    names: [
      [
        "Research #293 imported provenance and exact origin navigation at 1280x800",
      ],
      [
        "Research #293 imported provenance and exact origin navigation at 1024x768",
      ],
    ],
  },
  {
    id: "attribution",
    argv: ["--config", "playwright.attribution.config.ts"],
    project: "chromium-attribution",
    file: "research-catalog.spec.ts",
    names: [
      ["RS#292 exact imported Library view at 1280x800"],
      ["RS#292 exact imported Library view at 1024x768"],
      ["RS#292 exact imported Library view keeps nothing for signed out"],
      ["RS#292 exact imported Library view keeps nothing for another account"],
      [
        "#1217 project drafts follow verified membership and stay private across accounts",
      ],
      ["#1217 downtime notice warns for either changed field until cancelled"],
      ["#1217 warns on reload and keeps the note when I stay"],
      ["#1217 warns on tab close and keeps the note when I stay"],
      ["#1217 Back to Sources keeps a note until saved, then reload is quiet"],
      ["#1217 switching quote editors keeps both drafts"],
      ["#1217 saving a citation preserves the new quote draft"],
      ["#1217 saving a citation preserves the existing quote draft"],
      ["#1217 a newer quote requires review before saving a returning draft"],
      ["Sources creator attribution and scoped roster at 1280x800"],
      ["Sources creator attribution and scoped roster at 1024x768"],
      [
        "notices a newly arrived source and dates it today for a signed-in member",
      ],
      ["#852 no leftover interface for a member"],
      ["#852 no leftover interface for a downtime manager"],
      ["Sources standalone toolbar is compact and responsive (Web)"],
      ["#566 web Library export at 1440x900"],
      ["#566 web Library export at 900x800"],
      ["#820 Tab follows the header as it is on screen at 1280x800 (Web)"],
      ["#820 Tab follows the header as it is on screen at 1024x768 (Web)"],
      ["#820 Tab follows the header as it is on screen at 1600x900 (Web)"],
      ["#820 Tab follows the header as it is on screen at 760x768 (Web)"],
      [
        "#820 Tab follows the header as it is on screen at 760x768 at 125% (Web)",
      ],
      [
        "#819 the header says when the project's reads fail and recovers by itself (Web)",
      ],
      [
        "Find highlights and seeks both Cyrillic transcript occurrences",
        "video source transcript column (RS-DF-13d)",
      ],
      [
        "Find wraps, seeks and scrolls without changing capture at 1280x800",
        "video source transcript column (RS-DF-13d)",
      ],
      [
        "Find wraps, seeks and scrolls without changing capture at 1024x768",
        "video source transcript column (RS-DF-13d)",
      ],
      [
        "#714 finished captions appear in the open source",
        "video source transcript column (RS-DF-13d)",
      ],
      [
        "#825 Open source on the Web opens the clip's range: the same transcript",
        "video source transcript column (RS-DF-13d)",
      ],
      [
        "#825 Open source on the Web opens the clip's range: a later transcript",
        "video source transcript column (RS-DF-13d)",
      ],
      [
        "#825 Open source on the Web opens the clip's range: no logged transcript",
        "video source transcript column (RS-DF-13d)",
      ],
      [
        "#826 View in Library opens the exact clip just logged (Web)",
        "video source transcript column (RS-DF-13d)",
      ],
      [
        "#825 edits to a clip opened from Library survive an expired session",
        "video source transcript column (RS-DF-13d)",
      ],
      [
        "#825 Open source on the Web says when the clip's range no longer fits",
        "video source transcript column (RS-DF-13d)",
      ],
    ],
  },
];

function report(contract, names = contract.names) {
  const fileSuite = { title: contract.file, specs: [], suites: [] };
  for (const [title, describe] of names) {
    let suite = fileSuite;
    if (describe !== undefined) {
      suite = fileSuite.suites.find((child) => child.title === describe);
      if (!suite) {
        suite = { title: describe, specs: [] };
        fileSuite.suites.push(suite);
      }
    }
    suite.specs.push({
      title,
      file: contract.file,
      tests: [{ projectName: contract.project, results: [] }],
    });
  }
  return { errors: [], suites: [fileSuite] };
}

test("the five immutable descriptors retain exactly 1/4/18/2/37 identities", () => {
  assert.deepEqual(
    namedChecks.map(({ id }) => id),
    [
      "source-dedup",
      "research-276",
      "session-expiry",
      "research-293",
      "attribution",
    ],
  );
  assert.deepEqual(
    namedChecks.map(({ expected }) => expected.length),
    [1, 4, 18, 2, 37],
  );
  assert.ok(Object.isFrozen(namedChecks));
  for (const contract of contracts) {
    const check = getNamedCheck(contract.id);
    assert.deepEqual(
      check.expected,
      contract.names.map(([title, describe]) => ({
        title,
        describe,
        project: contract.project,
        file: contract.file,
      })),
    );
    assert.ok(Object.isFrozen(check));
    assert.ok(Object.isFrozen(check.expected));
    assert.ok(check.expected.every(Object.isFrozen));
    assert.deepEqual(namedBrowserArgs(check), [
      "node_modules/@playwright/test/cli.js",
      "test",
      ...contract.argv,
    ]);
  }
  assert.throws(() => getNamedCheck("other"), /Unknown named browser check/);
});

test("environment preserves existing runtime behavior and never mutates caller", () => {
  const base = {
    CI: "false",
    VERA274_NATIVE: "1",
    VERA48_TEST_PG_URL: "synthetic",
    VITE_MANAGED_RESEARCH: "true",
    OTHER: "keep",
  };
  assert.deepEqual(namedBrowserEnv(getNamedCheck("source-dedup"), base), {
    ...base,
    CI: "true",
  });
  assert.deepEqual(namedBrowserEnv(getNamedCheck("research-276"), base), {
    CI: "false",
    VITE_MANAGED_RESEARCH: "true",
    OTHER: "keep",
  });
  assert.deepEqual(
    namedBrowserEnv(getNamedCheck("session-expiry"), base),
    base,
  );
  assert.deepEqual(namedBrowserEnv(getNamedCheck("attribution"), base), {
    ...base,
    VITE_MANAGED_RESEARCH: "false",
  });
  assert.equal(base.VERA274_NATIVE, "1");
  assert.equal(base.VERA48_TEST_PG_URL, "synthetic");
  assert.equal(base.CI, "false");
  assert.equal(base.VITE_MANAGED_RESEARCH, "true");
});

for (const contract of contracts) {
  test(
    contract.id + " accepts the exact independent list in either order",
    () => {
      const check = getNamedCheck(contract.id);
      const rows = listedCases(report(contract));
      assert.deepEqual(
        rows.map(({ title }) => title),
        contract.names.map(([title]) => title),
      );
      requireNamedCases(check, rows);
      requireNamedCases(check, [...rows].reverse());
    },
  );
  test(contract.id + " rejects zero and wrong same-count identity", () => {
    const check = getNamedCheck(contract.id);
    assert.throws(
      () => requireNamedCases(check, listedCases({ errors: [], suites: [] })),
      new RegExp("expected " + contract.names.length + ", discovered 0"),
    );
    const wrong = report(contract, [
      ["replacement case", contract.names[0][1]],
      ...contract.names.slice(1),
    ]);
    assert.throws(
      () => requireNamedCases(check, listedCases(wrong)),
      /missing: .+; duplicate: none; unexpected: .+replacement case/,
    );
  });
}

const expiry = contracts[2];
const expiryCheck = getNamedCheck("session-expiry");

test("old retired selector zero matches and partial surviving replacement fail", () => {
  const retired = {
    ...expiryCheck,
    grep: "RS-DF-22 expiry hides private data",
  };
  assert.throws(
    () => requireNamedCases(retired, listedCases(report(expiry, []))),
    /expected 18, discovered 0; missing: .*different account.*revoked access/,
  );
  assert.throws(
    () =>
      requireNamedCases(
        expiryCheck,
        listedCases(report(expiry, [expiry.names[0]])),
      ),
    /expected 18, discovered 1; missing: .*refuses revoked access/,
  );
});

test("772 named expiry inventory refuses the old two-case selection", () => {
  assert.throws(
    () =>
      requireNamedCases(
        expiryCheck,
        listedCases(report(expiry, expiry.names.slice(0, 2))),
      ),
    /expected 18, discovered 2; missing: .*RS-772/,
  );
});

test("duplicate at equal count and duplicate extra project case fail", () => {
  assert.throws(
    () =>
      requireNamedCases(
        expiryCheck,
        listedCases(
          report(expiry, [
            expiry.names[0],
            expiry.names[0],
            ...expiry.names.slice(2),
          ]),
        ),
      ),
    /missing: .*revoked access; duplicate: .*different account x2/,
  );
  const extra = report(expiry);
  extra.suites[0].specs[0].tests.push({ projectName: "chromium-auth" });
  assert.throws(
    () => requireNamedCases(expiryCheck, listedCases(extra)),
    /expected 18, discovered 19; missing: none; duplicate: .*x2/,
  );
});

test("wrong file, project, describe and deeper nested describe cannot pass", () => {
  const wrongFile = report({ ...expiry, file: "other/browser-auth.spec.ts" });
  assert.throws(
    () => requireNamedCases(expiryCheck, listedCases(wrongFile)),
    /unexpected: .*other\/browser-auth.spec.ts/,
  );
  assert.throws(
    () =>
      requireNamedCases(
        expiryCheck,
        listedCases(report({ ...expiry, project: "chromium" })),
      ),
    /unexpected: chromium \/ /,
  );
  const arrivals = contracts[1];
  const check = getNamedCheck(arrivals.id);
  const wrongDescribe = report(
    arrivals,
    arrivals.names.map(([title]) => [title, "Wrong suite"]),
  );
  assert.throws(
    () => requireNamedCases(check, listedCases(wrongDescribe)),
    /unexpected: .*Wrong suite/,
  );
  const nested = report(arrivals);
  nested.suites[0].suites = [
    { title: "outer", suites: nested.suites[0].suites },
  ];
  assert.throws(
    () => requireNamedCases(check, listedCases(nested)),
    /unexpected: .*outer/,
  );
  const topLevelMoved = report(
    expiry,
    expiry.names.map(([title]) => [title, "New describe"]),
  );
  assert.throws(
    () => requireNamedCases(expiryCheck, listedCases(topLevelMoved)),
    /unexpected: .*New describe/,
  );
});

test("empty and duplicate expected inventories fail even with matching input", () => {
  const rows = listedCases(report(expiry));
  assert.throws(
    () => requireNamedCases({ ...expiryCheck, expected: [] }, []),
    /empty expected inventory/,
  );
  assert.throws(
    () =>
      requireNamedCases(
        {
          ...expiryCheck,
          expected: [expiryCheck.expected[0], expiryCheck.expected[0]],
        },
        rows,
      ),
    /duplicate expected identity/,
  );
});

test("malformed reports fail closed, including alongside otherwise valid identities", () => {
  const invalid = [
    null,
    [],
    {},
    { errors: [], suites: null },
    { errors: null, suites: [] },
    { errors: [{ message: "failure" }], suites: [] },
    { errors: [], suites: [null] },
  ];
  for (const mutate of [
    (r) => {
      r.suites[0].title = "";
    },
    (r) => {
      r.suites[0].specs = null;
    },
    (r) => {
      r.suites[0].suites = {};
    },
    (r) => {
      r.suites[0].specs.push(null);
    },
    (r) => {
      r.suites[0].specs[0].title = 12;
    },
    (r) => {
      r.suites[0].specs[0].file = "";
    },
    (r) => {
      r.suites[0].specs[0].file = "different.spec.ts";
    },
    (r) => {
      delete r.suites[0].specs[0].tests;
    },
    (r) => {
      r.suites[0].specs[0].tests = [];
    },
    (r) => {
      r.suites[0].specs[0].tests.push(null);
    },
    (r) => {
      r.suites[0].specs[0].tests.push({ projectName: " " });
    },
  ]) {
    const r = report(expiry);
    mutate(r);
    invalid.push(r);
  }
  for (const r of invalid)
    assert.throws(
      () => listedCases(r),
      /Invalid discovery report|Playwright discovery reported errors/,
    );
});
