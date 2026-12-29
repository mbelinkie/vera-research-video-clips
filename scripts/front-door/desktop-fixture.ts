// Opt-in synthetic acceptance runner; never opens an installed app or live pilot.
import { spawn } from "node:child_process";
import { mkdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { desktopFixtureLaunch } from "./desktop-fixture-config.ts";

if (process.platform !== "darwin" || process.arch !== "x64")
  throw new Error("Run the packaged fixture on the Intel Mac.");
if (process.argv.length !== 2)
  throw new Error("Usage: npm run desktop:fixture");
if (
  !process.env.VERA_AUTHORING_CHECKOUT ||
  !process.env.VERA_FIXTURE_JOURNAL_SECOND_ROOT
)
  throw new Error(
    "Set VERA_AUTHORING_CHECKOUT and VERA_FIXTURE_JOURNAL_SECOND_ROOT to disposable checkout/scratch paths.",
  );
const repository = await realpath(process.cwd());
const web = join(repository, "dist/web");
const secondRoot = await realpath(process.env.VERA_FIXTURE_JOURNAL_SECOND_ROOT);
if (!(await stat(join(web, "index.html"))).isFile())
  throw new Error("Build the Research hosted renderer first.");
if (
  !(
    await stat(
      join(
        repository,
        "out/VERA-darwin-x64/VERA.app/Contents/MacOS/research-video-clips",
      ),
    )
  ).isFile()
)
  throw new Error("Build the unsigned VERA Intel package first.");

const { startSyntheticMac } =
  await import("../pilot-host/testing/shared-mac.ts");
const mac = await startSyntheticMac({ secondRoot, researchWeb: web });
try {
  const opened = await mac.pilot(
    "shared-activate",
    mac.live,
    mac.at("pictures"),
  );
  if (
    opened.code !== 0 ||
    !opened.output.includes("The shared catalog is open.")
  )
    throw new Error(
      `Synthetic catalog activation failed (exit ${opened.code}).`,
    );
  const launch = desktopFixtureLaunch({
    repository,
    root: mac.root,
    ownerHome: mac.home,
    ports: mac.ports,
    path: process.env.PATH ?? "/usr/bin:/bin",
  });
  await mkdir(launch.profile, { mode: 0o700 });
  const child = spawn(launch.executable, launch.args, {
    env: launch.env,
    stdio: "inherit",
  });
  const stop = () => child.kill("SIGTERM");
  const timeout = setTimeout(stop, 10 * 60_000);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    console.log(
      `Synthetic catalog project: ${mac.projectId}. Quit VERA when finished; fixture limit 10 minutes.`,
    );
    const [code, signal] = (await once(child, "exit")) as [
      number | null,
      string | null,
    ];
    if (code !== 0 || signal)
      throw new Error(`Fixture app exited: ${code ?? signal}.`);
  } finally {
    clearTimeout(timeout);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  }
} finally {
  await mac.stop();
}
