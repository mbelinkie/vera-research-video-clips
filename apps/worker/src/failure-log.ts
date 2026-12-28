import { getSystemErrorMap } from "node:util";

import { WorkerControlPlaneError } from "./worker.ts";

export type WorkerFailureStage =
  "getting the audio" | "timing the words" | "saving the result";

type FailureContext = {
  stage: WorkerFailureStage;
  jobId?: string;
  attempt?: number;
  stopped?: boolean;
  lostLease?: boolean;
};

const networkCodes = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "57P01", // PostgreSQL administrative shutdown
  "57P02", // PostgreSQL crash shutdown
  "57P03", // PostgreSQL cannot connect now
]);
const timeoutCodes = new Set([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);
const safeCodes = new Set([
  ...Array.from(getSystemErrorMap().values(), ([code]) => code),
  "media_acquisition_failed",
]);

function errorCode(error: unknown) {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

function reasonFor(error: unknown, context: FailureContext) {
  const errors = [error, error instanceof Error ? error.cause : undefined];
  const codes = errors.map(errorCode);
  const research =
    context.lostLease ||
    context.jobId === undefined ||
    context.stage === "saving the result";
  // pg can throw plain Errors for these transitions. Compare its fixed
  // messages for classification only and never include them in the line.
  const pgMessages = research
    ? errors.map((item) => (item instanceof Error ? item.message : undefined))
    : [];
  if (
    errors.some(
      (item) => item instanceof DOMException && item.name === "TimeoutError",
    ) ||
    codes.some((code) => typeof code === "string" && timeoutCodes.has(code)) ||
    pgMessages.includes("timeout exceeded when trying to connect") ||
    pgMessages.includes("timeout expired")
  )
    return "timed out";
  if (context.stopped) return "stopped on purpose";
  if (
    context.lostLease ||
    (research &&
      (codes.some(
        (code) =>
          typeof code === "string" &&
          (networkCodes.has(code) || /^08[A-Z0-9]{3}$/u.test(code)),
      ) ||
        pgMessages.includes("Connection terminated unexpectedly") ||
        (error instanceof WorkerControlPlaneError &&
          [502, 503, 504].includes(error.statusCode))))
  )
    return "lost contact with Research";
  if (context.stage === "timing the words")
    return "timing tool refused or crashed";
  if (context.stage === "saving the result") return "saving was refused";
  return "unknown";
}

function unknownDetails(error: unknown) {
  if (!(error instanceof Error)) return {};
  const name = Object.getPrototypeOf(error)?.constructor?.name;
  const code = errorCode(error);
  const exitCode = "exitCode" in error ? error.exitCode : undefined;
  return {
    errorClass:
      typeof name === "string" && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/u.test(name)
        ? name
        : "Error",
    ...(Number.isSafeInteger(exitCode)
      ? { exitCode }
      : Number.isSafeInteger(code) ||
          (typeof code === "string" && safeCodes.has(code))
        ? { code }
        : {}),
  };
}

export function createWorkerFailureLog(
  write: (line: string) => void = (line) => process.stderr.write(line),
) {
  type Entry = {
    stage: WorkerFailureStage;
    reason: ReturnType<typeof reasonFor>;
    jobId: string | undefined;
    attempt: number | undefined;
  };
  const repeats = new Map<
    string,
    { entry: Entry; details: object; count: number }
  >();
  let timer: ReturnType<typeof setInterval> | undefined;

  function emit(entry: Entry, details: object = {}) {
    try {
      write(
        JSON.stringify({
          time: new Date().toISOString(),
          ...entry,
          ...details,
        }) + "\n",
      );
    } catch {
      // Diagnostics must not affect job failure handling or retry.
    }
  }

  function flush() {
    summarizeRepeats();
    repeats.clear();
    stopTimer();
  }

  function stopTimer() {
    clearInterval(timer);
    timer = undefined;
  }

  function summarizeRepeats() {
    for (const [key, repeat] of repeats) {
      if (repeat.count > 0) {
        emit(repeat.entry, { ...repeat.details, repeated: repeat.count });
        repeat.count = 0;
      } else {
        repeats.delete(key);
      }
    }
    if (repeats.size === 0) stopTimer();
  }

  function report(error: unknown, context: FailureContext) {
    const { stage, jobId, attempt } = context;
    const reason = reasonFor(error, context);
    const entry: Entry = { stage, reason, jobId, attempt };
    const details = reason === "unknown" ? unknownDetails(error) : {};
    // Keep claimed attempts traceable. Polling failures have no job and can
    // repeat indefinitely, even across both lanes.
    if (jobId === undefined) {
      const key = `${stage}:${reason}`;
      const previous = repeats.get(key);
      if (previous) {
        previous.count++;
        return;
      }
      repeats.set(key, { entry, details, count: 0 });
      timer ??= setInterval(summarizeRepeats, 5 * 60_000);
      timer.unref();
    }
    emit(entry, details);
  }

  return { report, flush };
}
