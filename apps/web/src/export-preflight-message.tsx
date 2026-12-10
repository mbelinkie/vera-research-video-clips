import { ApiErrorSchema } from "@research-video/contracts";

const localOriginalRelinkText =
  "The original video file for this clip can't be found on this Mac. Relink it in the Library, then export again.";

export type ExportPreflightMessage =
  string | { kind: "local_original_relink_required" };

export function relinkPreflightMessage(
  status: number,
  payload: unknown,
): Extract<ExportPreflightMessage, object> | undefined {
  if (status !== 409) return undefined;
  const parsed = ApiErrorSchema.safeParse(payload);
  if (
    parsed.success &&
    parsed.data.error.code === "local_original_relink_required"
  ) {
    return { kind: "local_original_relink_required" };
  }
  return undefined;
}

export function ExportPreflightMessageLine({
  message,
  fallback,
}: {
  message: ExportPreflightMessage;
  fallback: string;
}) {
  if (typeof message !== "string") {
    return (
      <p className="form-message" role="alert">
        {localOriginalRelinkText}
      </p>
    );
  }
  return (
    <p className="form-message" role="status">
      {message || fallback}
    </p>
  );
}
