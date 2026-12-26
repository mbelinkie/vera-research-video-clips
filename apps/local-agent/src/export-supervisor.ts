import {
  LoggedExportAccessEndedCode,
  ProcessAcceptedLoggedExportResponseSchema,
  type ProcessAcceptedLoggedExportResponse,
} from "@research-video/contracts";
import type { LocalExportQueue } from "@research-video/db-local";

const RegistrationRefreshMs = 45_000;
const HeartbeatIntervalMs = 20_000;
const IdleDelayMs = 5_000;
const ErrorDelayMs = 1_000;
const MaxErrorDelayMs = 30_000;

export type LocalExportSupervisorState =
  | "paused"
  | "idle"
  | "processing_logged"
  | "processing_export_only"
  | "backing_off"
  | "stopped";

export type LocalExportSupervisorIssue =
  | "authentication_required"
  | "cloud_unavailable"
  | "configuration_required"
  | "worker_unavailable";

export type LocalExportSupervisorSnapshot = Readonly<{
  state: LocalExportSupervisorState;
  enabled: boolean;
  registered: boolean;
  issue?: LocalExportSupervisorIssue;
}>;

export interface LocalExportSupervisorDependencies {
  canRun(): boolean | Promise<boolean>;
  isDraining(): boolean;
  register(): Promise<void>;
  heartbeat(): Promise<void>;
  /** The oldest accepted export still to be reported, passing over `skipped`. */
  nextAcceptedLoggedRequestId(skipped: ReadonlySet<string>): string | undefined;
  claimLoggedRequestId(): Promise<string | undefined>;
  processLogged(requestId: string): Promise<void>;
  nextExportOnlyRequestId(): string | undefined;
  processExportOnly(requestId: string): Promise<void>;
  now?(): number;
  schedule?(
    callback: () => void,
    delayMs: number,
  ): ReturnType<typeof setTimeout>;
  cancelSchedule?(timer: ReturnType<typeof setTimeout>): void;
}

/**
 * One bounded scheduler around the existing durable export boundaries. It does
 * not own acquisition, rendering, cancellation, reconciliation, or cleanup.
 */
export class LocalExportSupervisor {
  readonly #now: () => number;
  readonly #schedule: NonNullable<
    LocalExportSupervisorDependencies["schedule"]
  >;
  readonly #cancelSchedule: NonNullable<
    LocalExportSupervisorDependencies["cancelSchedule"]
  >;
  #enabled = false;
  #stopped = false;
  #registeredAt: number | undefined;
  #heartbeatAt: number | undefined;
  #state: LocalExportSupervisorState = "paused";
  #issue: LocalExportSupervisorIssue | undefined;
  #failures = 0;
  /** Exports whose last turn failed. Each waits by itself, so one that cannot
   * finish never holds up the others (#1020). */
  readonly #deferred = new Map<string, { failures: number; retryAt: number }>();
  #cycle: Promise<void> | undefined;
  #registration: Promise<void> | undefined;
  #loopTimer: ReturnType<typeof setTimeout> | undefined;
  #heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  #processedWork = false;

  constructor(
    private readonly dependencies: LocalExportSupervisorDependencies,
  ) {
    this.#now = dependencies.now ?? Date.now;
    this.#schedule = dependencies.schedule ?? setTimeout;
    this.#cancelSchedule = dependencies.cancelSchedule ?? clearTimeout;
  }

