type ScreenRetry = { projectId: string; userId: string | undefined } & (
  { kind: "add" } | { kind: "page"; sourceId: string; picture: boolean }
);

const key = "vera:screen-retry";

function readStoredRetry(): ScreenRetry | undefined {
  try {
    const stored = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    return stored ? JSON.parse(stored) : undefined;
  } catch {
    return undefined;
  }
}

let pendingRetry = readStoredRetry();

export function readScreenRetry() {
  return pendingRetry;
}

export function clearScreenRetry() {
  pendingRetry = undefined;
}

export function retryScreen(screen: ScreenRetry) {
  try {
    sessionStorage.setItem(key, JSON.stringify(screen));
  } catch {
    // A source at a linked address can still be reopened.
  }
  // Failed module requests are remembered for this document. A reload also
  // gets current asset URLs if a deployment removed the old chunk.
  window.location.reload();
}
