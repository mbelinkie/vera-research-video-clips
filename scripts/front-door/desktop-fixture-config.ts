import { isAbsolute, join, resolve } from "node:path";
import { parseOwnerOrigin } from "../../apps/desktop/src/front-door-launch.ts";

/** Only the generated synthetic home and profile, never a configured pilot. */
export function desktopFixtureLaunch(input: {
  repository: string;
  root: string;
  ownerHome: string;
  ports: { owner: number; api: number; operator: number; authoring: number };
  path: string;
}) {
  for (const path of [input.repository, input.root, input.ownerHome]) {
    if (!isAbsolute(path) || resolve(path) !== path)
      throw new Error("Expected canonical fixture paths.");
  }
  if (input.ownerHome !== join(input.root, "pilot"))
    throw new Error("Expected the synthetic pilot home.");
  const ports = Object.values(input.ports);
  if (
    ports.some(
      (port) => !Number.isInteger(port) || port < 1024 || port > 65535,
    ) ||
    new Set(ports).size !== 4
  )
    throw new Error("Expected four distinct private fixture ports.");
  const profile = join(input.root, "electron-profile");
  return {
    executable: join(
      input.repository,
      "out/VERA-darwin-x64/VERA.app/Contents/MacOS/research-video-clips",
    ),
    profile,
    args: [`--user-data-dir=${profile}`],
    env: {
      HOME: input.root,
      PATH: input.path,
      VERA_DESKTOP_OWNER_HOME: input.ownerHome,
      VERA_DESKTOP_OWNER_ORIGIN: parseOwnerOrigin(
        `http://127.0.0.1:${input.ports.owner}`,
      ),
    },
  };
}
