// Types for design-lift.mjs, for the TypeScript tests that use it.
import type { LiftConfig } from "./design-lift/core.mjs";
export const ROOT: string;
export function liftConfig(): Promise<LiftConfig>;
