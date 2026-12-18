// Keep the baseline gate fail-closed while retaining the selected test error.
export function requirePassingBaseline(key, result, restored = false) {
  if (result.code === 0 && result.status === "passed") return;
  const detail = (result.messages ?? []).find(
    (message) => typeof message === "string" && message.trim(),
  );
  throw new Error(
    (restored ? "Restored baseline failed: " : "Baseline failed: ") +
      key +
      (detail ? "\n" + detail.slice(0, 4000) : ""),
  );
}
