import type { Holder } from "./held-page.mjs";

export const WORDS: Record<
  | "saving"
  | "sending"
  | "ready"
  | "saved"
  | "switched"
  | "changed"
  | "again"
  | "zoomed"
  | "mismatch"
  | "failed"
  | "unsent"
  | "refused",
  [string, string]
> &
  Record<"uploading", [string, string]> & { free: string };
export const PARTS: [string, string, string][];
export type Target = {
  tabId: number;
  windowId: number;
  navigationKey: string;
  quote: boolean;
};
export class WholePage {
  constructor(
    document: unknown,
    target: Target,
    tools?: {
      open?: (target: Target) => Promise<unknown>;
      send?: (
        origin: string,
        path: string,
        body: unknown,
        key: string,
      ) => Promise<unknown>;
      pause?: (ms: number) => Promise<unknown>;
      held?: Holder;
    },
  );
  result: unknown;
  picturesComing: boolean;
  capture(): Promise<void>;
  attach(save: {
    origin: string;
    key: string;
    projectId: string;
    captureId?: string;
    parentIntent?: { body: unknown; savedAt: string; projectName?: string };
  }): void;
  whenSaved(close: () => void): void;
  report(words: [string, string]): boolean;
  stopKeepingQuick(): Promise<void>;
  keepPart(): Promise<boolean>;
  capturing?: boolean;
  opened?: { release(): Promise<void> };
}
