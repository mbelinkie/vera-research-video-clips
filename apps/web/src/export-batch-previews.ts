import {
  ApiErrorSchema,
  ExportSettingsPreviewSchema,
  type ExportSettingsPreview,
} from "@research-video/contracts";

/**
 * The server lets one person run 20 changes at once and counts a preview as
 * one. A batch uses a small part of that, so other work keeps going (#857).
 */
export const previewsAtOnce = 5;
const maxTries = 3;
const defaultWaitMs = 5_000;
/** Refusals that end by themselves as soon as earlier work finishes. */
const busy = new Set(["person_busy", "project_busy"]);

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Previews every clip, a few at a time, and returns them in clip order. A busy
 * server is asked again: a preview saves nothing, so repeating it is safe. Any
 * other refusal stops the batch and names the clip. Never returns fewer
 * previews than clips.
 *
 * No screen calls this today. It stays for #900, which decides whether batch
 * export is finished or removed; delete it there if the answer is remove.
 */
export async function previewBatch<Clip>(
  clips: readonly Clip[],
  send: (clip: Clip) => Promise<Response>,
  wait: (ms: number) => Promise<void> = pause,
): Promise<ExportSettingsPreview[]> {
  const previews = new Array<ExportSettingsPreview>(clips.length);
  let next = 0;
  let failed = false;

  async function previewOne(clip: Clip): Promise<ExportSettingsPreview> {
    for (let tries = 1; ; tries++) {
      const response = await send(clip);
      const payload: unknown = await response.json().catch(() => undefined);
      if (response.ok) return ExportSettingsPreviewSchema.parse(payload);
      const error = ApiErrorSchema.safeParse(payload).data?.error;
      const refusal = new Error(
        error?.message ?? "Unable to resolve batch settings.",
      );
      if (
        tries >= maxTries ||
        response.status !== 429 ||
        !busy.has(error?.code ?? "")
      )
        throw refusal;
      const seconds = Number(response.headers.get("retry-after"));
      await wait(seconds > 0 ? seconds * 1_000 : defaultWaitMs);
      // Another clip was refused for good meanwhile, so nothing will be sent.
      if (failed) throw refusal;
    }
  }

  // Each lane takes the next clip when it is free, so one slow preview holds
  // up only itself.
  async function lane() {
    while (!failed && next < clips.length) {
      const index = next++;
      try {
        previews[index] = await previewOne(clips[index]!);
      } catch (error) {
        failed = true;
        const reason = error instanceof Error ? error.message : "Try again.";
        throw new Error(
          `Nothing was exported. Clip ${index + 1} of ${clips.length} could not be checked: ${reason}`,
        );
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(previewsAtOnce, clips.length) }, lane),
  );
  return previews;
}
