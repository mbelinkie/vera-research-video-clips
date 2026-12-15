// Explicit disposable fixture for real Chrome capture: real managed cloud API,
// real Vite proxy, private synthetic catalog, no provider calls or worker.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { managedResearchEnvironment } from "../../scripts/start-research.ts";

const root = await mkdtemp(join(tmpdir(), "vera275-extension-"));
const children: { child: ChildProcess; exited: Promise<void> }[] = [];
let stopping = false;
let finish!: () => void;
const done = new Promise<void>((r) => {
  finish = r;
});
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const { child } of children)
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  await Promise.all(children.map(({ exited }) => exited));
  await rm(root, { recursive: true, force: true });
  finish();
}
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());

try {
  // Do not inherit account, provider or production configuration.
  const env = await managedResearchEnvironment(
    {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      DATA_DIR: root,
      VERA275_EXTENSION_FIXTURE: "1",
    },
    root,
  );
  for (const port of [43110, 43111, 43112]) {
    await new Promise<void>((r, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(port, "127.0.0.1", () =>
        probe.close((error) => (error ? reject(error) : r())),
      );
    });
  }
  function service(name: string, args: string[]) {
    const child = spawn(process.execPath, args, {
      cwd: resolve("."),
      env,
      stdio: "inherit",
    });
    const exited = new Promise<void>((r) => {
      child.once("exit", () => r());
      child.once("error", () => r());
    });
    children.push({ child, exited });
    void exited.then(() => {
      if (!stopping) {
        console.error(name + " stopped unexpectedly");
        process.exitCode = 1;
        void stop();
      }
    });
    return child;
  }
  async function ready(url: string, child: ChildProcess) {
    const deadline = Date.now() + 90_000;
    while (!stopping && child.exitCode === null && Date.now() < deadline) {
      try {
        if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok)
          return;
      } catch {
        /* Not listening yet. */
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("Fixture service not ready: " + url);
  }
  const cloud = service("cloud", [
    "--import",
    "tsx",
    "--import",
    "./tests/e2e/extension-metadata-fixture.ts",
    "apps/cloud-api/src/main.ts",
  ]);
  await ready("http://127.0.0.1:43111/health", cloud);
  // No local-agent/worker processes are needed for capture and source details.
  const web = service("web", [
    "node_modules/vite/bin/vite.js",
    "--config",
    "apps/web/vite.config.ts",
  ]);
  await ready("http://127.0.0.1:43112/", web);
  console.log(
    "Disposable #275 extension fixture ready at http://127.0.0.1:43112/",
  );
  await done;
} finally {
  await stop();
}
