from pathlib import Path

path = Path("packages/catalog/src/index.test.ts")
source = path.read_text()
source = source.replace('const databases = new Set<PGlite>();', '''
const databases = new Set<PGlite>();
let phases: Record<string, number> = {};
function record(phase: string, started: number) {
  phases[phase] = Math.round((phases[phase] ?? 0) + performance.now() - started);
}
async function profiledMigrations(database: PGlite, started: number) {
  await database.waitReady;
  record("ready_ms", started);
  phases.databases = (phases.databases ?? 0) + 1;
  const migrating = performance.now();
  await runCloudMigrations(database);
  record("migrations_ms", migrating);
}
''')
source = source.replace('afterEach(async () => {', 'afterEach(async ({ task }) => {\n  const closing = performance.now();')
source = source.replace('  databases.clear();', '''  databases.clear();
  record("cleanup_ms", closing);
  console.log("[catalog-profile]", task.name, JSON.stringify(phases));
  phases = {};
''', 1)
source = source.replace('const database = new PGlite();', 'const starting = performance.now();\n  const database = new PGlite();')
# Scope the replacement below the helper so it preserves the real migration call.
head, body = source.split('const digest =', 1)
source = head + 'const digest =' + body.replace('await runCloudMigrations(database);', 'await profiledMigrations(database, starting);')
needle = '    for (let index = 1; index <= 100; index += 1) {'
assert source.count(needle) == 1
source = source.replace(needle, '    const creatingRequests = performance.now();\n' + needle, 1)
start = source.index(needle)
needle = '    const advertisement = currentExportWorkerAdvertisement({'
end = source.index(needle, start)
source = source[:end] + '    record("additional_100_requests_ms", creatingRequests);\n' + source[end:]
start = source.index('async function createAcceptedLoggedExportResultFixture(')
head, tail = source[:start], source[start:]
needle = '  await profiledMigrations(database, starting);'
tail = tail.replace(needle, needle + '\n  const seeding = performance.now();', 1)
tail = tail.replace('  return {\n    database,', '  record("accepted_fixture_after_db_ms", seeding);\n  return {\n    database,', 1)
path.write_text(head + tail)
