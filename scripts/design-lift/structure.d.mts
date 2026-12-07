// Types for structure.mjs, for the TypeScript tests that use it.
import type { LiftRegion, LiftShape } from "./core.mjs";
export function sampleValues(shape: LiftShape): Record<string, unknown>;
export function designStructure(html: string, region: LiftRegion): string[];
export function markupStructure(markup: string): string[];
