import assert from "node:assert/strict";
import test from "node:test";
import { requirePassingBaseline } from "./capture-crop-baseline.mjs";

test("accepts only a passing baseline with exit zero", () => {
  assert.doesNotThrow(() =>
    requirePassingBaseline("browser", { code: 0, status: "passed" }),
  );
  for (const [code, status] of [
    [1, "passed"],
    [0, "failed"],
    [0, "skipped"],
    [null, "passed"],
  ]) {
    assert.throws(
      () => requirePassingBaseline("browser", { code, status }),
      /^Error: Baseline failed: browser$/,
    );
  }
});

test("includes the first meaningful test error, bounded to 4000 characters", () => {
  const detail = "browserType.launch: Executable doesn't exist";
  const message = detail + "x".repeat(5000);
  assert.throws(
    () =>
      requirePassingBaseline("browser", {
        code: 1,
        status: "failed",
        messages: ["", "  ", message, "later error"],
      }),
    (error) =>
      error.message === "Baseline failed: browser\n" + message.slice(0, 4000),
  );
  assert.throws(
    () =>
      requirePassingBaseline(
        "browser",
        { code: 1, status: "failed", messages: [detail] },
        true,
      ),
    (error) => error.message === "Restored baseline failed: browser\n" + detail,
  );
});
