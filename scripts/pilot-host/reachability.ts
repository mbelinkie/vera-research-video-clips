/** Only a positive end-to-end observation may feed the dead-man check. */
export const HEARTBEAT_PERIOD_MS = 60_000;
export const HEARTBEAT_GRACE_MS = 900_000;

export type ReachabilitySample = {
  accessWanted: boolean;
  exactOrigin: boolean;
  operatorDatabaseHealthy: boolean;
  tunnelRunning: boolean;
  tunnelReady: boolean;
  publicProtectedResponse: boolean;
};
export function positiveReachability(s: ReachabilitySample): boolean {
  return (
    Object.values(s).every((value) => value === true) &&
    s.accessWanted &&
    s.exactOrigin &&
    s.operatorDatabaseHealthy &&
    s.tunnelRunning &&
    s.tunnelReady &&
    s.publicProtectedResponse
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
 * True only when the friends-only pilot API (not a development server) is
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
    };
    // Same origin AND the same port the tunnel config points at.
    return body.publicOrigin === publicOrigin && body.publicPort === publicPort;
  } catch {
    return false;
  }
}

export async function probeJson(
  url: string,
  fetcher: ProbeFetch = fetch,
  headers?: Record<string, string>,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    const response = await fetcher(url, {
      headers: {
        ...headers,
        "Cache-Control": "no-cache",
        Accept: "application/json",
      },
      redirect: "error",
      cache: "no-store",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(4000)])
        : AbortSignal.timeout(4000),
    });
    if (
      !response.ok ||
      !response.headers.get("content-type")?.includes("application/json")
    )
      return undefined;
    if (
      headers &&
      (!response.headers.get("cache-control")?.includes("no-store") ||
        (response.headers.get("cf-cache-status") ?? "").toLowerCase() === "hit")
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
export async function protectedResponse(
  origin: string | undefined,
  auth: { id: string; secret: string } | undefined,
  fetcher: ProbeFetch = fetch,
  signal?: AbortSignal,
) {
  if (!origin || !auth) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin) return false;
    const body = (await probeJson(
      origin + "/cloud-api/api/session",
      fetcher,
      {
        "CF-Access-Client-Id": auth.id,
        "CF-Access-Client-Secret": auth.secret,
      },
      signal,
    )) as { authenticated?: unknown; registered?: unknown } | undefined;
    return body?.authenticated === false && body.registered === false;
  } catch {
    return false;
  }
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
