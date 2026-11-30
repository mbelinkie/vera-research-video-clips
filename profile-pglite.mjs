import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2];
const require = createRequire(join(root, "package.json"));
const { PGlite } = await import(pathToFileURL(require.resolve("@electric-sql/pglite")));
const { runCloudMigrations } = await import(pathToFileURL(join(root, "packages/db-cloud/src/index.ts")));

let template;
for (let i = 0; i < 8; i++) {
  const start = performance.now();
  const clone = i % 2 === 1;
  const db = new PGlite(clone ? { loadDataDir: template } : {});
  await db.waitReady;
  const ready = performance.now();
  if (!clone) await runCloudMigrations(db);
  const migrated = performance.now();
  if (i === 0) template = await db.dumpDataDir("none");
  const dumped = performance.now();
  await db.close();
  console.log({
    clone,
    readyMs: Math.round(ready - start),
    migrationsMs: Math.round(migrated - ready),
    dumpMs: Math.round(dumped - migrated),
    closeMs: Math.round(performance.now() - dumped),
    bytes: template.size,
  });
}
