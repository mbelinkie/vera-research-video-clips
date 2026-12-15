import { useEffect, useRef, useState } from "react";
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
};
export const researchRefreshMs = 4_000;

export function researchError(caught: unknown, fallback: string) {
  return caught instanceof Error && !(caught instanceof z.ZodError)
    ? caught.message
    : fallback;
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
 * A canceled loader that ignores its signal must settle before a new read starts.
 * Only the current visible generation may publish, including error results.
 */
export function startResearchRead<T>(
  load: (signal: AbortSignal) => Promise<T>,
  poll: boolean,
  onData: (data: T) => void,
  onError: (error: unknown) => void,
  env: ReadEnvironment,
) {
  let current: AbortController | undefined;
  let disposed = false;
  let pending = true;
  let lastStarted = -Infinity;
  let wasVisible = env.document.visibilityState === "visible";
  const visible = () => env.document.visibilityState === "visible";
  function run(force = false) {
    if (disposed || !visible() || current) return;
    if (!force && env.now() - lastStarted < researchRefreshMs) return;
    const controller = new AbortController();
    current = controller;
    pending = false;
    lastStarted = env.now();
    const mayPublish = () =>
      !disposed && !controller.signal.aborted && visible();
    void (async () => {
      try {
        const data = await load(controller.signal);
        if (mayPublish()) onData(data);
      } catch (error) {
        if (mayPublish()) onError(error);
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
      if (poll) pending = true;
      if (pending) run(true);
    }
    wasVisible = isVisible;
  }
  function tick() {
    if (poll) run();
  }
  env.document.addEventListener("visibilitychange", visibilityChanged);
  if (poll) env.window.addEventListener("focus", tick);
  const interval = poll
    ? env.window.setInterval(tick, researchRefreshMs)
    : undefined;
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
      current?.abort();
      if (interval !== undefined) env.window.clearInterval(interval);
      env.document.removeEventListener("visibilitychange", visibilityChanged);
      if (poll) env.window.removeEventListener("focus", tick);
    },
  };
}

/** Loader identity includes project, source, auth and query at call sites. */
export function useResearchRead<T>(
  load: (signal: AbortSignal) => Promise<T>,
  enabled = true,
  refresh = 0,
  poll = false,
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
          state: researchReadFailure(
            previous?.load === load ? previous.state : {},
            error,
          ),
        })),
      { document, window, now: () => performance.now() },
    );
    reader.current = active;
    return () => {
      active.stop();
      if (reader.current === active) reader.current = undefined;
    };
  }, [enabled, load, poll]);
  useEffect(() => {
    if (lastRefresh.current === refresh) return;
    lastRefresh.current = refresh;
    reader.current?.refresh();
  }, [refresh]);
  return enabled && result?.load === load ? result.state : {};
}
