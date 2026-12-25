export const WORDS: Record<string, [string, string]>;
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
    },
  );
  result: unknown;
  capture(): Promise<void>;
  attach(save: {
    origin: string;
    key: string;
    projectId: string;
    captureId?: string;
  }): void;
  whenSaved(close: () => void): void;
}
