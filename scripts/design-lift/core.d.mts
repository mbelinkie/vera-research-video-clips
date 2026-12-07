// Types for core.mjs, for the TypeScript tests that use it.
export type LiftShape = {
  leaves: Set<string>;
  fields: Map<string, LiftShape>;
  item: LiftShape | null;
};
export type LiftRegion = {
  id: string;
  design: string;
  file: string;
  start: string;
  component: string;
  slots?: Record<string, string>;
  [key: string]: unknown;
};
export type LiftConfig = {
  references: string;
  outDir: string;
  command: string;
  regions: LiftRegion[];
};
export function lockedDesign(
  root: string,
  referencesPath: string,
  designId: string,
  file: string,
): Promise<{ html: string; relative: string; sha256: string }>;
export function liftRegion(
  html: string,
  region: LiftRegion,
): {
  jsx: string;
  rules: string[];
  props: [string, string][];
  shape: LiftShape;
};
