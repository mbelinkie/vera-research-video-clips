type Save = {
  origin: string;
  projectId: string;
  captureId: string;
  accountId?: string;
  parentIntent?: { body: unknown; savedAt: string; projectName?: string };
};
export type Holder = {
  hold(save: Save, page: unknown): Promise<unknown>;
  drop(save: Save): Promise<unknown>;
};
export function holder(): Holder;
export function isRefused(error: unknown): boolean;
export function sendPage(
  save: Save & { key: string },
  page: unknown,
  tools?: {
    send?: (
      origin: string,
      path: string,
      body: unknown,
      key: string,
    ) => Promise<unknown>;
    foreground?: boolean;
    pause?: (ms: number) => Promise<unknown>;
  },
): Promise<unknown>;
export function sendHeldPages(tabId?: number): Promise<void>;
