import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyResearch276Report } from "./research-276-report.mjs";

// Independent literal names: changing the verifier's allowlist should not
// silently change this fixture's expected acceptance cases.
const names = [
  "open video receives another member's clips without disturbing draft; hidden observer sends no refreshes",
  "Library arrivals Show targets the exact record and preserves docked detail across page churn",
  "open audio selection list refreshes while its name and bounds remain unsaved",
  "open still source receives a collaborator crop without resetting selected still or draft",
];
function report() {
  return {
    errors: [],
    suites: [
      {
        title: "browser-auth.spec.ts",
        suites: [
          {
            title: "Research #276 live arrivals",
            specs: names.map((title, i) => ({
              title,
              ok: true,
              tests: [
                {
                  projectName: "chromium-auth",
                  expectedStatus: "passed",
                  status: "expected",
                  results: [
                    {
                      status: "passed",
                      attachments:
                        i === 1
                          ? []
                          : [
                              {
                                name: "live-arrivals",
                                contentType: "application/json",
                                body: Buffer.from(
                                  JSON.stringify({
                                    arrivalMs: 4000,
                                    ...(i === 0 ? { hiddenRequests: [] } : {}),
                                    savedId: "saved",
                                    creatorId: "actor",
                                    preservedDraft: true,
                                  }),
                                ).toString("base64"),
                              },
                            ],
                    },
                  ],
                },
              ],
            })),
          },
        ],
      },
    ],
  };
}
const specs = (r) => r.suites[0].suites[0].specs;
test("verifies the exact four named successful cases and three receipts", () => {
  assert.deepEqual(
    verifyResearch276Report(report(), 0),
    [0, 2, 3].map((i) => ({
      title: names[i],
      receipt: {
        arrivalMs: 4000,
        ...(i === 0 ? { hiddenRequests: [] } : {}),
        savedId: "saved",
        creatorId: "actor",
        preservedDraft: true,
      },
    })),
  );
});
for (const [name, mutate] of [
  [
    "zero tests",
    (r) => {
      specs(r).length = 0;
    },
  ],
  ["missing test", (r) => specs(r).pop()],
  [
    "missing Library case despite all timing receipts",
    (r) => specs(r).splice(1, 1),
  ],
  [
    "duplicate title",
    (r) => {
      specs(r)[3].title = specs(r)[0].title;
    },
  ],
  [
    "wrong title",
    (r) => {
      specs(r)[3].title = "unrelated";
    },
  ],
  [
    "wrong describe",
    (r) => {
      r.suites[0].suites[0].title = "other";
    },
  ],
  [
    "wrong project",
    (r) => {
      specs(r)[0].tests[0].projectName = "chromium";
    },
  ],
  [
    "skip",
    (r) => {
      specs(r)[0].tests[0].results[0].status = "skipped";
    },
  ],
  [
    "unexpected",
    (r) => {
      specs(r)[0].tests[0].status = "unexpected";
    },
  ],
  [
    "flaky",
    (r) => {
      specs(r)[0].tests[0].status = "flaky";
    },
  ],
  [
    "retry",
    (r) => {
      specs(r)[0].tests[0].results.unshift({ status: "failed" });
    },
  ],
  [
    "expected failure",
    (r) => {
      specs(r)[0].tests[0].expectedStatus = "failed";
    },
  ],
  [
    "missing receipt",
    (r) => {
      specs(r)[0].tests[0].results[0].attachments = [];
    },
  ],
  [
    "duplicate receipt",
    (r) => {
      const a = specs(r)[0].tests[0].results[0].attachments;
      a.push(a[0]);
    },
  ],
  [
    "bad receipt",
    (r) => {
      specs(r)[0].tests[0].results[0].attachments[0].body = "bad";
    },
  ],
  [
    "runner error",
    (r) => {
      r.errors.push({ message: "error" });
    },
  ],
]) {
  test("rejects " + name, () => {
    const r = report();
    mutate(r);
    assert.throws(() => verifyResearch276Report(r, 0));
  });
}
test("rejects a nonempty, missing or numeric hidden-request receipt", () => {
  for (const hiddenRequests of [["/items"], undefined, 0]) {
    const r = report();
    const attachment = specs(r)[0].tests[0].results[0].attachments[0];
    const receipt = JSON.parse(Buffer.from(attachment.body, "base64"));
    receipt.hiddenRequests = hiddenRequests;
    attachment.body = Buffer.from(JSON.stringify(receipt)).toString("base64");
    assert.throws(() => verifyResearch276Report(r, 0));
  }
});
test("rejects an extra result even when the first result passed", () => {
  const r = report();
  const results = specs(r)[0].tests[0].results;
  results.push(structuredClone(results[0]));
  assert.throws(
    () => verifyResearch276Report(r, 0),
    /Retries are not acceptance/,
  );
});
test("rejects nonzero and missing child status and malformed report", () => {
  assert.throws(() => verifyResearch276Report(report(), 1));
  assert.throws(() => verifyResearch276Report(report(), null));
  assert.throws(() => verifyResearch276Report({}, 0));
});

test("identifies a missing top-level suites field", () => {
  const r = report();
  delete r.suites;
  assert.throws(() => verifyResearch276Report(r, 0), {
    code: "ERR_ASSERTION",
    message: /report\.suites.*array/i,
  });
});

test("identifies malformed top-level suites", () => {
  for (const suites of [undefined, null, {}, "", "suite", 42, true]) {
    const r = { ...report(), suites };
    assert.throws(() => verifyResearch276Report(r, 0), {
      code: "ERR_ASSERTION",
      message: /report\.suites.*array/i,
    });
  }
});

test("identifies a malformed report root", () => {
  for (const r of [undefined, null, [], "", 42, false]) {
    assert.throws(() => verifyResearch276Report(r, 0), {
      code: "ERR_ASSERTION",
      message: /invalid report: expected an object/i,
    });
  }
});

test("identifies missing or malformed top-level errors", () => {
  const missing = report();
  delete missing.errors;
  const malformed = [
    missing,
    ...[undefined, null, {}, "", 0, false].map((errors) => ({
      ...report(),
      errors,
    })),
  ];
  for (const r of malformed) {
    assert.throws(() => verifyResearch276Report(r, 0), {
      code: "ERR_ASSERTION",
      message: /report\.errors.*array/i,
    });
  }
});

test("preserves failure for actual runner errors before suites validation", () => {
  const r = report();
  r.errors.push({ message: "synthetic runner error" });
  delete r.suites;
  assert.throws(() => verifyResearch276Report(r, 0), {
    code: "ERR_ASSERTION",
    message: /Unexpected runner errors.*report\.errors/,
  });
});

test("a well-shaped empty suites collection is not successful acceptance", () => {
  assert.throws(
    () => verifyResearch276Report({ errors: [], suites: [] }, 0),
    /Missing cases:/,
  );
});

test("nonzero child status takes precedence over malformed report", () => {
  for (const status of [1, null, undefined]) {
    assert.throws(
      () => verifyResearch276Report(null, status),
      /Live arrivals browser command failed/,
    );
  }
});
