// Only the selection identities in a Playwright JSON --list report matter here.
// The separate runtime receipt verifiers must still prove actual test execution.
function object(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid discovery report " + field + ": expected object");
  return value;
}

function array(value, field) {
  if (!Array.isArray(value))
    throw new Error("Invalid discovery report " + field + ": expected array");
  return value;
}

function string(value, field) {
  if (typeof value !== "string" || !value.trim())
    throw new Error("Invalid discovery report " + field + ": expected string");
  return value;
}

function optionalArray(value, field) {
  return value === undefined ? [] : array(value, field);
}

export function listedCases(report) {
  object(report, "root");
  if (array(report.errors, "errors").length)
    throw new Error("Playwright discovery reported errors");
  const rows = [];
  function visit(suite, parents) {
    object(suite, "suite");
    const path = [...parents, string(suite.title, "suite.title")];
    for (const spec of optionalArray(suite.specs, "suite.specs")) {
      object(spec, "spec");
      const file = string(spec.file, "spec.file");
      const title = string(spec.title, "spec.title");
      if (path[0] !== file)
        throw new Error(
          "Invalid discovery report: spec.file does not match file suite: " +
            file,
        );
      const tests = array(spec.tests, "spec.tests");
      if (!tests.length)
        throw new Error(
          "Invalid discovery report: discovered spec has no project cases",
        );
      for (const test of tests) {
        object(test, "test");
        rows.push({
          file,
          title,
          project: string(test.projectName, "test.projectName"),
          parents: path,
        });
      }
    }
    for (const child of optionalArray(suite.suites, "suite.suites"))
      visit(child, path);
  }
  for (const suite of array(report.suites, "suites")) visit(suite, []);
  return rows;
}

function expectedParents(want) {
  return want.describe === undefined ? [want.file] : [want.file, want.describe];
}

function identity(project, file, title, parents) {
  return JSON.stringify([project, file, title, parents]);
}

function label({ project, title, parents }) {
  return [project, ...parents, title].join(" / ");
}

export function requireNamedCases(check, rows) {
  if (!Array.isArray(check.expected) || !check.expected.length)
    throw new Error(check.id + ": empty expected inventory");
  const expected = new Map();
  for (const want of check.expected) {
    const parents = expectedParents(want);
    const key = identity(want.project, want.file, want.title, parents);
    if (expected.has(key))
      throw new Error(
        check.id +
          ": duplicate expected identity: " +
          label({ ...want, parents }),
      );
    expected.set(key, label({ ...want, parents }));
  }
  const actual = new Map();
  for (const got of rows) {
    const key = identity(got.project, got.file, got.title, got.parents);
    const previous = actual.get(key);
    actual.set(key, { name: label(got), count: (previous?.count ?? 0) + 1 });
  }
  const missing = [];
  const duplicate = [];
  const unexpected = [];
  for (const [key, name] of expected) if (!actual.has(key)) missing.push(name);
  for (const [key, { name, count }] of actual) {
    if (count > 1) duplicate.push(name + " x" + count);
    if (!expected.has(key)) unexpected.push(name);
  }
  if (
    rows.length !== check.expected.length ||
    missing.length ||
    duplicate.length ||
    unexpected.length
  ) {
    throw new Error(
      check.id +
        ": expected " +
        check.expected.length +
        ", discovered " +
        rows.length +
        "; missing: " +
        (missing.join("; ") || "none") +
        "; duplicate: " +
        (duplicate.join("; ") || "none") +
        "; unexpected: " +
        (unexpected.join("; ") || "none"),
    );
  }
}
