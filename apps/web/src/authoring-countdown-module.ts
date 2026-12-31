// Both modes use the deployed Authoring controller and row, not a second
// implementation of its upload, validation, revision CAS or readback rules.
// This is a fixed, same-origin front-door asset, never a user-supplied URL.
type CountdownController = { dispose(): void };
export type CountdownModule = {
  createCountdownSettings(access: {
    projectId: string;
    readonly role: string;
    headers: Record<string, string>;
    request: typeof fetch;
  }): CountdownController;
  mountCountdownRow(
    parent: HTMLElement,
    controller: CountdownController,
  ): () => void;
};

export async function loadAuthoringCountdown(): Promise<CountdownModule> {
  const path = "/next/countdown-settings.js";
  return import(/* @vite-ignore */ path);
}
