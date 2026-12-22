// Trusted host wiring only; never derive identity from a request or worker job.
import { setTimeout as delay } from "node:timers/promises";
import {
  SharedAdmissionRefusal,
  type AdmissionBoundary,
  type AdmissionIdentity,
  type AdmissionLease,
  type SharedAdmissionGate,
} from "./shared-admission-fence.ts";

type Service = "research" | "broker";
type Boundary = Exclude<AdmissionBoundary, "startup">;
export type WorkAdmission = {
  complete(): Promise<void>;
};

/** Startup is a durable lease too: release it only after all accepted work
 * has reached terminal proof AND the owning listeners/pools have shut down. */
export class SharedProcessAdmission {
  private accepting = true;
  private failed = false;
  private pending = new Set<Promise<unknown>>();
  private active = new Set<AdmissionLease>();
  private draining: Promise<void> | undefined;

  private constructor(
    private readonly gate: Pick<SharedAdmissionGate, "admit">,
    private readonly identity: AdmissionIdentity,
    private readonly service: Service,
    private readonly startup: AdmissionLease,
  ) {}

  static async start(
    gate: Pick<SharedAdmissionGate, "admit">,
    identity: AdmissionIdentity,
    service: Service,
  ): Promise<SharedProcessAdmission> {
    const startup = await gate.admit(identity, service, "startup");
    return new SharedProcessAdmission(gate, identity, service, startup);
  }

  beginDrain(): void {
    this.accepting = false;
  }

  markUncertain(): void {
    this.failed = true;
    this.beginDrain();
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work)).catch(() => {});
    return work;
  }

  enter(boundary: Boundary): Promise<WorkAdmission> {
    if (!this.accepting) return Promise.reject(new SharedAdmissionRefusal());
    return this.track(this.acquire(boundary));
  }

  private async acquire(boundary: Boundary): Promise<WorkAdmission> {
    const lease = await this.gate.admit(this.identity, this.service, boundary);
    this.active.add(lease);
    let completion: Promise<void> | undefined;
    const complete = () =>
      (completion ??= this.track(
        (async () => {
          try {
            await lease.release();
            this.active.delete(lease);
          } catch (error) {
            this.markUncertain();
            throw error;
          }
        })(),
      ));
    if (!this.accepting) {
      // No work started while the acquisition was pending.
      await complete();
      throw new SharedAdmissionRefusal();
    }
    return { complete };
  }

  /** A failed operation is still a finished one: the failure is the caller's to
   * report and retry, not a reason to stop the service or block maintenance.
   * Work that never settles keeps its lease. */
  async run<T>(boundary: Boundary, work: () => Promise<T>): Promise<T> {
    const admission = await this.enter(boundary);
    try {
      return await work();
    } finally {
      await admission.complete();
    }
  }

  /** Stop ingress first. Wait for accepted work even if its HTTP response
   * has already reached the client. A deadline or uncertain marker is never
   * a terminal receipt, so callers must retain startup on failure. */
  async waitForIdle(timeoutMs = 60_000): Promise<void> {
    if (this.accepting) throw new SharedAdmissionRefusal();
    const end = performance.now() + timeoutMs;
    while (this.pending.size || this.active.size) {
      if (this.failed || performance.now() >= end)
        throw new SharedAdmissionRefusal();
      await delay(10);
    }
    if (this.failed) throw new SharedAdmissionRefusal();
  }

  /** stopResources must stop scheduling/claims, await admitted work and
   * close listeners and pools. Never use process exit as proof of drain. */
  drain(stopResources: () => Promise<void>): Promise<void> {
    this.beginDrain();
    return (this.draining ??= (async () => {
      try {
        await stopResources();
        // A handler can outlive its listener: its client left, it did not stop.
        await this.waitForIdle();
        await this.startup.release();
      } catch (error) {
        this.markUncertain();
        throw error;
      }
    })());
  }
}