  enable(): void {
    if (this.#stopped) return;
    if (this.#enabled) {
      this.#scheduleLoop(0);
      return;
    }
    this.#enabled = true;
    this.#issue = undefined;
    if (this.#state === "paused" || this.#state === "backing_off") {
      this.#state = "idle";
    }
    this.#scheduleLoop(0);
  }

  async pause(): Promise<void> {
    if (this.#stopped) return;
    this.#enabled = false;
    this.#registeredAt = undefined;
    this.#heartbeatAt = undefined;
    this.#state = "paused";
    this.#clearTimers();
    await Promise.allSettled(
      [this.#cycle, this.#registration].filter(
        (operation): operation is Promise<void> => operation !== undefined,
      ),
    );
    this.#registeredAt = undefined;
    this.#heartbeatAt = undefined;
    if (!this.#stopped) this.#state = "paused";
  }

  async stop(): Promise<void> {
    this.#enabled = false;
    this.#stopped = true;
    this.#state = "stopped";
    this.#clearTimers();
    await Promise.allSettled(
      [this.#cycle, this.#registration].filter(
        (operation): operation is Promise<void> => operation !== undefined,
      ),
    );
    this.#registeredAt = undefined;
    this.#heartbeatAt = undefined;
    this.#state = "stopped";
  }

  snapshot(): LocalExportSupervisorSnapshot {
    return {
      state: this.#state,
      enabled: this.#enabled,
      registered: this.#registeredAt !== undefined,
      ...(this.#issue ? { issue: this.#issue } : {}),
    };
  }

  async runOnce(): Promise<void> {
    if (this.#cycle) return this.#cycle;
    this.#cycle = this.#runCycle().finally(() => {
      this.#cycle = undefined;
    });
    return this.#cycle;
  }

  async #runCycle(): Promise<void> {
    if (!this.#enabled || this.#stopped) return;
    this.#processedWork = false;
    if (this.dependencies.isDraining() || !(await this.dependencies.canRun())) {
      this.#registeredAt = undefined;
      this.#heartbeatAt = undefined;
      this.#state = "paused";
      this.#issue = "configuration_required";
      return;
    }
    if (!this.#canStartWork()) return;

    try {
      await this.#ensureRegistered();
      if (!this.#canStartWork()) return;
      let failure: { error: unknown } | undefined;
      let succeeded = false;
      const process = async (requestId: string) => {
        this.#processedWork = true;
        this.#state = "processing_logged";
        try {
          await this.dependencies.processLogged(requestId);
          this.#deferred.delete(requestId);
          succeeded = true;
        } catch (error) {
          failure = { error };
          this.#defer(requestId);
        }
      };
      let loggedRequestId = this.dependencies.nextAcceptedLoggedRequestId(
        new Set(this.#deferred.keys()),
      );
      if (!loggedRequestId) {
        if (!this.#canStartWork()) return;
        loggedRequestId = await this.dependencies.claimLoggedRequestId();
      }
      if (!this.#canStartWork()) return;
      if (loggedRequestId) await process(loggedRequestId);

      if (!this.#canStartWork()) return;
      const waiting = this.#waiting();
      if (waiting.size < this.#deferred.size) {
        const retryId = this.dependencies.nextAcceptedLoggedRequestId(waiting);
        if (retryId) await process(retryId);
      }

      if (!this.#canStartWork()) return;
      const exportOnlyRequestId = this.dependencies.nextExportOnlyRequestId();
      if (exportOnlyRequestId) {
        if (!this.#canStartWork()) return;
        this.#processedWork = true;
        this.#state = "processing_export_only";
        await this.dependencies.processExportOnly(exportOnlyRequestId);
        succeeded = true;
      }
      if (failure) {
        // Registration may be what failed, so it is renewed before more work.
        this.#registeredAt = undefined;
        this.#heartbeatAt = undefined;
        if (!succeeded) throw failure.error;
      }
      this.#failures = 0;
      this.#issue = undefined;
      this.#state = "idle";
    } catch (error) {
      this.#registeredAt = undefined;
      this.#heartbeatAt = undefined;
      this.#failures += 1;
      this.#issue = classifySupervisorIssue(error);
      this.#state = "backing_off";
      throw error;
    }
  }

  #defer(requestId: string): void {
    const failures = (this.#deferred.get(requestId)?.failures ?? 0) + 1;
    this.#deferred.set(requestId, {
      failures,
      retryAt: this.#now() + errorDelay(failures),
    });
  }

  #waiting(): Set<string> {
    const now = this.#now();
    return new Set(
      [...this.#deferred]
        .filter(([, { retryAt }]) => retryAt > now)
        .map(([requestId]) => requestId),
    );
  }

  async #ensureRegistered(): Promise<void> {
    const now = this.#now();
    if (
      this.#registeredAt === undefined ||
      now - this.#registeredAt >= RegistrationRefreshMs
    ) {
      await this.#serializeRegistration(async () => {
        await this.dependencies.register();
        if (!this.#canStartWork()) return;
        const registeredAt = this.#now();
        this.#registeredAt = registeredAt;
        this.#heartbeatAt = registeredAt;
        this.#scheduleHeartbeat();
      });
      return;
    }
    if (
      this.#heartbeatAt === undefined ||
      now - this.#heartbeatAt >= HeartbeatIntervalMs
    ) {
      await this.#heartbeat();
    }
  }

  #canStartWork(): boolean {
    return this.#enabled && !this.#stopped && !this.dependencies.isDraining();
  }

  async #heartbeat(): Promise<void> {
    await this.#serializeRegistration(async () => {
      if (!this.#enabled || this.#stopped || this.dependencies.isDraining()) {
        return;
      }
      if (!(await this.dependencies.canRun())) {
        this.#registeredAt = undefined;
        this.#heartbeatAt = undefined;
        return;
      }
      if (!this.#canStartWork()) return;
      await this.dependencies.heartbeat();
      if (!this.#canStartWork()) return;
      this.#heartbeatAt = this.#now();
    });
  }

  async #serializeRegistration(operation: () => Promise<void>): Promise<void> {
    if (this.#registration) return this.#registration;
    this.#registration = operation().finally(() => {
      this.#registration = undefined;
    });
    return this.#registration;
  }

  #scheduleLoop(delayMs: number): void {
    if (!this.#enabled || this.#stopped || this.#loopTimer) return;
    this.#loopTimer = this.#schedule(() => {
      this.#loopTimer = undefined;
      void this.runOnce()
        .catch(() => undefined)
        .finally(() => {
          if (!this.#enabled || this.#stopped) return;
          const delay =
            this.#state === "backing_off"
              ? errorDelay(this.#failures)
              : IdleDelayMs;
          const nextDelay =
            this.#state === "backing_off"
              ? delay
              : this.#processedWork
                ? 0
                : delay;
          this.#scheduleLoop(nextDelay);
        });
    }, delayMs);
  }

  #scheduleHeartbeat(): void {
    if (!this.#enabled || this.#stopped || this.#heartbeatTimer) return;
    this.#heartbeatTimer = this.#schedule(() => {
      this.#heartbeatTimer = undefined;
      void this.#heartbeat()
        .catch((error) => {
          this.#registeredAt = undefined;
          this.#heartbeatAt = undefined;
          this.#issue = classifySupervisorIssue(error);
          this.#state = "backing_off";
        })
        .finally(() => this.#scheduleHeartbeat());
    }, HeartbeatIntervalMs);
  }

  #clearTimers(): void {
    if (this.#loopTimer) this.#cancelSchedule(this.#loopTimer);
    if (this.#heartbeatTimer) this.#cancelSchedule(this.#heartbeatTimer);
    this.#loopTimer = undefined;
    this.#heartbeatTimer = undefined;
  }
}

function errorDelay(failures: number): number {
  return Math.min(
    ErrorDelayMs * 2 ** Math.max(0, failures - 1),
    MaxErrorDelayMs,
  );
}

/** The project server's one refusal that repeating can never change. */
export function isLoggedExportAccessEnded(error: unknown): boolean {
  return (
    (error as { code?: unknown } | undefined)?.code ===
    LoggedExportAccessEndedCode
  );
}

/** Runs one accepted export and records how its report to the server ended. */
export async function processAndSettleLoggedExport(
  requestId: string,
  process: (requestId: string) => Promise<unknown>,
  queue: Pick<
    LocalExportQueue,
    "markLoggedExportReconciled" | "settleLoggedExportRefused"
  >,
): Promise<void> {
  let response: ProcessAcceptedLoggedExportResponse;
  try {
    response = ProcessAcceptedLoggedExportResponseSchema.parse(
      await process(requestId),
    );
  } catch (error) {
    if (!isLoggedExportAccessEnded(error)) throw error;
    queue.settleLoggedExportRefused(requestId);
    return;
  }
  queue.markLoggedExportReconciled(
    requestId,
    response.execution === "complete" ||
      response.execution === "already_complete"
      ? "success"
      : response.execution === "failed"
        ? "failure"
        : "canceled",
  );
}

function classifySupervisorIssue(error: unknown): LocalExportSupervisorIssue {
  const candidate = error as { statusCode?: number; code?: string };
  if (
    candidate.statusCode === 401 ||
    candidate.statusCode === 403 ||
    candidate.code === "authentication_required" ||
    candidate.code === "authorization_denied"
  ) {
    return "authentication_required";
  }
  if (
    candidate.statusCode === 502 ||
    candidate.statusCode === 503 ||
    candidate.code?.includes("cloud")
  ) {
    return "cloud_unavailable";
  }
  if (
    candidate.code?.includes("configuration") ||
    candidate.code?.includes("provider") ||
    candidate.code?.includes("tool")
  ) {
    return "configuration_required";
  }
  return "worker_unavailable";
}
