// script-to-timeline #2055: what the host tells Authoring about Research's private
// listener. Off unless AUTHORING_RESEARCH_PORT is set in pilot.env.
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

export type AuthoringResearchSettings = Readonly<{
  port: number;
  python: string;
  mediaRoot: string;
  exportRoot: string;
  preparedRoot?: string;
}>;

/** Where Authoring finds Research's private listener and its media tools. */
export const AUTHORING_RESEARCH_NAMES = [
  "SHARED_RESEARCH_PYTHON",
  "SHARED_RESEARCH_MEDIA_ROOT",
  "SHARED_RESEARCH_PREPARED_ROOT",
] as const;

/** Only AUTHORING_RESEARCH_PORT, which opens the listener, turns this on. Each
 * person's own access is proved to that listener; no credential is a setting. */
export async function authoringResearchSettings(
  env: Readonly<Record<string, string | undefined>>,
  pilotEnv: Readonly<Record<string, string | undefined>>,
  otherPorts: readonly (readonly [string, number])[],
  problems: string[],
): Promise<AuthoringResearchSettings | undefined> {
  const value = pilotEnv.AUTHORING_RESEARCH_PORT;
  if (value === undefined) return undefined;
  const before = problems.length;
  const port = Number(value);
  if (!/^[1-9]\d{3,4}$/u.test(value) || port < 1024 || port > 65_535)
    problems.push("AUTHORING_RESEARCH_PORT must be a port from 1024 to 65535");
  for (const [name, other] of otherPorts)
    if (other === port)
      problems.push(`AUTHORING_RESEARCH_PORT must differ from ${name}`);
  for (const name of AUTHORING_RESEARCH_NAMES) {
    const path = env[name];
    if (!path) {
      if (name !== "SHARED_RESEARCH_PREPARED_ROOT")
        problems.push(
          `${name} is missing in shared.env; AUTHORING_RESEARCH_PORT needs it`,
        );
      continue;
    }
    if (!isAbsolute(path) || resolve(path) !== path) {
      problems.push(`${name} must be a plain absolute path`);
      continue;
    }
    const info = await stat(path).catch(() => undefined);
    if (name !== "SHARED_RESEARCH_PYTHON") {
      if (!info?.isDirectory()) problems.push(`${name} is not a folder`);
    } else if (
      !info?.isFile() ||
      !(await access(path, constants.X_OK).then(
        () => true,
        () => false,
      ))
    )
      problems.push(`${name} is not a program this user can run`);
  }
  if (problems.length > before) return undefined;
  return {
    port,
    python: env.SHARED_RESEARCH_PYTHON!,
    mediaRoot: env.SHARED_RESEARCH_MEDIA_ROOT!,
    // The folder Research itself writes finished cuts to.
    exportRoot:
      pilotEnv.CLIP_EXPORT_DIR ??
      join(resolve(pilotEnv.DATA_DIR ?? "./data"), "exports"),
    ...(env.SHARED_RESEARCH_PREPARED_ROOT && {
      preparedRoot: env.SHARED_RESEARCH_PREPARED_ROOT,
    }),
  };
}
