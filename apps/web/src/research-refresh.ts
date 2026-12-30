import { useEffect, useRef, useState } from "react";
import { openingAttempt } from "./browser-api.ts";
import { z } from "zod";
import {
  ResearchRequestError,
  ResearchScopeError,
} from "./research-library-data.ts";

export type ResearchReadState<T> = {
  data?: T;
  error?: string;
  loaded?: boolean;
  /** A server refusal or mismatched record is not a transient transport error. */
  refused?: boolean;
  /** A conditional wait is still asking after this error. */
  retrying?: boolean;
};
export const researchRefreshMs = 4_000;
/** Dropped reads in a row that a conditional wait rides out before reporting. */
const quietFailures = 2;

export function researchError(caught: unknown, fallback: string) {
  return caught instanceof Error && !(caught instanceof z.ZodError)
    ? caught.message
    : fallback;
}

/** An answer that asking again will not change, unlike a dropped connection. */
function isLastingFailure(error: unknown) {
  return (
    error instanceof ResearchScopeError ||
    error instanceof z.ZodError ||
    (error instanceof ResearchRequestError &&
      [401, 403, 404].includes(error.status))
  );
}

/** Never retain protected records after an authoritative scope/access refusal. */
export function researchReadFailure<T>(
  previous: ResearchReadState<T>,
  error: unknown,
): ResearchReadState<T> {
  const retain =
    !(error instanceof ResearchScopeError) &&
    !(
      error instanceof ResearchRequestError &&
      [401, 403, 404].includes(error.status)
    );
  return {
    ...(retain ? previous : { refused: true }),
    error: researchError(error, "Unable to load Research records."),
  };
}

type ReadPolling<T> =
  | boolean
  | {
      intervalMs: number;
      while: (data: T) => boolean;
    };

type ReadEnvironment = {
  document: Pick<
    Document,
    "visibilityState" | "addEventListener" | "removeEventListener"
  >;
  window: Pick<
    Window,
    "addEventListener" | "removeEventListener" | "setInterval" | "clearInterval"
  >;
  now(): number;
};

/**
 * A single scoped reader. Hiding cancels the in-flight read and all pagination.
 * Ordinary polls wait for canceled loaders. Source opening attempts have
 * a deadline even if the transport ignores cancellation.
 * Only the current visible generation may publish, including error results.
 * A conditional wait survives dropped reads: it asks again more slowly, and only
 * a refusal or an unreadable record ends it.
 */
