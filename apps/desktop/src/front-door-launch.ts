import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const invalidConfiguration = () =>
  new Error("Invalid VERA owner front-door configuration.");

/** The private owner listener, not the public cloud or Authoring origin. */
export function parseOwnerOrigin(input: string): string {
  try {
    const parsed = new URL(input);
    const port = Number(parsed.port);
    if (
      parsed.protocol !== "http:" ||
      parsed.hostname !== "127.0.0.1" ||
      !Number.isInteger(port) ||
      port < 1024 ||
      port > 65535 ||
      input !== parsed.origin
    ) {
      throw invalidConfiguration();
    }
    return parsed.origin;
  } catch {
    throw invalidConfiguration();
  }
}

/** Only call with the main-owned origin returned by parseOwnerOrigin.
 * The server, not this policy, authorizes individual routes and projects. */
export function isOwnerNavigation(origin: string, candidate: string): boolean {
  try {
    const target = new URL(candidate);
    return (
      target.protocol === "http:" &&
      target.origin === origin &&
      !target.username &&
      !target.password
    );
  } catch {
    return false;
  }
}

/** The address to hand to the system browser for a link that asks for a new
 * window, or undefined to refuse it. Web pages over HTTPS only. */
export function ownerExternalLink(candidate: string): string | undefined {
  try {
    const target = new URL(candidate);
    return target.protocol === "https:" && !target.username && !target.password
      ? target.href
      : undefined;
  } catch {
    return undefined;
  }
}

declare const ownerLauncher: unique symbol;
type OwnerLauncherUrl = string & { readonly [ownerLauncher]: true };

/** The service creates this exact file atomically in its private home.
 * Check metadata only: never read, parse or log its one-time credential.
 * The local OS account is trusted; this is not protection against that account
 * replacing its own launcher after validation. Validate immediately at launch. */
export async function validateOwnerLauncher(
  home: string,
): Promise<OwnerLauncherUrl> {
  try {
    const uid = process.getuid?.();
    if (uid === undefined || !isAbsolute(home) || resolve(home) !== home) {
      throw invalidConfiguration();
    }
    const directory = await lstat(home);
    if (
      !directory.isDirectory() ||
      directory.uid !== uid ||
      (directory.mode & 0o7777) !== 0o700 ||
      (await realpath(home)) !== home
    ) {
      throw invalidConfiguration();
    }
    const launcher = join(home, "VERA Research.html");
    const file = await lstat(launcher);
    if (
      !file.isFile() ||
      file.uid !== uid ||
      (file.mode & 0o7777) !== 0o600 ||
      file.nlink !== 1 ||
      (await realpath(launcher)) !== launcher
    ) {
      throw invalidConfiguration();
    }
    return pathToFileURL(launcher).href as OwnerLauncherUrl;
  } catch {
    // Filesystem errors can contain private paths; expose only a safe error.
    throw invalidConfiguration();
  }
}

export type OwnerLaunchState =
  "pending" | "launching" | "submitting" | "entered";

/** The only programmatic file load. Consume before invoking Electron loadURL.
 * Navigation events (including redirects) never authorize a file URL. */
export function initialOwnerLauncher(
  url: OwnerLauncherUrl,
  state: OwnerLaunchState,
): { url: OwnerLauncherUrl; state: "launching" } | undefined {
  return state === "pending" ? { url, state: "launching" } : undefined;
}

/** Apply independently to each top-level navigation and redirect. During the
 * initial file submission allow only the existing owner entry and its root
 * redirect. Do not reset this state to retry an expired or failed session. */
export function decideOwnerNavigation(
  origin: string,
  state: OwnerLaunchState,
  candidate: string,
): { allowed: boolean; state: OwnerLaunchState } {
  if (state === "pending" || !isOwnerNavigation(origin, candidate)) {
    return { allowed: false, state };
  }
  if (state === "entered") return { allowed: true, state };
  if (state === "launching" && candidate === `${origin}/auth/owner`) {
    return { allowed: true, state: "submitting" };
  }
  if (state === "submitting" && candidate === `${origin}/`) {
    return { allowed: true, state: "entered" };
  }
  return { allowed: false, state };
}
