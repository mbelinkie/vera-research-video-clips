import { writeFileSync } from "node:fs";
import { knownAssertion } from "./test-timezones.mjs";

// Supplemental receipt for errors omitted by the standard Vitest JSON reporter.
// Do not write actual assertion values or unrelated error payloads to disk.
export default class TimezoneGuardReporter {
  onTestRunEnd(modules, unhandledErrors, reason) {
    const known = [];
    let suiteErrors = 0;
    for (const module of modules) {
      suiteErrors += module.errors().length;
      for (const suite of module.children.allSuites()) {
        suiteErrors += suite.errors().length;
      }
      for (const test of module.children.allTests("failed")) {
        const file = module.relativeModuleId;
        const name = test.fullName.replaceAll(" > ", " ");
        if (knownAssertion(process.env.TZ, file, name, test.result().errors)) {
          known.push({ file, name });
        }
      }
    }
    writeFileSync(
      process.env.VERA_TIMEZONE_GUARD_REPORT,
      JSON.stringify({
        reason,
        unhandled: unhandledErrors.length,
        suiteErrors,
        modules: modules.length,
        known,
      }),
    );
  }
}