export function startResearchRead<T>(
  load: (signal: AbortSignal) => Promise<T>,
  poll: ReadPolling<T>,
  onData: (data: T) => void,
  onError: (error: unknown) => void,
  env: ReadEnvironment,
  mode?: "opening" | "sources",
) {
  let current: AbortController | undefined;
  let disposed = false;
  let pending = true;
  let lastStarted = -Infinity;
  const intervalMs =
    typeof poll === "boolean" ? researchRefreshMs : poll.intervalMs;
  let interval: number | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;
  let waiting = false;
  let initial = mode === "opening";
  let failures = 0;
  let wasVisible = env.document.visibilityState === "visible";
  const visible = () => env.document.visibilityState === "visible";
  function run(force = false) {
    if (disposed || !visible() || current) return;
    if (mode === "sources" && retryTimer !== undefined) return;
    const gapMs = failures
      ? Math.max(intervalMs, researchRefreshMs)
      : intervalMs;
    if (!force && env.now() - lastStarted < gapMs) return;
    clearTimeout(retryTimer);
    const controller = new AbortController();
    current = controller;
    pending = false;
    lastStarted = env.now();
    const mayPublish = () =>
      !disposed && !controller.signal.aborted && visible();
    void (async () => {
      try {
        const data =
          mode === "sources"
            ? await openingAttempt(load, controller.signal, "sources")
            : initial && failures < 2
              ? await openingAttempt(
                  load,
                  controller.signal,
                  failures === 1 ? "retry" : "first",
                )
              : await load(controller.signal);
        if (mayPublish()) {
          initial = false;
          failures = 0;
          if (typeof poll !== "boolean") {
            waiting = poll.while(data);
            setPolling(waiting);
          }
          onData(data);
        }
      } catch (error) {
        if (mayPublish()) {
          failures += 1;
          // Respect the Sources read's own wait across polls, focus and
          // refresh. Without a server hint, keep the usual polling cadence.
          if (
            mode === "sources" &&
            error instanceof ResearchRequestError &&
            error.retryAfterMs !== undefined &&
            !isLastingFailure(error)
          ) {
            retryTimer = setTimeout(
              () => {
                retryTimer = undefined;
                pending = true;
                run(true);
              },
              Math.max(1000, error.retryAfterMs),
            );
          }
          if (
            initial &&
            (isLastingFailure(error) ||
              (error instanceof Error && error.name === "AbortError") ||
              (error instanceof ResearchRequestError && error.status < 500))
          )
            initial = false;
          if (initial && failures === 1) {
            // Retry a lost connection immediately. For a returned HTTP error,
            // show the existing manual retry while scheduling one automatic
            // attempt. A manual refresh or a scope change cancels that timer.
            if (!(error instanceof ResearchRequestError)) {
              pending = true;
              return;
            }
            retryTimer = setTimeout(() => run(true), 1_000);
          }
          if (typeof poll !== "boolean") {
            const lasting = isLastingFailure(error);
            setPolling(!lasting);
            if (!lasting && waiting && failures <= quietFailures) return;
          }
          onError(error);
        }
      } finally {
        current = undefined;
        // Visibility may have returned while an aborted request was settling.
        if (pending) run(true);
      }
    })();
  }
  function visibilityChanged() {
    const isVisible = visible();
    if (!isVisible) {
      if (current) {
        pending = true;
        current.abort();
      }
    } else if (!wasVisible) {
      if (polling) pending = true;
      if (pending) run(true);
    }
    wasVisible = isVisible;
  }
  function tick() {
    if (polling) run();
  }
  function setPolling(active: boolean) {
    if (polling === active) return;
    polling = active;
    if (active) {
      env.window.addEventListener("focus", tick);
      interval = env.window.setInterval(tick, intervalMs);
    } else {
      if (interval !== undefined) env.window.clearInterval(interval);
      interval = undefined;
      env.window.removeEventListener("focus", tick);
    }
  }
  env.document.addEventListener("visibilitychange", visibilityChanged);
  setPolling(poll === true);
  run(true);
  return {
    refresh() {
      if (disposed) return;
      pending = true;
      current?.abort();
      run(true);
    },
    stop() {
      disposed = true;
      clearTimeout(retryTimer);
      current?.abort();
      setPolling(false);
      env.document.removeEventListener("visibilitychange", visibilityChanged);
    },
  };
}

/** Loader identity includes project, source, auth and query at call sites. */
export function useResearchRead<T>(
  load: (signal: AbortSignal) => Promise<T>,
  enabled = true,
  refresh = 0,
  poll: ReadPolling<T> = false,
  mode?: "opening" | "sources",
): ResearchReadState<T> {
  const [result, setResult] = useState<{
    load: typeof load;
    state: ResearchReadState<T>;
  }>();
  const reader = useRef<ReturnType<typeof startResearchRead<T>> | undefined>(
    undefined,
  );
  const lastRefresh = useRef(refresh);
  useEffect(() => {
    lastRefresh.current = refresh;
    if (!enabled) {
      setResult(undefined);
      return;
    }
    const active = startResearchRead(
      load,
      poll,
      (data) => setResult({ load, state: { data, loaded: true } }),
      (error) =>
        setResult((previous) => ({
          load,
          state: {
            ...researchReadFailure(
              previous?.load === load ? previous.state : {},
              error,
            ),
            ...(typeof poll !== "boolean" && !isLastingFailure(error)
              ? { retrying: true }
              : {}),
          },
        })),
      { document, window, now: () => performance.now() },
      mode,
    );
    reader.current = active;
    return () => {
      active.stop();
      if (reader.current === active) reader.current = undefined;
    };
  }, [enabled, load, poll, mode]);
  useEffect(() => {
    if (lastRefresh.current === refresh) return;
    lastRefresh.current = refresh;
    reader.current?.refresh();
  }, [refresh]);
  return enabled && result?.load === load ? result.state : {};
}
