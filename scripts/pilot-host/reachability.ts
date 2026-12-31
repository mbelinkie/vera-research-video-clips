/** Only a positive end-to-end observation may feed the dead-man check. */
export const HEARTBEAT_PERIOD_MS = 60_000;
export const HEARTBEAT_GRACE_MS = 900_000;

export type ReachabilitySample = {
  accessWanted: boolean;
  exactOrigin: boolean;
  operatorDatabaseHealthy: boolean;
  tunnelRunning: boolean;
  tunnelReady: boolean;
  publicSessionResponse: boolean;
};
export function positiveReachability(s: ReachabilitySample): boolean {
  return (
    Object.values(s).every((value) => value === true) &&
    s.accessWanted &&
    s.exactOrigin &&
    s.operatorDatabaseHealthy &&
    s.tunnelRunning &&
    s.tunnelReady &&
    s.publicSessionResponse
  );
}
export function keepAwakeWanted(input: {
  accessWanted: boolean;
  tunnelRunning: boolean;
  tunnelReady: boolean;
  power: "ac" | "battery" | "unknown";
}) {
  return (
    input.accessWanted &&
    input.tunnelRunning &&
    input.tunnelReady &&
    input.power === "ac"
  );
}
export type ProbeFetch = typeof fetch;
/**
 * True only when the VERA pilot API (not a development server) is
 * the one answering on this Mac: its loopback operator port is up and reports
 * the expected public origin.
 */
export async function pilotApiIsOrigin(
  operatorPort: number,
  publicOrigin: string,
  publicPort: number,
  fetcher: ProbeFetch = fetch,
  onFetchFailure?: (error: unknown) => void,
): Promise<boolean> {
  let response: Response;
  try {
    response = await fetcher(
      `http://127.0.0.1:${operatorPort}/__operator/diagnostics`,
      { signal: AbortSignal.timeout(2_000), redirect: "error" },
    );
  } catch (error) {
    onFetchFailure?.(error);
    return false;
  }
  try {
    if (!response.ok) return false;
    const body = (await response.json()) as {
      publicOrigin?: unknown;
      publicPort?: unknown;
      pilotPublicAuthMode?: unknown;
    };
    // Same origin AND the same port the tunnel config points at.
    return (
      body.publicOrigin === publicOrigin &&
      body.publicPort === publicPort &&
      body.pilotPublicAuthMode === "vera"
    );
  } catch {
    return false;
  }
}

export async function probeJson(
  url: string,
  fetcher: ProbeFetch = fetch,
  requireUncached = false,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    const response = await fetcher(url, {
      headers: {
        "Cache-Control": "no-cache",
        Accept: "application/json",
      },
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(4000)])
        : AbortSignal.timeout(4000),
    });
    if (
      !response.ok ||
      response.redirected ||
      (requireUncached && response.status !== 200) ||
      !response.headers.get("content-type")?.includes("application/json")
    )
      return undefined;
    if (
      requireUncached &&
      (!response.headers
        .get("cache-control")
        ?.split(",")
        .some((v) => v.trim().toLowerCase() === "no-store") ||
        !["", "dynamic", "bypass"].includes(
          (response.headers.get("cf-cache-status") ?? "").toLowerCase(),
        ) ||
        (response.headers.has("age") && response.headers.get("age") !== "0"))
    )
      return undefined;
    return await response.json();
  } catch {
    return undefined;
  }
}
export async function tunnelReady(port: number, fetcher: ProbeFetch = fetch) {
  try {
    return (
      await fetcher(`http://127.0.0.1:${port}/ready`, {
        signal: AbortSignal.timeout(2000),
        redirect: "error",
      })
    ).ok;
  } catch {
    return false;
  }
}
export async function databaseHealthy(
  port: number,
  fetcher: ProbeFetch = fetch,
) {
  const result = (await probeJson(
    `http://127.0.0.1:${port}/health`,
    fetcher,
  )) as { service?: string; status?: string } | undefined;
  return result?.service === "cloud-api-operator" && result.status === "ok";
}
export async function publicSessionResponse(
  origin: string | undefined,
  fetcher: ProbeFetch = fetch,
  signal?: AbortSignal,
) {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin) return false;
    const body = (await probeJson(
      origin + "/cloud-api/api/session",
      fetcher,
      true,
      signal,
    )) as { authenticated?: unknown; registered?: unknown } | undefined;
    return body?.authenticated === false && body.registered === false;
  } catch {
    return false;
  }
}
/** A newly requested tunnel may take a few seconds to connect. Never treat
 * local readiness or an Access redirect as the observed public response. */
export async function awaitPublicSession(
  observe: () => Promise<boolean>,
  delay: () => Promise<void> = () =>
    new Promise((resolve) => setTimeout(resolve, 2_000)),
  attempts = 6,
): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await observe()) return true;
    if (attempt + 1 < attempts) await delay();
  }
  return false;
}
export function latestBackupOutcome(s: {
  lastSuccess?: { at: string };
  lastFailure?: { at: string };
}): { kind: "success" | "failure"; at: string } | undefined {
  const success = s.lastSuccess?.at;
  const failure = s.lastFailure?.at;
  const valid = (v: string | undefined): v is string =>
    typeof v === "string" && Number.isFinite(Date.parse(v));
  if (
    valid(failure) &&
    (!valid(success) || Date.parse(failure) >= Date.parse(success))
  )
    return { kind: "failure", at: failure };
  if (valid(success)) return { kind: "success", at: success };
  return undefined;
}
