import type { AccountFailure, AccountSession } from "./account-state.ts";
import { z } from "zod";
import type {
  PlannedDowntimeProjection,
  PlannedDowntimeRequest,
} from "@research-video/contracts";
/** Production browsers never receive or send bearer credentials. */
export const browserMode =
  import.meta.env.PROD || import.meta.env.VITE_BROWSER_AUTH === "true";
/** Private credentials stay inside Vite's managed loopback proxy. */
export const managedResearch =
  !browserMode && import.meta.env.VITE_MANAGED_RESEARCH === "true";

export async function managedResearchSession(): Promise<string> {
  const response = await fetch("/__research/session", {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Managed Research is unavailable.");
  const payload: unknown = await response.json();
  if (
    !payload ||
    typeof payload !== "object" ||
    !("mode" in payload) ||
    payload.mode !== "managed-local" ||
    !("csrfToken" in payload) ||
    typeof payload.csrfToken !== "string" ||
    !/^[0-9a-f]{64}$/iu.test(payload.csrfToken)
  )
    throw new Error("Managed Research session is invalid.");
  return payload.csrfToken;
}
export type BrowserSession = AccountSession;
export type UnavailableReason = AccountFailure;
export type UnavailableHandler = (reason?: UnavailableReason) => void;

/** Read the server-owned entry marker only from a successful session response. */
export async function readBrowserSession() {
  const response = await fetch("/cloud-api/api/session", {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Research session is unavailable.");
  const session = (await response.json()) as BrowserSession;
  return {
    session,
    ownerEntry: response.headers.get("x-vera-session-entry") === "owner",
  };
}

/**
 * The pilot runs on the host's laptop behind Cloudflare. While it sleeps or is
 * offline, Cloudflare itself answers with a gateway error page (502/504 or a
 * 52x/530 status) instead of our JSON. Treat that as "host unavailable", not
 * as an application error. Our own JSON errors (for example a 503 while a
 * backup briefly pauses saving) are left to the caller.
 */
export function hostUnreachable(response: Response): boolean {
  const gateway =
    response.status === 502 ||
    response.status === 504 ||
    (response.status >= 520 && response.status <= 530);
  return (
    gateway &&
    !(response.headers.get("content-type") ?? "").includes("application/json")
  );
}

const responseScopes = new WeakMap<Response, () => boolean>();

function requireCurrent(isCurrent?: () => boolean) {
  if (isCurrent && !isCurrent())
    throw new DOMException("Research request scope changed.", "AbortError");
}

/** A body can finish after the request's original scope has retired. */
export function requireCurrentResponse(response: Response) {
  requireCurrent(responseScopes.get(response));
}

/** The server still holds this sign-in, but could not renew it just now. It
 * answers this only after checking that the person has not been removed. */
export function signInUnconfirmed(status: number, payload: unknown): boolean {
  return (
    status === 503 &&
    z
      .object({ error: z.object({ code: z.literal("signin_unavailable") }) })
      .safeParse(payload).success
  );
}

// Only opening reads get a second chance before replacing the signed-in
// workspace. The signal also scopes response bodies and desktop IPC, which
// can outlive an aborted fetch.
type OpeningAttempt = {
  retry: boolean;
  unavailable?: () => void;
};
const openingAttempts = new WeakMap<AbortSignal, OpeningAttempt>();

export async function openingAttempt<T>(
  load: (signal: AbortSignal) => Promise<T>,
  parent: AbortSignal,
  kind: "first" | "retry" | "sources",
): Promise<T> {
  const deadline = new AbortController();
  const signal = AbortSignal.any([parent, deadline.signal]);
  const attempt: OpeningAttempt = { retry: kind === "retry" };
  openingAttempts.set(signal, attempt);
  // Restart a stalled first read once. Allow the retry time for the full
  // transcript chain and body. A local timeout says nothing about sign-in.
  const timer = setTimeout(
    () => {
      deadline.abort(
        new DOMException("Research request timed out.", "TimeoutError"),
      );
    },
    kind === "first" ? 2_000 : 30_000,
  );
  try {
    return await Promise.race([
      load(signal),
      new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    openingAttempts.delete(signal);
  }
}

/** A reset during JSON streaming is a transport failure, unlike invalid JSON. */
export function openingBodyFailure(signal: AbortSignal, error: unknown) {
  const attempt = openingAttempts.get(signal);
  if (attempt && !signal.aborted && error instanceof TypeError) {
    if (attempt.retry) attempt.unavailable?.();
    throw error;
  }
}

export async function cloudFetch(
  path: string,
  init: RequestInit,
  auth: {
    authorization: string;
    csrfToken?: string | undefined;
    onUnavailable?: UnavailableHandler | undefined;
    isCurrent?: (() => boolean) | undefined;
  },
): Promise<Response> {
  const isCurrent = browserMode ? auth.isCurrent : undefined;
  requireCurrent(isCurrent);
  const opening = init.signal && openingAttempts.get(init.signal);
  const deferOutage = opening && !opening.retry;
  if (opening && (browserMode || managedResearch)) {
    opening.unavailable = () => {
      if (!isCurrent || isCurrent()) auth.onUnavailable?.("unavailable");
    };
  }
  try {
    const headers = new Headers(init.headers);
    // Managed requests may never override the proxy's private bearer.
    if (managedResearch || browserMode) headers.delete("authorization");
    else if (!browserMode && auth.authorization)
      headers.set("authorization", auth.authorization);
    if (
      (browserMode || managedResearch) &&
      init.method &&
      !["GET", "HEAD"].includes(init.method.toUpperCase())
    )
      headers.set("x-vera-csrf", auth.csrfToken ?? "");
    const response = await fetch(path, {
      ...init,
      credentials: "same-origin",
      headers,
    });
    requireCurrent(isCurrent);
    if (isCurrent) responseScopes.set(response, isCurrent);
    if (
      (browserMode || managedResearch) &&
      !init.signal?.aborted &&
      (response.status === 401 || (!deferOutage && hostUnreachable(response)))
    )
      auth.onUnavailable?.(response.status === 401 ? "expired" : "unavailable");
    requireCurrent(isCurrent);
    return response;
  } catch (error) {
    requireCurrent(isCurrent);
    // An intentional project/video switch aborts the old request, not the session.
    if (
      (browserMode || managedResearch) &&
      !init.signal?.aborted &&
      !deferOutage &&
      !(error instanceof Error && error.name === "AbortError")
    )
      auth.onUnavailable?.("unavailable");
    throw error;
  }
}

export async function savePlannedDowntime(
  command: PlannedDowntimeRequest | null,
  auth: Parameters<typeof cloudFetch>[2],
): Promise<PlannedDowntimeProjection> {
  const response = await cloudFetch(
    "/cloud-api/api/planned-downtime",
    command
      ? {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(command),
        }
      : { method: "DELETE" },
    auth,
  );
  if (!response.ok)
    throw new Error("Unable to update planned downtime. Try again.");
  return (await response.json()) as PlannedDowntimeProjection;
}

/** This person has seen this notice. It stays up for everyone else (#306). */
export async function dismissPlannedDowntime(
  revision: string,
  auth: Parameters<typeof cloudFetch>[2],
): Promise<PlannedDowntimeProjection> {
  const response = await cloudFetch(
    "/cloud-api/api/planned-downtime/dismissal",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision }),
      // Someone may dismiss it and reload or leave at once.
      keepalive: true,
    },
    auth,
  );
  if (!response.ok) throw new Error("Unable to dismiss the notice.");
  return (await response.json()) as PlannedDowntimeProjection;
}

/** Start an explicitly requested link on the current admitted browser session.
 * Never follow an API redirect or fetch the provider from JavaScript. */
export async function startDiscordLink(
  auth: Parameters<typeof cloudFetch>[2],
  signal: AbortSignal,
): Promise<string> {
  const current = () => !signal.aborted && (auth.isCurrent?.() ?? false);
  requireCurrent(current);
  if (!browserMode || !auth.csrfToken)
    throw new Error("Discord connection is unavailable.");
  const response = await cloudFetch(
    "/cloud-api/auth/discord/link",
    { method: "POST", signal, redirect: "error", cache: "no-store" },
    { ...auth, isCurrent: current },
  );
  const payload: unknown = await response.json().catch(() => undefined);
  requireCurrentResponse(response);
  requireCurrent(current);
  if (response.status === 429)
    throw new Error("Too many sign-in attempts. Try again later.");
  if (!response.ok)
    throw new Error("That Discord account could not be connected.");
  const parsed = z
    .object({ authorizeUrl: z.string().url() })
    .strict()
    .safeParse(payload);
  if (!parsed.success) throw new Error("Discord connection is unavailable.");
  const url = new URL(parsed.data.authorizeUrl);
  if (
    url.origin !== "https://discord.com" ||
    url.pathname !== "/oauth2/authorize" ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error("Discord connection is unavailable.");
  return url.href;
}
