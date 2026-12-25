import {
  PageCaptureLimits,
  PageCaptureRefusalSchema,
  PageCaptureRequestSchema,
  validatePageCaptureObservation,
  type PageCaptureEngine,
  type PageCaptureInput,
  type PageCapturePiece,
  type PageCaptureResult,
} from "@research-video/contracts";
import { CaptureDenied, inspectPublicUrl } from "./public-egress.ts";

/** Ordered adapters are registered by the composition root. Only an unavailable
 * engine permits fallback. A refusal never becomes a second navigation attempt.
 * No provider or browser implementation is built into this coordinator. */
export function createPageCaptureCoordinator(
  engines: readonly PageCaptureEngine[],
  verifyPiece: (piece: PageCapturePiece) => Promise<void> = async (piece) => {
    const { verifyPageCapturePiece } =
      await import("@research-video/media/page-capture-verification");
    await verifyPageCapturePiece(piece);
  },
) {
  const ordered = [...engines];
  let active = false;
  return async (input: PageCaptureInput): Promise<PageCaptureResult> => {
    try {
      inspectPublicUrl(input.url);
    } catch {
      return { status: "refused", reason: "blocked_address" };
    }
    const parsed = PageCaptureRequestSchema.safeParse(input);
    if (!parsed.success) return { status: "refused", reason: "page_refused" };
    const request = parsed.data;
    if (active) return { status: "refused", reason: "engine_unavailable" };
    active = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const operation = (async (): Promise<PageCaptureResult> => {
      for (const engine of ordered) {
        if (controller.signal.aborted)
          return { status: "refused", reason: "timed_out" };
        if (!engine.available()) continue;
        if (
          !engine.name.trim() ||
          engine.name.length > 100 ||
          !engine.version.trim() ||
          engine.version.length > 100
        )
          return { status: "refused", reason: "page_refused" };
        const result = await engine.capture(request, {
          signal: controller.signal,
          limits: PageCaptureLimits,
        });
        if (controller.signal.aborted)
          return { status: "refused", reason: "timed_out" };
        if (result.status === "refused") {
          const reason = PageCaptureRefusalSchema.safeParse(result.reason);
          if (!reason.success)
            return { status: "refused", reason: "page_refused" };
          if (reason.data === "engine_unavailable") continue;
          return { status: "refused", reason: reason.data };
        }
        if (result.status !== "captured")
          return { status: "refused", reason: "page_refused" };
        const checked = validatePageCaptureObservation(
          request,
          result.observation,
        );
        if (checked.status === "refused") return checked;
        inspectPublicUrl(checked.observation.finalUrl);
        const observation = structuredClone(checked.observation);
        await verifyPiece(observation.top);
        if (controller.signal.aborted)
          return { status: "refused", reason: "timed_out" };
        if (observation.passage) await verifyPiece(observation.passage);
        return {
          status: "captured",
          observation,
          engine: { name: engine.name, version: engine.version },
        };
      }
      return { status: "refused", reason: "engine_unavailable" };
    })()
      .catch((error): PageCaptureResult => {
        if (controller.signal.aborted)
          return { status: "refused", reason: "timed_out" };
        return {
          status: "refused",
          reason:
            error instanceof CaptureDenied
              ? error.code === "response_too_large"
                ? "too_large"
                : error.code === "connection_timeout"
                  ? "timed_out"
                  : "blocked_address"
              : "page_refused",
        };
      })
      .finally(() => {
        active = false;
      });
    try {
      return await Promise.race([
        operation,
        new Promise<PageCaptureResult>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve({ status: "refused", reason: "timed_out" });
          }, PageCaptureLimits.wallMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      // On timeout, leave the lane occupied until the adapter has terminated.
    }
  };
}
