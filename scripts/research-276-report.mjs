import assert from "node:assert/strict";

export const suiteTitle = "Research #276 live arrivals";
export const expectedCases = [
  [
    "open video receives another member's clips without disturbing draft; hidden observer sends no refreshes",
    true,
  ],
  [
    "Library arrivals Show targets the exact record and preserves docked detail across page churn",
    false,
  ],
  [
    "open audio selection list refreshes while its name and bounds remain unsaved",
    true,
  ],
  [
    "open still source receives a collaborator crop without resetting selected still or draft",
    true,
  ],
];

// Playwright can exit successfully with skipped tests or tests that passed
// only after retry. This required step must prove all four named cases ran.
export function verifyResearch276Report(report, childStatus) {
  assert.equal(childStatus, 0, "Live arrivals browser command failed");
  assert.ok(
    report !== null && typeof report === "object" && !Array.isArray(report),
    "Invalid report: expected an object",
  );
  assert.ok(
    Array.isArray(report.errors),
    "Invalid report.errors: expected an array",
  );
  assert.deepEqual(
    report.errors,
    [],
    "Unexpected runner errors (report.errors)",
  );
  assert.ok(
    Array.isArray(report.suites),
    "Invalid report.suites: expected an array",
  );
  const remaining = new Map(expectedCases);
  const receipts = [];
  function visit(suite, parents) {
    const titles = [...parents, suite.title];
    for (const spec of suite.specs ?? []) {
      assert.ok(titles.includes(suiteTitle), "Wrong describe");
      assert.ok(
        remaining.has(spec.title),
        "Unexpected or duplicate case: " + spec.title,
      );
      assert.equal(spec.ok, true, "Spec did not pass");
      assert.equal(
        spec.tests.length,
        1,
        "Expected exactly one project per case",
      );
      const [test] = spec.tests;
      assert.equal(test.projectName, "chromium-auth");
      assert.equal(test.expectedStatus, "passed");
      assert.equal(test.status, "expected");
      assert.equal(test.results.length, 1, "Retries are not acceptance");
      const [run] = test.results;
      assert.equal(run.status, "passed");
      const attachments = (run.attachments ?? []).filter(
        (a) => a.name === "live-arrivals",
      );
      assert.equal(
        attachments.length,
        remaining.get(spec.title) ? 1 : 0,
        "Wrong timing receipt count",
      );
      for (const attachment of attachments) {
        assert.equal(attachment.contentType, "application/json");
        // These cases attach JSON inline, not an arbitrary filesystem path.
        assert.equal(typeof attachment.body, "string");
        const receipt = JSON.parse(
          Buffer.from(attachment.body, "base64").toString("utf8"),
        );
        assert.ok(
          Number.isFinite(receipt.arrivalMs) &&
            receipt.arrivalMs >= 0 &&
            receipt.arrivalMs <= 10_000,
          "Invalid arrival time",
        );
        assert.ok(
          typeof receipt.savedId === "string" && receipt.savedId.length > 0,
        );
        assert.ok(
          typeof receipt.creatorId === "string" && receipt.creatorId.length > 0,
        );
        assert.equal(receipt.preservedDraft, true);
        if (spec.title === expectedCases[0][0])
          assert.deepEqual(receipt.hiddenRequests, []);
        receipts.push({ title: spec.title, receipt });
      }
      remaining.delete(spec.title);
    }
    for (const child of suite.suites ?? []) visit(child, titles);
  }
  for (const suite of report.suites) visit(suite, []);
  assert.equal(
    remaining.size,
    0,
    "Missing cases: " + [...remaining.keys()].join(", "),
  );
  assert.equal(receipts.length, 3);
  return receipts;
}
